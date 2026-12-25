"use strict";
// Connecteur du Poste d'expédition (MCP) — Unique Plastique inc. — 2026-10-26
//
// Le Poste (page claude.ai) appelle ces outils au clic « Acheter et imprimer les étiquettes 4×6 » :
//   lancer_lot {lot_id, commandes[], regle}  -> démarre le lot en arrière-plan et répond tout de suite
//   etat_lot   {lot_id}                       -> avancement, résultats (sans nom ni adresse), PDF prêt ou non
//   pdf_lot    {lot_id, partie}               -> le PDF 4×6 fusionné, en morceaux base64
//   tarifs_shopify {commandes[{no, cle}]}     -> prix Shopify contre-vérifiés (magasinage.js), pour l'affichage du Poste
//   etat       {}                             -> réglages de la passerelle et du magasinage
//
// Garde-fous :
// - adresse secrète /mcp/<jeton> (jeton = MCP_JETON, sinon dérivé de PROXY_KEY) ; mauvais jeton = 404 ;
// - environnement : « test » = bac à sable ; « production » = VRAIES étiquettes, payées par FREIGHTCOM_PAIEMENT (permis depuis
//   le 26 oct. 2026, demande d'Alexandre : « fait fonctionner le bouton ») ; en production, la passerelle exige aussi l'app Shopify ;
// - les commandes sont relues dans Shopify par la passerelle (app « client credentials », LECTURE seulement) :
//   le Poste n'envoie que des numéros ; adresse, téléphone et total viennent de Shopify ;
// - chaque étape passe par les routes de la passerelle (127.0.0.1) avec TOUS leurs verrous : ACHATS_ACTIVES, une étiquette
//   par commande, plafond du jour, tarif coté par la passerelle pour ce même envoi, garde-fou technique de prix, environnement ;
// - un refus de Freightcom n'est jamais relayé tel quel (il peut citer le client) : code HTTP et noms des champs seulement ;
// - le moins cher gagne, Shopify ou Freightcom : prix Shopify contre-vérifié (magasinage.js) s'il y en a un, sinon
//   l'estimation de la table Shopify mesurée (table_shopify.js : même boîte, même poids, même région, même origine,
//   transporteurs permis ; aucune lecture, aucun crédit) contre le prix Freightcom réel du même envoi ; Shopify n'est retenu
//   sur estimation que s'il bat Freightcom d'au moins la marge (MARGE_ESTIMATION_CENTS) ; région, boîte, poids ou origine
//   absents de la table = pas d'estimation : Freightcom seulement (B2C et B2B, depuis le 26 oct. 2026). Payée ou non,
//   une vraie commande peut avoir son étiquette (26 oct. 2026) ;
//   Shopify moins cher = rien n'est acheté ici (statut shopify_moins_cher, lien vers la commande) ;
// - aucune écriture Shopify, aucun ramassage, aucun courriel ;
// - le journal ne contient ni nom, ni adresse, ni téléphone, ni jeton ; les résultats renvoyés au Poste non plus.
const crypto = require("crypto");
const B = require("./base");
const magasinage = require("./magasinage");
const chitchats = require("./chitchats");
// Module de la table Shopify : s'il manque ou plante au chargement, le connecteur et la passerelle restent debout (pas d'estimation).
let TS = null;
try { TS = require("./table_shopify"); } catch { /* signalé par l'outil etat */ }
const { M, erreurMoteur, SHOP, appShopify, shopify, REQ_COMMANDES, cpNorm, maintenant, arrondi, egal } = B;
let PDFDocument = null;
try { ({ PDFDocument } = require("pdf-lib")); } catch { /* signalé par l'outil etat */ }

const VERSION = "1.14.0";
const PORT = process.env.PORT || 10000;
const PROXY_KEY = process.env.PROXY_KEY || "";
const ENV = (process.env.FREIGHTCOM_ENV || "test").toLowerCase();
const ACHATS_ACTIVES = (process.env.ACHATS_ACTIVES || "non").toLowerCase() === "oui";
// Téléphone de l'usine imprimé sur l'étiquette : ORIGINE_TELEPHONE ; à défaut, en production, celui de la boutique dans
// Shopify (26 oct. 2026) ; en test, un numéro fictif.
const TEL_USINE = (process.env.ORIGINE_TELEPHONE || (ENV === "production" ? "5815805182" : "")).replace(/\D/g, "").slice(-10);
const TEL_ORIGINE = TEL_USINE.length === 10 ? TEL_USINE : (ENV === "test" ? "4185550100" : "");   // numéro fictif permis en test seulement
const MAX_LOT = 15;
// Du 26 oct. au 28 nov. 2026 : aucun plafond de prix (« y'a pas vraiment de max, faut juste que ce soit le moins cher »).
// Depuis le 28 nov. 2026 : plafond de 25 $ avant taxes par étiquette (PLAFOND_HT, plus bas). Reste aussi un garde-fou TECHNIQUE (taxes incluses) qui n'attrape qu'une erreur de calcul (des cents lus comme des dollars) ;
// la passerelle applique le même.
const GARDE_TECHNIQUE = Math.min(1000, Number(process.env.GARDE_TECHNIQUE_DOLLARS || "500") || 500);
// PLAFOND PAR ÉTIQUETTE (1.10.0, Alexandre, 28 nov. 2026, après #12944 aux Îles-de-la-Madeleine : GLS 161,21 $ pour 3 cannes) :
// « je veux que tu bloques la passerelle à 25 $ » ; « elle doit rejeter et informer ». Avant taxes, comme le seuil du Poste (25 $).
// À 25 $ et plus : RIEN n'est acheté, le résultat du lot dit « étiquette REFUSÉE », le prix trouvé et quoi faire (le Poste l'affiche
// sous « Sautée »). Vaut pour tout : B2C, B2B, Freightcom et Chit Chats ; la passerelle (POST /shipment) refuse aussi au même seuil.
// PLAFOND_ETIQUETTE_HT peut seulement le baisser.
const PLAFOND_HT = Math.min(25, Number(process.env.PLAFOND_ETIQUETTE_HT || "25") || 25);
// Moyen de paiement Freightcom (décision d'Alexandre, 26 oct. 2026 : solde prépayé à rechargement automatique). Valeurs
// permises : prepaid, credit-card, net-terms. Toute autre valeur : aucun achat (le lot s'arrête avec un message clair).
const MOYEN_PAIEMENT = (process.env.FREIGHTCOM_PAIEMENT || "prepaid").trim().toLowerCase();
const MOYEN_PAIEMENT_OK = ["prepaid", "credit-card", "net-terms"].includes(MOYEN_PAIEMENT);
const SERVICES = ["ups.standard", "ups.ground", "ups.expedited", "ups.express", "ups.express-saver", "gls.ground",
  "canadapost.expedited-parcel", "canadapost.regular-parcel", "canadapost.priority", "canadapost.xpresspost",
  "canadapost-exclusive.expedited-parcel", "canadapost-exclusive.regular-parcel", "canadapost-exclusive.priority", "canadapost-exclusive.xpresspost"];
// SEUIL : plus de plafond (voir plus haut). PAIEMENT : une commande pas encore payée est permise (décision d'Alexandre, 26 oct. 2026).
const RAISONS_PERMISES = new Set(["REGLE_ESSAI", "INCOMPLET", "SEUIL", "PAIEMENT"]);
const PAUSE = Math.max(10, Number(process.env.CONNECTEUR_PAUSE_MS || 5000)); // attente entre deux lectures chez Freightcom
const RE_LOT = /^L\d{8}-\d{6}-[a-z0-9]{4}$/;
// Nom du PDF d'un lot pour le PC de l'usine (Alexandre, 27 oct. 2026 : « 27oct.11h59-MIMI-CLAUDE-étiquettesd'expédition »).
// Facultatif : un nom absent ou douteux n'empêche jamais l'achat, le PC reprend alors « etiquettes_<lot>.pdf ».
function nomFichier(v) {
  if (typeof v !== "string") return null;
  const n = v.normalize("NFC").trim();
  if (n.length < 5 || n.length > 120 || !/\.pdf$/i.test(n) || /^[.\s-]/.test(n) || n.includes("..") || /[\\/:*?"<>|\u0000-\u001f\u007f]/.test(n)) return null;
  return n;
}
// Table des prix Shopify mesurés (fichier table_shopify.json livré avec le code). Absente ou invalide : pas d'estimation.
let TABLE_SH = null, ERREUR_TABLE = null;
if (!TS) ERREUR_TABLE = "module table_shopify.js absent ou illisible";
else try { TABLE_SH = TS.charger(); } catch (e) { if (!(e && e.code === "ENOENT")) ERREUR_TABLE = String((e && e.message) || e).slice(0, 200); }
// Shopify n'est retenu sur estimation que s'il bat Freightcom d'au moins cette marge (dérive des surcharges de carburant,
// arrondis) : le plus grand de 25 cents et 3 % du prix Shopify estimé. Comparaison en cents entiers.
const MARGE_ESTIMATION_CENTS = (cents) => Math.max(25, Math.round(cents * 0.03));
function estimationShopify(p, regle) {
  if (!TABLE_SH) return { ok: false, raison: ERREUR_TABLE ? "table Shopify illisible" : "table Shopify absente" };
  const d = p.destination || {};
  const colis = p.colis && p.colis.length ? p.colis : (p.boite ? [{ poids_lb: p.poids_lb, longueur_po: p.boite.longueur_po, largeur_po: p.boite.largeur_po, hauteur_po: p.boite.hauteur_po }] : []);
  const transporteurs = ((regle && regle.transporteurs_permis) || []).map(M.transporteurCanonique);
  try { return TS.estimer(TABLE_SH, { colis, code_postal: d.code_postal, pays: d.pays, origine_cp: p.origine_cp, transporteurs, rapide: !!p.express }); }
  catch (e) { return { ok: false, raison: "estimation impossible" }; }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
function journal(t) { console.log(new Date().toISOString(), "CONNECTEUR", t); }

function jetonConnecteur() {
  const e = (process.env.MCP_JETON || "").trim();
  if (e) return e.length >= 32 ? e : null;
  if (!PROXY_KEY) return null;
  return crypto.createHmac("sha256", PROXY_KEY).update("connecteur-mcp-poste-v1").digest("hex").slice(0, 48);
}

// Diagnostic de l'app Shopify pour l'outil etat : la dernière commande est-elle lisible, avec son adresse ?
// (données client protégées de Shopify : sans accès, nom et adresse reviennent vides). Ne renvoie que des oui/non.
let diagShop = { a: 0, v: null };
async function diagnosticShopify() {
  if (!appShopify()) return null;
  if (diagShop.v && Date.now() - diagShop.a < 10 * 60e3) return diagShop.v;
  let v;
  try {
    const d = await shopify("{ orders(first: 1, sortKey: CREATED_AT, reverse: true) { nodes { shippingAddress { name address1 phone } } } }", {});
    const a = ((d && d.orders && d.orders.nodes) || [])[0];
    const sa = (a && a.shippingAddress) || null;
    v = { lecture_commandes: true, adresse_visible: !!(sa && sa.address1), nom_visible: !!(sa && sa.name), telephone_visible: !!(sa && sa.phone), erreur: null };
  } catch (e) { v = { lecture_commandes: false, adresse_visible: false, nom_visible: false, telephone_visible: false, erreur: String((e && e.message) || e).slice(0, 160) }; }
  diagShop = { a: Date.now(), v };
  return v;
}

// ---------- Appels aux routes de la passerelle (mêmes verrous que de l'extérieur) ----------
async function passerelle(method, chemin, { corps, entetes = {}, brut = false } = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}${chemin}`, {
    method, headers: Object.assign({ "x-proxy-key": PROXY_KEY }, corps ? { "content-type": "application/json" } : {}, entetes),
    body: corps ? JSON.stringify(corps) : undefined, signal: AbortSignal.timeout(130000),
  });
  if (brut) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, texte: t, refusPasserelle: r.headers.get("x-passerelle") === "refus" };
}

// ---------- Date d'expédition (heure de Toronto) : aujourd'hui en semaine avant 16 h, sinon le prochain jour ouvrable ----------
function dateExpedition(m = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(m).map((x) => [x.type, x.value]));
  let d = new Date(Date.UTC(+p.year, +p.month - 1, +p.day));
  const ouvrable = (x) => x.getUTCDay() >= 1 && x.getUTCDay() <= 5;
  if (!(ouvrable(d) && +p.hour < 16)) { do { d = new Date(d.getTime() + 864e5); } while (!ouvrable(d)); }
  return d.toISOString().slice(0, 10);
}

// ---------- Adresse : signaux, vérification geocoder.ca par la passerelle, classement (consigne de la tâche, étape 2 b2) ----------
const LETTRES_PROV = { QC: "GHJ", ON: "KLMNP", NB: "E", NS: "B", PE: "C", NL: "A", MB: "R", SK: "S", AB: "T", BC: "V", YT: "Y", NT: "X", NU: "X" };
const S_NOM = "nom de livraison vide", S_VILLE = "ville répétée dans l'adresse", S_CIVIQUE = "numéro civique absent";
function signauxAdresse(a) {
  const s = [];
  const v = String(a.validationResultSummary || "").toUpperCase();
  if (v === "WARNING" || v === "ERROR") s.push(`Shopify signale l'adresse (${v})`);
  const cp = cpNorm(a.zip);
  if (!/^[A-Z]\d[A-Z]\d[A-Z]\d$/.test(cp)) s.push("code postal hors du format A1A 1A1");
  else { const l = LETTRES_PROV[String(a.provinceCode || "").toUpperCase()]; if (l && !l.includes(cp[0])) s.push("code postal incohérent avec la province"); }
  if (String(a.name || a.company || "").trim().length <= 1) s.push(S_NOM);
  const a1 = M.norm(a.address1), ville = M.norm(a.city);
  if (ville.length >= 4 && a1.includes(ville)) s.push(S_VILLE);
  if (!/\d/.test(String(a.address1 || ""))) s.push(S_CIVIQUE);
  return s;
}
// Seulement « numéro civique + rue » pour geocoder.ca : jamais l'appartement (règle 7 de la tâche).
const MOTS_APP = "app|apt|appart|appartement|unit|unite|unité|suite|bureau|logement|log";
function civiqueEtRue(a1) {
  let t = String(a1 || "").replace(/\s+/g, " ").trim();
  t = t.replace(new RegExp(`^(?:${MOTS_APP})\\.?\\s*[\\w-]+\\s*[,-]?\\s*`, "i"), "").replace(/^#\s*[\w-]+\s*[,-]?\s*/, "");
  t = t.replace(/^[A-Za-z]?\d+[A-Za-z]?\s*-\s*(?=\d)/, "");                           // « 4-123 rue X » -> « 123 rue X »
  t = t.replace(new RegExp(`[,\\s]+(?:(?:${MOTS_APP})\\.?|#)\\s*[\\w-]+\\s*$`, "i"), "");
  return t.replace(/[^\p{L}\p{N} .,'’#\/()&-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}
function numeroCivique(t) { const m = String(t || "").match(/^\s*(\d{1,6})/); return m ? m[1] : null; }
const MOTS_VOIE = new Set(["rue", "r", "avenue", "av", "ave", "boulevard", "boul", "bd", "blvd", "chemin", "ch", "route", "rte", "rang", "place", "pl", "croissant", "cr", "cres", "crescent", "impasse", "imp", "terrasse", "allee", "montee", "cote", "carre", "promenade", "street", "st", "road", "rd", "drive", "dr", "court", "ct", "lane", "ln", "way", "de", "du", "des", "la", "le", "les", "l", "d", "et", "est", "ouest", "nord", "sud", "e", "o", "n", "s", "w"]);
function jetonsRue(t) {
  return M.norm(t).replace(/\bste\b\.?/g, "sainte").replace(/\bst\b\.?(?=\s*-\s*[a-z])/g, "saint").split(/[^a-z0-9]+/).filter((x) => x && !MOTS_VOIE.has(x) && !/^\d+[a-z]?$/.test(x));
}
function rueEgale(rueGeo, adr) { const g = jetonsRue(rueGeo), a = new Set(jetonsRue(adr)); return g.length > 0 && g.every((x) => a.has(x)); }
const villeNorm = (v) => M.norm(v).replace(/\bste\b\.?/g, "sainte").replace(/\bst\b\.?/g, "saint").replace(/[^a-z0-9]/g, "");
const QUESTION = "Pouvez-vous confirmer votre adresse de livraison complète (numéro, rue, appartement s'il y a lieu, ville et code postal) ?";

async function verifierAdresseCommande(a, lotId) {
  const signaux = signauxAdresse(a);
  if (!signaux.length) return { ok: true };
  const base = { source: "geocoder.ca (passerelle)", le: maintenant(), lot: lotId };
  const sc = (pourquoi, essais, question = QUESTION) => ({ ok: false, verif: Object.assign({ resultat: "service_client", probleme: signaux.concat(pourquoi ? [pourquoi] : []).join(" ; "), demander_au_client: question, essais }, base) });
  if (signaux.includes(S_NOM)) return sc(null, 0, "Pouvez-vous confirmer le nom du destinataire et votre adresse de livraison complète ?");
  if (signaux.includes(S_CIVIQUE)) return sc(null, 0);
  const adr = civiqueEtRue(a.address1), civ = numeroCivique(adr);
  if (!civ || adr.length < 4) return sc("numéro civique illisible", 0);
  const r = await passerelle("POST", "/adresse", { corps: { adresse: adr, ville: String(a.city || "").replace(/[^\p{L}\p{N} .,'’#\/()&-]/gu, " ").trim().slice(0, 120), province: String(a.provinceCode || "").toUpperCase() } });
  const g = r.status === 200 ? r.json : null;
  if (!g) return sc(`vérification impossible (passerelle ${r.status})`, 1);
  if (!g.reconnue) return sc("adresse non reconnue par geocoder.ca", 1);
  if (!(g.confiance >= 0.9)) return sc("geocoder.ca peu sûr", 1);
  if (String(g.numero || "").replace(/\D/g, "") !== civ) return sc("numéro civique différent selon geocoder.ca", 1);
  if (!rueEgale(g.rue, adr)) return sc("rue différente selon geocoder.ca", 1);
  const cpG = cpNorm(g.code_postal);
  if (!/^[A-Z]\d[A-Z]\d[A-Z]\d$/.test(cpG)) return sc("code postal non confirmé par geocoder.ca", 1);
  const champs = [], props = [];
  if (cpG !== cpNorm(a.zip)) { champs.push("zip"); props.push(`code postal → ${cpG.slice(0, 3)} ${cpG.slice(3)}`); }
  if (g.ville && villeNorm(g.ville) !== villeNorm(a.city)) { champs.push("city"); props.push(`ville → ${String(g.ville).slice(0, 40)}`); }
  if (g.province && String(g.province).toUpperCase() !== String(a.provinceCode || "").toUpperCase()) { champs.push("provinceCode"); props.push(`province → ${String(g.province).toUpperCase().slice(0, 2)}`); }
  if (signaux.includes(S_VILLE)) { champs.push("address1"); props.push("retirer la ville répétée de la ligne d'adresse"); }
  if (!champs.length) return { ok: true, verif: Object.assign({ resultat: "verifiee", probleme: signaux.join(" ; "), essais: 1 }, base) };
  return { ok: false, correction: props.join(" ; "), verif: Object.assign({ resultat: "correction_proposee", probleme: signaux.join(" ; ") + " ; correction selon geocoder.ca", champs, proposition: props.join(" ; "), essais: 1 }, base) };
}

// Un message d'erreur renvoyé au Poste ne doit jamais contenir le nom, l'adresse ni le téléphone du client.
function propre(msg, a) {
  let t = String(msg || "").replace(/\s+/g, " ");
  for (const v of [a && a.name, a && a.company, a && a.address1, a && a.address2, a && a.firstName, a && a.lastName]) {
    const s = String(v || "").trim();
    if (s.length >= 3) t = t.split(s).join("…");
  }
  return t.replace(/\d[\d\s().-]{6,}\d/g, "…").slice(0, 160);
}
// Refus d'achat : le texte de la passerelle (en-tête « x-passerelle: refus », qu'une réponse relayée de Freightcom ne porte
// jamais) est le nôtre et ne cite aucun client ; celui de Freightcom peut répéter le nom ou l'adresse (sous n'importe quelle
// forme) : on n'en garde que le code HTTP et le NOM des champs en cause.
function messageAchat(r, a) {
  const j = r && r.json;
  if (r && r.refusPasserelle && j && typeof j.error === "string") return propre(j.error, a);
  const champs = j && j.data && typeof j.data === "object" && !Array.isArray(j.data) ? Object.keys(j.data).filter((k) => /^[A-Za-z0-9_.\[\]-]{1,80}$/.test(k)).slice(0, 5) : [];
  return `Freightcom a refusé l'achat (HTTP ${r ? r.status : "?"})` + (champs.length ? ` ; champs en cause : ${champs.join(", ")}` : "");
}

// ---------- Réponses des employés (comme avecReponses dans le Poste) : grandeurs, compositions de kits et boîte choisie ----------
function validerAjustements(aj, nos) {
  if (aj == null) return {};
  if (typeof aj !== "object" || Array.isArray(aj)) throw new Error("ajustements illisibles");
  const out = {};
  for (const [no, v] of Object.entries(aj)) {
    if (!nos.includes(no)) continue;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`ajustements #${no} illisibles`);
    const te = Object.entries(v.tailles || {}), ce = Object.entries(v.compositions || {});
    if (te.length > 30 || ce.length > 30) throw new Error(`ajustements #${no} : trop d'entrées`);
    const t = {}, c = {};
    // Boîte choisie dans le Poste (17 nov. 2026) : un nom de boîte de la règle, ex. « 16x12x8 » (vérifié contre la règle au moment du plan).
    if (v.carton != null && !(typeof v.carton === "string" && /^\d{1,2}x\d{1,2}x\d{1,2}$/.test(v.carton))) throw new Error(`ajustements #${no} : boîte invalide`);
    for (const [k, x] of te) { if (!k.trim() || k.length > 120 || !["P", "M", "G"].includes(x)) throw new Error(`ajustements #${no} : grandeur invalide`); t[k] = x; }
    for (const [k, x] of ce) {
      if (!k.trim() || k.length > 200 || !x || typeof x !== "object" || Array.isArray(x)) throw new Error(`ajustements #${no} : composition invalide`);
      const y = {};
      for (const g of ["P", "M", "G"]) { const n = x[g] == null || x[g] === "" ? 0 : Number(x[g]); if (!Number.isInteger(n) || n < 0 || n > 500) throw new Error(`ajustements #${no} : composition invalide`); if (n) y[g] = n; }
      c[k] = y;
    }
    if (te.length || ce.length || v.carton) out[no] = Object.assign({ tailles: t, compositions: c }, v.carton ? { carton: v.carton } : {});
  }
  return out;
}
function ajuster(cmd, regle, aj) {
  const r2 = Object.assign({}, regle, { tailles_par_titre: Object.assign({}, regle.tailles_par_titre || {}, aj.tailles || {}) });
  const nodes = [];
  for (const l of (cmd.lineItems && cmd.lineItems.nodes) || []) {
    const c = (aj.compositions || {})[l.title];
    if (!c) { nodes.push(l); continue; }
    for (const [k, mot] of [["P", "Petite"], ["M", "Moyenne"], ["G", "Grande"]]) {
      const n = Number(c[k] || 0); if (!n) continue;
      nodes.push({ title: "Pince à cheveux — " + l.title, variantTitle: mot, quantity: n * l.quantity, unfulfilledQuantity: n * Number(l.unfulfilledQuantity || 0), requiresShipping: true, lineItemGroup: null, variant: { selectedOptions: [{ name: "Grandeur", value: mot }] } });
    }
  }
  return { cmd: Object.assign({}, cmd, { lineItems: { nodes } }), regle: r2 };
}

// ---------- Un lot ----------
const lots = new Map(); // lot_id -> état (en mémoire seulement : perdu si la passerelle redémarre)
function nettoyer() { for (const [k, v] of lots) if (v.statut !== "en_cours" && Date.now() - v.cree > 6 * 3600e3) lots.delete(k); }
function vueLot(l) {
  return {
    lot_id: l.lot_id, statut: l.statut, debut_a: l.debut_a, fin_a: l.fin_a || null, etape: l.etape || null,
    progression: { faites: Object.keys(l.resultats).length, total: l.commandes.length },
    resultats: l.resultats, adresses: l.adresses, cout_total_ttc: arrondi(l.cout),
    pdf: l.pdf ? { pages: l.pages, parties: l.parties.length, octets: l.pdf.length, sha256: l.sha } : null,
    note: l.note || null, erreur: l.erreur || null, env: ENV, version_regle: l.version_regle || null, connecteur: VERSION,
    imprimante_usine: imprimanteUsine(), imprime_usine: l.imprime_usine || null,
  };
}
const rien = (raison, plus = {}) => Object.assign({ statut: "saute", raison, transporteur: null, service: null, montant_ttc: null, suivi: null, tracking_url: null, shipment_id: null, pages: 0 }, plus);
const erreur = (raison, plus = {}) => Object.assign(rien(raison, plus), { statut: "erreur" });
// Texte d'une étiquette refusée au plafond (affiché tel quel dans le Poste, sous « Sautée »).
const fmt2 = (v) => Number(v).toFixed(2).replace(".", ",");
function texteRefus(transp, service, ht, ttc) {
  const prix = `${fmt2(ht)} $ avant taxes` + (Number.isFinite(ttc) && ttc > 0 ? ` (${fmt2(ttc)} $ taxes incluses)` : "");
  return `étiquette REFUSÉE : ${[transp, service].filter(Boolean).join(" ")} à ${prix}, plafond de ${PLAFOND_HT} $ ; rien acheté. Demander à Alexandre, ou comparer avec Postes Canada dans Shopify.`;
}

// ---------- Hors Canada : Chit Chats (24 nov. 2026) ----------
// Valeur déclarée à Chit Chats (douane hors Canada, assurance au Canada) : sous-total de la commande en $ CA.
async function valeurCommande(c) {
  try {
    const d = await shopify("query($id: ID!) { order(id: $id) { currentSubtotalPriceSet { shopMoney { amount currencyCode } } lineItems(first: 50) { nodes { originalTotalSet { shopMoney { amount currencyCode } } } } } }", { id: c.id });
    const m = d && d.order && d.order.currentSubtotalPriceSet && d.order.currentSubtotalPriceSet.shopMoney;
    if (!m || String(m.currencyCode || "CAD").toUpperCase() !== "CAD") throw new Error("devise");
    let valeur = Number(m.amount);
    // Commande provisoire à 0 $ (remplacement, cadeau ; 25 nov. 2026) : la douane prend le prix courant des articles, avant le rabais.
    if (!(valeur > 0)) valeur = ((d.order.lineItems && d.order.lineItems.nodes) || []).reduce((t, l) => { const x = l.originalTotalSet && l.originalTotalSet.shopMoney; return t + (x && String(x.currencyCode || "CAD").toUpperCase() === "CAD" ? Number(x.amount) || 0 : 0); }, 0);
    if (!(valeur > 0)) return { erreur: "valeur de la commande à 0 $ dans Shopify (douane) : à faire à la main dans Chit Chats" };
    return { valeur };
  } catch (e) { return { erreur: "valeur de la commande illisible dans Shopify (douane) : rien n'est acheté" }; }
}

// ---------- Canada hors Québec : Chit Chats quand il est moins cher (1.11.0, Alexandre, 4 déc. 2026) ----------
// « on va changer le poste d'expédition pour mettre ses tarifs » : étude du 4 déc. (1 658 RTA × 4 colis), Chit Chats Select coûte
// environ la moitié de Freightcom hors Québec. Au Québec, rien ne change (Freightcom, ramassé chaque jour). Seulement le B2C d'une
// seule boîte, client sans service rapide payé (Chit Chats attend le ramassage Canpar). Le moins cher avant taxes gagne : Chit Chats
// n'achète que s'il bat Freightcom (et l'estimation Shopify) ; sinon l'envoi non payé est supprimé et le chemin habituel continue.
function horsQuebec(c, p) {
  const a = (c && c.shippingAddress) || {};
  return a.countryCodeV2 === "CA" && /^[A-Z]{2}$/.test(String(a.provinceCode || "")) && String(a.provinceCode) !== "QC"
    && !!p && p.segment !== "B2B" && !p.express && !!p.boite && Array.isArray(p.colis) && p.colis.length === 1;
}
async function chitchatsCanada(c, p, no, battre, { essai = false } = {}) {
  const a = c.shippingAddress || {};
  if (!chitchats.configure()) return rien("Chit Chats pas configuré dans Render");
  if (!a.address1 || !a.city || !a.zip) return rien("adresse incomplète pour Chit Chats (rue, ville ou code postal)");
  const val = await valeurCommande(c);
  if (val.erreur) return rien(val.erreur);
  const base = { plateforme: "chitchats", boite: p.boite.nom, poids_lb: p.poids_lb, boite_choisie: !!p.boite_choisie, pays: "CA" };
  try {
    const r = await chitchats.acheterCommande({ no, adresse: a, colis: p.colis[0], valeur_cad: val.valeur, nb_pinces: Math.max(1, Number(p.nb_pinces) || 0), express: false }, { essai, battre });
    return Object.assign({ transporteur: null, service: null, montant_ttc: null, suivi: null, tracking_url: null, shipment_id: null, pages: 0 }, base, r);
  } catch (e) {
    // Erreur en cours de route (l'achat a peut-être eu lieu) : pas de repli sur Freightcom, pour ne jamais payer deux étiquettes.
    return erreur("Chit Chats : " + String((e && e.message) || e).slice(0, 200) + " ; vérifier dans Chit Chats avant de relancer", base);
  }
}

// Codes du plan qui ne bloquent pas un envoi Chit Chats : HORS_CANADA (c'est le but), ADRESSE (le moteur exige une province, absente dans
// bien des pays : l'adresse est revérifiée ici), CODE_POSTAL (format canadien seulement) et les raisons déjà permises au Canada.
const CODES_HORS_CANADA_OK = new Set(["HORS_CANADA", "ADRESSE", "CODE_POSTAL", ...RAISONS_PERMISES]);
async function horsCanada(c, p, no, { essai = false, achatsPermis = false } = {}) {
  const a = c.shippingAddress || {};
  if (!essai && !achatsPermis) return rien("règle des boîtes en mode essai : aucun achat");
  const autres = (p.raisons || []).filter((r) => !CODES_HORS_CANADA_OK.has(r.code));
  if (autres.length) return rien(autres.map((r) => r.texte).join(" ; "));
  if (!a.address1 || !a.city || !a.countryCodeV2) return rien("adresse incomplète (rue, ville ou pays)");
  if (a.countryCodeV2 === "US" && (!a.zip || !a.provinceCode)) return rien("adresse américaine incomplète (code ZIP ou État)");
  // Allemagne (24 nov. 2026) : Chit Chats suspend depuis le 23 oct. les colis sans numéro IOSS ; zone Shopify UPS à 39,90 $, étiquette à la main.
  if (a.countryCodeV2 === "DE") return rien("Allemagne : Chit Chats refuse les colis sans numéro IOSS ; étiquette UPS à acheter à la main dans Freightcom");
  if (!p.boite || !Array.isArray(p.colis) || p.colis.length !== 1) return rien("international en plusieurs boîtes : à faire à la main dans Chit Chats");
  if ((Number(p.nb_cannes) || 0) > 0 || (Number(p.presentoirs) || 0) > 0) return rien("international avec autre chose que des pinces (présentoir, cannes) : à faire à la main (douane)");
  if (!chitchats.configure()) return rien("Chit Chats pas configuré dans Render");
  const val = await valeurCommande(c);
  if (val.erreur) return erreur(val.erreur);
  const valeur = val.valeur;
  const base = { plateforme: "chitchats", boite: p.boite.nom, poids_lb: p.poids_lb, boite_choisie: !!p.boite_choisie, pays: a.countryCodeV2 };
  try {
    const r = await chitchats.acheterCommande({ no, adresse: a, colis: p.colis[0], valeur_cad: valeur, nb_pinces: p.nb_pinces, express: !!p.express }, { essai });
    return Object.assign({ transporteur: null, service: null, montant_ttc: null, suivi: null, tracking_url: null, shipment_id: null, pages: 0 }, base, r);
  } catch (e) { return erreur("Chit Chats : " + String((e && e.message) || e).slice(0, 200), base); }
}
// Essai sans achat sur une vraie commande (route POST /chitchats/essai-commande de la passerelle) : lit la commande et la règle du dépôt,
// crée l'envoi non payé chez Chit Chats, choisit le tarif, puis supprime l'envoi.
async function essaiChitChats(no) {
  if (!/^\d{3,7}$/.test(String(no || ""))) return { ok: false, raison: "numéro de commande invalide" };
  if (!M || !B.regleDepot) return { ok: false, raison: erreurMoteur || B.erreurRegle || "règle du dépôt absente" };
  const data = await shopify(REQ_COMMANDES, { q: `name:#${no}` });
  const c = ((data && data.orders && data.orders.nodes) || []).find((o) => String(o.name || "").replace("#", "") === String(no));
  if (!c) return { ok: false, raison: "commande introuvable dans Shopify" };
  const p = M.planCommande(c, B.regleDepot);
  if (!(p.raisons || []).some((r) => r.code === "HORS_CANADA")) {
    if (!horsQuebec(c, p)) return { ok: false, raison: "commande au Québec, B2B, en plusieurs boîtes ou avec un service rapide payé : pas pour Chit Chats" };
    const rq = await chitchatsCanada(c, p, String(no), null, { essai: true });
    return Object.assign({ ok: rq.statut === "essai", no: String(no), boite: p.boite ? p.boite.nom : null, poids_g: p.poids_g, pinces: p.nb_pinces }, rq);
  }
  const r = await horsCanada(c, p, String(no), { essai: true });
  return Object.assign({ ok: r.statut === "essai", no: String(no), boite: p.boite ? p.boite.nom : null, poids_g: p.poids_g, pinces: p.nb_pinces }, r);
}
async function pagesPdf(buf) { if (!PDFDocument) return 1; try { return (await PDFDocument.load(buf, { updateMetadata: false })).getPageCount() || 1; } catch (e) { return 1; } }
async function traiterLot(l, regle) {
  try {
    l.etape = "lecture des commandes dans Shopify";
    const data = await shopify(REQ_COMMANDES, { q: l.commandes.map((n) => `name:#${n}`).join(" OR ") });
    const noeuds = ((data && data.orders && data.orders.nodes) || []).filter((o) => l.commandes.includes(String(o.name || "").replace("#", "")));
    const parNo = new Map(noeuds.map((o) => [String(o.name).replace("#", ""), o]));
    const planJson = M.plan(noeuds, regle);
    l.version_regle = planJson.version_regle;
    const dateExp = dateExpedition();
    l.etape = "moyen de paiement Freightcom";
    if (!MOYEN_PAIEMENT_OK) throw new Error(`FREIGHTCOM_PAIEMENT invalide (« ${MOYEN_PAIEMENT.slice(0, 20)} ») : prepaid, credit-card ou net-terms`);
    const pm = await passerelle("GET", "/finance/payment-methods");
    const liste = Array.isArray(pm.json) ? pm.json : (pm.json && (pm.json.payment_methods || pm.json.data || pm.json.methods)) || [];
    const moyen = liste.find((x) => x && String(x.type || x.kind || "").trim().toLowerCase() === MOYEN_PAIEMENT);
    if (!moyen || !moyen.id) throw new Error(`moyen de paiement « ${MOYEN_PAIEMENT} » introuvable chez Freightcom (passerelle ${pm.status})`);
    let plafondJour = false;

    for (const no of l.commandes) {
      l.etape = `#${no}`;
      const c = parNo.get(no);
      let p = planJson.commandes.find((x) => String(x.no) === no), rUn = regle;
      if (!c || !p) { l.resultats[no] = rien("commande introuvable dans Shopify"); continue; }
      if (l.ajustements[no]) {
        try {
          const a2 = ajuster(c, regle, l.ajustements[no]); M.validerRegle(a2.regle); rUn = a2.regle;
          const b2b = p.segment === "B2B";
          p = M.planCommande(a2.cmd, rUn);
          // Une commande B2B reste B2B après les réponses des employés (le titre de ligne qui la classait a pu changer).
          if (b2b && p.segment !== "B2B") p = Object.assign({}, p, { segment: "B2B", b2b: true });
        }
        catch (e) { l.resultats[no] = rien("réponses des employés refusées : " + String(e.message || e).slice(0, 120)); continue; }
        if (l.ajustements[no].carton) {
          try { p = M.choisirCarton(p, rUn, l.ajustements[no].carton); }
          catch (e) { l.resultats[no] = rien("boîte choisie refusée : " + String(e.message || e).slice(0, 120)); continue; }
        }
      }
      const planUn = { version_regle: rUn.version, achats_permis: rUn.achats_permis === true, commandes: [p] };
      const textes = (rs) => rs.map((r) => r.texte).join(" ; ");
      if (p.statut === "IGNORER") { l.resultats[no] = rien(textes(p.raisons || []) || "ignorée"); continue; }
      // Note de la commande « NE PAS EXPÉDIER » (souvent du B2B en attente) : jamais d'étiquette, même si la commande est dans le lot.
      if (/ne\s+pas\s+exp[ée]di/i.test(String(c.note || ""))) { l.resultats[no] = rien("la note de la commande dit de ne pas expédier"); continue; }
      // Hors Canada (Alexandre, 24 nov. 2026) : étiquette Chit Chats (États-Unis et reste du monde), jamais Freightcom.
      if ((p.raisons || []).some((r) => r.code === "HORS_CANADA")) {
        // Le lot lancé du bouton du Poste est l'autorisation d'achat, comme au Canada (qui ne lit pas achats_permis). La règle des boîtes
        // garde achats_permis: false depuis le 23 oct. : l'exiger ici sautait toutes les commandes (« mode essai », 25 nov. 2026, 22 h 30).
        const r = await horsCanada(c, p, no, { achatsPermis: true });
        const pdf = r.pdf; delete r.pdf;
        if (pdf) { l.pdfs.push(pdf); r.pages = await pagesPdf(pdf); }
        else if (r.statut === "achete" || r.statut === "deja_achete") r.raison = (r.raison ? r.raison + " ; " : "") + "étiquette achetée mais PDF non récupéré";
        if (r.statut === "achete" && Number.isFinite(r.montant_ttc)) l.cout += r.montant_ttc;
        if (r.plafond) l.refusees = (l.refusees || 0) + 1;
        l.resultats[no] = r;
        continue;
      }
      // Estimation Shopify par la table mesurée (aucune lecture, aucun crédit). Sans estimation : Freightcom seulement.
      // B2B : même chemin que le B2C depuis le 26 oct. 2026, 18 h 46 (Alexandre : « pareil comme en B2C », avec la règle des
      // boîtes 26d) ; avant, un B2B sans estimation Shopify restait à étiqueter dans Shopify.
      const estSh = estimationShopify(p, rUn);
      if (!p.a_soumissionner) { l.resultats[no] = rien(textes((p.raisons || []).filter((r) => !RAISONS_PERMISES.has(r.code))) || "à traiter à la main"); continue; }
      const bloquantesPlan = (p.raisons || []).filter((r) => !RAISONS_PERMISES.has(r.code));
      if (bloquantesPlan.length) { l.resultats[no] = rien(textes(bloquantesPlan)); continue; }
      if (plafondJour) { l.resultats[no] = erreur("plafond d'achats du jour atteint : prochain lot demain"); continue; }
      const a = c.shippingAddress || {};

      // Adresse (seulement s'il y a un signal)
      const adr = await verifierAdresseCommande(a, l.lot_id);
      if (adr.verif) l.adresses[no] = adr.verif;
      if (!adr.ok) { l.resultats[no] = rien(adr.correction ? `adresse : correction proposée (${adr.correction})` : "adresse à confirmer avec le client"); continue; }

      // Tarifs Freightcom
      const dem = M.demandeFreightcom(p, rUn, dateExp);
      const r1 = await passerelle("POST", "/rate", { corps: Object.assign({}, dem, { services: SERVICES }) });
      const rid = r1.json && (r1.json.request_id || r1.json.id);
      if (!rid || !/^[A-Za-z0-9_-]{1,80}$/.test(String(rid))) { l.resultats[no] = erreur(`demande de tarifs refusée (passerelle ${r1.status})`); continue; }
      let rep = null;
      for (let i = 0; i < 24 && !rep; i++) {
        await pause(PAUSE);
        const r2 = await passerelle("GET", `/rate/${rid}`);
        if (r2.json && r2.json.status && r2.json.status.done) rep = r2.json;
      }
      if (!rep) { l.resultats[no] = erreur("Freightcom n'a pas donné ses tarifs à temps"); continue; }
      const releve = maintenant();
      const tarifs = M.extraireFreightcom(rep, p).tarifs.map((t) => Object.assign({ no: p.no, cle: p.cle }, t, { releve_le: releve }));
      // Prix Shopify contre-vérifiés (deux lectures concordantes du calculateur, mêmes boîtes, même poids, même origine) :
      // ils entrent dans la même décision du moteur que Freightcom (le moins cher avant taxes parmi UPS, GLS et Postes Canada).
      const sh = magasinage.tarifsVerifies(no, p.cle);
      const dec = M.decision(planUn, sh.ok ? tarifs.concat(sh.tarifs) : tarifs, rUn).commandes.find((x) => String(x.no) === no);
      const decFc = sh.ok ? M.decision(planUn, tarifs, rUn).commandes.find((x) => String(x.no) === no) : dec;
      const fc = decFc && (decFc.gagnant || decFc.meilleur_indicatif);
      const raisons = (dec && dec.raisons) || [];
      const bloquantes = raisons.filter((r) => !RAISONS_PERMISES.has(r.code));
      const retenu = dec && (dec.gagnant || dec.meilleur_indicatif);
      const estime = !sh.ok && estSh.ok;
      const comparaison = { shopify: sh.ok ? "contre-vérifié" : (estSh.ok ? "estimé" : sh.raison), freightcom_ht: fc ? fc.montant : null,
        shopify_estime_ht: estSh.ok ? estSh.montant : null,
        estimation: estSh.ok ? { table: estSh.table, approx: estSh.approx, borne: estSh.borne, marge: MARGE_ESTIMATION_CENTS(estSh.cents) / 100 } : { raison: estSh.raison } };
      const lien = `https://admin.shopify.com/store/${SHOP}/orders/${String(c.id).split("/").pop()}`;
      // Canada hors Québec (1.11.0) : Chit Chats s'il est moins cher que Freightcom et que l'estimation Shopify (avant taxes).
      if (horsQuebec(c, p)) {
        const alt = [!bloquantes.length && retenu && Number(retenu.montant) > 0 ? Number(retenu.montant) : null, estSh.ok ? Number(estSh.montant) : null]
          .filter((v) => Number.isFinite(v) && v > 0);
        const rcc = await chitchatsCanada(c, p, no, alt.length ? Math.min(...alt) : null);
        comparaison.chitchats_ht = Number.isFinite(rcc.montant_ht) ? rcc.montant_ht : null;
        if (rcc.statut === "achete" || rcc.statut === "deja_achete" || rcc.plafond || rcc.statut === "erreur") {
          const pdf = rcc.pdf; delete rcc.pdf;
          // Lot du live (1.13.0) : une étiquette déjà achetée (passerelle redémarrée, commande relue) n'est jamais réimprimée.
          if (pdf && l.live && rcc.statut === "deja_achete") rcc.raison = (rcc.raison ? rcc.raison + " ; " : "") + "déjà achetée : pas réimprimée";
          else if (pdf) { l.pdfs.push(pdf); rcc.pages = await pagesPdf(pdf); }
          else if (rcc.statut === "achete" || rcc.statut === "deja_achete") rcc.raison = (rcc.raison ? rcc.raison + " ; " : "") + "étiquette achetée mais PDF non récupéré";
          if (rcc.statut === "achete" && Number.isFinite(rcc.montant_ttc)) l.cout += rcc.montant_ttc;
          if (rcc.plafond) { l.refusees = (l.refusees || 0) + 1; rcc.lien = lien; }
          l.resultats[no] = Object.assign(rcc, { comparaison });
          continue;
        }
        comparaison.chitchats = rcc.statut === "plus_cher" ? "plus cher" : String(rcc.raison || rcc.statut || "").slice(0, 160);
      }
      // Shopify sur estimation : il bat le meilleur Freightcom admissible d'au moins la marge, ou Freightcom n'a rien d'admissible
      // (aucun tarif, ou aucun tarif rapide pour un client qui a payé un service rapide : l'estimation applique le même filtre).
      const fcRien = bloquantes.length > 0 || !retenu;
      const viaEstimation = estime && (fcRien || estSh.cents + MARGE_ESTIMATION_CENTS(estSh.cents) < Math.round(Number(retenu.montant) * 100));
      if (viaEstimation) {
        const pourquoi = !fcRien ? `Shopify devrait être moins cher (prix mesurés le ${TABLE_SH.mesure_le}) : acheter l'étiquette dans Shopify`
          : `Freightcom n'a aucun tarif admissible (${textes(bloquantes) || "aucun tarif"} ; vérifier l'adresse) ; Shopify, prix estimé : acheter l'étiquette dans Shopify si l'adresse est bonne`;
        l.resultats[no] = rien(pourquoi, { statut: "shopify_moins_cher",
          transporteur: estSh.transporteur, service: estSh.service, montant_ht: estSh.montant, lien, comparaison: Object.assign(comparaison, { estime: true, freightcom_rien: fcRien }) });
        continue;
      }
      if (bloquantes.length || !retenu) { l.resultats[no] = rien(textes(bloquantes) || "aucun tarif admissible (UPS, GLS, Postes Canada)", { comparaison }); continue; }
      if (retenu.plateforme === "shopify") {
        l.resultats[no] = rien("Shopify est moins cher : acheter l'étiquette dans Shopify", { statut: "shopify_moins_cher", transporteur: retenu.transporteur,
          service: retenu.service, montant_ht: retenu.montant, lien, comparaison });
        continue;
      }
      if (!retenu.service_id) { l.resultats[no] = rien("aucun tarif Freightcom admissible", { comparaison }); continue; }
      const choisi = tarifs.find((t) => t.service_id === retenu.service_id) || {};
      const ttc = Number(choisi.total_taxes_incluses);
      const base = { transporteur: retenu.transporteur, service: retenu.service, montant_ttc: Number.isFinite(ttc) ? ttc : null, montant_ht: retenu.montant, comparaison,
        boite: p.boite ? p.boite.nom : null, poids_lb: p.poids_lb, boite_choisie: !!p.boite_choisie };
      if (!(ttc > 0) || ttc > GARDE_TECHNIQUE) { l.resultats[no] = rien(`prix anormal (${Number.isFinite(ttc) ? ttc.toFixed(2) : "?"} $ taxes incluses ; garde-fou technique de ${GARDE_TECHNIQUE} $) : à vérifier`, base); continue; }
      if (!(Number(retenu.montant) < PLAFOND_HT)) {
        l.refusees = (l.refusees || 0) + 1;
        l.resultats[no] = rien(texteRefus(retenu.transporteur, retenu.service, Number(retenu.montant), ttc), Object.assign({}, base, { plafond: true, plafond_ht: PLAFOND_HT, lien }));
        continue;
      }

      // Achat (une étiquette par commande ; la passerelle refuse un 2e achat, un service qu'elle n'a pas vu et un prix anormal)
      if (!TEL_ORIGINE) { l.resultats[no] = erreur("téléphone de l'usine manquant (ORIGINE_TELEPHONE) : achat refusé", base); continue; }
      const det = JSON.parse(JSON.stringify(dem.details));
      det.origin.contact_name = "Unique Plastique";
      det.origin.phone_number = { number: TEL_ORIGINE, extension: "" };
      det.origin.email_addresses = [];
      // Destinataire (Alexandre, 28 oct. 2026) : le commerce d'abord. Avec une entreprise dans l'adresse Shopify (B2B : « Pharmaplus 123 »),
      // name = l'entreprise et contact_name = la personne ; Postes Canada et GLS impriment les deux (« Attn: Jane Doe » puis « Pharmaplus 123 »).
      const net = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 60);
      const personne = net(a.name || [a.firstName, a.lastName].filter(Boolean).join(" "));
      const entreprise = net(a.company).length > 1 ? net(a.company) : "";
      det.destination.name = entreprise || personne; det.destination.contact_name = personne || entreprise;
      det.destination.phone_number = { number: String(a.phone || "").replace(/\D/g, "").slice(-10) || TEL_ORIGINE, extension: "" };
      det.destination.email_addresses = [];
      det.destination.signature_requirement = "not-required";
      if (a.address2) det.destination.address.address_line_2 = String(a.address2).replace(/\s+/g, " ").trim().slice(0, 60);
      const cle = "UP-" + String(c.id).split("/").pop();
      const r3 = await passerelle("POST", "/shipment", { corps: { unique_id: cle, payment_method_id: moyen.id, service_id: retenu.service_id, details: det }, entetes: { "x-cle-idempotence": cle } });
      let sid = null, deja = false;
      if (r3.status === 429) { plafondJour = true; l.resultats[no] = erreur("plafond d'achats du jour atteint : prochain lot demain", base); continue; }
      if (r3.status === 409) {
        const prec = r3.json && r3.json.precedent;
        if (!prec || !prec.id) { l.resultats[no] = erreur("déjà achetée selon la passerelle, introuvable ici : vérifier dans Freightcom", base); continue; }
        sid = String(prec.id); deja = true;
      } else {
        sid = r3.json && (r3.json.id || (r3.json.shipment && r3.json.shipment.id));
        if (!(r3.status >= 200 && r3.status < 300) || !sid) { l.resultats[no] = erreur("achat refusé : " + messageAchat(r3, a), base); continue; }
        sid = String(sid); deja = !!(r3.json && r3.json.previously_created);
      }
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(sid)) { l.resultats[no] = erreur("identifiant d'envoi inattendu : vérifier dans Freightcom", base); continue; }

      // Étiquette
      let env = null;
      for (let i = 0; i < 12 && !env; i++) {
        const r4 = await passerelle("GET", `/shipment/${sid}`);
        const s = r4.json && (r4.json.shipment || r4.json);
        if (s && Array.isArray(s.labels) && s.labels.length) env = s; else await pause(PAUSE);
      }
      const rate = (env && env.rate) || {};
      const res = Object.assign({}, base, {
        statut: deja ? "deja_achete" : "achete", raison: deja ? "achat déjà fait pour cette commande : aucune deuxième facture" : null, shipment_id: sid,
        transporteur: rate.carrier_name || base.transporteur, service: rate.service_name || base.service,
        montant_ttc: rate.total && /^\d+$/.test(String(rate.total.value)) ? Number(rate.total.value) / 100 : base.montant_ttc,
        suivi: (env && env.primary_tracking_number) || null, tracking_url: (env && env.tracking_url) || null,
        achete_a: maintenant(), essai: ENV === "test", pages: 0 });
      if (!deja && Number.isFinite(res.montant_ttc)) l.cout += res.montant_ttc;
      const r5 = env ? await passerelle("GET", `/shipment/${sid}/etiquette`, { brut: true }) : null;
      // pages = nombre de pages de CETTE étiquette (une par colis : un B2B en 2 cartons en a 2). Le Poste s'en sert pour retrouver
      // l'étiquette d'une commande dans le PDF du lot (réimpression d'une seule étiquette, onglet « Historique des étiquettes »).
      if (r5 && r5.status === 200 && r5.buf.subarray(0, 5).toString("latin1") === "%PDF-") {
        // Lot du live (1.13.0) : une étiquette déjà achetée n'est jamais réimprimée (elle l'a été au premier achat).
        if (l.live && deja) res.raison = (res.raison ? res.raison + " ; " : "") + "déjà achetée : pas réimprimée";
        else { l.pdfs.push(r5.buf); res.pages = await pagesPdf(r5.buf); }
      }
      else res.raison = (res.raison ? res.raison + " ; " : "") + "étiquette achetée mais PDF non récupéré";
      l.resultats[no] = res;
    }

    // Un seul PDF, dans l'ordre du lot
    if (l.pdfs.length) {
      l.etape = "assemblage du PDF";
      if (!PDFDocument) throw new Error("bibliothèque pdf-lib absente : PDF non assemblé");
      const doc = await PDFDocument.create();
      const tailles = new Set();
      for (const b of l.pdfs) {
        const src = await PDFDocument.load(b);
        for (const pg of await doc.copyPages(src, src.getPageIndices())) { doc.addPage(pg); const s = pg.getSize(); tailles.add(`${Math.round(s.width)}×${Math.round(s.height)}`); }
      }
      l.pdf = Buffer.from(await doc.save());
      l.pages = doc.getPageCount();
      l.sha = crypto.createHash("sha256").update(l.pdf).digest("hex");
      const b64 = l.pdf.toString("base64");
      for (let i = 0; i < b64.length; i += 256 * 1024) l.parties.push(b64.slice(i, i + 256 * 1024));
      const autres = [...tailles].filter((t) => t !== "288×432");
      if (autres.length) l.note = "pages qui ne font pas 4×6 (288×432 points) : " + autres.join(", ");
    }
    if (l.refusees) l.note = (l.note ? l.note + " ; " : "") + `${l.refusees} étiquette${l.refusees > 1 ? "s" : ""} REFUSÉE${l.refusees > 1 ? "S" : ""} : ${PLAFOND_HT} $ et plus avant taxes (rien acheté, voir chaque commande)`;
    l.statut = "termine";
  } catch (e) {
    l.statut = Object.keys(l.resultats).length ? "termine" : "erreur";
    l.erreur = String((e && e.message) || e).slice(0, 300);
  } finally {
    l.fin_a = maintenant(); l.etape = null; l.pdfs = [];
    const n = (s) => Object.values(l.resultats).filter((r) => r.statut === s).length;
    journal(`lot ${l.lot_id} ${l.statut} : ${n("achete")} achetée(s), ${n("deja_achete")} déjà, ${n("saute")} sautée(s), ${n("erreur")} erreur(s)${l.erreur ? " ; arrêt : " + l.erreur.slice(0, 80) : ""}`);
  }
}

// ---------- Outils ----------
const OUTILS = [
  { name: "lancer_lot", description: "Démarre l'achat des étiquettes 4×6 d'un lot du Poste d'expédition d'Unique Plastique (Freightcom : en production, de VRAIES étiquettes payées par le moyen de paiement de la passerelle ; en test, le bac à sable). La passerelle relit les commandes dans Shopify, vérifie les adresses signalées, redemande les tarifs Freightcom en direct, les compare aux prix Shopify contre-vérifiés (deux lectures concordantes du calculateur) ou, à défaut, à l'estimation de la table Shopify mesurée (même boîte, même poids, même région ; Shopify retenu seulement s'il bat Freightcom d'au moins la marge) et prend le moins cher avant taxes parmi UPS, GLS et Postes Canada. Plafond de 25 $ avant taxes par étiquette (depuis le 28 nov. 2026) : à 25 $ et plus, rien n'est acheté et le résultat de la commande dit « étiquette REFUSÉE » avec le prix trouvé (B2C, B2B et Chit Chats). Commande hors Canada (depuis 1.7.0) : étiquette Chit Chats (le moins cher avec suivi, plus rapide si le client l'a payé ; douane ACEUM remplie), ajoutée au lot Chit Chats du jour. Freightcom moins cher : achète au plus une étiquette par commande et assemble un seul PDF. Shopify moins cher : n'achète rien et le dit (statut shopify_moins_cher). Répond tout de suite ; suivre avec etat_lot. Même lot_id = même lot (rien n'est racheté).",
    annotations: { title: "Acheter les étiquettes d'un lot", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { type: "object", additionalProperties: false, required: ["lot_id", "commandes", "regle"], properties: {
      lot_id: { type: "string", pattern: "^L\\d{8}-\\d{6}-[a-z0-9]{4}$", description: "identifiant du lot écrit par le Poste" },
      commandes: { type: "array", minItems: 1, maxItems: MAX_LOT, items: { type: "string", pattern: "^\\d{3,7}$" }, description: "numéros de commande Shopify, sans #, dans l'ordre d'impression" },
      regle: { type: "object", description: "règle des boîtes du Poste (Drive), validée par le moteur" },
      ajustements: { type: "object", description: "réponses des employés par numéro de commande : {tailles: {titre: P|M|G}, compositions: {titre: {P, M, G}}, carton: nom d'une boîte de la règle (ex. « 16x12x8 ») choisie par l'équipe à la place de la boîte suggérée}, comme dans le Poste" },
      nom_fichier: { type: "string", minLength: 5, maxLength: 120, description: "nom du PDF du lot pour le PC de l'usine, ex. « 27oct.11h59-MIMI-CLAUDE-étiquettesd'expédition.pdf » (date et heure - qui emballe - CLAUDE - ce que c'est)" } } } },
  { name: "tarifs_shopify", description: "Statut des prix Shopify lus dans le calculateur (contre-vérifiés ou non) pour des commandes du Poste, avec le moins cher permis. Lecture seulement, sans adresse.",
    annotations: { title: "Prix Shopify contre-vérifiés", readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["commandes"], properties: {
      commandes: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", additionalProperties: false, required: ["no", "cle"], properties: { no: { type: "string", pattern: "^\\d{3,7}$" }, cle: { type: "string", pattern: "^[a-f0-9]{16}$" } } }, description: "numéro de commande et clé du plan (boîtes, poids, destination) calculée par le Poste" } } } },
  { name: "etat_lot", description: "Avancement d'un lot : statut (en_cours, termine, erreur), résultat par commande (sans nom ni adresse), vérifications d'adresse, PDF prêt ou non.",
    annotations: { title: "État d'un lot", readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["lot_id"], properties: { lot_id: { type: "string", pattern: "^L\\d{8}-\\d{6}-[a-z0-9]{4}$" } } } },
  { name: "pdf_lot", description: "Une partie (base64) du PDF 4×6 fusionné d'un lot terminé. Parties numérotées à partir de 0 ; le nombre de parties est dans etat_lot.",
    annotations: { title: "PDF des étiquettes", readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["lot_id", "partie"], properties: { lot_id: { type: "string", pattern: "^L\\d{8}-\\d{6}-[a-z0-9]{4}$" }, partie: { type: "integer", minimum: 0, maximum: 200 } } } },
  { name: "imprimer_document", description: "Dépose un document dans la file de l'imprimante de l'usine ; le PC de l'usine le prend et l'imprime sans clic. Type « bons_b2b » : bons d'expédition B2B ou B2C, document HTML lettre simple (sans script, image, svg ni lien externe), imprimé en couleur sur l'imprimante à bons de l'usine (Brother MFC-L3720CDW). Type « etiquettes » : PDF 4×6 d'un ancien lot (base64), réimprimé sur l'imprimante d'étiquettes (POLONO PL50E). Envoyé en parties (≤ 300 Ko chacune) ; le document est prêt quand toutes les parties sont reçues. N'achète rien et ne lit rien dans Shopify.",
    annotations: { title: "Imprimer à l'usine", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["doc_id", "type", "partie", "parties"], properties: {
      doc_id: { type: "string", pattern: "^D\\d{8}-\\d{6}-[a-z0-9]{4}$", description: "identifiant du document écrit par le Poste" },
      type: { type: "string", enum: ["bons_b2b", "etiquettes"], description: "bons_b2b : bons d'expédition (B2B ou B2C) en HTML pour la Brother MFC-L3720CDW (couleur) ; etiquettes : PDF 4×6 pour l'imprimante d'étiquettes PL50E" },
      lot: { type: "string", pattern: "^L\\d{8}-\\d{6}-[a-z0-9]{4}$", description: "etiquettes : le lot d'origine (pour le journal)" },
      partie: { type: "integer", minimum: 0, maximum: 19 }, parties: { type: "integer", minimum: 1, maximum: 20 },
      html: { type: "string", minLength: 1, maxLength: 307200, description: "bons_b2b : cette partie du document HTML (bons d'expédition)" },
      base64: { type: "string", minLength: 1, maxLength: 307200, description: "etiquettes : cette partie du PDF en base64" } } } },
  // 1.5.2 (23 nov. 2026) : l'Espace demande si ses impressions sont sorties à l'usine, pour avertir la personne (notification).
  { name: "etat_impression", description: "Pour des documents (bons, réimpressions) et des lots d'étiquettes : déjà imprimés au PC de l'usine ou pas encore. Lecture seulement, sans contenu.",
    annotations: { title: "Impressions sorties à l'usine", readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, properties: {
      documents: { type: "array", maxItems: 50, items: { type: "string", pattern: "^D\\d{8}-\\d{6}-[a-z0-9]{4}$" } },
      lots: { type: "array", maxItems: 50, items: { type: "string", pattern: "^L\\d{8}-\\d{6}-[a-z0-9]{4}$" } } } } },
  // 1.8.0 (24 nov. 2026) : le bouton « Ramassage Canpar » du Poste lit le bac Chit Chats (l'API Chit Chats n'a pas de ramassage).
  // 1.9.0 (25 nov. 2026, Alexandre : « le call pour gls ne fonctionne pas ») : le bouton « Ramassage GLS / UPS » du Poste réserve
  // vraiment le camion chez Freightcom, sur un envoi du même transporteur acheté par la passerelle. Mêmes verrous que la route
  // POST /shipment/<id>/schedule (RAMASSAGES_ACTIVES=oui sur Render, un ramassage par transporteur et par jour, 7 h-19 h).
  { name: "reserver_ramassage", description: "Réserve un ramassage UPS ou GLS chez Freightcom pour l'usine (porte de côté), sur un envoi Freightcom du même transporteur. Vrai camion : seulement sur demande du Poste ou d'Alexandre. Refusé si RAMASSAGES_ACTIVES n'est pas « oui » sur Render.",
    annotations: { title: "Réserver un ramassage", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { type: "object", additionalProperties: false, required: ["transporteur", "date", "de", "a", "shipment_id"], properties: {
      transporteur: { type: "string", enum: ["ups", "gls"] }, date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      de: { type: "string", pattern: "^\\d{2}:\\d{2}$" }, a: { type: "string", pattern: "^\\d{2}:\\d{2}$" },
      shipment_id: { type: "string", pattern: "^[A-Za-z0-9_-]{6,80}$" }, colis: { type: "integer", minimum: 1, maximum: 999 }, employe: { type: "string", maxLength: 40 } } } },
  { name: "etat_ramassage", description: "Lit chez Freightcom l'envoi sur lequel un ramassage a été réservé : état et numéro de confirmation du ramassage. Lecture seulement.",
    annotations: { title: "État d'un ramassage", readOnlyHint: true, openWorldHint: true },
    inputSchema: { type: "object", additionalProperties: false, required: ["shipment_id"], properties: { shipment_id: { type: "string", pattern: "^[A-Za-z0-9_-]{6,80}$" } } } },
  { name: "bac_chitchats", description: "Colis Chit Chats payés que Chit Chats n'a pas encore reçus (le bac de l'usine) : nombre, poids total, grande boîte suggérée pour le ramassage Canpar. Lecture seulement : ne réserve rien et n'achète rien.",
    annotations: { title: "Bac Chit Chats", readOnlyHint: true, openWorldHint: true },
    inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  // 1.13.0 (18 déc. 2026) : étiquettes automatiques du live TikTok (live.js). Lecture, essai sans achat, interrupteur.
  { name: "live_etat", description: "Étiquettes automatiques du live TikTok du 18 déc. 2026 (17 h à 21 h 30, heure de Toronto) : état (en marche, arrêté, terminé), commandes du live vues, étiquettes achetées, laissées au lot, lots et impression à l'usine ; adresse de la page d'interrupteur d'Alexandre. Lecture seulement, sans nom ni adresse.",
    annotations: { title: "Live : état des étiquettes", readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, properties: {} } },
  { name: "live_essai", description: "Essai SANS ACHAT des étiquettes du live sur de vraies commandes (1 à 5) : boîte retenue (9x6x2 si les pinces y entrent, sinon la boîte de la règle), poids, tarifs Freightcom en direct et le moins cher avant taxes. N'achète rien, n'écrit rien.",
    annotations: { title: "Live : essai sans achat", readOnlyHint: true, openWorldHint: true },
    inputSchema: { type: "object", additionalProperties: false, required: ["commandes"], properties: { commandes: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", pattern: "^\\d{3,7}$" } } } } },
  { name: "live_interrupteur", description: "Arrête ou reprend les étiquettes automatiques du live (seulement sur demande d'Alexandre). Arrêter : plus aucun achat automatique ; reprendre : les achats reprennent, seulement de 17 h à 21 h 30 le 18 déc. 2026.",
    annotations: { title: "Live : arrêter ou reprendre", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: { action: { type: "string", enum: ["arreter", "reprendre"] } } } },
  { name: "etat", description: "Réglages de la passerelle et du connecteur : environnement Freightcom, achats ouverts, garde-fou technique, app Shopify branchée, magasinage Shopify (dernière lecture, signaux), lot en cours.",
    annotations: { title: "État de la passerelle", readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, properties: {} } },
];

// ---------- Ramassages UPS / GLS (1.9.0) ----------
const RAM_ENDROIT = { pickup_location: "side-door", note: "Porte de côté, colis en dessous de l'escalier / Side door, parcels under the stairs" };
const RAM_CONTACT = { nom: "Alexandre Tanguay", tel: "5815805182" };
const transporteurDe = (s) => { const n = String((s && s.rate && s.rate.carrier_name) || (s && s.carrier_name) || "").toLowerCase(); return /\bgls\b|dicom/.test(n) ? "gls" : /\bups\b/.test(n) ? "ups" : n || null; };
async function lireEnvoi(sid) {
  if (!/^[A-Za-z0-9_-]{6,80}$/.test(sid)) throw new Error("numéro d'envoi Freightcom invalide");
  const r = await passerelle("GET", `/shipment/${sid}`);
  if (r.status === 404) throw new Error("envoi Freightcom introuvable");
  if (r.status !== 200 || !r.json) throw new Error(`lecture de l'envoi refusée (${r.status})`);
  return r.json.shipment || r.json;
}
async function lireRamassage(sid) {
  const s = await lireEnvoi(sid);
  const conf = String(s.pickup_confirmation_number || "").trim();
  return { shipment_id: sid, transporteur: transporteurDe(s), etat: String(s.state || ""), confirmation: conf || null, confirme: !!conf };
}
async function reserverRamassage(args) {
  const t = String(args.transporteur || ""), date = String(args.date || ""), de = String(args.de || ""), a = String(args.a || ""), sid = String(args.shipment_id || "");
  if (!/^(ups|gls)$/.test(t) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(de) || !/^\d{2}:\d{2}$/.test(a)) throw new Error("transporteur, date ou heures invalides");
  const s = await lireEnvoi(sid);
  if (transporteurDe(s) !== t) throw new Error(`l'envoi ${sid} n'est pas un envoi ${t.toUpperCase()} (${transporteurDe(s) || "transporteur inconnu"})`);
  if (/cancel|void/i.test(String(s.state || ""))) throw new Error("envoi annulé chez Freightcom : choisir un autre envoi");
  const [y, m, d] = date.split("-").map(Number), [h1, m1] = de.split(":").map(Number), [h2, m2] = a.split(":").map(Number);
  const qui = String(args.employe || "").replace(/[^\p{L}\p{N} '.-]/gu, "").slice(0, 40);
  const corps = { pickup_details: { pre_scheduled_pickup: false, date: { year: y, month: m, day: d }, ready_at: { hour: h1, minute: m1 }, ready_until: { hour: h2, minute: m2 },
    pickup_location: RAM_ENDROIT.pickup_location, contact_name: "Unique Plastique — " + (qui || RAM_CONTACT.nom), contact_phone_number: { number: RAM_CONTACT.tel, extension: "" } } };
  const cle = `RAM-${date}-${t}`;
  const r = await passerelle("POST", `/shipment/${sid}/schedule`, { corps, entetes: { "x-cle-ramassage": cle } });
  const msg = (r.json && (r.json.error || r.json.message)) || String(r.texte || "").slice(0, 200);
  journal(`ramassage ${t.toUpperCase()} ${date} ${de}-${a} sur ${sid} -> ${r.status}`);
  if (r.status === 409) return { statut: "deja_reserve", cle, raison: "un ramassage " + t.toUpperCase() + " est déjà réservé pour ce jour-là" };
  if (r.status < 200 || r.status >= 300) return { statut: "refuse", cle, code: r.status, raison: String(msg || "refus de Freightcom").slice(0, 240) };
  let etat = null; try { etat = await lireRamassage(sid); } catch { /* lu plus tard par etat_ramassage */ }
  return { statut: etat && etat.confirme ? "confirme" : "demande", cle, shipment_id: sid, confirmation: etat && etat.confirmation, etat: etat && etat.etat, note: RAM_ENDROIT.note, colis: args.colis || null };
}

async function appelerOutil(nom, args) {
  args = args && typeof args === "object" ? args : {};
  if (erreurMoteur) throw new Error(erreurMoteur);
  if (nom === "etat") {
    const h = await passerelle("GET", "/health");
    return Object.assign({}, h.json || {}, { connecteur: VERSION, app_shopify: appShopify(), boutique: SHOP || null, shopify: await diagnosticShopify(), pdf_lib: !!PDFDocument, telephone_usine: !!TEL_USINE, garde_technique_ttc: GARDE_TECHNIQUE, plafond_etiquette_ht: PLAFOND_HT, magasinage: magasinage.etat(),
      table_shopify: TABLE_SH ? { version: TABLE_SH.version, mesure_le: TABLE_SH.mesure_le, valide_jusqu_au: TABLE_SH.valide_jusqu_au, origine_cp: TABLE_SH.origine_cp, zones: Object.keys(TABLE_SH.zones).length, rta: Object.keys(TABLE_SH.rta).length, groupes: Object.keys(TABLE_SH.groupes || {}).length } : { erreur: ERREUR_TABLE || "absente" },
      lot_en_cours: [...lots.values()].some((l) => l.statut === "en_cours"), impression_usine: imprimanteUsine(), documents_a_imprimer: docsAImprimer().length });
  }
  if (nom === "live_etat") { const L = require("./live"); const j = L.jeton(); return Object.assign(L.etatComplet(), { interrupteur_url: j ? `https://freightcom-proxy.onrender.com/live/${j}` : null }); }
  if (nom === "live_essai") return require("./live").essai(args.commandes);
  if (nom === "live_interrupteur") return require("./live").interrupteur(args.action === "reprendre" ? "reprendre" : "arreter");
  if (nom === "tarifs_shopify") return { commandes: magasinage.etatCommandes(args.commandes) };
  if (nom === "bac_chitchats") return chitchats.bac();
  if (nom === "etat_ramassage") return lireRamassage(String(args.shipment_id || ""));
  if (nom === "reserver_ramassage") return reserverRamassage(args || {});
  if (nom === "imprimer_document") return recevoirDocument(args);
  if (nom === "etat_impression") return etatImpression(args.documents, args.lots);
  const id = String(args.lot_id || "");
  if (!RE_LOT.test(id)) throw new Error("lot_id invalide");
  if (nom === "etat_lot") { const l = lots.get(id); if (!l) throw new Error("lot inconnu de la passerelle (redémarrée ?) : relancer le lot depuis le Poste"); return vueLot(l); }
  if (nom === "pdf_lot") {
    const l = lots.get(id); if (!l || !l.pdf) throw new Error("PDF pas prêt ou lot inconnu");
    const i = Number(args.partie); if (!Number.isInteger(i) || i < 0 || i >= l.parties.length) throw new Error("partie hors limites");
    return { lot_id: id, partie: i, parties: l.parties.length, sha256: l.sha, base64: l.parties[i] };
  }
  if (nom === "lancer_lot") {
    nettoyer();
    if (lots.has(id)) return vueLot(lots.get(id)); // même lot : on ne relance rien
    if (ENV !== "test" && ENV !== "production") throw new Error("environnement Freightcom inconnu : aucun achat");
    if (!ACHATS_ACTIVES) throw new Error("achats fermés sur la passerelle (ACHATS_ACTIVES)");
    if ([...lots.values()].some((l) => l.statut === "en_cours")) throw new Error("un autre lot est déjà en cours : attendre sa fin");
    const nos = Array.isArray(args.commandes) ? [...new Set(args.commandes.map((x) => String(x).replace("#", "").trim()))] : [];
    if (!nos.length || nos.length > MAX_LOT || !nos.every((x) => /^\d{3,7}$/.test(x))) throw new Error(`commandes : 1 à ${MAX_LOT} numéros de commande`);
    const regle = args.regle;
    if (!regle || typeof regle !== "object" || Array.isArray(regle)) throw new Error("règle des boîtes absente");
    try { M.validerRegle(regle); } catch (e) { throw new Error("règle des boîtes refusée : " + String(e.message || e).slice(0, 160)); }
    const ajustements = validerAjustements(args.ajustements, nos);
    if (!appShopify()) throw new Error("app Shopify pas encore branchée sur la passerelle (variables SHOPIFY_* sur Render)");
    const l = { lot_id: id, commandes: nos, ajustements, nom_fichier: nomFichier(args.nom_fichier), statut: "en_cours", debut_a: maintenant(), cree: Date.now(), resultats: {}, adresses: {}, pdfs: [], pdf: null, parties: [], pages: 0, cout: 0 };
    lots.set(id, l);
    journal(`lot ${id} lancé : ${nos.length} commande(s)`);
    traiterLot(l, JSON.parse(JSON.stringify(regle)));
    return vueLot(l);
  }
  throw new Error("outil inconnu : " + nom);
}

// ---------- MCP (HTTP « streamable », sans état, réponses JSON) ----------
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
async function repondre(msg) {
  const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
  const ko = (id, code, message) => ({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } });
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return ko(msg && msg.id, -32600, "requête JSON-RPC invalide");
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null; // notification (ex. notifications/initialized) : rien à répondre
  if (method === "initialize") {
    const v = params && VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[1];
    return ok(id, { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "freightcom-unique-plastique", title: "Freightcom UP", version: VERSION },
      instructions: `Outils du Poste d'expédition d'Unique Plastique (Freightcom, environnement ${ENV}${ENV === "production" ? " : VRAIES étiquettes payées" : ""}). N'appeler lancer_lot que sur demande explicite d'Alexandre ou depuis le bouton du Poste.` });
  }
  if (method === "ping") return ok(id, {});
  if (method === "tools/list") return ok(id, { tools: OUTILS });
  if (method === "tools/call") {
    const nom = params && params.name;
    if (!OUTILS.some((o) => o.name === nom)) return ko(id, -32602, "outil inconnu : " + String(nom).slice(0, 40));
    try {
      const r = await appelerOutil(nom, params.arguments);
      journal(`outil ${nom} OK`);
      // pdf_lot : le texte seul (gros base64, pas en double) ; les autres : texte + structuredContent
      return ok(id, nom === "pdf_lot" ? { content: [{ type: "text", text: JSON.stringify(r) }], isError: false }
        : { content: [{ type: "text", text: JSON.stringify(r) }], structuredContent: r, isError: false });
    } catch (e) {
      const m = String((e && e.message) || e).slice(0, 300);
      journal(`outil ${nom} refusé : ${m.slice(0, 80)}`);
      return ok(id, { content: [{ type: "text", text: m }], structuredContent: { erreur: m }, isError: true });
    }
  }
  return ko(id, -32601, "méthode non prise en charge : " + String(method).slice(0, 40));
}

async function traiter(req, res, chemin) {
  const fin = (code, obj, entetes = {}) => { res.writeHead(code, Object.assign({ "content-type": "application/json", "cache-control": "no-store" }, entetes)); res.end(obj === undefined ? "" : JSON.stringify(obj)); };
  const jeton = jetonConnecteur();
  if (!jeton || !egal(chemin.slice("/mcp/".length), jeton)) return fin(404, { error: "introuvable" });
  if (req.method !== "POST") return fin(405, { error: "POST seulement" }, { allow: "POST" });
  const morceaux = []; let taille = 0;
  for await (const c of req) { taille += c.length; if (taille > 1024 * 1024) return fin(413, { error: "requête trop grosse" }); morceaux.push(c); }
  let msg; try { msg = JSON.parse(Buffer.concat(morceaux).toString("utf8")); } catch { return fin(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON illisible" } }); }
  if (Array.isArray(msg)) {
    if (!msg.length || msg.length > 10) return fin(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "lot JSON-RPC vide ou trop long" } });
    const rep = (await Promise.all(msg.map(repondre))).filter(Boolean);
    return rep.length ? fin(200, rep) : fin(202);
  }
  const rep = await repondre(msg);
  return rep ? fin(200, rep) : fin(202);
}

function etatPublic() {
  // table Shopify en place (rien de secret) : la vérification aux deux semaines s'en sert pour confirmer quelle table tourne
  const table_shopify = TABLE_SH ? { version: TABLE_SH.version, valide_jusqu_au: TABLE_SH.valide_jusqu_au, origine_cp: TABLE_SH.origine_cp } : { erreur: ERREUR_TABLE ? "illisible" : "absente" };
  return { actif: !!jetonConnecteur() && !erreurMoteur, app_shopify: appShopify(), version: VERSION, table_shopify, paiement: MOYEN_PAIEMENT_OK ? MOYEN_PAIEMENT : "invalide", impression_usine: imprimanteUsine() };
}
// ---------- Impression à l'usine (26 oct. 2026, demande d'Alexandre : « zéro clic ») ----------
// Le programme d'impression du PC de l'usine vient chercher lui-même le PDF des lots finis, peu importe l'appareil
// qui a cliqué « Acheter et imprimer » :
//   GET  /impression/<jeton>/file              -> lots finis depuis moins de 2 h, pas encore imprimés [{lot_id, pages, octets, sha256, fin_a}]
//   GET  /impression/<jeton>/<lot>.pdf         -> le PDF 4×6 du lot
//   POST /impression/<jeton>/<lot>/imprime     -> le PC confirme l'impression (le lot n'est plus proposé)
//   GET  /impression/<jeton>/<doc>.html        -> un document HTML déposé par l'outil imprimer_document (bons d'expédition B2B et B2C)
//   POST /impression/<jeton>/<doc>/imprime     -> le PC confirme l'impression du document
// La file « file » donne aussi les documents : [{doc_id, type, octets, sha256, cree_a}].
// Jeton = HMAC(PROXY_KEY, « impression-usine-v1 »), 48 caractères ; mauvais jeton ou chemin = 404. N'ouvre rien d'autre
// (ni achat, ni lecture d'envoi, ni connecteur). Les lots sont en mémoire : une passerelle redémarrée n'a plus rien à imprimer.
const IMPRESSION_FENETRE_MS = 2 * 3600e3, IMPRESSION_EN_LIGNE_MS = 90e3;
let impressionVu = 0;
// 24 nov. 2026 (étiquettes sorties en double le 23 nov. : le programme tournait dans deux sessions Windows du PC ; Alexandre :
// « ça doit fonctionner dans la session active seulement ») :
//  - le programme 5.3 n'appelle la file que depuis la session Windows à l'écran et le dit (en-tête x-up-session: active). Tant
//    qu'une session active a appelé depuis moins de 90 s, une copie qui ne le dit pas (5.2, session restée ouverte) reçoit une
//    file vide. Sans programme 5.3 en marche, rien ne change pour les anciennes copies ;
//  - un lot ou un document donné par la file est réservé 5 min à la copie qui l'a reçu (plus long qu'un bon sur une Brother
//    lente : 4 min 30 au plus) : deux copies ne l'impriment jamais en même temps. Pas confirmé après 5 min (échec) : redonné.
const IMPRESSION_PRISE_MS = 5 * 60e3, IMPRESSION_ACTIVE_MS = 90e3, RE_VERSION_PC = /^\d{1,2}(\.\d{1,2}){0,2}$/;
let sessionActiveVue = 0, versionPc = null;
function jetonImpression() {
  const e = (process.env.IMPRESSION_JETON || "").trim();
  if (e) return e.length >= 32 ? e : null;
  if (!PROXY_KEY) return null;
  return crypto.createHmac("sha256", PROXY_KEY).update("impression-usine-v1").digest("hex").slice(0, 48);
}
// Documents (en mémoire, 2 h au plus, 40 au plus) :
//  - bons_b2b : bons d'expédition B2B et B2C, HTML simple seulement (script et ressources externes refusés ici) ; le PC
//    l'ouvre dans Edge, en fait un PDF et l'imprime en couleur sur la Brother MFC-L3720CDW (programme du PC 5.2, 29 oct. 2026) ;
//  - etiquettes : le PDF 4×6 d'un ancien lot (réimpression demandée dans le Poste) ; seulement des pages 4×6, pour
//    l'imprimante d'étiquettes (POLONO PL50E depuis le 29 oct. 2026). Rien n'est racheté.
const RE_DOC = /^D\d{8}-\d{6}-[a-z0-9]{4}$/, DOC_TYPES = ["bons_b2b", "etiquettes"], DOC_MAX_OCTETS = 4 * 1024 * 1024, DOC_PARTIE_MAX = 300 * 1024, DOCS_MAX = 40;
const DOC_INTERDIT = /<script|<iframe|<object|<embed|<link|<img|<svg|<form|<base|<meta(?!\s+charset=)|javascript:|url\s*\(|@import|\son[a-z]+\s*=/i;
const docs = new Map();
function nettoyerDocs() { const t = Date.now(); for (const [id, d] of docs) if (t - d.cree > IMPRESSION_FENETRE_MS) docs.delete(id); }
function docsAImprimer() { nettoyerDocs(); return [...docs.values()].filter((d) => d.html && !d.imprime_usine); }
function vueDoc(d) { return { doc_id: d.doc_id, type: d.type, lot: d.lot || null, pret: !!d.html, recu: d.parties.filter((x) => x != null).length, parties: d.n, octets: d.html ? d.html.length : null, imprimante_usine: imprimanteUsine(), imprime_usine: d.imprime_usine }; }
async function recevoirDocument(args) {
  nettoyerDocs();
  const id = String(args.doc_id || ""), type = String(args.type || ""), i = Number(args.partie), n = Number(args.parties);
  const html = type === "etiquettes" ? args.base64 : args.html;
  if (!RE_DOC.test(id)) throw new Error("doc_id invalide");
  if (!DOC_TYPES.includes(type)) throw new Error("type de document inconnu");
  if (!Number.isInteger(n) || n < 1 || n > 20 || !Number.isInteger(i) || i < 0 || i >= n) throw new Error("parties invalides");
  if (typeof html !== "string" || !html.length || html.length > DOC_PARTIE_MAX) throw new Error(type === "etiquettes" ? "base64 : partie vide ou trop grosse" : "html : partie vide ou trop grosse");
  if (type === "etiquettes" && !/^[A-Za-z0-9+/=]+$/.test(html)) throw new Error("base64 illisible");
  const lot = args.lot == null ? null : String(args.lot);
  if (lot && !RE_LOT.test(lot)) throw new Error("lot invalide");
  let d = docs.get(id);
  if (d && d.html) return vueDoc(d);   // déjà complet : rien à refaire
  if (!d) {
    if (docs.size >= DOCS_MAX) throw new Error("trop de documents en attente : le PC de l'usine est-il allumé ?");
    d = { doc_id: id, type, lot, n, parties: new Array(n).fill(null), cree: Date.now(), cree_a: maintenant(), html: null, sha: null, imprime_usine: null };
    docs.set(id, d);
  }
  if (d.type !== type || d.n !== n) throw new Error("document incohérent (type ou nombre de parties)");
  d.parties[i] = html;
  if (d.parties.every((x) => x != null)) {
    const tout = d.parties.join("");
    let corps;
    if (type === "etiquettes") {
      corps = Buffer.from(tout, "base64");
      if (corps.length > DOC_MAX_OCTETS) { docs.delete(id); throw new Error("PDF trop gros"); }
      if (corps.subarray(0, 5).toString("latin1") !== "%PDF-") { docs.delete(id); throw new Error("ce n'est pas un PDF"); }
      if (!PDFDocument) { docs.delete(id); throw new Error("pdf-lib absent : PDF pas vérifiable"); }
      let pdf; try { pdf = await PDFDocument.load(corps, { updateMetadata: false }); } catch (e) { docs.delete(id); throw new Error("PDF illisible"); }
      const pages = pdf.getPages();
      if (!pages.length || pages.length > 200 || pages.some((p) => { const { width, height } = p.getSize(); return Math.abs(width - 288) > 3 || Math.abs(height - 432) > 3; })) { docs.delete(id); throw new Error("PDF refusé : seulement des pages 4×6 (288×432 points)"); }
      d.pages = pages.length;
    } else {
      corps = Buffer.from(tout, "utf8");
      if (corps.length > DOC_MAX_OCTETS / 2) { docs.delete(id); throw new Error("document trop gros"); }
      if (!/^<!doctype html>/i.test(tout) || DOC_INTERDIT.test(tout)) { docs.delete(id); throw new Error("document refusé : HTML simple seulement (ni script, ni image, ni lien externe)"); }
    }
    d.html = corps; d.sha = crypto.createHash("sha256").update(corps).digest("hex"); d.pret_a = maintenant(); d.parties = d.parties.map(() => "");
    journal(`document ${id} (${type}${lot ? ", lot " + lot : ""}) prêt pour l'imprimante de l'usine : ${corps.length} octets`);
  }
  return vueDoc(d);
}
// 1.12.0 : imprimer à l'usine, avec confirmation, l'étiquette Chit Chats déjà payée de commandes (10 au plus). Chaque PDF devient un
// document « etiquettes » de la file (pages 4×6 seulement, sinon refusé) ; le PC l'imprime et le confirme (etat_impression).
// Remplace le dépôt dans Téléchargements par Claude in Chrome, qui n'a jamais rien confirmé (étiquettes jamais sorties, 8-10 déc. 2026).
async function imprimerChitChats(nos) {
  const liste = [...new Set((nos || []).map(String))].filter((n) => /^\d{3,10}$/.test(n)).slice(0, 10);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const base = `D${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}-`;
  const pris = new Set(), res = [];
  for (const no of liste) {
    let r;
    try { r = await chitchats.etiquettePayee(no); } catch (e) { res.push({ no, statut: "erreur", raison: String((e && e.message) || e).slice(0, 200) }); continue; }
    const { pdf, ...vue } = r;
    if (!pdf) { res.push(vue); continue; }
    let suffixe = "c" + no.slice(-3); for (let k = 0; pris.has(suffixe) || docs.has(base + suffixe); k++) suffixe = "c" + String(k).padStart(3, "0").slice(-3);
    pris.add(suffixe);
    const doc_id = base + suffixe, b64 = pdf.toString("base64"), n = Math.ceil(b64.length / DOC_PARTIE_MAX);
    try {
      let v = null;
      for (let i = 0; i < n; i++) v = await recevoirDocument({ doc_id, type: "etiquettes", partie: i, parties: n, base64: b64.slice(i * DOC_PARTIE_MAX, (i + 1) * DOC_PARTIE_MAX) });
      res.push(Object.assign(vue, { statut: "depose", doc_id, pages: v && v.pages != null ? v.pages : (docs.get(doc_id) || {}).pages || null, octets: pdf.length }));
    } catch (e) { res.push(Object.assign(vue, { statut: "refuse", raison: String((e && e.message) || e).slice(0, 200) })); }
  }
  return { imprimante_usine: imprimanteUsine(), commandes: res };
}
function etatImpression(docsVoulus, lotsVoulus) {
  // null = inconnu de la passerelle (redémarrée, ou plus de 2 h pour un document) : on ne saura plus s'il est sorti.
  const liste = (x, re) => (Array.isArray(x) ? [...new Set(x.map(String))].filter((v) => re.test(v)).slice(0, 50) : []);
  nettoyer(); nettoyerDocs();
  const documents = {}, lotsVus = {};
  for (const d of liste(docsVoulus, RE_DOC)) { const x = docs.get(d); documents[d] = x ? { type: x.type, pret: !!x.html, imprime_usine: x.imprime_usine || null } : null; }
  for (const l of liste(lotsVoulus, RE_LOT)) { const x = lots.get(l); lotsVus[l] = x ? { statut: x.statut, pages: x.pages || 0, pdf: !!x.pdf, imprime_usine: x.imprime_usine || null } : null; }
  return { documents, lots: lotsVus, impression_usine: imprimanteUsine() };
}
// 1.14.0 : dépôts du connecteur « Imprimante de l'usine » (impression.js). Une lettre = des images de pages ; la page HTML est
// écrite ici, rien du dépôt n'y entre à part les octets des images (base64). Pour le PC, c'est un document « bons_b2b » comme
// les autres (Edge -> PDF -> Brother couleur) : son programme ne change pas.
function deposerLettre(doc_id, pages, copies) {
  nettoyerDocs();
  if (!RE_DOC.test(doc_id) || docs.has(doc_id)) throw new Error("doc_id invalide");
  if (docs.size >= DOCS_MAX) throw new Error("trop de documents en attente : le PC de l'usine est-il allumé ?");
  if (!Array.isArray(pages) || !pages.length || pages.length > 10) throw new Error("pages : 1 à 10 images");
  const sources = pages.map((p, i) => {
    if (typeof p !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(p)) throw new Error(`page ${i + 1} : base64 illisible`);
    const o = Buffer.from(p, "base64");
    const mime = o.length > 100 && o[0] === 0xff && o[1] === 0xd8 && o[2] === 0xff ? "image/jpeg" : o.length > 100 && o.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png" : null;
    if (!mime) throw new Error(`page ${i + 1} : ni JPEG ni PNG`);
    return `data:${mime};base64,${o.toString("base64")}`;
  });
  let corps = "";
  for (let c = 0; c < copies; c++) for (const s of sources) corps += `<div class="p"><img alt="" src="${s}"></div>`;
  const html = Buffer.from(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Document</title><style>@page{size:8.5in 11in;margin:0}html,body{margin:0;padding:0}.p{width:8.5in;height:10.99in;overflow:hidden;break-after:page}.p:last-child{break-after:auto}img{display:block;width:100%;height:100%;object-fit:contain}</style></head><body>${corps}</body></html>`, "utf8");
  if (html.length > DOC_MAX_OCTETS) throw new Error("document trop gros : moins de copies, ou images plus légères");
  docs.set(doc_id, { doc_id, type: "bons_b2b", images: true, lot: null, n: 1, parties: [""], cree: Date.now(), cree_a: maintenant(), pret_a: maintenant(), pages: pages.length * copies, html, sha: crypto.createHash("sha256").update(html).digest("hex"), imprime_usine: null });
}
async function deposerEtiquette(doc_id, pdf) {
  const b64 = pdf.toString("base64"), n = Math.ceil(b64.length / DOC_PARTIE_MAX);
  if (docs.has(doc_id)) throw new Error("doc_id invalide");
  if (!n || n > 20) throw new Error("PDF vide ou trop gros");
  for (let i = 0; i < n; i++) await recevoirDocument({ doc_id, type: "etiquettes", partie: i, parties: n, base64: b64.slice(i * DOC_PARTIE_MAX, (i + 1) * DOC_PARTIE_MAX) });
}
function imprimanteUsine() {
  return { en_ligne: !!impressionVu && Date.now() - impressionVu < IMPRESSION_EN_LIGNE_MS, vu_a: impressionVu ? new Date(impressionVu).toISOString() : null,
    session_active_vue_a: sessionActiveVue ? new Date(sessionActiveVue).toISOString() : null, programme: versionPc };
}
async function traiterImpression(req, res, chemin) {
  const fin = (code, obj) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(obj)); };
  const jeton = jetonImpression();
  const m = /^\/impression\/([A-Za-z0-9]{32,128})\/(?:(file)|(L\d{8}-\d{6}-[a-z0-9]{4})\.pdf|(L\d{8}-\d{6}-[a-z0-9]{4})\/imprime|(D\d{8}-\d{6}-[a-z0-9]{4})\.(html|pdf)|(D\d{8}-\d{6}-[a-z0-9]{4})\/imprime)$/.exec(chemin);
  if (!jeton || !m || !egal(m[1], jeton)) return fin(404, { error: "introuvable" });
  impressionVu = Date.now();
  if (m[2]) {
    if (req.method !== "GET") return fin(405, { error: "GET seulement" });
    const t = Date.now();
    if (String(req.headers["x-up-session"] || "").toLowerCase() === "active") {
      sessionActiveVue = t;
      const v = String(req.headers["x-up-version"] || "");
      if (RE_VERSION_PC.test(v)) versionPc = v;
    } else if (sessionActiveVue && t - sessionActiveVue < IMPRESSION_ACTIVE_MS) {
      return fin(200, { lots: [], documents: [], pause: "une session Windows à l'écran imprime" });
    }
    const libre = (x) => !x.pris_a || t - x.pris_a >= IMPRESSION_PRISE_MS;
    const lotsPrets = [...lots.values()].filter((l) => l.statut !== "en_cours" && l.pdf && !l.imprime_usine && t - (Date.parse(l.fin_a) || 0) < IMPRESSION_FENETRE_MS && libre(l));
    const docsPrets = docsAImprimer().filter(libre);
    for (const x of [...lotsPrets, ...docsPrets]) x.pris_a = t;
    const prets = lotsPrets.map((l) => ({ lot_id: l.lot_id, nom: l.nom_fichier || null, pages: l.pages, octets: l.pdf.length, sha256: l.sha, fin_a: l.fin_a }));
    const documents = docsPrets.map((d) => ({ doc_id: d.doc_id, type: d.type, lot: d.lot || null, pages: d.pages || null, octets: d.html.length, sha256: d.sha, cree_a: d.cree_a }));
    return fin(200, { lots: prets, documents });
  }
  if (m[5] || m[7]) {
    const d = docs.get(m[5] || m[7]);
    if (!d || !d.html) return fin(404, { error: "document inconnu ou pas prêt" });
    if (m[5]) {
      if (req.method !== "GET") return fin(405, { error: "GET seulement" });
      if ((m[6] === "pdf") !== (d.type === "etiquettes")) return fin(404, { error: "document inconnu ou pas prêt" });
      res.writeHead(200, Object.assign({ "content-length": String(d.html.length), "cache-control": "no-store", "x-content-type-options": "nosniff" }, d.type === "etiquettes"
        ? { "content-type": "application/pdf" } : { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" + (d.images ? "; img-src data:" : "") }));
      return res.end(d.html);
    }
    if (req.method !== "POST") return fin(405, { error: "POST seulement" });
    if (!d.imprime_usine) { d.imprime_usine = maintenant(); journal(`document ${d.doc_id} imprimé à l'usine`); }
    return fin(200, { ok: true, doc_id: d.doc_id, imprime_a: d.imprime_usine });
  }
  const id = m[3] || m[4], l = lots.get(id);
  if (!l || !l.pdf) return fin(404, { error: "lot inconnu ou PDF pas prêt" });
  if (m[3]) {
    if (req.method !== "GET") return fin(405, { error: "GET seulement" });
    res.writeHead(200, { "content-type": "application/pdf", "content-length": String(l.pdf.length), "cache-control": "no-store" });
    return res.end(l.pdf);
  }
  if (req.method !== "POST") return fin(405, { error: "POST seulement" });
  if (!l.imprime_usine) { l.imprime_usine = maintenant(); journal(`lot ${id} imprimé à l'usine`); }
  return fin(200, { ok: true, lot_id: id, imprime_a: l.imprime_usine });
}


// ---------- Live TikTok du 18 déc. 2026 (1.13.0, live.js) ----------
// Même chemin que lancer_lot (mêmes verrous), règle des boîtes du dépôt, lot marqué « live » (pas de réimpression d'une étiquette déjà achetée).
function lancerLotLive({ lot_id, commandes, regle, ajustements, nom_fichier }) {
  nettoyer();
  if (!RE_LOT.test(String(lot_id || ""))) throw new Error("lot_id invalide");
  if (lots.has(lot_id)) return vueLot(lots.get(lot_id));
  if (erreurMoteur) throw new Error(erreurMoteur);
  if (ENV !== "production" && ENV !== "test") throw new Error("environnement Freightcom inconnu : aucun achat");
  if (!ACHATS_ACTIVES) throw new Error("achats fermés sur la passerelle (ACHATS_ACTIVES)");
  if ([...lots.values()].some((x) => x.statut === "en_cours")) throw new Error("un autre lot est déjà en cours : attendre sa fin");
  const nos = [...new Set((commandes || []).map(String))];
  if (!nos.length || nos.length > MAX_LOT || !nos.every((x) => /^\d{3,7}$/.test(x))) throw new Error(`commandes : 1 à ${MAX_LOT} numéros de commande`);
  M.validerRegle(regle);
  if (!appShopify()) throw new Error("app Shopify pas branchée");
  const l = { lot_id, commandes: nos, ajustements: validerAjustements(ajustements, nos), nom_fichier: nomFichier(nom_fichier), live: true, statut: "en_cours", debut_a: maintenant(), cree: Date.now(), resultats: {}, adresses: {}, pdfs: [], pdf: null, parties: [], pages: 0, cout: 0 };
  lots.set(lot_id, l);
  journal(`lot du live ${lot_id} lancé : ${nos.length} commande(s)`);
  traiterLot(l, JSON.parse(JSON.stringify(regle)));
  return vueLot(l);
}
function vueLotLive(id) { const l = lots.get(id); return l ? vueLot(l) : null; }
function lotEnCoursConnecteur() { return [...lots.values()].some((x) => x.statut === "en_cours"); }

module.exports = { lancerLotLive, vueLotLive, lotEnCoursConnecteur, dateExpedition, traiter, traiterImpression, etatPublic, jetonConnecteur, jetonImpression, essaiChitChats, imprimerChitChats, etatImpression, deposerLettre, deposerEtiquette, _test: { horsCanada, horsQuebec, chitchatsCanada, docs, recevoirDocument, nomFichier, dateExpedition, signauxAdresse, civiqueEtRue, numeroCivique, rueEgale, villeNorm, propre, messageAchat, validerAjustements, ajuster, appelerOutil, lots } };
