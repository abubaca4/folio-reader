import type { DropboxKeyValueStorage } from '@/storage/dropbox/DropboxProvider';

export function createMemoryKV(initial: Record<string, string> = {}): DropboxKeyValueStorage {
  const map = new Map<string, string>(Object.entries(initial));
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
