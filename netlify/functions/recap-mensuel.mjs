// Envoi automatique du récapitulatif du mois écoulé, le 1er de chaque mois vers 8 h (heure de Paris).
import { getStore } from "@netlify/blobs";
import { migrer, moisPrecedent, envoyerRecap, emailPret } from "../lib/recap.mjs";

export default async () => {
  const s = getStore({ name: "popotte", consistency: "strong" });
  const r = await s.getWithMetadata("data", { type: "json" });
  if (!r) return;
  const data = migrer(r.data);
  const mk = moisPrecedent();
  const g = data.reglages;
  if (!g.envoiAuto || !g.emails.length || !emailPret() || g.dernierEnvoiAuto === mk) return;
  await envoyerRecap(data, mk, g.emails);
  // Note l'envoi pour ne pas l'envoyer deux fois.
  for (let i = 0; i < 5; i++) {
    const x = await s.getWithMetadata("data", { type: "json" });
    const d = migrer(x.data);
    d.reglages.dernierEnvoiAuto = mk;
    const res = await s.setJSON("data", d, { onlyIfMatch: x.etag });
    if (res.modified) break;
  }
  console.log("Récap", mk, "envoyé");
};

// 7 h UTC = 8 h à Paris en hiver, 9 h en été.
export const config = { schedule: "0 7 1 * *" };
