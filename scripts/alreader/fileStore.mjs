import fs from 'node:fs';

export function createDiskBackedFileStore() {
  const pathsByKey = new Map();
  const bytesByKey = new Map();

  return {
    registerDiskFile(key, fullPath) {
      bytesByKey.delete(key);
      pathsByKey.set(key, fullPath);
    },
    async writeFromStream(key, stream) {
      const reader = stream.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(new Uint8Array(value));
          total += value.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      pathsByKey.delete(key);
      bytesByKey.set(key, merged);
      return total;
    },
    async writeBytes(key, data) {
      pathsByKey.delete(key);
      bytesByKey.set(key, new Uint8Array(data));
    },
    async getFile(key) {
      if (pathsByKey.has(key)) {
        return fs.openAsBlob(pathsByKey.get(key));
      }
      if (bytesByKey.has(key)) {
        const b = bytesByKey.get(key);
        return new Blob([b]);
      }
      return null;
    },
    async exists(key) {
      return pathsByKey.has(key) || bytesByKey.has(key);
    },
    async getSize(key) {
      if (pathsByKey.has(key)) {
        return fs.statSync(pathsByKey.get(key)).size;
      }
      return bytesByKey.get(key)?.byteLength ?? 0;
    },
    async deleteFile(key) {
      pathsByKey.delete(key);
      bytesByKey.delete(key);
    },
    async listKeys() {
      return Array.from(new Set([...pathsByKey.keys(), ...bytesByKey.keys()]));
    },
  };
}
