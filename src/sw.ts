import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, PrecacheController, PrecacheRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';

declare const self: ServiceWorkerGlobalScope;

const manifest = self.__WB_MANIFEST;
const shell = new PrecacheController();
shell.addToCacheList(manifest);

self.addEventListener('install', (event) => {
  // Workbox installs one URL at a time per controller. Share its default cache
  // and keep at most four requests in flight, even on a cold install.
  const installers = Array.from({ length: 4 }, () => new PrecacheController());
  manifest.forEach((entry, index) => {
    installers[index % installers.length]!.addToCacheList([entry]);
  });
  // Each install calls event.waitUntil. Any failed group blocks activation.
  for (const installer of installers) void installer.install(event);
});

// Only the full manifest may prune the shared cache or serve requests.
self.addEventListener('activate', shell.activate);
registerRoute(new PrecacheRoute(shell));
cleanupOutdatedCaches();
void self.skipWaiting();
clientsClaim();
