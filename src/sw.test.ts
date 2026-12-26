import { afterEach, expect, it, vi } from 'vitest';
import type { PrecacheController } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';

vi.mock('workbox-routing', async (load) => ({
  ...(await load<typeof import('workbox-routing')>()),
  registerRoute: vi.fn(),
}));

const scope = new URL('/folio/', location.href).href;

async function setupWorker(
  fileCount = 19,
  firstInstall?: ReturnType<PrecacheController['install']>
) {
  vi.resetModules();
  vi.mocked(registerRoute).mockClear();
  const { PrecacheController } = await import('workbox-precaching');
  const manifest = Array.from({ length: fileCount }, (_, i) => ({
    url: `file-${i}.js`,
    revision: i % 2 ? null : 'v2',
  }));
  const install = vi
    .spyOn(PrecacheController.prototype, 'install')
    .mockResolvedValue({ updatedURLs: [], notUpdatedURLs: [] });
  if (firstInstall) install.mockReturnValueOnce(firstInstall);
  const activate = vi
    .spyOn(PrecacheController.prototype, 'activate')
    .mockResolvedValue({ deletedCacheRequests: [] });
  const worker = new EventTarget();
  vi.stubGlobal(
    'self',
    Object.assign(worker, {
      __WB_MANIFEST: manifest,
      skipWaiting: vi.fn(),
      registration: { scope },
      clients: { claim: vi.fn() },
      caches: { keys: async () => [] },
    })
  );
  await import('./sw');
  const event = Object.assign(new Event('install'), { waitUntil: vi.fn() }) as ExtendableEvent;
  worker.dispatchEvent(event);
  const groups = install.mock.contexts as PrecacheController[];
  return { worker, event, install, activate, groups, manifest };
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
  const { worker, event, install, activate, groups, manifest } = await setupWorker();
  expect(install).toHaveBeenCalledTimes(4);
  const keys = (controller: PrecacheController) => [...controller.getURLsToCacheKeys().values()];
  expect(groups.map((group) => keys(group).length)).toEqual([5, 5, 5, 4]);
  expect(install.mock.calls.every(([arg]) => arg === event)).toBe(true);
  worker.dispatchEvent(Object.assign(new Event('activate'), { waitUntil: vi.fn() }));
  expect(activate).toHaveBeenCalledOnce();
  const shell = activate.mock.contexts[0] as PrecacheController;
  expect(groups.flatMap(keys).sort()).toEqual(keys(shell).sort());
  expect(keys(shell)).toHaveLength(manifest.length);
  expect(vi.mocked(registerRoute).mock.calls[0]?.[0]).toMatchObject({ handler: shell.strategy });
});

it('reports completed files across groups and sends a current snapshot to late observers', async () => {
  const { worker, event, groups } = await setupWorker(4);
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
});

it('coalesces frequent completions but still gives late observers an exact file count', async () => {
  const { worker, event, groups } = await setupWorker(200);
  const observer = subscribe(worker);
  await completeFile(groups[0]!, event, new Response());
  expect(observer.postMessage).toHaveBeenCalledOnce();
  expect(subscribe(worker).postMessage).toHaveBeenLastCalledWith({ completed: 1, total: 200 });
  await completeFile(groups[1]!, event, new Response());
  expect(observer.postMessage).toHaveBeenLastCalledWith({ completed: 2, total: 200 });
});

it('ignores unrelated messages and declines subscriptions from outside the scope', async () => {
  const { worker } = await setupWorker(4);
  const outsideScope = subscribe(worker, new URL('/other/', scope).href);
  expect(outsideScope.postMessage).not.toHaveBeenCalled();
  expect(outsideScope.close).toHaveBeenCalledOnce();
  const unrelated = subscribe(worker, scope, 'unrelated');
  expect(unrelated.postMessage).not.toHaveBeenCalled();
  expect(unrelated.close).not.toHaveBeenCalled();
});

it('keeps observer errors out of install and releases other ports when any installer fails', async () => {
  let failInstall!: (error: Error) => void;
  const failedInstall = new Promise<Awaited<ReturnType<PrecacheController['install']>>>(
    (_, reject) => {
      failInstall = reject;
    }
  );
  const { worker, event, groups } = await setupWorker(4, failedInstall);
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
  await expect(failedInstall).rejects.toThrow('install failed');
  expect(observer.close).toHaveBeenCalledOnce();
  await completeFile(groups[2]!, event, new Response());
  expect(observer.postMessage).toHaveBeenCalledTimes(2);
});
