import { expect, it, vi } from 'vitest';
import { PrecacheController } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';

vi.mock('workbox-routing', async (load) => ({
  ...(await load<typeof import('workbox-routing')>()),
  registerRoute: vi.fn(),
}));

it('installs the shell in four disjoint groups but activates and routes the full manifest', async () => {
  const manifest = Array.from({ length: 19 }, (_, i) => ({
    url: `file-${i}.js`,
    revision: i % 2 ? null : 'v2',
  }));
  const install = vi
    .spyOn(PrecacheController.prototype, 'install')
    .mockResolvedValue({ updatedURLs: [], notUpdatedURLs: [] });
  const activate = vi
    .spyOn(PrecacheController.prototype, 'activate')
    .mockResolvedValue({ deletedCacheRequests: [] });
  const worker = new EventTarget();
  vi.stubGlobal(
    'self',
    Object.assign(worker, {
      __WB_MANIFEST: manifest,
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn() },
      caches: { keys: async () => [] },
    })
  );
  try {
    await import('./sw');
    const event = new Event('install');
    worker.dispatchEvent(event);
    expect(install).toHaveBeenCalledTimes(4);
    const groups = install.mock.contexts as PrecacheController[];
    const keys = (controller: PrecacheController) => [...controller.getURLsToCacheKeys().values()];
    expect(groups.map((group) => keys(group).length)).toEqual([5, 5, 5, 4]);
    expect(install.mock.calls.every(([arg]) => arg === event)).toBe(true);
    worker.dispatchEvent(Object.assign(new Event('activate'), { waitUntil: vi.fn() }));
    expect(activate).toHaveBeenCalledOnce();
    const shell = activate.mock.contexts[0] as PrecacheController;
    expect(groups.flatMap(keys).sort()).toEqual(keys(shell).sort());
    expect(keys(shell)).toHaveLength(manifest.length);
    expect(vi.mocked(registerRoute).mock.calls[0]?.[0]).toMatchObject({ handler: shell.strategy });
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
