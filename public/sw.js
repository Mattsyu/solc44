// Service worker minimal : il permet d'installer la popotte sur l'écran d'accueil (plein écran).
// Il ne met rien en cache : tout vient toujours du serveur.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  if (e.request.mode === "navigate") e.respondWith(fetch(e.request));
});
