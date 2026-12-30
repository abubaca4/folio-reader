import { loadDeviceSettings } from '@/storage/settingsStore';
import type { createExternalImageQueue } from './requestQueue';

const EXTERNAL_IMAGE_MARKERS = 'span[data-external-image], span[data-md-image]';

/** Mount one optional request queue per reader surface. */
export function createExternalImageLoader() {
  if (!loadDeviceSettings().loadExternalImages) return;
  let queue: Promise<ReturnType<typeof createExternalImageQueue>> | undefined;
  return (...args: Parameters<ReturnType<typeof createExternalImageQueue>>) => {
    if (!args[0].querySelector(EXTERNAL_IMAGE_MARKERS)) return;
    queue ??= import('./requestQueue').then(({ createExternalImageQueue }) =>
      createExternalImageQueue(EXTERNAL_IMAGE_MARKERS)
    );
    let disposed = false;
    let cleanup: (() => void) | undefined;
    void queue
      .then((mount) => {
        if (!disposed) cleanup = mount(...args);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      cleanup?.();
    };
  };
}
