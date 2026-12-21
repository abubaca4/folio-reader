import { parserVersion } from '@/parsers/core/parserVersion';
import { putBookMetadata } from '@/storage';
import type { LocalFileStore } from '@/platform/types';
import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import { openOrCacheCloudBook } from '../cloudBookLoader';

export async function cachedPdfFixture() {
  const remote = remoteFixture();
  const first = await remote.open();
  if (first.kind !== 'book') throw new Error('Expected book');
  const cached = {
    ...first.metadata,
    format: 'pdf' as const,
    parserVersion: parserVersion('pdf'),
    fileName: 'Novel.pdf',
  };
  await putBookMetadata(cached);
  return { remote, cached };
}

export function createMemoryFileStore(): LocalFileStore {
  const files = new Map<string, Uint8Array>();
  return {
    async writeFromStream(key, stream) {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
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
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      files.set(key, merged);
      return total;
    },
    async writeBytes(key, data) {
      files.set(key, new Uint8Array(data));
    },
    async getFile(key) {
      const val = files.get(key);
      if (!val) return null;
      const copy = new Uint8Array(val.byteLength);
      copy.set(val);
      return new Blob([copy.buffer]);
    },
    async exists(key) {
      return files.has(key);
    },
    async getSize(key) {
      return files.get(key)?.byteLength ?? 0;
    },
    async deleteFile(key) {
      files.delete(key);
    },
    async listKeys() {
      return Array.from(files.keys());
    },
  };
}

export function makeFb2Doc(chapters: Array<{ title: string; body: string }>): string {
  const sections = chapters
    .map((ch) => `<section><title><p>${ch.title}</p></title><p>${ch.body}</p></section>`)
    .join('\n');
  return `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gfib2.org/ns/1.0">
  <description>
    <title-info>
      <author><first-name>Test</first-name><last-name>Author</last-name></author>
      <book-title>Evolving Novel</book-title>
      <lang>en</lang>
    </title-info>
  </description>
  <body>
${sections}
  </body>
</FictionBook>`;
}

export const valid = makeFb2Doc([{ title: 'Chapter One', body: 'Readable paragraph' }]);

export function remoteFixture(
  name = 'Novel.fb2',
  identity: Partial<Pick<BookSourceProvider, 'sourceId' | 'providerType' | 'getAccountLabel'>> = {}
) {
  let file = new File([valid], name);
  let revision = 1;
  const entry = (): CloudFileEntry => ({
    id: name,
    name,
    relativePath: `Books/${name}`,
    isFolder: false,
    size: file.size,
    mtime: revision,
    eTag: String(revision),
  });
  const provider: BookSourceProvider = {
    sourceId: 'webdav:nas',
    providerType: 'webdav',
    displayName: 'NAS',
    getAccountLabel: () => 'reader',
    isAuthenticated: async () => true,
    authenticate: async () => {},
    logout: async () => {},
    getFileMeta: async () => entry(),
    listDirectory: async () => [entry()],
    downloadFileStream: async () => file.stream(),
    ...identity,
  };
  return {
    provider,
    entry,
    replace(text: BlobPart) {
      revision++;
      return (file = new File([text], name));
    },
    open: () => openOrCacheCloudBook({ sourceProvider: provider, entry: entry() }),
  };
}
