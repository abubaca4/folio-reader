import { afterEach, expect, it, vi } from 'vitest';
import type { PrecacheController } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';

vi.mock('workbox-routing', async (load) => ({
  ...(await load<typeof import('workbox-routing')>()),
  registerRoute: vi.fn(),
}));

const scope = new URL('/folio/', location.href).href;
const installResult = { updatedURLs: [], notUpdatedURLs: [] };

function cacheRequest(file: number, revision?: string) {
  const url = new URL(`file-${file}.js`, location.href);
  if (revision) url.searchParams.set('__WB_REVISION__', revision);
  return new Request(url);
}

async function setupWorker(fileCount = 19, keys = async (): Promise<Request[]> => []) {
  vi.resetModules();
  vi.mocked(registerRoute).mockClear();
  const { PrecacheController } = await import('workbox-precaching');
  const manifest = Array.from({ length: fileCount }, (_, i) => ({
    url: `file-${i}.js`,
    revision: i % 2 ? null : 'v2',
  }));
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let finishInstall!: () => void;
  let failInstall!: (error: Error) => void;
  const pendingInstall = new Promise<typeof installResult>((resolve, reject) => {
    finishInstall = () => resolve(installResult);
    failInstall = reject;
  });
  const install = vi.spyOn(PrecacheController.prototype, 'install').mockImplementation(() => {
    if (install.mock.calls.length === 4) markStarted();
    return install.mock.calls.length === 1 ? pendingInstall : Promise.resolve(installResult);
  });
  const activate = vi
    .spyOn(PrecacheController.prototype, 'activate')
    .mockResolvedValue({ deletedCacheRequests: [] });
  const worker = new EventTarget();
  const open = vi.fn(async () => ({ keys }));
  vi.stubGlobal(
    'self',
    Object.assign(worker, {
      __WB_MANIFEST: manifest,
      skipWaiting: vi.fn(),
      registration: { scope },
      clients: { claim: vi.fn() },
      caches: { keys: async () => [], open },
    })
  );
  await import('./sw');
  const waitUntil = vi.fn<(promise: Promise<void>) => void>();
  const event = Object.assign(new Event('install'), { waitUntil }) as ExtendableEvent;
  worker.dispatchEvent(event);
  expect(waitUntil).toHaveBeenCalledOnce();
  const installation = waitUntil.mock.calls[0]![0];
  const groups = install.mock.contexts as PrecacheController[];
  return {
    worker,
    event,
    install,
    activate,
    groups,
    manifest,
    open,
    installation,
    started,
    finishInstall,
    failInstall,
  };
}

function subscribe(worker: EventTarget, url = scope, data = 'folio-update-progress') {
  const port = { postMessage: vi.fn(), close: vi.fn() };
  worker.dispatchEvent(
    Object.assign(new Event('message'), { data, source: { url }, ports: [port] })
  );
  return port;
}

function completeFile(
  controller: PrecacheController,
  event: ExtendableEvent,
  response?: Response,
  error?: Error
) {
  const [url] = controller.getURLsToCacheKeys().keys();
  const progress = controller.strategy.plugins.find((plugin) => plugin.handlerDidComplete)!;
  return progress.handlerDidComplete!({ event, request: new Request(url!), response, error });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('installs the shell in four disjoint groups but activates and routes the full manifest', async () => {
  const state = await setupWorker();
  const { worker, event, install, activate, groups, manifest, open } = state;
  await state.started;
  expect(install).toHaveBeenCalledTimes(4);
  const keys = (controller: PrecacheController) => [...controller.getURLsToCacheKeys().values()];
  expect(groups.map((group) => keys(group).length)).toEqual([5, 5, 5, 4]);
  expect(install.mock.calls.every(([arg]) => arg === event)).toBe(true);
  worker.dispatchEvent(Object.assign(new Event('activate'), { waitUntil: vi.fn() }));
  expect(activate).toHaveBeenCalledOnce();
  const shell = activate.mock.contexts[0] as PrecacheController;
  expect(open).toHaveBeenCalledExactlyOnceWith(shell.strategy.cacheName);
  expect(groups.flatMap(keys).sort()).toEqual(keys(shell).sort());
  expect(keys(shell)).toHaveLength(manifest.length);
  expect(vi.mocked(registerRoute).mock.calls[0]?.[0]).toMatchObject({ handler: shell.strategy });
  state.finishInstall();
  await state.installation;
});

it('reports completed files across groups and sends a current snapshot to late observers', async () => {
  const { worker, event, groups, started, finishInstall, installation } = await setupWorker(4);
  await started;
  const first = subscribe(worker);
  expect(first.postMessage).toHaveBeenLastCalledWith({ completed: 0, total: 4 });

  await completeFile(groups[0]!, event);
  await completeFile(groups[0]!, event, new Response(), new Error('cache write failed'));
  expect(first.postMessage).toHaveBeenCalledOnce();

  await completeFile(groups[0]!, event, new Response());
  await completeFile(groups[0]!, event, new Response());
  expect(first.postMessage).toHaveBeenCalledTimes(2);
  expect(first.postMessage).toHaveBeenLastCalledWith({ completed: 1, total: 4 });
  const late = subscribe(worker);
  expect(late.postMessage).toHaveBeenLastCalledWith({ completed: 1, total: 4 });

  for (const group of groups.slice(1)) await completeFile(group, event, new Response());
  for (const port of [first, late, subscribe(worker)]) {
    expect(port.postMessage).toHaveBeenLastCalledWith({ completed: 4, total: 4 });
    expect(port.close).toHaveBeenCalledOnce();
  }
  finishInstall();
  await installation;
});

it('waits for the cache snapshot and counts only changed and missing entries', async () => {
  let provideKeys!: (keys: Request[]) => void;
  const keys = new Promise<Request[]>((resolve) => {
    provideKeys = resolve;
  });
  const state = await setupWorker(4, () => keys);
  const { worker, event, groups, install } = state;
  const early = subscribe(worker);
  expect(early.postMessage).not.toHaveBeenCalled();
  expect(early.close).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();

  provideKeys([cacheRequest(0, 'v2'), cacheRequest(1), cacheRequest(2, 'v1'), cacheRequest(5)]);
  await state.started;
  expect(early.postMessage).toHaveBeenCalledExactlyOnceWith({ completed: 0, total: 2 });
  for (const group of groups.slice(0, 2)) await completeFile(group, event, new Response());
  expect(early.postMessage).toHaveBeenCalledOnce();
  await completeFile(groups[2]!, event, new Response());
  expect(early.postMessage).toHaveBeenLastCalledWith({ completed: 1, total: 2 });
  await completeFile(groups[3]!, event, new Response());
  expect(early.postMessage).toHaveBeenLastCalledWith({ completed: 2, total: 2 });
  expect(early.close).toHaveBeenCalledOnce();
  state.finishInstall();
  await state.installation;
});

it.each([
  ['every entry is cached', async () => [cacheRequest(0, 'v2'), cacheRequest(1)]],
  [
    'cache enumeration fails',
    async () => {
      throw new Error('cache enumeration failed');
    },
  ],
] as const)(
  'leaves progress indeterminate when %s and still installs all groups',
  async (_, keys) => {
    let allowEnumeration!: () => void;
    const ready = new Promise<void>((resolve) => {
      allowEnumeration = resolve;
    });
    const state = await setupWorker(2, async () => {
      await ready;
      return keys();
    });
    const early = subscribe(state.worker);
    allowEnumeration();
    await state.started;
    expect(state.install).toHaveBeenCalledTimes(4);
    for (const port of [early, subscribe(state.worker)]) {
      expect(port.postMessage).not.toHaveBeenCalled();
      expect(port.close).toHaveBeenCalledOnce();
    }
    state.finishInstall();
    await state.installation;
  }
);

it('coalesces frequent completions but still gives late observers an exact file count', async () => {
  const { worker, event, groups, started, finishInstall, installation } = await setupWorker(200);
  await started;
  const observer = subscribe(worker);
  await completeFile(groups[0]!, event, new Response());
  expect(observer.postMessage).toHaveBeenCalledOnce();
  expect(subscribe(worker).postMessage).toHaveBeenLastCalledWith({ completed: 1, total: 200 });
  await completeFile(groups[1]!, event, new Response());
  expect(observer.postMessage).toHaveBeenLastCalledWith({ completed: 2, total: 200 });
  finishInstall();
  await installation;
});

it('ignores unrelated messages and declines subscriptions from outside the scope', async () => {
  const { worker, finishInstall, installation } = await setupWorker(4);
  const outsideScope = subscribe(worker, new URL('/other/', scope).href);
  expect(outsideScope.postMessage).not.toHaveBeenCalled();
  expect(outsideScope.close).toHaveBeenCalledOnce();
  const unrelated = subscribe(worker, scope, 'unrelated');
  expect(unrelated.postMessage).not.toHaveBeenCalled();
  expect(unrelated.close).not.toHaveBeenCalled();
  finishInstall();
  await installation;
});

it('keeps observer errors out of install and releases other ports when any installer fails', async () => {
  const { worker, event, groups, started, installation, failInstall } = await setupWorker(4);
  await started;
  const observer = subscribe(worker);
  const disconnected = subscribe(worker);
  disconnected.postMessage.mockImplementation(() => {
    throw new Error('disconnected');
  });
  await completeFile(groups[1]!, event, new Response());
  expect(disconnected.close).toHaveBeenCalledOnce();
  expect(observer.close).not.toHaveBeenCalled();
  expect(observer.postMessage).toHaveBeenLastCalledWith({ completed: 1, total: 4 });

  failInstall(new Error('install failed'));
  await expect(installation).rejects.toThrow('install failed');
  expect(observer.close).toHaveBeenCalledOnce();
  await completeFile(groups[2]!, event, new Response());
  expect(observer.postMessage).toHaveBeenCalledTimes(2);
});
