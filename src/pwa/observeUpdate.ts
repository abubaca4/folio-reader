const STALL_TIMEOUT_MS = 30_000;

export interface UpdateProgress {
  completed: number;
  total: number;
}

export type UpdateState = UpdateProgress | 'installing' | null;

function isProgress(data: unknown): data is UpdateProgress {
  if (!data || typeof data !== 'object' || !('completed' in data) || !('total' in data)) {
    return false;
  }
  const { completed, total } = data;
  return (
    typeof completed === 'number' &&
    typeof total === 'number' &&
    Number.isSafeInteger(completed) &&
    Number.isSafeInteger(total) &&
    completed >= 0 &&
    total > 0 &&
    completed <= total
  );
}

function watchProgress(worker: ServiceWorker, show: (state: UpdateState) => void) {
  if (typeof MessageChannel !== 'function') return;
  const { port1, port2 } = new MessageChannel();
  let latest: UpdateProgress | undefined;
  let timeout: ReturnType<typeof setTimeout>;
  let stopped = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    port1.close();
    show(null);
  }

  function renewTimeout() {
    if (stopped) return;
    clearTimeout(timeout);
    timeout = setTimeout(stop, STALL_TIMEOUT_MS);
  }

  port1.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (stopped || !isProgress(data)) return;
    if (latest && (data.total !== latest.total || data.completed <= latest.completed)) return;
    latest = data;
    renewTimeout();
    show(data);
  };
  port1.onmessageerror = stop;
  show('installing');
  renewTimeout();
  try {
    worker.postMessage('folio-update-progress', [port2]);
  } catch {
    port2.close();
    stop();
  }
  return { stop, renewTimeout };
}

function watchWorker(
  worker: ServiceWorker,
  show: (state: UpdateState) => void,
  reload: () => void
): () => void {
  const progress = watchProgress(worker, show);

  function stop() {
    worker.removeEventListener('statechange', onStateChange);
    progress?.stop();
  }

  function onStateChange() {
    if (worker.state === 'redundant') stop();
    else {
      progress?.renewTimeout();
      if (worker.state === 'activated') {
        worker.removeEventListener('statechange', onStateChange);
        // Workbox can stop observing after an external update fails.
        reload();
      }
    }
  }

  worker.addEventListener('statechange', onStateChange);
  return stop;
}

export function observeUpdate(
  registration: ServiceWorkerRegistration,
  serviceWorker: ServiceWorkerContainer,
  show: (state: UpdateState) => void,
  reload: () => void
): () => void {
  let observedWorker: ServiceWorker | null = null;
  let stopWatching: (() => void) | undefined;

  function inspectInstalling() {
    const worker = registration.installing;
    const current = serviceWorker.controller;
    if (!current || !worker || worker === current || worker === observedWorker) return;
    stopWatching?.();
    observedWorker = worker;
    if (worker.state !== 'redundant') {
      stopWatching = watchWorker(worker, show, reload);
    }
  }

  registration.addEventListener('updatefound', inspectInstalling);
  inspectInstalling();
  return () => {
    registration.removeEventListener('updatefound', inspectInstalling);
    stopWatching?.();
  };
}
