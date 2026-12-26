import { clientsClaim, type WorkboxPlugin } from 'workbox-core';
import { cleanupOutdatedCaches, PrecacheController, PrecacheRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';

declare const self: ServiceWorkerGlobalScope;

const manifest = self.__WB_MANIFEST;
const shell = new PrecacheController();
shell.addToCacheList(manifest);

const total = shell.getURLsToCacheKeys().size;
const completed = new Set<string>();
const observers = new Set<MessagePort>();
let reportingStopped = false;
let lastReportedPercent = 0;

function sendProgress(port: MessagePort) {
  try {
    port.postMessage({ completed: completed.size, total });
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
  sendProgress(port);
  if (reportingStopped || completed.size === total) stopReporting();
});

const progressPlugin: WorkboxPlugin = {
  handlerDidComplete: async ({ request, response, error }) => {
    // Workbox reaches this hook for both cache hits and completed cache writes.
    if (reportingStopped || !response || error || completed.has(request.url)) return;
    completed.add(request.url);
    const percent = Math.floor((completed.size * 100) / total);
    if (percent === lastReportedPercent) return;
    lastReportedPercent = percent;
    for (const port of observers) sendProgress(port);
    if (completed.size === total) stopReporting();
  },
};

self.addEventListener('install', (event) => {
  // Workbox installs one URL at a time per controller. Share its default cache
  // and keep at most four requests in flight, even on a cold install.
  const installers = Array.from(
    { length: 4 },
    () => new PrecacheController({ plugins: [progressPlugin] })
  );
  manifest.forEach((entry, index) => {
    installers[index % installers.length]!.addToCacheList([entry]);
  });
  // Each install calls event.waitUntil. Any failed group blocks activation.
  for (const installer of installers) void installer.install(event).catch(stopReporting);
});

// Only the full manifest may prune the shared cache or serve requests.
self.addEventListener('activate', shell.activate);
registerRoute(new PrecacheRoute(shell));
cleanupOutdatedCaches();
void self.skipWaiting();
clientsClaim();
