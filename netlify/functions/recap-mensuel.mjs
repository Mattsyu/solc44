// Envoi automatique du récapitulatif du mois écoulé, le 1er de chaque mois vers 8 h (heure de Paris).
import { getStore } from "@netlify/blobs";
import { migrer, moisPrecedent, envoyerRecap, envoyerReleves, emailPret } from "../lib/recap.mjs";

export default async () => {
  const s = getStore({ name: "popotte", consistency: "strong" });
  const r = await s.getWithMetadata("data", { type: "json" });
  if (!r) return;
  const data = migrer(r.data);
  const mk = moisPrecedent();
  const g = data.reglages;
  if (!emailPret()) return;
  const aFaire = {
    recap: g.envoiAuto && g.emails.length && g.dernierEnvoiAuto !== mk,
    releves: g.envoiMembres && g.dernierEnvoiMembres !== mk,
  };
  if (aFaire.recap) await envoyerRecap(data, mk, g.emails).catch((e) => console.error("Récap", e.message));
  if (aFaire.releves) { const r = await envoyerReleves(data, mk); console.log("Relevés", mk, r); }
  // Note les envois pour ne pas les refaire.
  for (let i = 0; i < 5; i++) {
    const x = await s.getWithMetadata("data", { type: "json" });
    const d = migrer(x.data);
    if (aFaire.recap) d.reglages.dernierEnvoiAuto = mk;
    if (aFaire.releves) d.reglages.dernierEnvoiMembres = mk;
    const res = await s.setJSON("data", d, { onlyIfMatch: x.etag });
    if (res.modified) break;
  }
  console.log("Envois du", mk, "terminés");
};

// 7 h UTC = 8 h à Paris en hiver, 9 h en été.
export const config = { schedule: "0 7 1 * *" };
