import '@/components/parserPrompts';
import 'fake-indexeddb/auto';
import { beforeEach, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import {
  clearFolioDBDataForTests,
  getBookChapters,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  IndexedDBFallbackFileStore,
  putBookState,
  putPersistedProgressIndex,
} from '@/storage/db';
import { computeSampledContentHash } from '@/sync/bookIdentity';
import { upsertLocalProgressIndexForBook } from '@/sync/localHistory';
import type { BookMetadata, BookStateRecord } from '@/types/book';
import { editTextEncoding } from '../refresh/reparse';
import { ensureLatestParserVersion } from '../refresh/cachedBook';
import { translateTextState } from '../refresh/translateTextState';
import * as anchors from './textEncodingAnchors';
import { ingestFromOpfs } from '../import/ingest';
import { chooseEncoding } from './textEncodingChoice';

const store = new IndexedDBFallbackFileStore();
const request = { fileName: 'novel.txt', relativePath: 'local/novel.txt', opfsKey: 'raw-novel' };

beforeEach(async () => {
  setPlatformFileStore(store);
  await clearFolioDBDataForTests();
});

it('rejects a stale decoder when only bytes outside all three identity samples change', async () => {
  const bytes = new Uint8Array(800_000).fill(65);
  const identity = await chooseEncoding(request, new Blob([bytes]), request.fileName);
  expect(identity.textEncodingFingerprint).toHaveLength(64);
  await putPersistedProgressIndex([
    {
      ...identity,
      bookId: 'b',
      fileName: request.fileName,
      pathSuffix: 'novel.txt',
      format: 'txt',
      p: 0,
      t: 1,
      textEncoding: 'windows-1251',
      textEncodingUpdatedAt: 100,
    },
  ]);
  expect(await chooseEncoding(request, new Blob([bytes]), request.fileName)).toMatchObject({
    textEncoding: 'windows-1251',
  });
  bytes[120_000] = 66;
  const updated = await chooseEncoding(request, new Blob([bytes]), request.fileName);
  expect(updated.contentHash).toBe(identity.contentHash);
  expect(updated.textEncodingFingerprint).not.toBe(identity.textEncodingFingerprint);
  expect(updated.textEncoding).toBeUndefined();
});

async function expectOfflineAnchorsToTranslate(restored: BookMetadata, state: BookStateRecord) {
  // A second device read offline with the old decoder after this correction.
  const offline = { ...state, updatedAt: restored.textEncodingUpdatedAt! + 1 };
  offline.anchor!.updatedAt = offline.updatedAt;
  const translated = await translateTextState(restored, offline);
  expect(translated?.anchor).toMatchObject({
    textEncoding: 'utf-8',
    chapterIndex: 0,
    charOffset: 30000,
  });
  expect(translated?.bookmarks?.[0]?.anchor.charOffset).toBe(30000);
  expect(translated?.updatedAt).toBe(offline.updatedAt);
  expect((await getBookState(restored.pathHash))?.anchor).toMatchObject({
    chapterIndex: 0,
    charOffset: 30000,
  });
}

it('edits a cached TXT without changing raw bytes, follows bookmarks across segments and adopts a newer choice', async () => {
  const text = 'Буква\r\n'.repeat(5000) + 'TARGET' + 'а'.repeat(5000);
  const bytes = new TextEncoder().encode(text);
  await store.writeBytes(request.opfsKey, bytes);
  const first = await ingestFromOpfs(request, store);
  if (first.kind !== 'book') throw new Error('Expected TXT');
  const { pathHash } = first.metadata;
  const anchor = {
    chapterId: 'txt-0',
    chapterIndex: 0,
    blockIndex: 0,
    charOffset: 30000,
    updatedAt: 1,
    globalPercent: 85.7,
    contextBefore: '',
    contextAfter: 'TARGET',
  };
  await putBookState({
    pathHash,
    updatedAt: 1,
    percent: 85.7,
    anchor,
    bookmarks: [{ id: 'here', createdAt: 1, label: 'Here', anchor: { ...anchor } }],
  });
  await upsertLocalProgressIndexForBook(first.metadata);
  const edit = editTextEncoding(first.metadata);
  await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
  document.querySelector<HTMLInputElement>('input[value=windows-1251]')!.click();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-testid=encoding-open]')?.textContent).toContain('1251')
  );
  document.querySelector<HTMLButtonElement>('[data-testid=encoding-open]')!.click();
  const changed = await edit;
  const state = await getBookState(pathHash);
  expect(state?.anchor?.chapterIndex).toBe(1);
  expect(state?.bookmarks?.[0]?.anchor).toEqual(state?.anchor);
  const [entry] = await getPersistedProgressIndex();
  expect(entry?.textEncoding).toBe('windows-1251');
  expect(entry?.bookmarks?.[0]?.anchor).toEqual(state?.anchor);
  await putPersistedProgressIndex([
    { ...entry!, textEncoding: 'utf-8', textEncodingUpdatedAt: entry!.textEncodingUpdatedAt! + 10 },
  ]);
  const restored = await ensureLatestParserVersion(changed);
  expect(restored.textEncoding).toBe('utf-8');
  await expectOfflineAnchorsToTranslate(restored, state!);
  expect((await getBookChapters(pathHash))[0]?.html).toContain('Буква\n');
  expect(await computeSampledContentHash((await store.getFile(request.opfsKey))!)).toBe(
    first.metadata.contentHash
  );
  const cancelled = editTextEncoding(restored);
  await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
  document.querySelector<HTMLButtonElement>('dialog footer button')!.click();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  expect(await getBookMetadata(pathHash)).toEqual(restored);
  expect(await store.exists(request.opfsKey)).toBe(true);
});

it('does not swap staged chapters underneath a concurrent progress change', async () => {
  const bytes = new TextEncoder().encode('Пример текста');
  await store.writeBytes(request.opfsKey, bytes);
  const first = await ingestFromOpfs(request, store);
  if (first.kind !== 'book') throw new Error('Expected TXT');
  const { pathHash } = first.metadata;
  await putBookState({ pathHash, updatedAt: 1, percent: 5 });
  await putPersistedProgressIndex([
    {
      contentHash: first.metadata.contentHash!,
      bookId: 'b',
      fileName: request.fileName,
      pathSuffix: 'novel.txt',
      format: 'txt',
      p: 5,
      t: 1,
      textEncoding: 'windows-1251',
      textEncodingUpdatedAt: 100,
    },
  ]);
  const remap = vi
    .spyOn(anchors, 'remapTextAnchors')
    .mockImplementationOnce(async (_blob, _before, _after, state) => {
      await putBookState({ pathHash, updatedAt: 2, percent: 20 });
      return state;
    });
  try {
    await expect(ensureLatestParserVersion(first.metadata)).rejects.toThrow(
      'Reading position changed'
    );
    expect(await getBookMetadata(pathHash)).toEqual(first.metadata);
    expect((await getBookChapters(pathHash))[0]?.html).toContain('Пример текста');
    expect((await getBookState(pathHash))?.percent).toBe(20);
    expect(await store.exists(request.opfsKey)).toBe(true);
  } finally {
    remap.mockRestore();
  }
});
