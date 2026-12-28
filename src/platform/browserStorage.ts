export interface BrowserKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function createMemoryStorage(): BrowserKeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

export function resolveBrowserStorage(kind: 'local' | 'session'): BrowserKeyValueStorage {
  try {
    const candidate = kind === 'session' ? globalThis.sessionStorage : globalThis.localStorage;
    if (
      candidate &&
      typeof candidate.getItem === 'function' &&
      typeof candidate.setItem === 'function'
    ) {
      return candidate;
    }
  } catch {
    // Fall back to in-memory storage when web storage is unavailable.
  }
  if (kind === 'session') {
    return resolveBrowserStorage('local');
  }
  return createMemoryStorage();
}
