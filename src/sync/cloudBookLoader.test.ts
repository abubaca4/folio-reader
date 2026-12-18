import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookParseError } from '@/parsers/bookParseError';
import { importSingleLocalFile, linkImportedLocalBook } from '@/parsers/localImportHelper';
import * as parserClient from '@/parsers/parserClient';
import { importBookFromOpfsFile } from '@/parsers/parserClient';
import { forgetPdfPassword, recallPdfPassword, rememberPdfPassword } from '@/parsers/pdfPassword';
import { promptPdfPassword } from '@/components/PdfPasswordDialog';
import { computeSampledContentHash } from './bookIdentity';
import { CloudSyncEngine, PROGRESS_INDEX_PATH } from './syncEngine';
import { upsertLocalProgressIndexForBook } from './localHistory';
import { getPlatform, setPlatformFileStore } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import {
  CacheManager,
  clearFolioDBDataForTests,
  getAllCoverThumbnails,
  getBookChapters,
  getBookMetadata,
  getBookState,
  getPersistedProgressIndex,
  listBooks,
  putBookMetadata,
  putBookState,
  putPersistedProgressIndex,
  resetFolioDBForTests,
  resolveCloudSourcePathKey,
  subscribeCoverThumbnailsUpdated,
} from '@/storage';
import {
  formatSourceUri,
  webDavAccountLabel,
  type BookSourceProvider,
  type CloudFileEntry,
} from '@/storage/providers';
import { computePathHash } from '@/utils/pathHash';
import {
  buildCloudSourcePathKey,
  cacheCloudFolderBook,
  handleUploadedCloudBookFile,
  hasRemoteBookVersionChanged,
  openOrCacheCloudBook,
  refreshCachedCloudBookFromFile,
} from './cloudBookLoader';

function createMemoryFileStore(): LocalFileStore {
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

function makeFb2Doc(chapters: Array<{ title: string; body: string }>): string {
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

describe('cloudBookLoader remote version tracking & cache refresh', () => {
  beforeEach(async () => {
    setPlatformFileStore(createMemoryFileStore());
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  afterEach(async () => {
    await clearFolioDBDataForTests();
    resetFolioDBForTests();
  });

  const valid = makeFb2Doc([{ title: 'Chapter One', body: 'Readable paragraph' }]);
  const invalid = '<html><body><p>Sign in to download</p></body></html>';
  const anchor = {
    chapterId: 'sec-0',
    chapterIndex: 0,
    blockIndex: 1,
    charOffset: 4,
    contextBefore: 'Read',
    contextAfter: 'able',
    globalPercent: 40,
    updatedAt: 555,
  };
  const progress = {
    anchor,
    percent: 40,
    updatedAt: 555,
    bookmarks: [{ id: 'keep', label: 'Here', createdAt: 550, anchor }],
    bookmarkTombstones: { removed: 554 },
  };

  function remoteFixture(
    name = 'Novel.fb2',
    identity: Partial<
      Pick<BookSourceProvider, 'sourceId' | 'providerType' | 'getAccountLabel'>
    > = {}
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

  it('keeps the previous edition and removes staging data when a folder download exceeds capacity', async () => {
    const remote = remoteFixture();
    const signal = new AbortController().signal;
    await expect(
      cacheCloudFolderBook(remote.provider, remote.entry(), 'auto', signal, 100_000)
    ).resolves.toBe('downloaded');
    const [first] = await listBooks();
    expect(first).toMatchObject({ lastOpenedAt: 0, cachedWithoutReading: true, isPinned: false });
    expect(await getPersistedProgressIndex()).toEqual([]);
    await expect(
      cacheCloudFolderBook(remote.provider, remote.entry(), 'auto', signal, 0)
    ).resolves.toBe('cached');
    // An unknown size gets checked while the payload streams into staging.
    remote.replace(makeFb2Doc([{ title: 'New edition', body: 'Changed text' }]));
    await expect(
      cacheCloudFolderBook(remote.provider, { ...remote.entry(), size: 0 }, 'auto', signal, 10)
    ).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await listBooks()).toEqual([first]);
    expect(await getPlatform().fileStore.listKeys()).toEqual([first!.opfsKey]);
  });

  it('downloads a book without pinning or generating reading history until opening it', async () => {
    const remote = remoteFixture();
    const download = () =>
      openOrCacheCloudBook({
        sourceProvider: remote.provider,
        entry: remote.entry(),
        cacheOnly: true,
      });
    const result = await download();
    if (result.kind !== 'book') throw new Error('Expected one book');
    const { pathHash } = result.metadata;
    expect(result.metadata).toMatchObject({
      isPinned: false,
      lastOpenedAt: 0,
      cachedWithoutReading: true,
    });
    expect(await getPersistedProgressIndex()).toEqual([]);
    expect(await download()).toMatchObject({ fromCache: true });
    const cache = new CacheManager();
    await cache.evictBook(pathHash);
    expect(await getPersistedProgressIndex()).toEqual([]);

    await download();
    await cache.touchBookOpened(pathHash);
    await upsertLocalProgressIndexForBook(pathHash);
    expect((await getBookMetadata(pathHash))?.cachedWithoutReading).toBeUndefined();
    expect(await getPersistedProgressIndex()).toHaveLength(1);
    const [history] = await getPersistedProgressIndex();
    await cache.evictBook(pathHash);
    await download();
    expect((await getPersistedProgressIndex())[0]?.t).toBe(history?.t);
  });

  it('previews changed TXT encoding, keeps the old file on cancel and releases it after confirmation', async () => {
    const remote = remoteFixture('Novel.txt');
    remote.replace('Initial text');
    const firstOpen = remote.open();
    const confirm = async () => {
      await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
      document.querySelector<HTMLButtonElement>('[data-testid=encoding-open]')!.click();
    };
    await confirm();
    const first = await firstOpen;
    if (first.kind !== 'book') throw new Error('Expected TXT');
    const { pathHash, opfsKey } = first.metadata;
    const saved = await getBookMetadata(pathHash);
    expect(first.metadata.textEncoding).toBe('utf-8');
    remote.replace(new Uint8Array([207, 240, 232, 226, 229, 242]));
    const cancelled = remote.open();
    await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
    document.querySelector<HTMLButtonElement>('dialog footer button')!.click();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(await getBookMetadata(pathHash)).toEqual(saved);
    expect(await getPlatform().fileStore.exists(opfsKey!)).toBe(true);
    const replacement = remote.open();
    await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
    const input = document.querySelector<HTMLInputElement>('dialog input[type=search]')!;
    input.value = 'cp1251';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelectorAll('dialog label')).toHaveLength(1));
    document.querySelector<HTMLInputElement>('dialog input[value=windows-1251]')!.click();
    await vi.waitFor(() =>
      expect(document.querySelector('dialog pre')?.textContent).toBe('Привет')
    );
    await confirm();
    expect(await replacement).toMatchObject({ metadata: { textEncoding: 'windows-1251' } });
    expect((await getBookChapters(pathHash))[0]?.html).toContain('Привет');
    expect(await getPlatform().fileStore.exists(opfsKey!)).toBe(false);
  });

  it('reuses a synced TXT encoding when a different device downloads a renamed book', async () => {
    const remote = remoteFixture('Renamed.txt');
    const bytes = new Uint8Array([207, 240, 232, 226, 229, 242]);
    remote.replace(bytes);
    const contentHash = await computeSampledContentHash(bytes);
    let remoteIndex: Uint8Array = gzipSync(
      JSON.stringify([
        {
          bookId: 'shared',
          contentHash,
          format: 'txt',
          fileName: 'old.txt',
          pathSuffix: 'old.txt',
          p: 0,
          t: 100,
          textEncoding: 'windows-1251',
          textEncodingUpdatedAt: 100,
        },
      ])
    );
    const syncProvider = {
      ...remote.provider,
      readSyncFile: async (path: string) => (path === PROGRESS_INDEX_PATH ? remoteIndex : null),
      writeSyncFile: async (path: string, data: Uint8Array) => {
        if (path === PROGRESS_INDEX_PATH) remoteIndex = data;
      },
      deleteSyncFile: async () => {},
    };
    const syncEngine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      compute: {
        sha256Hex: async (input) => createHash('sha256').update(input).digest('hex'),
        gzipCompress: async (data) => gzipSync(data),
        gzipDecompress: async (data) => gunzipSync(data),
      },
    });
    const result = await openOrCacheCloudBook({
      sourceProvider: remote.provider,
      entry: remote.entry(),
      syncEngine,
    });
    expect(result).toMatchObject({
      kind: 'book',
      metadata: {
        syncBookId: 'shared',
        contentHash,
        textEncoding: 'windows-1251',
        textEncodingUpdatedAt: 100,
      },
    });
    expect(document.querySelector('dialog[open]')).toBeNull();
    if (result.kind === 'book') {
      expect((await getBookChapters(result.metadata.pathHash))[0]?.html).toContain(
        '\u041f\u0440\u0438\u0432\u0435\u0442'
      );
    }
  });

  it('retains the WebDAV source and selected member of a multi-book ZIP in history', async () => {
    const writer = new ZipWriter(new BlobWriter(), { level: 0, useWebWorkers: false });
    for (const name of ['one.fb2', 'two.fb2']) {
      await writer.add(
        name,
        new TextReader(valid.replace('Readable paragraph', `Readable paragraph in ${name}`))
      );
    }
    const remote = remoteFixture('collection.zip');
    remote.provider.getAccountLabel = () => webDavAccountLabel('https://nas.example/dav', 'reader');
    remote.replace(await writer.close());
    const archive = await remote.open();
    if (archive.kind !== 'archive-directory') throw new Error('Expected archive');
    const selected = await importBookFromOpfsFile({
      opfsKey: archive.opfsKey,
      relativePath: archive.archivePath,
      fileName: archive.archiveName,
      archiveInnerPath: 'two.fb2',
    });
    if (selected.kind !== 'book') throw new Error('Expected selected book');
    await linkImportedLocalBook(await archive.linkSource(selected.metadata));
    expect((await getPersistedProgressIndex())[0]).toMatchObject({
      sourceId: 'webdav:nas',
      sourceUri: 'reader~nas.example@webdav:/Books/collection.zip',
      archiveInnerPath: 'two.fb2',
    });
    const reopened = await remote.open();
    expect(reopened).toMatchObject({
      kind: 'archive-directory',
      entries: [{ decodedPath: 'one.fb2' }, { decodedPath: 'two.fb2' }],
    });
    const other = await openOrCacheCloudBook({
      sourceProvider: remote.provider,
      entry: remote.entry(),
      archiveInnerPath: 'one.fb2',
    });
    if (other.kind !== 'book') throw new Error('Expected first member from Recent');
    expect(other.metadata.archiveInnerPath).toBe('one.fb2');
    expect(other.metadata.contentHash).toBeTruthy();
    expect(other.metadata.contentHash).not.toBe(selected.metadata.contentHash);
  });

  it('refreshes a cached ZIP member in place after the WebDAV account label changes', async () => {
    const makeZip = async (body: string, name = '12_novel.fb2') => {
      const writer = new ZipWriter(new BlobWriter(), { level: 0, useWebWorkers: false });
      await writer.add(name, new TextReader(makeFb2Doc([{ title: 'Chapter One', body }])));
      return writer.close();
    };
    const remote = remoteFixture('Novel.zip', { getAccountLabel: () => 'reader' });
    remote.replace(await makeZip('Readable paragraph'));
    const first = await remote.open();
    if (first.kind !== 'book') throw new Error('Expected book');

    remote.provider.getAccountLabel = () => webDavAccountLabel('https://nas.example/dav', 'reader');
    remote.replace(await makeZip('Different contents, longer edition', 'renamed_novel.fb2'));
    const second = await remote.open();
    if (second.kind !== 'book') throw new Error('Expected book');

    // The legacy-namespace member record is refreshed, not duplicated.
    expect(second.metadata.pathHash).toBe(first.metadata.pathHash);
    expect(second.metadata.archiveInnerPath).toBe('renamed_novel.fb2');
    expect((await listBooks()).filter((b) => b.archiveInnerPath)).toHaveLength(1);
    expect((await getBookChapters(first.metadata.pathHash))[0]?.html).toContain(
      'Different contents'
    );
  });

  it('keeps separate TXT progress identities for different members of one archive', async () => {
    const writer = new ZipWriter(new BlobWriter(), { level: 0, useWebWorkers: false });
    for (const [fileName, raw] of [
      ['first/story.txt', 'First book'],
      ['second/story.txt', 'Second book'],
    ] as const) {
      await writer.add(fileName, new TextReader(raw));
    }
    const archive = await writer.close();
    await getPlatform().fileStore.writeFromStream('archive', archive.stream());
    for (const archiveInnerPath of ['first/story.txt', 'second/story.txt']) {
      const result = await importBookFromOpfsFile({
        opfsKey: 'archive',
        relativePath: 'local/stories.zip',
        fileName: 'stories.zip',
        archiveInnerPath,
      });
      if (result.kind !== 'book') throw new Error('Expected TXT archive member');
      await linkImportedLocalBook(result.metadata);
    }
    const entries = await getPersistedProgressIndex();
    expect(entries).toHaveLength(2);
    expect(new Set(entries.map((entry) => entry.bookId)).size).toBe(2);
    expect(new Set(entries.map((entry) => entry.contentHash)).size).toBe(2);
  });

  it('skips background file checks after switching the WebDAV user', async () => {
    const remote = remoteFixture();
    const first = await remote.open();
    if (first.kind !== 'book') throw new Error('Expected book');
    const probe = vi.spyOn(remote.provider, 'getFileMeta');
    remote.provider.getAccountLabel = () => 'other';
    const engine = new CloudSyncEngine({
      getSyncProvider: () => null,
      getBookSourceProviders: () => [remote.provider],
    });
    expect(await engine.checkRemoteBookUpdate(first.metadata)).toEqual({
      status: 'skipped',
      reason: 'account-mismatch',
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    ['webdav', 'reader~nas.example', 'second~nas.example'],
    ['dropbox', 'dbid:FullAccountID', 'dbid:FullAccountId'],
    ['onedrive', 'first.tenant', 'second.tenant'],
  ])(
    'opens and updates separate cached files when a legacy %s connection changes account',
    async (providerType, firstId, secondId) => {
      const sourceId = `${providerType}:default`;
      const original = remoteFixture('Novel.fb2', {
        providerType,
        sourceId,
        getAccountLabel: () => firstId,
      });
      const current = remoteFixture('Novel.fb2', {
        providerType,
        sourceId,
        getAccountLabel: () => secondId,
      });
      original.replace(valid);
      current.replace(valid.replace('Readable paragraph', 'Different contents'));
      expect(current.entry()).toEqual(original.entry());

      const first = await original.open();
      const second = await current.open();
      if (first.kind !== 'book' || second.kind !== 'book') throw new Error('Expected books');
      expect(second.fromCache).toBe(false);
      expect(second.metadata.pathHash).not.toBe(first.metadata.pathHash);
      expect(second.metadata.sourceUri).toBe(
        formatSourceUri({
          providerType,
          accountLabel: secondId,
          relativePath: current.entry().relativePath,
        })
      );
      if (providerType !== 'webdav') {
        const oldThumbnailKey = buildCloudSourcePathKey(
          original.provider,
          original.entry().relativePath
        );
        const newThumbnailKey = buildCloudSourcePathKey(
          current.provider,
          current.entry().relativePath
        );
        expect(newThumbnailKey.toLowerCase()).not.toBe(oldThumbnailKey.toLowerCase());
        expect(newThumbnailKey).toBe(resolveCloudSourcePathKey(second.metadata));
      }
      expect((await getBookChapters(second.metadata.pathHash))[0]?.html).toContain(
        'Different contents'
      );
      expect(await current.open()).toMatchObject({
        fromCache: true,
        metadata: { pathHash: second.metadata.pathHash },
      });

      const uploaded = current.replace(valid.replace('Readable paragraph', 'Replacement text'));
      await expect(
        handleUploadedCloudBookFile({
          entry: current.entry(),
          sourceProvider: current.provider,
          file: uploaded,
          existingCachedMeta: first.metadata,
        })
      ).resolves.toMatchObject({ updatedHistoryOrCache: true });
      expect((await getBookChapters(second.metadata.pathHash))[0]?.html).toContain(
        'Replacement text'
      );
      expect((await getBookChapters(first.metadata.pathHash))[0]?.html).toContain(
        'Readable paragraph'
      );
    }
  );

  it('reuses an older OneDrive cache path when the full account ID agrees', async () => {
    const sourceId = 'onedrive:legacy-uuid';
    const accountLabel = 'account.tenant';
    const remote = remoteFixture('Novel.fb2', {
      providerType: 'onedrive',
      sourceId,
      getAccountLabel: () => accountLabel,
    });
    const entry = remote.entry();
    const relativePath = `cloud/${sourceId}/${entry.relativePath}`;
    const pathHash = await computePathHash(relativePath);
    await putBookMetadata({
      pathHash,
      relativePath,
      sourceId,
      format: 'fb2',
      fileName: entry.name,
      sourceUri: formatSourceUri({
        providerType: 'onedrive',
        accountLabel,
        relativePath: entry.relativePath,
      }),
      remoteEtag: entry.eTag,
      remoteSize: entry.size,
      remoteMtime: entry.mtime,
      title: 'Legacy book',
      authors: [],
      genres: [],
      toc: [],
      chapterCount: 1,
      totalChars: 12,
      fileSize: entry.size,
      addedAt: 10,
      lastOpenedAt: 10,
      isPinned: true,
    });
    const download = vi.spyOn(remote.provider, 'downloadFileStream');
    expect(await remote.open()).toMatchObject({
      fromCache: true,
      metadata: { pathHash, isPinned: true },
    });
    expect(download).not.toHaveBeenCalled();
  });

  it.each(['download', 'upload', 'background'] as const)(
    'keeps the cached book after a corrupt %s replacement and installs the corrected book',
    async (mode) => {
      const remote = remoteFixture();
      const first = await remote.open();
      if (first.kind !== 'book') throw new Error('Expected book');
      const pathHash = first.metadata.pathHash;
      await putBookState({ pathHash, ...progress });
      await upsertLocalProgressIndexForBook(pathHash);
      const before = await getPersistedProgressIndex();
      const file = remote.replace(invalid);
      const replace =
        mode === 'download'
          ? remote.open()
          : mode === 'background'
            ? new CloudSyncEngine({
                getSyncProvider: () => null,
                getBookSourceProviders: () => [remote.provider],
              }).checkRemoteBookUpdate(first.metadata)
            : handleUploadedCloudBookFile({
                entry: remote.entry(),
                sourceProvider: remote.provider,
                existingCachedMeta: first.metadata,
                file,
              });
      await expect(replace).rejects.toBeInstanceOf(BookParseError);
      expect(await getBookMetadata(pathHash)).toMatchObject({
        opfsKey: first.metadata.opfsKey,
        contentHash: first.metadata.contentHash,
      });
      expect((await getBookChapters(pathHash))[0]?.html).toContain('Readable paragraph');
      expect(await getPlatform().fileStore.exists(first.metadata.opfsKey!)).toBe(true);
      expect(
        (await getPlatform().fileStore.listKeys()).filter((key) =>
          key.startsWith('raw_replacement_')
        )
      ).toEqual([]);
      expect(await getBookState(pathHash)).toMatchObject(progress);
      expect(await getPersistedProgressIndex()).toEqual(before);
      remote.replace(valid.replace('Readable paragraph', 'Readable paragraph, corrected.'));
      const corrected = await remote.open();
      expect(corrected).toMatchObject({
        kind: 'book',
        fromCache: false,
        state: {
          anchor: { chapterId: anchor.chapterId, charOffset: anchor.charOffset },
          bookmarks: progress.bookmarks,
          bookmarkTombstones: progress.bookmarkTombstones,
        },
      });
      expect(await getPersistedProgressIndex()).toMatchObject([
        {
          bookId: before[0]!.bookId,
          bookmarks: progress.bookmarks,
          bookmarkTombstones: progress.bookmarkTombstones,
        },
      ]);
    }
  );

  it('restarts a failed stream after evicting the least recently read unrelated book', async () => {
    const remote = remoteFixture();
    const first = await remote.open();
    if (first.kind !== 'book') throw new Error('Expected book');
    const book = { ...first.metadata, lastOpenedAt: 1 };
    await putBookMetadata(book);
    const store = getPlatform().fileStore;
    for (const [key, time] of [
      ['old', 2],
      ['recent', 3],
    ] as const) {
      await putBookMetadata({
        ...book,
        lastOpenedAt: time,
        pathHash: key,
        opfsKey: key,
        relativePath: key,
        sourceId: undefined,
        sourceUri: undefined,
        contentHash: key,
        syncBookId: key,
      });
      await store.writeBytes(key, new Uint8Array([1]));
    }
    remote.replace(valid.replace('Readable paragraph', 'Updated paragraph'));
    const download = vi.spyOn(remote.provider, 'downloadFileStream');
    const write = vi.spyOn(store, 'writeFromStream').mockImplementationOnce(async (_, stream) => {
      await stream.cancel();
      throw new DOMException('Full', 'QuotaExceededError');
    });
    try {
      const engine = new CloudSyncEngine({
        getSyncProvider: () => null,
        getBookSourceProviders: () => [remote.provider],
      });
      expect((await engine.checkRemoteBookUpdate(book)).status).toBe('updated');
      expect(download).toHaveBeenCalledTimes(2);
      expect(await store.exists('old')).toBe(false);
      expect(await store.exists('recent')).toBe(true);
      expect((await getBookChapters(book.pathHash))[0]?.html).toContain('Updated paragraph');
    } finally {
      write.mockRestore();
    }
  });

  it('prompts for an updated PDF password during sync and preserves the old copy on cancel', async () => {
    const remote = remoteFixture();
    const first = await remote.open();
    if (first.kind !== 'book') throw new Error('Expected book');
    const opfsKey = first.metadata.opfsKey!;
    const cached = { ...first.metadata, format: 'pdf' as const, fileName: 'Novel.pdf' };
    await putBookMetadata(cached);
    rememberPdfPassword(cached.pathHash, 'previous-password');
    const parser = vi
      .spyOn(parserClient, 'importBookFromOpfsFile')
      .mockImplementation(async (options) => {
        expect(options).toMatchObject({
          interactive: true,
          staged: true,
          pdfPassword: 'previous-password',
        });
        await promptPdfPassword({ fileName: options.fileName, incorrect: true }, options.signal);
        throw new Error('Expected password prompt to be cancelled');
      });
    const changed = remote.replace('new edition with a changed password');
    const engine = new CloudSyncEngine({
      getSyncProvider: () => null,
      getBookSourceProviders: () => [remote.provider],
    });
    const update = engine.checkRemoteBookUpdate(cached);
    try {
      await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
      expect(await listBooks()).toEqual([cached]);
      const cancel = document.querySelector<HTMLButtonElement>(
        'dialog footer button[type=button]'
      )!;
      cancel.click();
      await expect(update).rejects.toMatchObject({ name: 'AbortError' });
      expect(await getBookMetadata(cached.pathHash)).toEqual(cached);
      expect(await getPlatform().fileStore.listKeys()).toEqual([opfsKey]);
      expect(await getPlatform().fileStore.getSize(opfsKey)).not.toBe(changed.size);
      expect(recallPdfPassword(cached.pathHash)).toBe('previous-password');
    } finally {
      document.querySelector<HTMLButtonElement>('dialog footer button[type=button]')?.click();
      parser.mockRestore();
      forgetPdfPassword(cached.pathHash);
    }
  });

  it.each([
    'not a book',
    invalid,
    '<FictionBook><body><section><p>  </p></section></body></FictionBook>',
    '<FictionBook><description><title-info><annotation><p>Intro</p></annotation></title-info></description><body/></FictionBook>',
  ])('rejects unreadable FB2 on first open: %s', async (text) => {
    const remote = remoteFixture();
    remote.replace(text);
    await expect(remote.open()).rejects.toBeInstanceOf(BookParseError);
    expect(await getPersistedProgressIndex()).toEqual([]);
  });

  it('rejects a corrupt new EPUB upload without manufacturing history or leaving temporary files', async () => {
    const remote = remoteFixture('Novel.epub');
    const file = remote.replace('Not a ZIP');
    await expect(
      handleUploadedCloudBookFile({ entry: remote.entry(), sourceProvider: remote.provider, file })
    ).rejects.toBeInstanceOf(BookParseError);
    expect(await getPersistedProgressIndex()).toEqual([]);
    expect(await getPlatform().fileStore.listKeys()).toEqual([]);
  });

  it('does not advertise a corrupt same-path local file or reset history on a corrected import', async () => {
    const open = (text: string) =>
      importSingleLocalFile({ file: new File([text], 'Local.fb2'), zipCodepage: 'auto' });
    const first = await open(valid);
    if (first.kind !== 'book') throw new Error('Expected book');
    const pathHash = first.metadata.pathHash;
    await putBookState({ pathHash, ...progress });
    await upsertLocalProgressIndexForBook(pathHash);
    const before = await getPersistedProgressIndex();
    await expect(open(invalid)).rejects.toThrow('Expected a FictionBook document');
    expect(await getPlatform().fileStore.listKeys()).toEqual([]);
    expect(await getBookMetadata(pathHash)).toBeUndefined();
    expect(await getPersistedProgressIndex()).toEqual(before);
    await open(valid.replace('Readable paragraph', 'Readable paragraph, corrected.'));
    expect(await getBookState(pathHash)).toMatchObject(progress);
    expect(await getPersistedProgressIndex()).toMatchObject([
      {
        bookId: before[0]!.bookId,
        p: 40,
        anchor,
        bookmarks: progress.bookmarks,
        bookmarkTombstones: progress.bookmarkTombstones,
      },
    ]);
  });

  it('detects remote file version changes across etag/rev, size, and mtime', () => {
    const local = {
      remoteEtag: 'etag-1',
      remoteRev: 'rev-1',
      remoteSize: 1000,
      remoteMtime: 5000,
      remoteLastModified: 5000,
    };
    expect(hasRemoteBookVersionChanged(local, { eTag: 'etag-1', size: 1000, mtime: 5000 })).toBe(
      false
    );
    expect(hasRemoteBookVersionChanged(local, { eTag: 'etag-2', size: 1000, mtime: 5000 })).toBe(
      true
    );
    expect(
      hasRemoteBookVersionChanged(
        { remoteSize: 1000, remoteMtime: 5000 },
        { size: 1400, mtime: 5000 }
      )
    ).toBe(true);
    expect(
      hasRemoteBookVersionChanged(
        { remoteSize: 1000, remoteMtime: 5000 },
        { size: 1000, mtime: 9000 }
      )
    ).toBe(true);
  });

  it('re-ingests changed remote cloud book, preserves reading anchor, recalculates % and fileSize, and falls back offline', async () => {
    // Edition 1: 1 chapter (~1000 chars)
    const v1Text = makeFb2Doc([{ title: 'Chapter One', body: 'A'.repeat(1000) }]);
    // Edition 2: chapter 1 preserved + huge chapter 2 (~1000 chars) appended -> 50% becomes ~25%
    const v2Text = makeFb2Doc([
      { title: 'Chapter One', body: 'A'.repeat(1000) },
      { title: 'Chapter Two', body: 'B'.repeat(1000) },
    ]);
    let currentBytes = new TextEncoder().encode(v1Text);
    let currentMeta: CloudFileEntry = {
      id: 'Books/Novel.fb2',
      name: 'Novel.fb2',
      relativePath: 'Books/Novel.fb2',
      isFolder: false,
      size: currentBytes.byteLength,
      mtime: 10_000,
      eTag: 'rev-v1',
    };
    let shouldFailRemote = false;

    const provider: BookSourceProvider = {
      sourceId: 'webdav:nas',
      providerType: 'webdav',
      displayName: 'Home NAS',
      canWrite: true,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [currentMeta],
      getFileMeta: async () => {
        if (shouldFailRemote) throw new Error('Network offline');
        return currentMeta;
      },
      downloadFileStream: async () => {
        if (shouldFailRemote) throw new Error('Network offline');
        return new ReadableStream({
          start(controller) {
            controller.enqueue(currentBytes);
            controller.close();
          },
        });
      },
    };

    // 1. Initial open caches v1
    const first = await openOrCacheCloudBook({
      sourceProvider: provider,
      entry: currentMeta,
    });
    expect(first.kind).toBe('book');
    if (first.kind !== 'book') return;
    expect(first.metadata.remoteEtag).toBe('rev-v1');
    expect(first.metadata.chapterCount).toBe(1);

    // Save reading anchor at 50% inside Chapter 0
    await putBookState({
      pathHash: first.metadata.pathHash,
      updatedAt: 20_000,
      percent: 50,
      anchor: {
        chapterId: first.metadata.chapterIds?.[0] ?? 'ch-0',
        chapterIndex: 0,
        blockIndex: 1,
        charOffset: 500,
        contextBefore: 'AAA',
        contextAfter: 'AAA',
        globalPercent: 50,
        updatedAt: 20_000,
      },
    });

    // 2. Same version -> returned immediately from cache
    const cachedHit = await openOrCacheCloudBook({
      sourceProvider: provider,
      entry: currentMeta,
      checkRemoteUpdate: true,
    });
    expect(cachedHit.kind).toBe('book');
    if (cachedHit.kind === 'book') {
      expect(cachedHit.fromCache).toBe(true);
    }

    // 3. Server file replaced externally with v2 (2 chapters)
    currentBytes = new TextEncoder().encode(v2Text);
    currentMeta = {
      ...currentMeta,
      size: currentBytes.byteLength,
      mtime: 30_000,
      eTag: 'rev-v2',
    };

    const refreshed = await openOrCacheCloudBook({
      sourceProvider: provider,
      entry: currentMeta,
      checkRemoteUpdate: true,
    });
    expect(refreshed.kind).toBe('book');
    if (refreshed.kind !== 'book') return;
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.updatedFromCloud).toBe(true);
    expect(refreshed.metadata.chapterCount).toBe(2);
    expect(refreshed.metadata.remoteEtag).toBe('rev-v2');
    expect(refreshed.metadata.fileSize).toBe(currentBytes.byteLength);
    expect(refreshed.state?.anchor?.chapterIndex).toBe(0);
    expect(refreshed.state?.percent).toBeLessThan(35);
    expect(refreshed.state?.percent).toBeGreaterThan(15);

    const idxEntries = await getPersistedProgressIndex();
    expect(idxEntries.some((e) => Math.abs(e.p - (refreshed.state?.percent ?? 0)) < 0.1)).toBe(
      true
    );

    // 4. Offline error when opening falls back cleanly to cached v2 without throwing
    shouldFailRemote = true;
    const offlineOpen = await openOrCacheCloudBook({
      sourceProvider: provider,
      entry: currentMeta,
      checkRemoteUpdate: true,
    });
    expect(offlineOpen.kind).toBe('book');
    if (offlineOpen.kind === 'book') {
      expect(offlineOpen.fromCache).toBe(true);
      expect(offlineOpen.metadata.chapterCount).toBe(2);
    }

    // 5. Direct upload overwrite helper updates cache & recalculates % immediately
    const v3Text = makeFb2Doc([{ title: 'Chapter One', body: 'A'.repeat(1000) }]);
    const v3Bytes = new TextEncoder().encode(v3Text);
    const v3File = new File([v3Bytes], 'Novel.fb2', { type: 'text/xml', lastModified: 40_000 });
    // A real large File may be impossible to buffer. Only slices/stream may be read.
    Object.defineProperty(v3File, 'stream', { value: () => new Blob([v3Bytes]).stream() });
    Object.defineProperty(v3File, 'arrayBuffer', {
      value: () => {
        throw new Error('Unexpected full-file read');
      },
    });
    const v3Res = await refreshCachedCloudBookFromFile({
      sourceProvider: provider,
      entry: { ...currentMeta, size: v3Bytes.byteLength, mtime: 40_000, eTag: 'rev-v3' },
      file: v3File,
      existingMeta: (await getBookMetadata(first.metadata.pathHash))!,
    });
    expect(v3Res?.metadata.remoteEtag).toBe('rev-v3');
    expect(v3Res?.metadata.chapterCount).toBe(1);
    const reloadedState = await getBookState(first.metadata.pathHash);
    expect(reloadedState?.percent).toBeGreaterThan(40);
  });

  it('handleUploadedCloudBookFile recalculates % by anchor resolution for progressIndex match and preserves missing chapter anchor', async () => {
    setPlatformFileStore(createMemoryFileStore());
    const provider: BookSourceProvider = {
      sourceId: 'webdav:nas',
      providerType: 'webdav',
      getAccountLabel: () => 'reader~nas.example',
      displayName: 'Home NAS',
      canWrite: true,
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [],
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
    };

    const fb2V2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <author><first-name>A</first-name><last-name>B</last-name></author>
      <book-title>Serial Story</book-title>
    </title-info>
  </description>
  <body>
    <section id="ch0"><title><p>Ch1</p></title><p>${'A'.repeat(500)}</p></section>
    <section id="ch1"><title><p>Ch2</p></title><p>${'B'.repeat(1500)}</p></section>
  </body>
</FictionBook>`;
    const v2File = new File([new TextEncoder().encode(fb2V2)], 'SerialStory.fb2', {
      type: 'text/xml',
      lastModified: 10_000,
    });

    const seededEntry = {
      bookId: 'bid-serial',
      bookmarkTombstones: { deleted: 4_999 },
      contentHash: 'old-hash',
      pathSuffix: 'books/serialstory.fb2',
      fileName: 'SerialStory.fb2',
      sourceId: 'webdav:nas',
      sourceUri: 'reader~nas.example@webdav:/Books/SerialStory.fb2',
      format: 'fb2',
      title: 'Serial Story',
      author: 'A B',
      fileSize: 550,
      p: 80,
      t: 5_000,
      anchor: {
        chapterId: 'ch0',
        chapterIndex: 0,
        blockIndex: 1,
        charOffset: 400,
        contextBefore: 'AAAA',
        contextAfter: 'AAAA',
        globalPercent: 80,
        updatedAt: 5_000,
      },
    };
    await putPersistedProgressIndex([seededEntry]);

    const res = await handleUploadedCloudBookFile({
      sourceProvider: provider,
      entry: {
        id: 'Books/SerialStory.fb2',
        name: 'SerialStory.fb2',
        relativePath: 'Books/SerialStory.fb2',
        isFolder: false,
        size: v2File.size,
        mtime: 10_000,
        eTag: 'rev-v2',
      },
      file: v2File,
      progressIndex: [seededEntry],
    });
    expect(res.updatedHistoryOrCache).toBe(true);

    const updatedIdx = await getPersistedProgressIndex();
    const matched = updatedIdx.find((e) => e.bookId === 'bid-serial');
    expect(matched).toBeDefined();
    expect(matched?.fileSize).toBe(v2File.size);
    // charOffset 400 in ch0 (~403 / 2006) => ~20.1%
    expect(matched?.p ?? 0).toBeLessThan(30);
    expect(matched?.p ?? 0).toBeGreaterThan(15);

    // Now test upload where saved anchor's chapter does not exist in the uploaded edition -> preserve anchor untouched
    const openRes = await openOrCacheCloudBook({
      sourceProvider: {
        ...provider,
        getFileMeta: async () => ({
          id: 'Books/SerialStory.fb2',
          name: 'SerialStory.fb2',
          relativePath: 'Books/SerialStory.fb2',
          isFolder: false,
          size: v2File.size,
          mtime: 10_000,
          eTag: 'rev-v2',
        }),
        downloadFileStream: async () =>
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(fb2V2));
              c.close();
            },
          }),
      },
      entry: {
        id: 'Books/SerialStory.fb2',
        name: 'SerialStory.fb2',
        relativePath: 'Books/SerialStory.fb2',
        isFolder: false,
        size: v2File.size,
        mtime: 10_000,
        eTag: 'rev-v2',
      },
    });
    if (openRes.kind !== 'book') throw new Error('Expected openOrCacheCloudBook to return book');
    const cachedMeta = openRes.metadata;

    await putBookState({
      pathHash: cachedMeta.pathHash,
      updatedAt: 9_000,
      percent: 64.5,
      anchor: {
        chapterId: 'missing-chapter-99',
        chapterIndex: 9,
        blockIndex: 2,
        charOffset: 120,
        contextBefore: 'MissingBefore',
        contextAfter: 'MissingAfter',
        globalPercent: 64.5,
        updatedAt: 9_000,
      },
    });

    const v3File = new File([new TextEncoder().encode(fb2V2)], 'SerialStory.fb2', {
      type: 'text/xml',
      lastModified: 15_000,
    });
    await handleUploadedCloudBookFile({
      sourceProvider: provider,
      entry: {
        id: 'Books/SerialStory.fb2',
        name: 'SerialStory.fb2',
        relativePath: 'Books/SerialStory.fb2',
        isFolder: false,
        size: v3File.size,
        mtime: 15_000,
        eTag: 'rev-v3',
      },
      file: v3File,
      existingCachedMeta: cachedMeta,
    });

    const preservedState = await getBookState(cachedMeta.pathHash);
    expect(preservedState?.percent).toBe(64.5);
    expect(preservedState?.anchor?.chapterId).toBe('missing-chapter-99');
    expect(preservedState?.anchor?.chapterIndex).toBe(9);
  });

  it('handleUploadedCloudBookFile extracts and caches lossy cover thumbnail on brand-new upload', async () => {
    setPlatformFileStore(createMemoryFileStore());
    const origCreateImageBitmap = globalThis.createImageBitmap;
    const origCreateElement = document.createElement.bind(document);
    const origOffscreenCanvas = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;

    (globalThis as { createImageBitmap: unknown }).createImageBitmap = async () => ({
      width: 240,
      height: 360,
      close: () => {},
    });
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = undefined;
    document.createElement = ((tag: string) => {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            fillStyle: '',
            fillRect: () => {},
            drawImage: () => {},
          }),
          toBlob: (cb: (b: Blob | null) => void, mime = 'image/webp') => {
            cb(new Blob([new Uint8Array([82, 73, 70, 70])], { type: mime }));
          },
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    }) as typeof document.createElement;

    try {
      const provider: BookSourceProvider = {
        sourceId: 'webdav:nas',
        providerType: 'webdav',
        displayName: 'Home NAS',
        canWrite: true,
        isAuthenticated: async () => true,
        authenticate: async () => {},
        logout: async () => {},
        listDirectory: async () => [],
        getFileMeta: async () => null,
        downloadFileStream: async () => new ReadableStream(),
      };

      const fb2WithCover = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <author><first-name>Cover</first-name><last-name>Author</last-name></author>
      <book-title>Illustrated Book</book-title>
      <coverpage><image l:href="#cover.png"/></coverpage>
    </title-info>
  </description>
  <body><section><title><p>One</p></title><p>Hello</p></section></body>
  <binary id="cover.png" content-type="image/png">iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==</binary>
</FictionBook>`;

      const file = new File([new TextEncoder().encode(fb2WithCover)], 'Illustrated.fb2', {
        type: 'text/xml',
        lastModified: 20_000,
      });

      const res = await handleUploadedCloudBookFile({
        sourceProvider: provider,
        entry: {
          id: 'Books/Illustrated.fb2',
          name: 'Illustrated.fb2',
          relativePath: 'Books/Illustrated.fb2',
          isFolder: false,
          size: file.size,
          mtime: 20_000,
          eTag: 'etag-cover-1',
        },
        file,
        progressIndex: [],
      });

      expect(res.updatedHistoryOrCache).toBe(false);
      expect(res.cachedThumbnail).toBe(true);

      const expectedSourceKey = buildCloudSourcePathKey('webdav:nas', 'Books/Illustrated.fb2');
      const allThumbs = await getAllCoverThumbnails();
      const matchedThumb = allThumbs.find((t) => t.sourcePathKey === expectedSourceKey);
      expect(matchedThumb).toBeDefined();
      expect(['image/webp', 'image/jpeg']).toContain(matchedThumb?.mimeType);
      expect(matchedThumb?.blob?.size).toBeGreaterThan(0);

      // Overwrite brand-new upload with a different cover -> replaces old sourcePathKey thumbnail cleanly (no orphan left behind)
      let updateNotifications = 0;
      const unsub = subscribeCoverThumbnailsUpdated(() => {
        updateNotifications += 1;
      });
      try {
        const fb2CoverV2 = fb2WithCover
          .replace('<p>Hello</p>', '<p>Hello Edition Two</p>')
          .replace(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACcSAv9hG/3RAAAAAElFTkSuQmCC'
          );
        const fileV2 = new File([new TextEncoder().encode(fb2CoverV2)], 'Illustrated.fb2', {
          type: 'text/xml',
          lastModified: 25_000,
        });
        await handleUploadedCloudBookFile({
          sourceProvider: provider,
          entry: {
            id: 'Books/Illustrated.fb2',
            name: 'Illustrated.fb2',
            relativePath: 'Books/Illustrated.fb2',
            isFolder: false,
            size: fileV2.size,
            mtime: 25_000,
            eTag: 'etag-cover-2',
          },
          file: fileV2,
          progressIndex: [],
        });

        const v2Thumbs = (await getAllCoverThumbnails()).filter(
          (t) => t.sourcePathKey === expectedSourceKey
        );
        expect(v2Thumbs).toHaveLength(1);
        expect(v2Thumbs[0]?.bookId).not.toBe(matchedThumb?.bookId);
        expect(updateNotifications).toBeGreaterThanOrEqual(1);

        // Overwrite with an edition that has NO cover -> deletes stale thumbnail and notifies listeners
        const notifBeforeDelete = updateNotifications;
        const fb2NoCover = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <author><first-name>Cover</first-name><last-name>Author</last-name></author>
      <book-title>Illustrated Book</book-title>
    </title-info>
  </description>
  <body><section><title><p>One</p></title><p>No cover anymore</p></section></body>
</FictionBook>`;
        const fileV3 = new File([new TextEncoder().encode(fb2NoCover)], 'Illustrated.fb2', {
          type: 'text/xml',
          lastModified: 30_000,
        });
        await handleUploadedCloudBookFile({
          sourceProvider: provider,
          entry: {
            id: 'Books/Illustrated.fb2',
            name: 'Illustrated.fb2',
            relativePath: 'Books/Illustrated.fb2',
            isFolder: false,
            size: fileV3.size,
            mtime: 30_000,
            eTag: 'etag-cover-3',
          },
          file: fileV3,
          progressIndex: [],
        });

        expect(
          (await getAllCoverThumbnails()).filter((t) => t.sourcePathKey === expectedSourceKey)
        ).toHaveLength(0);
        expect(updateNotifications).toBeGreaterThan(notifBeforeDelete);
      } finally {
        unsub();
      }
    } finally {
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCreateImageBitmap;
      (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreenCanvas;
      document.createElement = origCreateElement;
    }
  });
});
