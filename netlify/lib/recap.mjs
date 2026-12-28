// Récapitulatif mensuel des consommations et envoi par e-mail (Brevo).
// Deux façons d'envoyer (variables d'environnement Netlify) :
//  - un compte Gmail dédié : GMAIL_USER + GMAIL_APP_PASSWORD (mot de passe d'application) ;
//  - ou Brevo : BREVO_API_KEY + EMAIL_FROM.
// Utilisé par la fonction /api (bouton « Envoyer par mail ») et par l'envoi automatique du 1er du mois.

const PRODUITS_DEFAUT = [
  { k: "cafe", nom: "Café", emoji: "☕" },
  { k: "eau", nom: "Eau", emoji: "💧" },
  { k: "soft", nom: "Soft", emoji: "🥤" },
];

// Nouvelle carte (décembre 2026), appliquée une seule fois :
// « Eau » et « Soft » deviennent « Eau » et « Soda » dans la catégorie Boissons (mêmes prix),
// et la catégorie Gourmandises est créée. Les clés sont fixes pour que le résultat soit
// identique tant que les données n'ont pas encore été réenregistrées.
const BOISSONS = "🥤 Boissons", GOURMANDISES = "🍫 Gourmandises";
const NOUVELLES_GOURMANDISES = [
  { k: "kitkat", nom: "KitKat", emoji: "🍫", prix: 0.5 },
  { k: "mms", nom: "M&M's", emoji: "🍬", prix: 0.5 },
  { k: "balisto", nom: "Balisto", emoji: "🍪", prix: 0.4 },
  { k: "barre", nom: "Barre énergétique", emoji: "⚡", prix: 0.5 },
  { k: "bueno", nom: "Kinder Bueno", emoji: "🍫", prix: 1 },
];
function carteDecembre2026(data) {
  data.versionCarte ||= 0;
  if (data.versionCarte >= 1) return;
  const eau = data.produits.find((p) => p.k === "eau"), soft = data.produits.find((p) => p.k === "soft");
  if (eau) Object.assign(eau, { nom: "Eau", emoji: "💧", cat: BOISSONS });
  if (soft) Object.assign(soft, { nom: "Soda", emoji: "🥤", cat: BOISSONS });
  for (const g of NOUVELLES_GOURMANDISES)
    if (!data.produits.some((p) => p.k === g.k)) data.produits.push({ ...g, cat: GOURMANDISES, actif: true });
  data.versionCarte = 1;
}

// Complète les anciennes données (avant la liste de produits modifiable).
export function migrer(data) {
  data.signalements ||= [];
  data.mouvements ||= []; // stocks et prix d'achat (réservé au gestionnaire)
  data.reglages ||= { emails: [], envoiAuto: true };
  if (data.reglages.envoiMembres === undefined) data.reglages.envoiMembres = true;
  if (!Array.isArray(data.produits)) {
    const prix = data.prix || {};
    data.produits = PRODUITS_DEFAUT.filter((p) => typeof prix[p.k] === "number").map((p) => ({ ...p, prix: prix[p.k], actif: true }));
  }
  carteDecembre2026(data);
  data.prix = Object.fromEntries(data.produits.map((p) => [p.k, p.prix]));
  return data;
}

const fmtMois = new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit" });
export const moisDe = (ts) => fmtMois.format(new Date(ts)).slice(0, 7); // "2026-11"
export const moisPrecedent = (ts = Date.now()) => {
  const [y, m] = moisDe(ts).split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
};
export const libelleMois = (mk) => {
  const [y, m] = mk.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("fr-FR", { month: "long", year: "numeric", timeZone: "UTC" });
};

const r2 = (n) => Math.round(n * 100) / 100;
const euro = (n) => r2(n).toFixed(2).replace(".", ",") + " €";
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function construireRecap(data, mk) {
  const consosMois = data.consos.filter((c) => moisDe(c.ts) === mk);
  const produits = data.produits.filter((p) => p.actif || consosMois.some((c) => c.type === p.k));
  const solde = (id) =>
    r2(data.consos.filter((c) => c.membreId === id).reduce((s, c) => s + c.prix, 0) -
       data.paiements.filter((p) => p.membreId === id).reduce((s, p) => s + p.montant, 0));
  const lignes = data.membres
    .map((m) => {
      const cs = consosMois.filter((c) => c.membreId === m.id);
      const paye = data.paiements.filter((p) => p.membreId === m.id && moisDe(p.ts) === mk).reduce((s, p) => s + p.montant, 0);
      return { nom: m.nom, actif: m.actif, n: produits.map((p) => cs.filter((c) => c.type === p.k).length), montant: cs.reduce((s, c) => s + c.prix, 0), paye, solde: solde(m.id) };
    })
    .filter((l) => l.actif || l.montant || l.paye)
    .sort((a, b) => a.nom.localeCompare(b.nom, "fr"));
  const tot = { n: produits.map((_, i) => lignes.reduce((s, l) => s + l.n[i], 0)), montant: lignes.reduce((s, l) => s + l.montant, 0), paye: lignes.reduce((s, l) => s + l.paye, 0) };

  const num = (v) => r2(v).toFixed(2).replace(".", ",");
  const rows = [
    ["Membre", ...produits.map((p) => p.nom), "Montant du mois (€)", "Payé ce mois (€)", "Solde actuel (€, négatif = crédit)"],
    ...lignes.map((l) => [l.nom, ...l.n, num(l.montant), num(l.paye), num(l.solde)]),
    ["Total", ...tot.n, num(tot.montant), num(tot.paye), ""],
  ];
  const csv = "﻿" + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(";")).join("\r\n");

  const td = 'style="padding:6px 10px;border-bottom:1px solid #e4d9cc;text-align:right"';
  const tdl = 'style="padding:6px 10px;border-bottom:1px solid #e4d9cc;text-align:left"';
  const html = `<div style="font-family:Arial,sans-serif;color:#2a1e17">
<h2 style="color:#6b4226">☕ Popotte café — ${esc(libelleMois(mk))}</h2>
<table style="border-collapse:collapse;font-size:14px">
<tr><th ${tdl}>Membre</th>${produits.map((p) => `<th ${td}>${esc(p.emoji || "")} ${esc(p.nom)}</th>`).join("")}<th ${td}>Montant du mois</th><th ${td}>Payé ce mois</th><th ${td}>Solde actuel</th></tr>
${lignes.map((l) => `<tr><td ${tdl}>${esc(l.nom)}</td>${l.n.map((v) => `<td ${td}>${v}</td>`).join("")}<td ${td}>${euro(l.montant)}</td><td ${td}>${euro(l.paye)}</td><td ${td}><b>${l.solde < 0 ? "Crédit " + euro(-l.solde) : euro(l.solde)}</b></td></tr>`).join("\n")}
<tr><th ${tdl}>Total</th>${tot.n.map((v) => `<th ${td}>${v}</th>`).join("")}<th ${td}>${euro(tot.montant)}</th><th ${td}>${euro(tot.paye)}</th><th ${td}></th></tr>
</table>
<p style="font-size:12px;color:#7a6a5e">Le fichier CSV joint s'ouvre avec Excel. Envoyé automatiquement par la popotte.</p></div>`;
  return { csv, html, sujet: `Popotte café — récapitulatif ${libelleMois(mk)}`, nomFichier: `popotte-${mk}.csv` };
}

const gmailPret = () => !!(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
const brevoPret = () => !!(process.env.BREVO_API_KEY && process.env.EMAIL_FROM);
export const emailPret = () => gmailPret() || brevoPret();

// Envoi générique : { to: [...], sujet, html?, texte?, pieces?: [{ nom, contenu, type }] }
async function envoyer({ to, sujet, html, texte, pieces = [] }) {
  if (!emailPret()) throw new Error("L'envoi d'e-mails n'est pas encore configuré sur Netlify (voir LISEZMOI).");
  // Brevo passe en premier s'il est configuré (pas besoin de mot de passe d'application Gmail).
  if (gmailPret() && !brevoPret()) {
    const { default: nodemailer } = await import("nodemailer");
    const t = nodemailer.createTransport({ service: "gmail", auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD.replace(/\s+/g, "") } });
    try {
      await t.sendMail({
        from: { name: "Popotte café", address: process.env.GMAIL_USER },
        to, subject: sujet, html, text: texte,
        attachments: pieces.map((x) => ({ filename: x.nom, content: x.contenu, contentType: x.type })),
      });
    } catch (e) {
      console.error("Gmail", e && e.message);
      throw new Error("Gmail a refusé l'envoi. Vérifiez l'adresse Gmail et le mot de passe d'application dans Netlify.");
    }
    return to;
  }
  const corps = {
    sender: { email: process.env.EMAIL_FROM, name: "Popotte café" },
    to: to.map((email) => ({ email })),
    subject: sujet,
  };
  if (html) corps.htmlContent = html;
  if (texte) corps.textContent = texte;
  if (pieces.length) corps.attachment = pieces.map((x) => ({ name: x.nom, content: Buffer.from(x.contenu, "utf8").toString("base64") }));
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(corps),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    console.error("Brevo", res.status, t);
    throw new Error("Le service d'e-mail a refusé l'envoi (" + res.status + "). Vérifiez la clé Brevo et l'adresse d'expéditeur.");
  }
  return to;
}

export async function envoyerRecap(data, mk, destinataires) {
  const to = (destinataires || []).filter(Boolean);
  if (!to.length) throw new Error("Aucune adresse de destination enregistrée.");
  const r = construireRecap(data, mk);
  return envoyer({ to, sujet: r.sujet, html: r.html, pieces: [{ nom: r.nomFichier, contenu: r.csv, type: "text/csv; charset=utf-8" }] });
}

/* ---------- Relevé personnel (texte simple), envoyé à chaque membre ---------- */
const fmtJour = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" });
const fmtDateLongue = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "numeric", month: "long", year: "numeric" });

export function construireReleve(data, m, mk, maintenant = Date.now()) {
  const produits = new Map((data.produits || []).map((p) => [p.k, p]));
  const cs = data.consos.filter((c) => c.membreId === m.id && moisDe(c.ts) === mk);
  const ps = data.paiements.filter((p) => p.membreId === m.id && moisDe(p.ts) === mk).sort((a, b) => a.ts - b.ts);
  const solde = r2(data.consos.filter((c) => c.membreId === m.id).reduce((s, c) => s + c.prix, 0) -
    data.paiements.filter((p) => p.membreId === m.id).reduce((s, p) => s + p.montant, 0));
  // Regroupe par article et par prix (un prix peut avoir changé dans le mois).
  const groupes = new Map();
  for (const c of cs) {
    const cle = c.type + "|" + c.prix;
    const g = groupes.get(cle) || { nom: (produits.get(c.type) || {}).nom || c.type, prix: c.prix, n: 0 };
    g.n++; groupes.set(cle, g);
  }
  const total = cs.reduce((s, c) => s + c.prix, 0);
  const gest = data.membres.filter((x) => x.gestionnaire && x.actif).map((x) => x.nom).join(" ou ") || "le gestionnaire";
  const L = [];
  L.push(`Bonjour ${m.nom},`, "", `Voici ton relevé de la popotte café pour ${libelleMois(mk)}.`, "");
  L.push("CONSOMMATIONS DU MOIS");
  if (groupes.size) {
    for (const g of groupes.values()) L.push(`  - ${g.nom} : ${g.n} × ${euro(g.prix)} = ${euro(g.n * g.prix)}`);
    L.push(`  Total du mois : ${euro(total)}`);
  } else L.push("  Aucune consommation ce mois-ci.");
  L.push("", "PAIEMENTS ET CRÉDITS DU MOIS");
  if (ps.length) for (const p of ps) L.push(`  - ${fmtJour.format(new Date(p.ts))} : ${p.credit ? "crédit ajouté" : "paiement"} de ${euro(p.montant)}`);
  else L.push("  Aucun.");
  L.push("", `TON SOLDE AU ${fmtDateLongue.format(new Date(maintenant)).toUpperCase()}`);
  const iban = ((data.reglages && data.reglages.iban) || "").replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim();
  if (solde > 0) {
    L.push(`  Reste à payer : ${euro(solde)}`, "", "POUR PAYER");
    if (iban) L.push(`  - Par virement : IBAN ${iban}`, `    (indique « Popotte ${m.nom} » dans le libellé)`);
    L.push(`  - ${iban ? "Ou en" : "En"} espèces : donne l'argent à ${gest}.`, "", "Une fois payé, appuie sur « J'ai payé » sur la tablette.");
  }
  else if (solde < 0) L.push(`  Crédit restant : ${euro(-solde)}`, "", "Tes prochaines consommations seront déduites de ce crédit.");
  else L.push("  Tu es à jour. Merci !");
  L.push("", "Bonne journée,", "La popotte café", "", "--", `Message automatique envoyé le 1er de chaque mois. Pour toute question, adresse-toi à ${gest}.`);
  return { sujet: `Popotte café — ton relevé de ${libelleMois(mk)}`, texte: L.join("\n") };
}

// Envoie à chaque membre actif qui a une adresse son relevé du mois. Renvoie le nombre d'envois et les échecs.
export async function envoyerReleves(data, mk) {
  let envoyes = 0; const echecs = [];
  for (const m of data.membres) {
    if (!m.actif || !m.email) continue;
    const r = construireReleve(data, m, mk);
    try { await envoyer({ to: [m.email], sujet: r.sujet, texte: r.texte }); envoyes++; }
    catch (e) { echecs.push(m.nom); console.error("Relevé", m.nom, e.message); }
  }
  return { envoyes, echecs };
}
