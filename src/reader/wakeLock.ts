export interface WakeLockController {
  setEnabled: (enabled: boolean) => Promise<void>;
  release: () => Promise<void>;
  isSupported: () => boolean;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request: (type: 'screen') => Promise<{
      released?: boolean;
      release: () => Promise<void>;
    }>;
  };
}

export function createWakeLockController(): WakeLockController {
  let sentinel: { released?: boolean; release: () => Promise<void> } | null = null;
  let wanted = false;

  const isSupported = (): boolean =>
    typeof navigator !== 'undefined' &&
    Boolean((navigator as NavigatorWithWakeLock).wakeLock?.request);

  const requestLock = async (): Promise<void> => {
    if (!wanted || !isSupported()) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    if (sentinel && !sentinel.released) return;
    try {
      const api = (navigator as NavigatorWithWakeLock).wakeLock;
      sentinel = (await api?.request('screen')) ?? null;
    } catch {
      // Gracefully ignore NotAllowedError or headless/unsupported environments.
      sentinel = null;
    }
  };

  const release = async (): Promise<void> => {
    if (!sentinel) return;
    try {
      await sentinel.release();
    } catch {
      // Ignore already released sentinel errors.
    } finally {
      sentinel = null;
    }
  };

  const onVisibilityChange = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'visible' && wanted) {
      void requestLock();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return {
    isSupported,
    setEnabled: async (enabled: boolean) => {
      wanted = enabled;
      if (enabled) {
        await requestLock();
      } else {
        await release();
      }
    },
    release: async () => {
      wanted = false;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      await release();
    },
  };
}
