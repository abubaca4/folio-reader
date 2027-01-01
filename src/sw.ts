import { clientsClaim, type WorkboxPlugin } from 'workbox-core';
import { cleanupOutdatedCaches, PrecacheController, PrecacheRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';

declare const self: ServiceWorkerGlobalScope;

const manifest = self.__WB_MANIFEST;
const shell = new PrecacheController();
shell.addToCacheList(manifest);

const observers = new Set<MessagePort>();
const remaining = new Set<string>();
let total = 0;
let completed = 0;
let reportingStopped = false;
let lastReportedPercent = 0;

function sendProgress(port: MessagePort) {
  try {
    port.postMessage({ completed, total });
  } catch {
    // A disconnected observer must not interrupt installation.
    observers.delete(port);
    port.close();
  }
}

function stopReporting() {
  reportingStopped = true;
  for (const port of observers) port.close();
  observers.clear();
}

self.addEventListener('message', (event) => {
  if (event.data !== 'folio-update-progress') return;
  const port = event.ports[0];
  if (!port) return;
  const { source } = event;
  if (!source || !('url' in source) || !source.url.startsWith(self.registration.scope)) {
    port.close();
    return;
  }
  observers.add(port);
  if (total > 0) sendProgress(port);
  if (reportingStopped) stopReporting();
});

const progressPlugin: WorkboxPlugin = {
  handlerDidComplete: async ({ request, response, error }) => {
    if (reportingStopped || !response || error || !remaining.delete(request.url)) return;
    completed++;
    const percent = Math.floor((completed * 100) / total);
    if (percent === lastReportedPercent) return;
    lastReportedPercent = percent;
    for (const port of observers) sendProgress(port);
    if (completed === total) stopReporting();
  },
};

async function prepareProgress() {
  try {
    const cache = await self.caches.open(shell.strategy.cacheName);
    const cachedKeys = new Set((await cache.keys()).map(({ url }) => url));
    for (const [url, key] of shell.getURLsToCacheKeys()) {
      if (!cachedKeys.has(key)) remaining.add(url);
    }
  } catch {
    // Install through Workbox even when the progress estimate is unavailable.
    stopReporting();
    return;
  }
  total = remaining.size;
  if (!total) stopReporting();
  else for (const port of observers) sendProgress(port);
}

async function installShell(event: ExtendableEvent) {
  await prepareProgress();
  // Workbox installs one URL at a time per controller. Share its default cache
  // and keep at most four requests in flight, even on a cold install.
  const installers = Array.from(
    { length: 4 },
    () => new PrecacheController({ plugins: [progressPlugin] })
  );
  manifest.forEach((entry, index) => {
    installers[index % installers.length]!.addToCacheList([entry]);
  });
  await Promise.all(installers.map((installer) => installer.install(event)));
}

self.addEventListener('install', (event) => {
  // Keep the event alive while the cache snapshot is taken and all groups install.
  event.waitUntil(installShell(event).finally(stopReporting));
});

// Only the full manifest may prune the shared cache or serve requests.
self.addEventListener('activate', shell.activate);
registerRoute(new PrecacheRoute(shell));
cleanupOutdatedCaches();
void self.skipWaiting();
clientsClaim();
