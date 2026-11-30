// Sauvegarde automatique des données de la popotte, chaque lundi vers 4 h (heure de Paris).
// Les 8 dernières sauvegardes sont gardées ; on peut les restaurer ou les télécharger dans Gestionnaire > Réglages.
import { getStore } from "@netlify/blobs";

const A_GARDER = 8;

export default async () => {
  const s = getStore({ name: "popotte", consistency: "strong" });
  const data = await s.get("data", { type: "json" });
  if (!data) return;
  const date = new Date().toISOString().slice(0, 10); // ex. 2026-12-07
  await s.setJSON("sauvegardes/" + date, data);
  const { blobs } = await s.list({ prefix: "sauvegardes/" });
  const cles = blobs.map((b) => b.key).sort().reverse();
  for (const k of cles.slice(A_GARDER)) await s.delete(k);
  console.log("Sauvegarde", date, "faite,", Math.min(cles.length, A_GARDER), "gardées");
};

// 3 h UTC le lundi.
export const config = { schedule: "0 3 * * 1" };
