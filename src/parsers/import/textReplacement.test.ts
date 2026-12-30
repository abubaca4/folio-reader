import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, expect, it } from 'vitest';
import {
  clearFolioDBDataForTests,
  IndexedDBFallbackFileStore,
  putBookMetadata,
  getBookMetadata,
  putPersistedProgressIndex,
} from '@/storage/db';
import { ingestFromOpfs } from './ingest';
import { chooseEncoding } from '../txt/textEncodingChoice';
import { beginLocalReplacement } from './localReplacement';

const store = new IndexedDBFallbackFileStore();
const req = { fileName: 'a.txt', relativePath: 'local/a.txt', opfsKey: 'a' };
beforeEach(async () => {
  await clearFolioDBDataForTests();
});

it('fingerprints only above 256 KiB and includes the last byte after a full MiB', async () => {
  const bytes = new Uint8Array(1024 * 1024 + 1);
  const identity = (size: number) =>
    chooseEncoding(req, new Blob([bytes.subarray(0, size)]), req.fileName);
  expect((await identity(262144)).textEncodingFingerprint).toBeUndefined();
  expect((await identity(262145)).textEncodingFingerprint).toHaveLength(64);
  const first = await identity(bytes.length);
  bytes[bytes.length - 1] = 1;
  expect((await identity(bytes.length)).textEncodingFingerprint).not.toBe(
    first.textEncodingFingerprint
  );
});

it.each([0, 123])(
  'preserves the decoder and confirmation time %i during a ZIP member upgrade',
  async (textEncodingUpdatedAt) => {
    const zip = new ZipWriter(new BlobWriter());
    await zip.add('a.txt', new TextReader('ABC'));
    const archive = await zip.close();
    const input = { ...req, fileName: 'a.zip', relativePath: 'a.zip' };
    await store.writeBytes(req.opfsKey, new Uint8Array(await archive.arrayBuffer()));
    const first = await ingestFromOpfs(input, store);
    if (first.kind !== 'book') throw Error('Expected book');
    const decoder = { textEncoding: 'windows-1251', textEncodingUpdatedAt };
    await putBookMetadata({
      ...first.metadata,
      ...decoder,
      parserVersion: 1,
      archiveDisplayPath: 'stale.txt',
    });
    const refreshed = await ingestFromOpfs(
      { ...input, archiveInnerPath: 'a.txt', encodingAction: 'refresh' },
      store
    );
    expect(refreshed).toMatchObject({
      kind: 'book',
      metadata: {
        ...decoder,
        parserVersion: first.metadata.parserVersion,
        archiveInnerPath: 'a.txt',
        pathHash: first.metadata.pathHash,
        cacheGeneration: expect.any(String),
      },
    });
    expect((await getBookMetadata(first.metadata.pathHash))?.archiveDisplayPath).toBeUndefined();
  }
);

it('rejects a newer synchronized preference arriving before publication', async () => {
  const bytes = new TextEncoder().encode('abcdef');
  await store.writeBytes(req.opfsKey, bytes);
  const first = await ingestFromOpfs(req, store);
  if (first.kind !== 'book') throw Error('Expected book');
  const original = first.metadata;
  const stage = await beginLocalReplacement(req, store, original, original);
  try {
    await putPersistedProgressIndex([
      {
        format: 'txt',
        bookId: 'a',
        fileName: 'a.txt',
        pathSuffix: 'a.txt',
        t: 1,
        p: 0,
        contentHash: original.contentHash!,
        textEncoding: 'windows-1251',
        textEncodingUpdatedAt: 12,
      },
    ]);
    await expect(
      stage.publish({ ...original, pathHash: stage.pathHash }, new Blob([bytes]))
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await getBookMetadata(original.pathHash)).toEqual(original);
  } finally {
    await stage.discard();
  }
});
