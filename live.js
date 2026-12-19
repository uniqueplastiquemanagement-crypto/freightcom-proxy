"use strict";
// Étiquettes automatiques du live TikTok du 18 déc. 2026 (passerelle 1.13.0)
//
// Demande d'Alexandre (18 déc. 2026, 13 h 55) : chaque commande payée qui contient l'édition live (PIN-LIVE-M ou PIN-LIVE-G),
// passée de 17 h à 21 h 30 (heure de Toronto), reçoit tout de suite son étiquette, imprimée à l'usine, une commande à la fois.
// Ses réponses (14 h 20) : plafond habituel de 25 $ avant taxes ; Canada avec la règle normale (Chit Chats hors Québec s'il est
// moins cher) ; hors Canada laissé au lot ; une commande trop grosse pour une 9x6x2 prend la boîte de la règle.
//
// Comment :
// - aux 60 s, lecture des commandes payées créées depuis 17 h (app Shopify de la passerelle, LECTURE seulement) ;
// - une commande retenue passe par le MÊME chemin que le bouton du Poste (connecteur.traiterLot) : tarifs en direct, le moins
//   cher avant taxes parmi UPS, GLS et Postes Canada (ou Chit Chats hors Québec), plafond de 25 $, garde-fou technique,
//   « NE PAS EXPÉDIER » refusé, une seule étiquette par commande (clé d'idempotence UP-<id Shopify>) ;
// - boîte : 9x6x2 (Alexandre : « I want everything to be in the 9x6x2 boxes »), poids selon la règle des boîtes ; si les pinces
//   n'y entrent pas (capacité de la règle) ou s'il y a autre chose que des pinces, la boîte de la règle ;
// - le PDF du lot va dans la file d'impression de l'usine (le PC le prend, l'imprime et le confirme) ;
// - un lot à la fois ; toutes les commandes arrivées dans la même minute partent dans le même lot (15 au plus), dans l'ordre ;
// - arrêt tout seul à 21 h 30 ; interrupteur : page /live/<jeton> (Arrêter / Reprendre) ou variable LIVE_ARRET=oui sur Render ;
// - aucune écriture Shopify ; le journal et les réponses ne contiennent ni nom, ni adresse, ni téléphone.
const crypto = require("crypto");
const B = require("./base");

const SKUS = new Set(["PIN-LIVE-M", "PIN-LIVE-G"]);
const DEBUT = Date.parse("2026-12-18T21:00:00Z");   // 18 déc. 2026, 16 h, heure de Toronto (UTC-5) : avancé de 17 h à 16 h pour l'essai d'Alexandre (demande de 16 h 00)
const FIN = Date.parse("2026-12-19T03:30:00Z");     // 18 déc. 2026, 22 h 30, heure de Toronto (live prolongé jusqu'à 22 h, Alexandre 20 h 48 ; même marge de 30 min)
const INTERVALLE = Math.max(20e3, Number(process.env.LIVE_INTERVALLE_MS || 60e3));
const BOITE = "9x6x2";
const MAX_LOT = 15, MAX_ESSAIS = 3;
const PRODUIT_LIVE = "gid://shopify/Product/15582314332452", ETIQUETTE_ARRET = "stop-etiquettes";
const ARRET_RENDER = /^(oui|1|true)$/i.test(String(process.env.LIVE_ARRET || "").trim());

const REQ_LIVE = `query($q: String!, $after: String) { orders(first: 100, after: $after, query: $q, sortKey: CREATED_AT) {
  pageInfo { hasNextPage endCursor }
  nodes { id name createdAt test cancelledAt note displayFinancialStatus displayFulfillmentStatus shippingAddress { countryCodeV2 provinceCode }
    lineItems(first: 50) { nodes { sku title unfulfilledQuantity } } } } }`;

let C = null;   // connecteur (injecté par server.js : évite un require circulaire)
const E = {
  arret_manuel: false, arret_shopify: false, essai_demarrage: null, arret_a: null, reprise_a: null,
  derniere_lecture: null, prochaine_lecture: null, erreur: null, lecture_en_cours: false,
  commandes: new Map(),   // no -> { statut, cree_le, raison, essais, lot, transporteur, service, montant_ht, montant_ttc, suivi, tracking_url, shipment_id, boite, pages, plateforme }
  lots: [],               // [{ lot_id, commandes, debut_a, fin_a, statut, pages, cout_total_ttc, imprime_usine }]
};
const journal = (t) => console.log(new Date().toISOString(), "LIVE", t);

function dansFenetre(t = Date.now()) { return t >= DEBUT && t <= FIN + 3 * 60e3; }   // 3 min de grâce pour lire les commandes de 21 h 29
function actif(t = Date.now()) { return !ARRET_RENDER && !E.arret_manuel && !E.arret_shopify && dansFenetre(t); }
function etatTexte(t = Date.now()) {
  if (ARRET_RENDER) return "arrêté (LIVE_ARRET=oui sur Render)";
  if (E.arret_shopify) return `arrêté (étiquette « ${ETIQUETTE_ARRET} » sur le produit du live dans Shopify)`;
  if (E.arret_manuel) return "arrêté (interrupteur)";
  if (t < DEBUT) return "prêt : démarre à 16 h";
  if (t > FIN + 3 * 60e3) return "terminé (22 h 30)";
  return "en marche";
}

// Toronto : « 18déc.17h05 » pour le nom du PDF, AAAAMMJJ-HHMMSS pour l'identifiant du lot.
function heureToronto(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return p;
}
const MOIS = ["janv", "févr", "mars", "avr", "mai", "juin", "juil", "août", "sept", "oct", "nov", "déc"];
function nouveauLot() {
  const p = heureToronto();
  const id = `L${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}-` + crypto.randomBytes(3).toString("hex").slice(0, 3) + "v";   // « v » : lot du live
  const nom = `${Number(p.day)}${MOIS[Number(p.month) - 1]}.${Number(p.hour)}h${p.minute}-LIVE-CLAUDE-étiquettesd'expédition.pdf`;
  return { id, nom };
}

// La commande tient-elle dans une 9x6x2 ? Seulement des pinces, une seule boîte, et le test de la règle des boîtes (M.rentre, capacité
// et trous de la 9x6x2 : 24 P, 9 M ou 8 G, mêlées au prorata).
function tientDans(p, regle, nom = BOITE) {
  const b = (regle.boites || []).find((x) => x.nom === nom);
  if (!b || !b.max || !p || !p.contenu) return false;
  const c = p.contenu;
  if ((c.boite_financement || 0) > 0 || (p.nb_cannes || 0) > 0 || (p.nb_cannes_detail || 0) > 0 || (p.tours || 0) > 0 || (p.presentoirs || 0) > 0) return false;
  if (!Array.isArray(p.colis) || p.colis.length !== 1) return false;
  if (!((c.P || 0) + (c.M || 0) + (c.G || 0) > 0)) return false;
  try { return !!B.M.rentre(b, { P: c.P || 0, M: c.M || 0, G: c.G || 0 }); } catch { return false; }
}

// Classement d'une commande lue dans Shopify (sans nom ni adresse).
function classer(o) {
  const no = String(o.name || "").replace("#", "");
  // 1.13.3 (Alexandre, 19 h 35) : TOUTES les commandes payées pendant le live, pas seulement celles avec l'édition live.
  const live = ((o.lineItems && o.lineItems.nodes) || []).some((l) => Number(l.unfulfilledQuantity || 0) > 0);
  if (!live) return null;
  const cree = Date.parse(o.createdAt);
  if (!(cree >= DEBUT && cree <= FIN)) return { no, statut: "hors_fenetre", raison: "passée hors de 16 h à 22 h 30" };
  if (o.test || o.cancelledAt) return { no, statut: "ignoree", raison: o.cancelledAt ? "annulée" : "commande d'essai" };
  if (String(o.displayFinancialStatus || "").toUpperCase() !== "PAID") return null;   // pas encore payée : relue à la prochaine minute
  if (!/^(UNFULFILLED|PARTIALLY_FULFILLED)$/.test(String(o.displayFulfillmentStatus || "").toUpperCase())) return { no, statut: "ignoree", raison: "déjà traitée dans Shopify" };
  if (/ne\s+pas\s+exp[ée]di/i.test(String(o.note || ""))) return { no, statut: "au_lot", raison: "la note dit NE PAS EXPÉDIER" };
  // 1.13.4 (Alexandre, 19 h 39 : « fait juste pas ceux-là avec les cannes ») : une commande qui contient une canne reste au lot.
  if (((o.lineItems && o.lineItems.nodes) || []).some((l) => /canne/i.test(String(l.title || "")) && Number(l.unfulfilledQuantity || 0) > 0)) return { no, statut: "au_lot", raison: "contient une canne : laissée au lot (décision d'Alexandre)" };
  const pays = o.shippingAddress && o.shippingAddress.countryCodeV2;
  if (!pays) return { no, statut: "au_lot", raison: "pas d'adresse de livraison" };
  if (pays !== "CA") return { no, statut: "au_lot", raison: `hors Canada (${String(pays).slice(0, 2)}) : laissée au lot (décision d'Alexandre)` };
  return { no, statut: "a_acheter", cree_le: o.createdAt };
}

async function lireCommandes() {
  const q = `created_at:>='${new Date(DEBUT).toISOString()}' financial_status:paid`;
  const out = [];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const d = await B.shopify(REQ_LIVE, { q, after });
    const o = d && d.orders;
    for (const n of (o && o.nodes) || []) out.push(n);
    if (!(o && o.pageInfo && o.pageInfo.hasNextPage)) break;
    after = o.pageInfo.endCursor;
  }
  return out;
}

// Boîte de chaque commande : 9x6x2 quand ça tient, sinon la boîte de la règle (aucun ajustement).
async function ajustementsBoite(nos, regle) {
  const d = await B.shopify(B.REQ_COMMANDES, { q: nos.map((n) => `name:#${n}`).join(" OR ") });
  const aj = {}, boites = {};
  for (const c of (d && d.orders && d.orders.nodes) || []) {
    const no = String(c.name || "").replace("#", "");
    if (!nos.includes(no)) continue;
    let p = null; try { p = B.M.planCommande(c, regle); } catch { p = null; }
    if (p && tientDans(p, regle)) { boites[no] = BOITE; if (!(p.boite && p.boite.nom === BOITE)) aj[no] = { tailles: {}, compositions: {}, carton: BOITE }; }
    else boites[no] = p && p.boite ? p.boite.nom + " (règle : pas dans une 9x6x2)" : "règle";
  }
  return { aj, boites };
}

let lotEnCours = null;
async function suivreLot(lot) {
  for (let i = 0; i < 240; i++) {   // 40 min au plus
    await new Promise((r) => setTimeout(r, 5000));
    const v = C.vueLotLive(lot.lot_id);
    if (!v) { lot.statut = "perdu"; break; }
    if (v.statut !== "en_cours") {
      lot.statut = v.statut; lot.fin_a = v.fin_a; lot.pages = v.pdf ? v.pdf.pages : 0; lot.cout_total_ttc = v.cout_total_ttc; lot.erreur = v.erreur || null; lot.note = v.note || null;
      for (const no of lot.commandes) {
        const r = v.resultats[no], x = E.commandes.get(no) || { no };
        if (!r) { x.statut = "a_acheter"; x.essais = (x.essais || 0) + 1; x.raison = "lot arrêté avant cette commande" + (v.erreur ? " : " + v.erreur.slice(0, 120) : ""); if (x.essais >= MAX_ESSAIS) x.statut = "au_lot"; E.commandes.set(no, x); continue; }
        const garder = ["transporteur", "service", "montant_ht", "montant_ttc", "suivi", "tracking_url", "shipment_id", "pages", "plateforme", "boite"];
        for (const k of garder) if (r[k] != null) x[k] = r[k];
        x.lot = lot.lot_id; x.raison = r.raison || null; x.fin_a = v.fin_a;
        if (r.statut === "achete" || r.statut === "deja_achete") x.statut = r.statut === "achete" ? "achetee" : "deja_achetee";
        else if (r.statut === "erreur" && !r.shipment_id && !/achet/i.test(String(r.raison || "")) && (x.essais || 0) + 1 < MAX_ESSAIS) { x.statut = "a_acheter"; x.essais = (x.essais || 0) + 1; }
        // 1.13.3 : commande trop récente pour la recherche de Shopify (« introuvable ») : on la reprend à la minute suivante.
        else if (/introuvable/i.test(String(r.raison || "")) && !r.shipment_id && (x.essais || 0) + 1 < 8) { x.statut = "a_acheter"; x.essais = (x.essais || 0) + 1; }
        else x.statut = r.plafond ? "refusee_plafond" : "au_lot";
        E.commandes.set(no, x);
      }
      break;
    }
  }
  lot.imprime_usine = (C.vueLotLive(lot.lot_id) || {}).imprime_usine || null;
  journal(`lot ${lot.lot_id} ${lot.statut} : ${lot.commandes.length} commande(s), ${lot.pages || 0} page(s)`);
}

async function cycle() {
  if (E.lecture_en_cours || lotEnCours) return;
  if (!dansFenetre() || ARRET_RENDER || E.arret_manuel) return;
  // Interrupteur dans Shopify (1.13.1) : l'étiquette « stop-etiquettes » sur le produit du live arrête tout, même après un redémarrage.
  try {
    const d = await B.shopify("query($id: ID!) { product(id: $id) { tags } }", { id: PRODUIT_LIVE });
    const arret = ((d && d.product && d.product.tags) || []).some((t) => String(t).trim().toLowerCase() === ETIQUETTE_ARRET);
    if (arret !== E.arret_shopify) journal(arret ? "ARRÊT : étiquette stop-etiquettes dans Shopify" : "REPRISE : étiquette stop-etiquettes retirée");
    E.arret_shopify = arret;
  } catch (e) { E.erreur = "interrupteur Shopify illisible : on n'achète pas"; return; }
  if (!actif()) return;
  if (!C || !B.appShopify() || !B.regleDepot) { E.erreur = "passerelle pas prête (app Shopify ou règle des boîtes)"; return; }
  E.lecture_en_cours = true;
  try {
    const liste = await lireCommandes();
    E.derniere_lecture = new Date().toISOString(); E.erreur = null;
    for (const o of liste) {
      const k = classer(o); if (!k) continue;
      const deja = E.commandes.get(k.no);
      if (deja && deja.statut !== "a_acheter") continue;
      if (!deja) E.commandes.set(k.no, Object.assign({ essais: 0 }, k));
      else if (k.statut !== "a_acheter") E.commandes.set(k.no, Object.assign(deja, k));
    }
    if (!actif()) return;
    const aAcheter = [...E.commandes.values()].filter((x) => x.statut === "a_acheter" && Date.now() - Date.parse(x.cree_le || 0) >= 90e3).sort((a, b) => Date.parse(a.cree_le) - Date.parse(b.cree_le)).slice(0, MAX_LOT).map((x) => x.no);
    if (!aAcheter.length) return;
    if (C.lotEnCoursConnecteur()) { journal("un lot du Poste est en cours : on attend la prochaine minute"); return; }
    const regle = JSON.parse(JSON.stringify(B.regleDepot));
    const { aj, boites } = await ajustementsBoite(aAcheter, regle);
    const { id } = nouveauLot();
    // Pas de nom lisible : deux lots de la même minute auraient le même nom ; le PC reprend « etiquettes_<lot>.pdf », toujours unique.
    try { C.lancerLotLive({ lot_id: id, commandes: aAcheter, regle, ajustements: aj, nom_fichier: null }); }
    catch (e) { E.erreur = "lot refusé : " + String((e && e.message) || e).slice(0, 200); journal(E.erreur); return; }
    for (const no of aAcheter) { const x = E.commandes.get(no); x.statut = "en_cours"; x.lot = id; x.boite = boites[no] || null; }
    const lot = { lot_id: id, commandes: aAcheter, debut_a: new Date().toISOString(), statut: "en_cours" };
    E.lots.push(lot); lotEnCours = lot;
    journal(`lot ${id} lancé : ${aAcheter.length} commande(s)`);
    suivreLot(lot).catch((e) => { lot.statut = "erreur"; lot.erreur = String((e && e.message) || e).slice(0, 200); })
      .finally(() => { lotEnCours = null; setTimeout(() => cycle().catch(() => {}), 1000); });
  } catch (e) {
    E.erreur = String((e && e.message) || e).slice(0, 200);
    journal("lecture impossible : " + E.erreur.slice(0, 120));
  } finally { E.lecture_en_cours = false; }
}

let minuterie = null;
function demarrer(connecteur) {
  C = connecteur;
  if (minuterie) return;
  const tic = () => { E.prochaine_lecture = new Date(Date.now() + INTERVALLE).toISOString(); cycle().catch(() => {}); };
  minuterie = setInterval(tic, INTERVALLE);
  setTimeout(tic, 5000);
  // Essai sans achat au démarrage, avant le live (1.13.1) : 3 commandes payées récentes au Canada, boîte du live, tarifs en direct.
  // Le résultat (sans numéro ni nom) est dans /health → live.essai_demarrage.
  if (Date.now() < DEBUT) setTimeout(async () => {
    try {
      const d = await B.shopify("{ orders(first: 15, sortKey: CREATED_AT, reverse: true, query: \"financial_status:paid fulfillment_status:unfulfilled\") { nodes { name shippingAddress { countryCodeV2 } } } }", {});
      const nos = ((d && d.orders && d.orders.nodes) || []).filter((o) => o.shippingAddress && o.shippingAddress.countryCodeV2 === "CA").slice(0, 3).map((o) => String(o.name).replace("#", ""));
      const r = await essai(nos);
      E.essai_demarrage = { le: new Date().toISOString(), resultats: r.commandes.map((x) => ({ province: x.province, boite: x.boite, poids_lb: x.poids_lb, pinces: x.pinces ? (x.pinces.P || 0) + (x.pinces.M || 0) + (x.pinces.G || 0) : null,
        retenu: x.retenu ? `${x.retenu.transporteur} · ${x.retenu.avant_taxes} $ avant taxes · ${x.retenu.taxes_incluses} $ TTC` : null, sous_plafond: x.retenu ? x.retenu.sous_plafond_25 : null, erreur: x.erreur || null, achat: "aucun" })) };
      journal("essai sans achat au démarrage : " + E.essai_demarrage.resultats.map((x) => `${x.province} ${x.boite} ${x.retenu || x.erreur}`).join(" | "));
    } catch (e) { E.essai_demarrage = { le: new Date().toISOString(), erreur: String((e && e.message) || e).slice(0, 160) }; }
  }, 20000);
  journal(`étiquettes du live : ${etatTexte()} (${ARRET_RENDER ? "LIVE_ARRET=oui" : "interrupteur ouvert"})`);
}

// ---------- Vues ----------
function compter() {
  const n = {}; for (const x of E.commandes.values()) n[x.statut] = (n[x.statut] || 0) + 1;
  return n;
}
function etatPublic() {
  const n = compter();
  return { lots: E.lots.slice(-100).map((l) => l.lot_id), essai_demarrage: E.essai_demarrage, etat: etatTexte(), debut: new Date(DEBUT).toISOString(), fin: new Date(FIN).toISOString(), commandes: E.commandes.size, achetees: (n.achetee || 0) + (n.deja_achetee || 0), au_lot: (n.au_lot || 0) + (n.refusee_plafond || 0), derniere_lecture: E.derniere_lecture };
}
function etatComplet() {
  const cout = E.lots.reduce((s, l) => s + (Number(l.cout_total_ttc) || 0), 0);
  return Object.assign(etatPublic(), { erreur: E.erreur, arret_manuel: E.arret_manuel, arret_a: E.arret_a, reprise_a: E.reprise_a, compte: compter(), cout_total_ttc: Math.round(cout * 100) / 100,
    lots: E.lots.slice(-200), detail: [...E.commandes.values()].sort((a, b) => Number(a.no) - Number(b.no)) });
}

// ---------- Interrupteur (page simple, sans script) ----------
function jeton() {
  const k = process.env.PROXY_KEY || "";
  return k ? crypto.createHmac("sha256", k).update("live-tiktok-2026-12-18-interrupteur").digest("hex").slice(0, 32) : null;
}
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const heure = (iso) => { if (!iso) return "—"; const p = heureToronto(new Date(iso)); return `${Number(p.hour)} h ${p.minute}`; };
function page(j) {
  const s = etatComplet(), marche = actif();
  const derniers = [...E.commandes.values()].filter((x) => x.fin_a || x.statut !== "a_acheter").sort((a, b) => Number(b.no) - Number(a.no)).slice(0, 40);
  const lib = { achetee: "étiquette achetée", deja_achetee: "déjà achetée (pas réimprimée)", au_lot: "au lot", refusee_plafond: "refusée : 25 $ et plus", en_cours: "en cours", a_acheter: "en attente", ignoree: "ignorée", hors_fenetre: "hors du live" };
  const lignes = derniers.map((x) => `<tr><td>#${esc(x.no)}</td><td>${esc(lib[x.statut] || x.statut)}</td><td>${esc([x.transporteur, x.montant_ttc != null ? Number(x.montant_ttc).toFixed(2) + " $" : ""].filter(Boolean).join(" · "))}</td><td>${esc(x.raison || x.boite || "")}</td></tr>`).join("");
  const bouton = s.etat.startsWith("arrêté (interrupteur)")
    ? `<form method="post" action="/live/${j}/reprendre"><button class="go">▶ Reprendre les étiquettes automatiques</button></form>`
    : ARRET_RENDER ? "" : `<form method="post" action="/live/${j}/arret"><button class="stop">■ Arrêter les étiquettes automatiques</button></form>`;
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>Live : étiquettes</title>
<style>body{font:16px/1.4 system-ui,sans-serif;margin:16px;color:#111}h1{font-size:20px;margin:0 0 8px}.e{font-size:18px;font-weight:700;padding:10px;border-radius:8px;background:${marche ? "#e6f6ea" : "#f4f4f4"}}
button{font-size:20px;padding:16px;width:100%;border:0;border-radius:10px;color:#fff;margin:12px 0}.stop{background:#c62828}.go{background:#2e7d32}
table{border-collapse:collapse;width:100%;font-size:14px}td{border-bottom:1px solid #ddd;padding:6px 4px;vertical-align:top}.p{color:#666;font-size:13px}</style></head><body>
<h1>Live TikTok · étiquettes automatiques</h1><div class="e">${esc(s.etat)}</div>
<p>${s.achetees} étiquette(s) · ${s.au_lot} laissée(s) au lot · ${s.commandes} commande(s) du live vues · ${Number(s.cout_total_ttc || 0).toFixed(2)} $ taxes incluses<br><span class="p">Dernière lecture : ${heure(s.derniere_lecture)}${s.erreur ? " · " + esc(s.erreur) : ""} · de 16 h à 22 h 30 · page rafraîchie aux 30 s</span></p>
${bouton}<table>${lignes || "<tr><td>Aucune commande du live pour l'instant.</td></tr>"}</table></body></html>`;
}
function interrupteur(action) {
  if (action === "arreter") { E.arret_manuel = true; E.arret_a = new Date().toISOString(); journal("ARRÊT par l'interrupteur"); }
  else { E.arret_manuel = false; E.reprise_a = new Date().toISOString(); journal("REPRISE par l'interrupteur"); setTimeout(() => cycle().catch(() => {}), 500); }
  return etatPublic();
}
async function traiterPage(req, res, chemin) {
  const j = jeton();
  const m = /^\/live\/([a-f0-9]{32})(?:\/(arret|reprendre))?$/.exec(chemin);
  const fin = (code, corps, type = "text/plain; charset=utf-8", plus = {}) => { res.writeHead(code, Object.assign({ "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" }, plus)); res.end(corps); };
  if (!j || !m || !B.egal(m[1], j)) return fin(404, "introuvable");
  if (!m[2]) {
    if (req.method !== "GET") return fin(405, "GET seulement");
    return fin(200, page(j), "text/html; charset=utf-8", { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" });
  }
  if (req.method !== "POST") return fin(405, "POST seulement");
  interrupteur(m[2] === "arret" ? "arreter" : "reprendre");
  return fin(303, "", "text/plain", { location: `/live/${j}` });
}


// ---------- Essai SANS ACHAT (POST /live/essai {"commandes": ["15845", …]}, clé de passerelle) ----------
// Pour de vraies commandes : boîte du live (9x6x2 si ça tient), tarifs Freightcom en direct, le moins cher retenu par le moteur.
// N'achète rien, n'écrit rien. Les commandes n'ont pas besoin de contenir l'édition live (essai avant 17 h).
async function local(method, chemin, corps) {
  const r = await fetch(`http://127.0.0.1:${process.env.PORT || 10000}${chemin}`, { method, headers: Object.assign({ "x-proxy-key": process.env.PROXY_KEY || "" }, corps ? { "content-type": "application/json" } : {}), body: corps ? JSON.stringify(corps) : undefined, signal: AbortSignal.timeout(60000) });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
}
async function essai(nos) {
  nos = [...new Set((nos || []).map(String))].filter((n) => /^\d{3,7}$/.test(n)).slice(0, 5);
  if (!nos.length) throw new Error("commandes : 1 à 5 numéros");
  const regle = B.regleDepot, M = B.M;
  const d = await B.shopify(B.REQ_COMMANDES, { q: nos.map((n) => `name:#${n}`).join(" OR ") });
  const out = [];
  for (const no of nos) {
    const c = ((d && d.orders && d.orders.nodes) || []).find((o) => String(o.name || "").replace("#", "") === no);
    if (!c) { out.push({ no, erreur: "introuvable" }); continue; }
    let p = M.planCommande(c, regle);
    const tient = tientDans(p, regle);
    if (tient) p = M.choisirCarton(p, regle, BOITE);
    const pays = c.shippingAddress && c.shippingAddress.countryCodeV2, prov = c.shippingAddress && c.shippingAddress.provinceCode;
    const base = { no, pays, province: prov, boite: p.boite ? p.boite.nom : null, tient_dans_9x6x2: tient, poids_g: p.poids_g, poids_lb: p.poids_lb, pinces: p.contenu };
    if (pays !== "CA") { out.push(Object.assign(base, { decision: "hors Canada : laissée au lot" })); continue; }
    const dem = M.demandeFreightcom(p, regle, C.dateExpedition());
    const r1 = await local("POST", "/rate", Object.assign({}, dem, { services: ["ups.standard", "ups.ground", "ups.expedited", "gls.ground", "canadapost.expedited-parcel", "canadapost.regular-parcel", "canadapost-exclusive.expedited-parcel", "canadapost-exclusive.regular-parcel", "canadapost.priority", "canadapost.xpresspost", "canadapost-exclusive.priority", "canadapost-exclusive.xpresspost", "ups.express", "ups.express-saver"] }));
    const rid = r1.json && (r1.json.request_id || r1.json.id);
    if (!rid) { out.push(Object.assign(base, { erreur: `tarifs refusés (${r1.status})` })); continue; }
    let rep = null;
    for (let i = 0; i < 24 && !rep; i++) { await new Promise((r) => setTimeout(r, 5000)); const r2 = await local("GET", `/rate/${rid}`); if (r2.json && r2.json.status && r2.json.status.done) rep = r2.json; }
    if (!rep) { out.push(Object.assign(base, { erreur: "pas de tarifs à temps" })); continue; }
    const tarifs = M.extraireFreightcom(rep, p).tarifs.map((t) => Object.assign({ no: p.no, cle: p.cle }, t, { releve_le: new Date().toISOString() }));
    const dec = M.decision({ version_regle: regle.version, achats_permis: true, commandes: [p] }, tarifs, regle).commandes[0];
    const g = dec && (dec.gagnant || dec.meilleur_indicatif);
    const choisi = g && tarifs.find((t) => t.service_id === g.service_id);
    out.push(Object.assign(base, { retenu: g ? { transporteur: g.transporteur, service: g.service, avant_taxes: g.montant, taxes_incluses: choisi ? choisi.total_taxes_incluses : null, sous_plafond_25: Number(g.montant) < 25 } : null,
      autres: tarifs.slice().sort((a, b) => a.prix - b.prix).slice(0, 5).map((t) => `${t.service} ${t.prix}`), raisons: ((dec && dec.raisons) || []).map((r) => r.code), achat: "aucun (essai)" }));
  }
  return { essai: true, commandes: out };
}

module.exports = { essai, interrupteur, demarrer, etatPublic, etatComplet, traiterPage, jeton, cycle, _test: { classer, tientDans, nouveauLot, actif, dansFenetre, E, DEBUT, FIN } };
