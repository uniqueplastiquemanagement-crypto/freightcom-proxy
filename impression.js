// Connecteur « Imprimante de l'usine » (1.14.0, 25 déc. 2026, demande d'Alexandre : imprimer n'importe quel document à l'usine
// sans que son ordinateur soit relié). Séparé du connecteur du Poste : il sait SEULEMENT imprimer. Aucun achat, aucune lecture
// de Shopify, de Freightcom ou d'une commande.
//   POST /mcp-impression/<jeton>  -> outils preparer_impression, etat_impression
//   POST /depot-impression/<billet> -> dépôt du fichier : billet à usage unique, 10 min, donné par preparer_impression
// Jeton = variable IMPRESSION_MCP_JETON sur Render (32 caractères au moins). Absente = tout répond 404.
// lettre    : images des pages (JPEG ou PNG), Brother couleur, 8,5 × 11. La passerelle écrit elle-même la page HTML.
// etiquette : un PDF 4 × 6 (pages de 288 × 432 points), imprimante d'étiquettes.
// Tout est en mémoire, 2 h au plus. Le journal ne contient ni titre, ni contenu, ni jeton, ni billet.
"use strict";
const crypto = require("node:crypto");
const { egal } = require("./base");
const C = require("./connecteur");

const URL_PUBLIQUE = "https://freightcom-proxy.onrender.com";
const BILLET_MS = 10 * 60e3, BILLETS_MAX = 20, MAX_DEPOT = 3 * 1024 * 1024, MAX_JOUR = 60;
const billets = new Map();
let jour = { d: "", n: 0 };

function jeton() { const e = (process.env.IMPRESSION_MCP_JETON || "").trim(); return /^[A-Za-z0-9_-]{32,128}$/.test(e) ? e : null; }
function journal(t) { console.log(new Date().toISOString(), "IMPRESSION", t); }
function nettoyer() { const t = Date.now(); for (const [k, b] of billets) if (t - b.cree > BILLET_MS) billets.delete(k); }

function nouvelId() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `D${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}-` + Array.from(crypto.randomBytes(4), (o) => "abcdefghijklmnopqrstuvwxyz0123456789"[o % 36]).join("");
}

const OUTILS = [
  { name: "preparer_impression", description: "Prépare UNE impression à l'usine d'Unique Plastique et rend l'adresse où déposer le fichier (usage unique, 10 min). « lettre » : Brother couleur, 8,5 × 11 ; déposer en POST application/json {\"pages\":[\"<JPEG ou PNG en base64>\", …]}, une image par page, 1 à 10 pages (convertir un PDF : pdftoppm -jpeg -r 200). « etiquette » : imprimante d'étiquettes ; déposer en POST application/pdf un PDF dont toutes les pages font 4 × 6 po (288 × 432 points). 3 Mo au plus. Ensuite, vérifier avec etat_impression. N'imprimer que sur demande explicite.",
    annotations: { title: "Imprimer à l'usine", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["format"], properties: {
      format: { type: "string", enum: ["lettre", "etiquette"] },
      copies: { type: "integer", minimum: 1, maximum: 5, description: "lettre seulement : nombre de copies (1 par défaut)" } } } },
  { name: "etat_impression", description: "Le PC de l'usine est-il en ligne, et ces documents sont-ils sortis ? « imprime_usine » = heure confirmée par le PC ; null = pas encore. Document inconnu = plus de 2 h ou passerelle redémarrée.",
    annotations: { title: "État de l'imprimante de l'usine", readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, properties: { documents: { type: "array", maxItems: 20, items: { type: "string", pattern: "^D\\d{8}-\\d{6}-[a-z0-9]{4}$" } } } } },
];

async function appeler(nom, args) {
  args = args && typeof args === "object" ? args : {};
  if (nom === "etat_impression") {
    const r = await C.etatImpression(args.documents);
    return { documents: r.documents, impression_usine: r.impression_usine };
  }
  if (nom !== "preparer_impression") throw new Error("outil inconnu");
  const format = String(args.format || ""), copies = args.copies == null ? 1 : Number(args.copies);
  if (format !== "lettre" && format !== "etiquette") throw new Error("format : lettre ou etiquette");
  if (!Number.isInteger(copies) || copies < 1 || copies > 5) throw new Error("copies : 1 à 5");
  if (format === "etiquette" && copies !== 1) throw new Error("etiquette : une copie par dépôt");
  nettoyer();
  const d = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date());
  if (jour.d !== d) jour = { d, n: 0 };
  if (jour.n >= MAX_JOUR) throw new Error(`limite de ${MAX_JOUR} impressions par jour atteinte`);
  if (billets.size >= BILLETS_MAX) throw new Error("trop d'impressions en préparation : réessayer dans 10 min");
  jour.n++;
  const billet = crypto.randomBytes(24).toString("hex"), doc_id = nouvelId();
  billets.set(billet, { doc_id, format, copies, cree: Date.now() });
  journal(`document ${doc_id} préparé (${format}, ${copies} copie(s))`);
  return { doc_id, format, copies, depot_url: `${URL_PUBLIQUE}/depot-impression/${billet}`, methode: "POST", type_contenu: format === "lettre" ? "application/json" : "application/pdf",
    expire_a: new Date(Date.now() + BILLET_MS).toISOString(), impression_usine: (await C.etatImpression([])).impression_usine };
}

async function lire(req, max) {
  const m = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) return null; m.push(c); }
  return Buffer.concat(m);
}

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
async function repondre(msg) {
  const ok = (id, result) => ({ jsonrpc: "2.0", id, result }), ko = (id, code, message) => ({ jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } });
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return ko(msg && msg.id, -32600, "requête JSON-RPC invalide");
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null;
  if (method === "initialize") return ok(id, { protocolVersion: params && VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[1], capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "imprimante-usine-unique-plastique", title: "Imprimante de l'usine", version: "1.0.0" }, instructions: "Imprime à l'usine d'Unique Plastique, seulement quand Alexandre le demande. Dire « imprimé » seulement quand etat_impression donne une heure." });
  if (method === "ping") return ok(id, {});
  if (method === "tools/list") return ok(id, { tools: OUTILS });
  if (method === "tools/call") {
    const nom = params && params.name;
    if (!OUTILS.some((o) => o.name === nom)) return ko(id, -32602, "outil inconnu : " + String(nom).slice(0, 40));
    try { const r = await appeler(nom, params.arguments); return ok(id, { content: [{ type: "text", text: JSON.stringify(r) }], structuredContent: r, isError: false }); }
    catch (e) { const m = String((e && e.message) || e).slice(0, 300); return ok(id, { content: [{ type: "text", text: m }], isError: true }); }
  }
  return ko(id, -32601, "méthode non prise en charge : " + method.slice(0, 40));
}

async function traiter(req, res, chemin) {
  const fin = (code, obj) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(obj === undefined ? "" : JSON.stringify(obj)); };
  const j = jeton();
  if (!j) return fin(404, { error: "introuvable" });
  if (chemin.startsWith("/mcp-impression/")) {
    if (!egal(chemin.slice("/mcp-impression/".length), j)) return fin(404, { error: "introuvable" });
    if (req.method !== "POST") return fin(405, { error: "POST seulement" });
    const corps = await lire(req, 64 * 1024);
    if (!corps) return fin(413, { error: "requête trop grosse" });
    let msg; try { msg = JSON.parse(corps.toString("utf8")); } catch { return fin(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON illisible" } }); }
    if (Array.isArray(msg)) {
      if (!msg.length || msg.length > 10) return fin(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "lot JSON-RPC vide ou trop long" } });
      const rep = (await Promise.all(msg.map(repondre))).filter(Boolean); return rep.length ? fin(200, rep) : fin(202);
    }
    const rep = await repondre(msg); return rep ? fin(200, rep) : fin(202);
  }
  // Dépôt : le billet tient lieu de clé ; il est brûlé dès qu'un fichier complet arrive, accepté ou non.
  nettoyer();
  const cle = chemin.slice("/depot-impression/".length), b = /^[a-f0-9]{48}$/.test(cle) ? billets.get(cle) : null;
  if (!b) return fin(404, { error: "adresse de dépôt inconnue, déjà utilisée ou expirée" });
  if (req.method !== "POST") return fin(405, { error: "POST seulement" });
  const corps = await lire(req, MAX_DEPOT);
  if (!corps) return fin(413, { error: "fichier trop gros (3 Mo au plus)" });
  if (!billets.delete(cle)) return fin(404, { error: "adresse de dépôt déjà utilisée" });
  try {
    if (b.format === "etiquette") await C.deposerEtiquette(b.doc_id, corps);
    else {
      let pages; try { pages = JSON.parse(corps.toString("utf8")).pages; } catch { throw new Error("JSON illisible"); }
      C.deposerLettre(b.doc_id, pages, b.copies);
    }
  } catch (e) { const m = String((e && e.message) || e).slice(0, 200); journal(`document ${b.doc_id} refusé`); return fin(400, { error: m }); }
  journal(`document ${b.doc_id} déposé`);
  return fin(200, { ok: true, doc_id: b.doc_id });
}

module.exports = { traiter, actif: () => !!jeton(), _test: { billets } };
