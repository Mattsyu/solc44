// Fonction Netlify de la popotte café.
// Données stockées dans Netlify Blobs (magasin "popotte").
// Toutes les routes sont sous /api/*.
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
import { migrer, envoyerRecap, envoyerReleves, construireReleve, emailPret, moisDe, moisPrecedent } from "../lib/recap.mjs";

/* ===== Valeurs de départ (utilisées seulement au tout premier lancement) ===== */
const DEPART = {
  membres: [
    "Nicolas", "Jean-Philippe", "David", "Fabrice", "Christophe", "Laurent", "Anthony",
    "Richard", "François-Xavier", "Matthieu", "Florent", "Damien", "Patrice",
  ],
  gestionnaire: "Benjamin",
  prix: { cafe: 0.2, eau: 0.5, soft: 0.6 },
};
// Mot de passe initial : variable d'environnement ADMIN_PASSWORD sur Netlify, sinon "popotte".
const MDP_INITIAL = () => process.env.ADMIN_PASSWORD || "popotte";
// Mot de passe d'accès au site : variable d'environnement SITE_PASSWORD sur Netlify (obligatoire).
// Il n'est jamais écrit dans le code, car le dépôt GitHub est public.
const DUREE_ACCES_MS = 90 * 24 * 60 * 60 * 1000; // une tablette déverrouillée le reste 90 jours
const DUREE_SESSION_MS = 30 * 60 * 1000; // une connexion gestionnaire dure 30 min
const DELAI_ANNULATION_MS = 10 * 60 * 1000; // un membre peut annuler son dernier ajout pendant 10 min
/* ============================================================================ */

const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString("hex");
const r2 = (n) => Math.round(n * 100) / 100;
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

const store = () => getStore({ name: "popotte", consistency: "strong" });

function donneesInitiales() {
  return {
    membres: [
      ...DEPART.membres.map((nom) => ({ id: uid(), nom, gestionnaire: false, actif: true })),
      { id: uid(), nom: DEPART.gestionnaire, gestionnaire: true, actif: true },
    ],
    prix: { ...DEPART.prix },
    produits: [
      { k: "cafe", nom: "Café", emoji: "☕", prix: DEPART.prix.cafe, actif: true },
      { k: "eau", nom: "Eau", emoji: "💧", prix: DEPART.prix.eau, actif: true },
      { k: "soft", nom: "Soft", emoji: "🥤", prix: DEPART.prix.soft, actif: true },
    ],
    reglages: { emails: [], envoiAuto: true },
    consos: [],
    paiements: [],
    signalements: [], // paiements déclarés par les membres, en attente de confirmation
    mouvements: [], // stocks et prix d'achat, réservés au gestionnaire (voir plus bas)
  };
}

function hashMdp(mdp, sel) {
  return crypto.scryptSync(mdp, sel, 32).toString("hex");
}

async function lireAuth(s) {
  let auth = await s.get("auth", { type: "json" });
  if (!auth) {
    const sel = crypto.randomBytes(16).toString("hex");
    auth = {
      sel,
      hash: hashMdp(MDP_INITIAL(), sel),
      secret: crypto.randomBytes(32).toString("hex"),
      parDefaut: !process.env.ADMIN_PASSWORD,
    };
    const res = await s.setJSON("auth", auth, { onlyIfNew: true });
    if (!res.modified) auth = await s.get("auth", { type: "json" });
  }
  return auth;
}

// Clé des jetons d'accès : dépend du mot de passe du site, donc le changer déconnecte tous les appareils.
async function cleAcces(s) {
  let site = await s.get("site", { type: "json" });
  if (!site) {
    site = { sel: crypto.randomBytes(32).toString("hex") };
    const res = await s.setJSON("site", site, { onlyIfNew: true });
    if (!res.modified) site = await s.get("site", { type: "json" });
  }
  return crypto.createHash("sha256").update(site.sel + "\0" + process.env.SITE_PASSWORD).digest("hex");
}
function egal(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function jetonAccesValide(jeton, cle) {
  const [exp, sig] = String(jeton || "").split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return egal(sig, signer("acces." + exp, cle));
}

function signer(exp, secret) {
  return crypto.createHmac("sha256", secret).update(String(exp)).digest("hex");
}
function creerJeton(auth) {
  const exp = Date.now() + DUREE_SESSION_MS;
  return `${exp}.${signer(exp, auth.secret)}`;
}
function jetonValide(jeton, auth) {
  if (!jeton) return false;
  const [exp, sig] = jeton.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const attendu = signer(exp, auth.secret);
  return sig.length === attendu.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(attendu));
}

// Lecture des données (créées au premier appel).
async function lireDonnees(s) {
  const r = await s.getWithMetadata("data", { type: "json" });
  if (r) {
    return { data: migrer(r.data), etag: r.etag };
  }
  const data = donneesInitiales();
  const res = await s.setJSON("data", data, { onlyIfNew: true });
  if (res.modified) return { data, etag: res.etag };
  const r2_ = await s.getWithMetadata("data", { type: "json" });
  return { data: r2_.data, etag: r2_.etag };
}

// Modification sûre même si deux appareils écrivent en même temps.
async function modifier(s, fn) {
  for (let i = 0; i < 6; i++) {
    const { data, etag } = await lireDonnees(s);
    const resultat = fn(data);
    const res = await s.setJSON("data", data, { onlyIfMatch: etag });
    if (res.modified) return { data, resultat };
    await new Promise((r) => setTimeout(r, 50 + Math.random() * 150));
  }
  throw new HttpError(409, "Trop de modifications simultanées, réessayez.");
}

// Les adresses e-mail ne sont envoyées qu'au gestionnaire connecté (route emailsMembres),
// de même que les stocks et prix d'achat (voir pourGestionnaire).
function publique({ mouvements, ...data }) {
  return { ...data, membres: data.membres.map(({ email, ...m }) => ({ ...m, aEmail: !!email })) };
}

function pourGestionnaire(data) {
  return { ...publique(data), mouvements: data.mouvements };
}

function trouverMembre(data, id) {
  const m = data.membres.find((x) => x.id === id);
  if (!m) throw new HttpError(404, "Membre introuvable.");
  return m;
}
function nomValide(v) {
  const nom = String(v || "").trim().slice(0, 60);
  if (!nom) throw new HttpError(400, "Nom vide.");
  return nom;
}
function trouverProduit(data, k) {
  const p = data.produits.find((x) => x.k === k);
  if (!p) throw new HttpError(404, "Article introuvable.");
  return p;
}
function catValide(v) {
  return String(v || "").trim().slice(0, 30);
}
function emojiValide(v) {
  return String(v || "").trim().slice(0, 8);
}
function syncPrix(d) {
  d.prix = Object.fromEntries(d.produits.map((p) => [p.k, p.prix]));
}
function emailsValides(v) {
  const liste = (Array.isArray(v) ? v : String(v || "").split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (liste.length > 5) throw new HttpError(400, "5 adresses maximum.");
  for (const e of liste) if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 120) throw new HttpError(400, "Adresse invalide : " + e);
  return liste;
}
function prixValide(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, "Prix invalide.");
  return r2(n);
}

/* ----- Stocks et prix d'achat -----
   Rien n'est décompté dans un compteur : on garde seulement les mouvements saisis par le gestionnaire, et la page
   calcule le stock (dernier comptage + achats - consommations ou paquets ouverts depuis). Annuler une consommation
   ou un mouvement remet donc le stock juste, sans autre traitement.
   { id, k: article, type, ts, qte?, prix? } ; type : "achat", "inventaire", "ouverture" (paquet de café) ou "prix".
   Quantités en unités, ou en kilos pour le café ; prix d'achat à l'unité, ou au kilo pour le café (le total payé y est ramené). */
const AU_KILO = ["cafe"];
function qteValide(v, k, min) {
  const n = Number(v), kilo = AU_KILO.includes(k);
  if (v === "" || v == null || !Number.isFinite(n) || n < 0 || (min && n === 0) || n > 10000) throw new HttpError(400, "Quantité invalide.");
  if (!kilo && !Number.isInteger(n)) throw new HttpError(400, "La quantité doit être un nombre entier.");
  const q = Math.round(n * 1000) / 1000;
  if (min && q === 0) throw new HttpError(400, "Quantité invalide.");
  return q;
}
function prixAchatValide(v) {
  const n = Number(v);
  if (v === "" || v == null || !Number.isFinite(n) || n < 0 || n > 1000) throw new HttpError(400, "Prix d'achat invalide.");
  return Math.round(n * 10000) / 10000; // 4 décimales : un lot de 24 à 10 € donne 0,4167 € pièce
}
function ajouterMouvement(d, type, k, champs) {
  trouverProduit(d, k);
  d.mouvements.push({ id: uid(), k, type, ...champs, ts: Date.now() });
}

// Parties des données touchées par chaque opération du gestionnaire (pour « Annuler la dernière action »).
const CLES_OP = {
  paiement: ["paiements"], confirmerSignalement: ["paiements", "signalements"], refuserSignalement: ["signalements"],
  annulerPaiement: ["paiements"], ajouterMembre: ["membres"], renommer: ["membres"], basculerGestionnaire: ["membres"],
  basculerActif: ["membres"], emailMembre: ["membres"], prix: ["produits", "prix"], ajouterProduit: ["produits", "prix"], modifierProduit: ["produits", "prix"],
  basculerProduit: ["produits", "prix"], deplacerProduit: ["produits", "prix"], reglagesEmail: ["reglages"],
  stockAchat: ["mouvements"], stockInventaire: ["mouvements"], stockOuverture: ["mouvements"], prixAchat: ["mouvements"], supprimerMouvement: ["mouvements"],
  restaurer: ["membres", "consos", "paiements", "signalements", "produits", "prix", "reglages", "mouvements"],
  restaurerSauvegarde: ["membres", "consos", "paiements", "signalements", "produits", "prix", "reglages", "mouvements"],
};
const LISTES_AVEC_ID = ["membres", "paiements", "signalements", "consos", "mouvements"];
const copie = (x) => JSON.parse(JSON.stringify(x === undefined ? null : x));
const RESTAURATIONS = ["restaurer", "restaurerSauvegarde"];

// Remet les parties touchées dans leur état d'avant, sans effacer ce que les membres ont ajouté entre-temps.
function defaire(d, a) {
  for (const k of a.cles) {
    const avant = a.avant[k];
    if (!LISTES_AVEC_ID.includes(k) || a.complet || !Array.isArray(avant)) { d[k] = copie(avant); continue; }
    const idsAvant = new Set(avant.map((x) => x.id));
    const ajoutes = new Set((a.idsApres[k] || []).filter((id) => !idsAvant.has(id)));
    const actuels = (d[k] || []).filter((x) => !ajoutes.has(x.id));
    const parId = new Map(actuels.map((x) => [x.id, x]));
    for (const x of avant) parId.set(x.id, copie(x));
    const ordre = [...avant.map((x) => x.id), ...actuels.map((x) => x.id).filter((id) => !idsAvant.has(id))];
    d[k] = ordre.map((id) => parId.get(id));
  }
}

// Opérations réservées au gestionnaire.
const OPS_ADMIN = {
  paiement(d, b) {
    trouverMembre(d, b.membreId);
    const montant = r2(Number(b.montant));
    if (!(montant > 0) || montant > 10000) throw new HttpError(400, "Montant invalide.");
    const pmt = { id: uid(), membreId: b.membreId, montant, ts: Date.now() };
    if (b.credit) pmt.credit = true;
    d.paiements.push(pmt);
  },
  confirmerSignalement(d, b) {
    const sg = d.signalements.find((x) => x.id === b.signalementId);
    if (!sg) throw new HttpError(404, "Signalement introuvable (déjà traité ?).");
    const montant = b.montant != null ? r2(Number(b.montant)) : sg.montant;
    if (!(montant > 0) || montant > 10000) throw new HttpError(400, "Montant invalide.");
    d.paiements.push({ id: uid(), membreId: sg.membreId, montant, ts: Date.now(), signale: true });
    d.signalements = d.signalements.filter((x) => x.id !== sg.id);
  },
  refuserSignalement(d, b) {
    d.signalements = d.signalements.filter((x) => x.id !== b.signalementId);
  },
  avatar(d, b) {
    trouverMembre(d, b.membreId).avatar = Date.now();
  },
  retirerAvatar(d, b) {
    delete trouverMembre(d, b.membreId).avatar;
  },
  annulerPaiement(d, b) {
    d.paiements = d.paiements.filter((p) => p.id !== b.paiementId);
  },
  ajouterMembre(d, b) {
    d.membres.push({ id: uid(), nom: nomValide(b.nom), gestionnaire: false, actif: true });
  },
  renommer(d, b) {
    trouverMembre(d, b.membreId).nom = nomValide(b.nom);
  },
  basculerGestionnaire(d, b) {
    const m = trouverMembre(d, b.membreId);
    m.gestionnaire = !m.gestionnaire;
  },
  basculerActif(d, b) {
    const m = trouverMembre(d, b.membreId);
    m.actif = !m.actif;
  },
  prix(d, b) {
    for (const p of d.produits) if (b[p.k] != null) p.prix = prixValide(b[p.k]);
    syncPrix(d);
  },
  ajouterProduit(d, b) {
    if (d.produits.length >= 30) throw new HttpError(400, "30 articles maximum.");
    d.produits.push({ k: "p" + uid(), nom: nomValide(b.nom).slice(0, 30), emoji: emojiValide(b.emoji), prix: prixValide(b.prix), cat: catValide(b.cat), actif: true });
    syncPrix(d);
  },
  modifierProduit(d, b) {
    const p = trouverProduit(d, b.k);
    p.nom = nomValide(b.nom).slice(0, 30);
    p.emoji = emojiValide(b.emoji);
    p.prix = prixValide(b.prix);
    if (b.cat !== undefined) p.cat = catValide(b.cat);
    syncPrix(d);
  },
  basculerProduit(d, b) {
    const p = trouverProduit(d, b.k);
    if (p.actif && d.produits.filter((x) => x.actif).length <= 1) throw new HttpError(400, "Il faut garder au moins un article.");
    p.actif = !p.actif;
  },
  deplacerProduit(d, b) {
    const i = d.produits.findIndex((x) => x.k === b.k), j = i + (b.sens < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= d.produits.length) return;
    [d.produits[i], d.produits[j]] = [d.produits[j], d.produits[i]];
  },
  stockAchat(d, b) {
    ajouterMouvement(d, "achat", b.k, { qte: qteValide(b.qte, b.k, true), prix: prixAchatValide(b.prix) });
  },
  stockInventaire(d, b) {
    ajouterMouvement(d, "inventaire", b.k, { qte: qteValide(b.qte, b.k, false) });
  },
  stockOuverture(d, b) {
    if (!AU_KILO.includes(b.k)) throw new HttpError(400, "Cet article n'est pas suivi au kilo.");
    ajouterMouvement(d, "ouverture", b.k, { qte: qteValide(b.qte, b.k, true) });
  },
  prixAchat(d, b) {
    ajouterMouvement(d, "prix", b.k, { prix: prixAchatValide(b.prix) });
  },
  supprimerMouvement(d, b) {
    if (!d.mouvements.some((x) => x.id === b.mouvementId)) throw new HttpError(404, "Mouvement introuvable.");
    d.mouvements = d.mouvements.filter((x) => x.id !== b.mouvementId);
  },
  restaurerSauvegarde(d, b) {
    OPS_ADMIN.restaurer(d, b);
  },
  reglagesEmail(d, b) {
    d.reglages.emails = emailsValides(b.emails);
    d.reglages.envoiAuto = !!b.envoiAuto;
    if (b.envoiMembres !== undefined) d.reglages.envoiMembres = !!b.envoiMembres;
    if (b.iban !== undefined) {
      const iban = String(b.iban || "").replace(/\s+/g, "").toUpperCase();
      if (iban && !/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) throw new HttpError(400, "IBAN invalide.");
      d.reglages.iban = iban;
    }
  },
  emailMembre(d, b) {
    const m = trouverMembre(d, b.membreId);
    const liste = emailsValides(b.email);
    if (liste.length > 1) throw new HttpError(400, "Une seule adresse par membre.");
    if (liste.length) m.email = liste[0]; else delete m.email;
  },
  restaurer(d, b) {
    const x = b.donnees;
    if (!x || !Array.isArray(x.membres) || !Array.isArray(x.consos) || !Array.isArray(x.paiements) || !x.prix)
      throw new HttpError(400, "Sauvegarde invalide.");
    const emails = new Map(d.membres.filter((m) => m.email).map((m) => [m.id, m.email]));
    d.membres = x.membres.map(({ aEmail, ...m }) => (m.email || !emails.has(m.id) ? m : { ...m, email: emails.get(m.id) }));
    d.consos = x.consos;
    d.paiements = x.paiements;
    d.prix = x.prix;
    d.signalements = Array.isArray(x.signalements) ? x.signalements : [];
    if (Array.isArray(x.produits)) d.produits = x.produits; else delete d.produits;
    if (x.reglages) d.reglages = x.reglages;
    if (Array.isArray(x.mouvements)) d.mouvements = x.mouvements; // une sauvegarde d'avant les stocks garde ceux en place
    migrer(d);
  },
};

export default async (req) => {
  try {
    const s = store();
    const route = new URL(req.url).pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};

    // ----- Verrou d'accès au site : rien n'est accessible sans le mot de passe du site. -----
    if (!process.env.SITE_PASSWORD) {
      throw new HttpError(503, "Mot de passe du site non configuré (variable SITE_PASSWORD sur Netlify).");
    }
    const cle = await cleAcces(s);
    if (route === "acces" && req.method === "POST") {
      const attendu = crypto.createHash("sha256").update(process.env.SITE_PASSWORD).digest();
      const donne = crypto.createHash("sha256").update(String(body.motDePasse || "")).digest();
      if (!crypto.timingSafeEqual(attendu, donne)) {
        await new Promise((r) => setTimeout(r, 1000)); // ralentit les essais au hasard
        throw new HttpError(401, "Mot de passe incorrect.");
      }
      const exp = Date.now() + DUREE_ACCES_MS;
      return json({ acces: `${exp}.${signer("acces." + exp, cle)}` });
    }
    if (!jetonAccesValide(req.headers.get("x-acces"), cle)) {
      return json({ erreur: "Accès verrouillé.", verrou: true }, 401);
    }

    // État complet (lecture libre sur la tablette).
    if (route === "etat" && req.method === "GET") {
      const { data } = await lireDonnees(s);
      const j = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      return json(j && jetonValide(j, await lireAuth(s)) ? pourGestionnaire(data) : publique(data));
    }

    // Un membre ajoute un café, une eau ou un soft. Prix et heure fixés par le serveur.
    if (route === "conso" && req.method === "POST") {
      const { data, resultat } = await modifier(s, (d) => {
        const m = trouverMembre(d, body.membreId);
        if (!m.actif) throw new HttpError(400, "Membre désactivé.");
        const produit = d.produits.find((x) => x.k === body.type && x.actif);
        if (!produit) throw new HttpError(400, "Cet article n'est plus proposé.");
        const prix = produit.prix;
        const c = { id: uid(), membreId: m.id, type: body.type, prix, ts: Date.now() };
        d.consos.push(c);
        return c;
      });
      return json({ etat: publique(data), conso: resultat });
    }

    // Un membre annule son dernier ajout (10 minutes max).
    if (route === "annuler" && req.method === "POST") {
      const { data } = await modifier(s, (d) => {
        const c = d.consos.find((x) => x.id === body.consoId && x.membreId === body.membreId);
        if (!c) throw new HttpError(404, "Consommation introuvable.");
        if (Date.now() - c.ts > DELAI_ANNULATION_MS) throw new HttpError(400, "Trop tard pour annuler.");
        d.consos = d.consos.filter((x) => x.id !== c.id);
      });
      return json({ etat: publique(data) });
    }

    // Un membre signale qu'il a payé : le gestionnaire devra confirmer.
    if (route === "signaler" && req.method === "POST") {
      const montant = r2(Number(body.montant));
      if (!(montant > 0) || montant > 10000) throw new HttpError(400, "Montant invalide.");
      const { data } = await modifier(s, (d) => {
        const m = trouverMembre(d, body.membreId);
        d.signalements = d.signalements.filter((x) => x.membreId !== m.id); // un seul signalement en attente par membre
        d.signalements.push({ id: uid(), membreId: m.id, montant, ts: Date.now() });
      });
      return json({ etat: publique(data) });
    }

    // Un membre annule son propre signalement tant qu'il n'est pas confirmé.
    if (route === "annulerSignalement" && req.method === "POST") {
      const { data } = await modifier(s, (d) => {
        d.signalements = d.signalements.filter((x) => !(x.membreId === body.membreId && x.id === body.signalementId));
      });
      return json({ etat: publique(data) });
    }

    const auth = await lireAuth(s);

    // Image d'un membre (lecture réservée aux appareils déverrouillés).
    if (route === "avatar" && req.method === "GET") {
      const id = new URL(req.url).searchParams.get("id") || "";
      const image = await s.get("avatar/" + id.replace(/[^a-z0-9]/gi, ""), { type: "text" });
      if (!image) throw new HttpError(404, "Pas d'image.");
      return new Response(JSON.stringify({ image }), {
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, max-age=31536000, immutable" },
      });
    }

    if (route === "info" && req.method === "GET") {
      return json({ mdpParDefaut: !!auth.parDefaut, emailPret: emailPret() });
    }

    if (route === "login" && req.method === "POST") {
      const ok = hashMdp(String(body.motDePasse || ""), auth.sel) === auth.hash;
      if (!ok) {
        await new Promise((r) => setTimeout(r, 800)); // ralentit les essais au hasard
        throw new HttpError(401, "Mot de passe incorrect.");
      }
      return json({ jeton: creerJeton(auth), mdpParDefaut: !!auth.parDefaut });
    }

    // Tout ce qui suit demande une connexion gestionnaire.
    const jeton = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!jetonValide(jeton, auth)) throw new HttpError(401, "Session expirée, reconnectez-vous.");

    if (route === "mdp" && req.method === "POST") {
      const nouveau = String(body.nouveau || "");
      if (nouveau.length < 4) throw new HttpError(400, "4 caractères minimum.");
      const sel = crypto.randomBytes(16).toString("hex");
      // Nouveau secret : toutes les autres sessions ouvertes sont déconnectées.
      const nouvelAuth = { sel, hash: hashMdp(nouveau, sel), secret: crypto.randomBytes(32).toString("hex"), parDefaut: false };
      await s.setJSON("auth", nouvelAuth);
      return json({ jeton: creerJeton(nouvelAuth) });
    }

    if (route === "envoyerRecap" && req.method === "POST") {
      const mk = /^\d{4}-\d{2}$/.test(String(body.mois)) ? body.mois : moisDe(Date.now());
      const { data } = await lireDonnees(s);
      try {
        const to = await envoyerRecap(data, mk, data.reglages.emails);
        return json({ envoyeA: to });
      } catch (e) {
        throw new HttpError(400, e.message);
      }
    }

    // E-mail de test : envoie le récapitulatif du mois en cours à une seule adresse, sans rien enregistrer.
    if (route === "envoyerTest" && req.method === "POST") {
      const to = emailsValides(body.to);
      if (to.length !== 1) throw new HttpError(400, "Indique une seule adresse.");
      const { data } = await lireDonnees(s);
      try {
        return json({ envoyeA: await envoyerRecap(data, moisDe(Date.now()), to) });
      } catch (e) {
        throw new HttpError(400, e.message);
      }
    }

    if (route === "emailsMembres" && req.method === "GET") {
      const { data } = await lireDonnees(s);
      return json({ emails: Object.fromEntries(data.membres.filter((m) => m.email).map((m) => [m.id, m.email])) });
    }
    if (route === "envoyerReleves" && req.method === "POST") {
      const mk = /^\d{4}-\d{2}$/.test(String(body.mois)) ? body.mois : moisPrecedent();
      const { data } = await lireDonnees(s);
      if (!emailPret()) throw new HttpError(400, "L'envoi d'e-mails n'est pas encore configuré sur Netlify (voir LISEZMOI).");
      if (body.membreId) {
        const m = trouverMembre(data, body.membreId);
        if (!m.email) throw new HttpError(400, "Pas d'adresse e-mail pour " + m.nom + ".");
        const tmp = { ...data, membres: [m] };
        return json(await envoyerReleves(tmp, mk));
      }
      return json(await envoyerReleves(data, mk));
    }
    if (route === "apercuReleve" && req.method === "POST") {
      const { data } = await lireDonnees(s);
      const mk = /^\d{4}-\d{2}$/.test(String(body.mois)) ? body.mois : moisPrecedent();
      return json(construireReleve(data, trouverMembre(data, body.membreId), mk));
    }

    if (route === "admin" && req.method === "POST") {
      const op = OPS_ADMIN[body.op];
      if (!op) throw new HttpError(400, "Opération inconnue.");
      // Images : le fichier est rangé à part, la fiche du membre garde juste un numéro de version.
      if (body.op === "avatar") {
        const { data: d0 } = await lireDonnees(s);
        trouverMembre(d0, body.membreId);
        const img = String(body.image || "");
        if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 600000)
          throw new HttpError(400, "Image invalide ou trop lourde.");
        await s.set("avatar/" + body.membreId, img);
      }
      if (body.op === "restaurerSauvegarde") {
        const x = await s.get("sauvegardes/" + String(body.date || "").replace(/[^0-9-]/g, ""), { type: "json" });
        if (!x) throw new HttpError(404, "Sauvegarde introuvable.");
        body.donnees = x;
      }
      if (body.op === "retirerAvatar") await s.delete("avatar/" + String(body.membreId || "").replace(/[^a-z0-9]/gi, ""));
      const cles = CLES_OP[body.op];
      let trace = null;
      const { data } = await modifier(s, (d) => {
        const avant = cles ? Object.fromEntries(cles.map((k) => [k, copie(d[k])])) : null;
        op(d, body);
        if (cles) {
          trace = { cles, avant, complet: RESTAURATIONS.includes(body.op),
            idsApres: Object.fromEntries(cles.filter((k) => LISTES_AVEC_ID.includes(k)).map((k) => [k, (d[k] || []).map((x) => x.id)])) };
          d.derniereAction = { libelle: String(body.libelle || body.op).slice(0, 120), ts: Date.now() };
        } else delete d.derniereAction;
      });
      if (trace) await s.setJSON("annuler", { ...trace, ts: data.derniereAction.ts });
      return json({ etat: pourGestionnaire(data) });
    }

    if (route === "annulerDerniere" && req.method === "POST") {
      const a = await s.get("annuler", { type: "json" });
      const { data } = await modifier(s, (d) => {
        if (!a || !d.derniereAction || d.derniereAction.ts !== a.ts) throw new HttpError(400, "Rien à annuler.");
        defaire(d, a);
        migrer(d);
        delete d.derniereAction;
      });
      await s.delete("annuler");
      return json({ etat: pourGestionnaire(data) });
    }

    // Sauvegardes automatiques (une par semaine, les 8 dernières sont gardées).
    if (route === "sauvegardes" && req.method === "GET") {
      const { blobs } = await s.list({ prefix: "sauvegardes/" });
      return json({ sauvegardes: blobs.map((b) => b.key.slice("sauvegardes/".length)).sort().reverse() });
    }
    if (route === "sauvegarde" && req.method === "GET") {
      const cle = String(new URL(req.url).searchParams.get("date") || "").replace(/[^0-9-]/g, "");
      const x = await s.get("sauvegardes/" + cle, { type: "json" });
      if (!x) throw new HttpError(404, "Sauvegarde introuvable.");
      return json({ donnees: x });
    }

    throw new HttpError(404, "Route inconnue.");
  } catch (e) {
    if (e instanceof HttpError) return json({ erreur: e.message }, e.status);
    console.error(e);
    return json({ erreur: "Erreur serveur." }, 500);
  }
};

export const config = { path: "/api/*" };
