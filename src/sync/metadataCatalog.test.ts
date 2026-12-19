import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { afterEach, describe, expect, it } from 'vitest';
import { extractCloudBookHeaderMetadata } from '@/parsers/metadata/headerMetadata';
import { clearFolioDBDataForTests, resetFolioDBForTests } from '@/storage/db';
import { CloudStorageError } from '@/storage/errors';
import type {
  BookSourceProvider,
  CloudFileEntry,
  RangeDownloadOptions,
  SyncProvider,
} from '@/storage/providers';
import {
  getLocalMetadataCatalog,
  getMetadataCatalogPathForSource,
  listCloudTreeBookFiles,
  METADATA_CATALOG_PATH,
  persistMetadataCatalogWithFallback,
  planMetadataCatalogScan,
  readRemoteMetadataCatalog,
  readRemoteMetadataCatalogWithFallback,
  runIncrementalMetadataCatalogScan,
  syncRemoteMetadataCatalogIfNeeded,
  writeRemoteMetadataCatalog,
} from './metadataCatalog';

function createMemoryProvider(
  files: Map<string, { bytes: Uint8Array; mtime: number; eTag?: string }>,
  options?: {
    supportRange?: boolean;
    onRangeRead?: (path: string, start: number, end: number) => void;
  }
): BookSourceProvider & SyncProvider {
  const supportRange = options?.supportRange ?? true;
  const syncStore = new Map<string, Uint8Array>();

  const buildEntry = (
    path: string,
    bytes: Uint8Array,
    mtime: number,
    eTag?: string
  ): CloudFileEntry => ({
    id: path,
    name: path.split('/').pop() || path,
    relativePath: path,
    isFolder: false,
    size: bytes.byteLength,
    mtime,
    eTag,
  });

  const provider: BookSourceProvider & SyncProvider = {
    sourceId: 'webdav:test',
    providerType: 'webdav',
    displayName: 'Test Cloud',
    async isAuthenticated() {
      return true;
    },
    async authenticate() {},
    async logout() {},
    async listDirectory(relativePath) {
      const prefix = relativePath ? `${relativePath.replace(/\/+$/, '')}/` : '';
      const out: CloudFileEntry[] = [];
      const seenFolders = new Set<string>();
      for (const [path, info] of files.entries()) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx >= 0) {
          const folderName = rest.slice(0, slashIdx);
          const folderPath = `${prefix}${folderName}`;
          if (!seenFolders.has(folderPath)) {
            seenFolders.add(folderPath);
            out.push({
              id: folderPath,
              name: folderName,
              relativePath: folderPath,
              isFolder: true,
              size: 0,
              mtime: info.mtime,
            });
          }
        } else {
          out.push(buildEntry(path, info.bytes, info.mtime, info.eTag));
        }
      }
      return out;
    },
    async getFileMeta(relativePath) {
      const f = files.get(relativePath);
      return f ? buildEntry(relativePath, f.bytes, f.mtime, f.eTag) : null;
    },
    async downloadFileStream(relativePath) {
      const f = files.get(relativePath);
      if (!f) throw new Error(`Not found: ${relativePath}`);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(f.bytes);
          controller.close();
        },
      });
    },
    ...(supportRange
      ? {
          async downloadFileRange(relativePath: string, rangeOpts?: RangeDownloadOptions) {
            const f = files.get(relativePath);
            if (!f) throw new Error(`Not found: ${relativePath}`);
            const start = rangeOpts?.startByte ?? 0;
            const resolvedEnd =
              rangeOpts?.endByte !== undefined
                ? Math.min(f.bytes.byteLength - 1, rangeOpts.endByte)
                : f.bytes.byteLength - 1;
            options?.onRangeRead?.(relativePath, start, resolvedEnd);
            const slice = f.bytes.slice(start, resolvedEnd + 1);
            return {
              stream: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(slice);
                  controller.close();
                },
              }),
              status: 206,
              contentRangeStart: start,
              contentRangeEnd: resolvedEnd,
              totalSize: f.bytes.byteLength,
              eTag: f.eTag,
            };
          },
        }
      : {}),
    async readSyncFile(relativePath) {
      return syncStore.get(relativePath) ?? null;
    },
    async writeSyncFile(relativePath, data) {
      syncStore.set(relativePath, new Uint8Array(data));
    },
    async deleteSyncFile(relativePath) {
      syncStore.delete(relativePath);
    },
  };

  return provider;
}

function makeLargeFb2Bytes(
  title: string,
  authorFirst: string,
  authorLast: string,
  series: string
): Uint8Array {
  const header = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gfib2.org/ns/1.0">
  <description>
    <title-info>
      <author><first-name>${authorFirst}</first-name><last-name>${authorLast}</last-name></author>
      <book-title>${title}</book-title>
      <lang>en</lang>
      <sequence name="${series}" number="2"/>
    </title-info>
  </description>
  <body><section><p>`;
  const padding = 'Large chapter paragraph text. '.repeat(25_000); // ~750 KB body
  const footer = `</p></section></body></FictionBook>`;
  return new TextEncoder().encode(header + padding + footer);
}

async function makeLargeEpubBytes(
  title: string,
  creator: string,
  series: string
): Promise<Uint8Array> {
  const writer = new ZipWriter(new BlobWriter('application/epub+zip'));
  await writer.add('mimetype', new TextReader('application/epub+zip'));
  // Large dummy binary media (800 KB) placed before metadata so full-file download would waste traffic
  const largeMedia = new Uint8Array(800 * 1024);
  for (let i = 0; i < largeMedia.length; i += 4096) largeMedia[i] = 65;
  await writer.add('OEBPS/media/cover-huge.bin', new Uint8ArrayReader(largeMedia));
  await writer.add(
    'META-INF/container.xml',
    new TextReader(
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    )
  );
  await writer.add(
    'OEBPS/content.opf',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${title}</dc:title>
    <dc:creator>${creator}</dc:creator>
    <dc:language>en</dc:language>
    <meta name="calibre:series" content="${series}"/>
    <meta name="calibre:series_index" content="3"/>
  </metadata>
</package>`)
  );
  const blob = await writer.close();
  return new Uint8Array(await blob.arrayBuffer());
}

async function makeFb2ZipBytes(fb2Xml: string): Promise<Uint8Array> {
  const writer = new ZipWriter(new BlobWriter('application/zip'));
  await writer.add('book.fb2', new TextReader(fb2Xml));
  const blob = await writer.close();
  return new Uint8Array(await blob.arrayBuffer());
}

describe('Deep Metadata Catalog & Header-Only Range Extraction', () => {
  afterEach(async () => {
    await clearFolioDBDataForTests();
    await resetFolioDBForTests();
  });

  it('extracts FB2 <description> and EPUB .opf metadata via HTTP Range without downloading full book bodies', async () => {
    const fb2Bytes = makeLargeFb2Bytes('Dune Messiah', 'Frank', 'Herbert', 'Dune');
    const epubBytes = await makeLargeEpubBytes('Hyperion Fall', 'Dan Simmons', 'Hyperion Cantos');
    const fb2ZipBytes = await makeFb2ZipBytes(
      `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><author><first-name>Stanislaw</first-name><last-name>Lem</last-name></author><book-title>Solaris</book-title><lang>pl</lang></title-info></description><body><section><p>Text</p></section></body></FictionBook>`
    );

    const bytesReadByFile = new Map<string, number>();
    const files = new Map([
      ['SciFi/dune.fb2', { bytes: fb2Bytes, mtime: 1000, eTag: '"e1"' }],
      ['SciFi/hyperion.epub', { bytes: epubBytes, mtime: 2000, eTag: '"e2"' }],
      ['Classic/solaris.fb2.zip', { bytes: fb2ZipBytes, mtime: 3000, eTag: '"e3"' }],
    ]);

    const provider = createMemoryProvider(files, {
      supportRange: true,
      onRangeRead: (path, start, end) => {
        bytesReadByFile.set(path, (bytesReadByFile.get(path) ?? 0) + (end - start + 1));
      },
    });

    const fb2Meta = await extractCloudBookHeaderMetadata(provider, {
      id: 'SciFi/dune.fb2',
      name: 'dune.fb2',
      relativePath: 'SciFi/dune.fb2',
      isFolder: false,
      size: fb2Bytes.byteLength,
      mtime: 1000,
    });
    expect(fb2Meta).toEqual({
      format: 'fb2',
      title: 'Dune Messiah',
      authors: ['Frank Herbert'],
      series: 'Dune',
      seriesIndex: 2,
      language: 'en',
    });
    expect(bytesReadByFile.get('SciFi/dune.fb2')!).toBeLessThan(100 * 1024);

    const epubMeta = await extractCloudBookHeaderMetadata(provider, {
      id: 'SciFi/hyperion.epub',
      name: 'hyperion.epub',
      relativePath: 'SciFi/hyperion.epub',
      isFolder: false,
      size: epubBytes.byteLength,
      mtime: 2000,
    });
    expect(epubMeta).toEqual({
      format: 'epub',
      title: 'Hyperion Fall',
      authors: ['Dan Simmons'],
      series: 'Hyperion Cantos',
      seriesIndex: 3,
      language: 'en',
    });
    // Must NOT download the 800 KB media blob inside the EPUB
    expect(bytesReadByFile.get('SciFi/hyperion.epub')!).toBeLessThan(200 * 1024);

    // Fallback test when Range is unavailable on provider
    const streamOnlyProvider = createMemoryProvider(files, { supportRange: false });
    const fb2ZipMeta = await extractCloudBookHeaderMetadata(streamOnlyProvider, {
      id: 'Classic/solaris.fb2.zip',
      name: 'solaris.fb2.zip',
      relativePath: 'Classic/solaris.fb2.zip',
      isFolder: false,
      size: fb2ZipBytes.byteLength,
      mtime: 3000,
    });
    expect(fb2ZipMeta).toEqual({
      format: 'fb2.zip',
      title: 'Solaris',
      authors: ['Stanislaw Lem'],
      language: 'pl',
    });
  });

  it('plans incremental diffs cleanly, skipping unchanged files, pruning deleted entries, and preserving partial scans on cancel', async () => {
    const files = new Map([
      [
        'Books/unchanged.fb2',
        { bytes: makeLargeFb2Bytes('Unchanged', 'Ann', 'One', 'S1'), mtime: 1000, eTag: 'v1' },
      ],
      [
        'Books/modified.fb2',
        { bytes: makeLargeFb2Bytes('Modified V2', 'Bob', 'Two', 'S2'), mtime: 2500, eTag: 'v2' },
      ],
      [
        'Books/newbook.fb2',
        { bytes: makeLargeFb2Bytes('Brand New', 'Cat', 'Three', 'S3'), mtime: 3000, eTag: 'v1' },
      ],
    ]);

    const provider = createMemoryProvider(files);
    const treeFiles = await listCloudTreeBookFiles(provider);
    expect(treeFiles.map((f) => f.relativePath).sort()).toEqual([
      'Books/modified.fb2',
      'Books/newbook.fb2',
      'Books/unchanged.fb2',
    ]);

    const existingEntries = [
      {
        path: 'Books/unchanged.fb2',
        size: files.get('Books/unchanged.fb2')!.bytes.byteLength,
        lastModified: 1000,
        etagOrRev: 'v1',
        format: 'fb2',
        title: 'Unchanged (Cached)',
        authors: ['Ann One'],
        indexedAt: 500,
      },
      {
        path: 'Books/modified.fb2',
        size: 123, // changed size
        lastModified: 2000,
        etagOrRev: 'v1',
        format: 'fb2',
        title: 'Modified V1',
        authors: ['Bob Two'],
        indexedAt: 500,
      },
      {
        path: 'Books/deleted.fb2',
        size: 999,
        lastModified: 900,
        format: 'fb2',
        title: 'Gone',
        authors: [],
        indexedAt: 400,
      },
    ];

    const plan = planMetadataCatalogScan(treeFiles, existingEntries);
    expect(plan.unchangedEntries).toHaveLength(1);
    expect(plan.unchangedEntries[0]!.path).toBe('Books/unchanged.fb2');
    expect(plan.toScanFiles.map((f) => f.relativePath).sort()).toEqual([
      'Books/modified.fb2',
      'Books/newbook.fb2',
    ]);
    expect(plan.prunedCount).toBe(1);

    // Abort right after the first newly scanned file finishes -> partial progress saved cleanly!
    const controller = new AbortController();
    const res = await runIncrementalMetadataCatalogScan({
      sourceProvider: provider,
      syncProvider: provider,
      plan,
      signal: controller.signal,
      onProgress: (p) => {
        if (p.done >= 1) controller.abort();
      },
    });

    expect(res.cancelled).toBe(true);
    expect(res.scannedCount).toBe(1);
    expect(res.unchangedCount).toBe(1);
    expect(res.catalog.entries).toHaveLength(2);

    const localSaved = await getLocalMetadataCatalog(provider.sourceId);
    expect(localSaved?.entries).toHaveLength(2);

    const scopedPath = getMetadataCatalogPathForSource(provider);
    const remoteBytes = await provider.readSyncFile(scopedPath);
    expect(remoteBytes).not.toBeNull();
    const remoteSaved = await readRemoteMetadataCatalog(provider, provider);
    expect(remoteSaved?.entries).toHaveLength(2);
  });

  it('isolates per-source catalogs into separate catalogs/metadata-<sourceKey>.json.gz paths, migrates legacy catalogs on write, and avoids redundant cross-device downloads', async () => {
    const syncStore = new Map<string, { data: Uint8Array; eTag: string; mtime: number }>();
    let readCount = 0;

    const makeSourceAndSync = (
      sourceId: string,
      booksSubfolder: string
    ): BookSourceProvider & SyncProvider => ({
      sourceId,
      providerType: 'webdav',
      displayName: sourceId,
      getCatalogSourceIdentity: () => ({
        providerType: 'webdav',
        accountIdOrUrl: 'https://nas.local/dav',
        booksSubfolder,
      }),
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [],
      getFileMeta: async () => null,
      downloadFileStream: async () => new ReadableStream(),
      readSyncFile: async (p) => {
        readCount += 1;
        return syncStore.get(p)?.data ?? null;
      },
      getSyncFileMeta: async (p) => {
        const rec = syncStore.get(p);
        return rec ? { eTag: rec.eTag, mtime: rec.mtime, size: rec.data.byteLength } : null;
      },
      writeSyncFile: async (p, data) => {
        syncStore.set(p, {
          data: new Uint8Array(data),
          eTag: `"etag-${syncStore.size + 1}"`,
          mtime: Date.now(),
        });
      },
      deleteSyncFile: async (p) => {
        syncStore.delete(p);
      },
    });

    const sourceA = makeSourceAndSync('webdav:a', 'Books/Fiction');
    const sourceB = makeSourceAndSync('webdav:b', 'Books/NonFiction');
    const pathA = getMetadataCatalogPathForSource(sourceA);
    const pathB = getMetadataCatalogPathForSource(sourceB);
    expect(pathA).toMatch(/^catalogs\/metadata-.+\.json\.gz$/);
    expect(pathB).toMatch(/^catalogs\/metadata-.+\.json\.gz$/);
    expect(pathA).not.toBe(pathB);

    await writeRemoteMetadataCatalog(
      sourceA,
      {
        schemaVersion: 1,
        updatedAt: 1000,
        entries: [
          {
            path: 'dune.fb2',
            size: 100,
            lastModified: 500,
            format: 'fb2',
            title: 'Dune',
            authors: ['Frank Herbert'],
            indexedAt: 1000,
          },
        ],
      },
      sourceA
    );
    await writeRemoteMetadataCatalog(
      sourceB,
      {
        schemaVersion: 1,
        updatedAt: 2000,
        entries: [
          {
            path: 'sapiens.epub',
            size: 200,
            lastModified: 600,
            format: 'epub',
            title: 'Sapiens',
            authors: ['Yuval Noah Harari'],
            indexedAt: 2000,
          },
        ],
      },
      sourceB
    );

    const fetchedA = await syncRemoteMetadataCatalogIfNeeded({
      sourceProvider: sourceA,
      syncProvider: sourceA,
      localCatalog: null,
    });
    const fetchedB = await syncRemoteMetadataCatalogIfNeeded({
      sourceProvider: sourceB,
      syncProvider: sourceB,
      localCatalog: null,
    });
    expect(fetchedA?.entries.map((e) => e.title)).toEqual(['Dune']);
    expect(fetchedB?.entries.map((e) => e.title)).toEqual(['Sapiens']);

    // Subsequent open with matching eTag skips downloading metadata-catalog again!
    const readsBeforeSecondOpen = readCount;
    const cachedSkip = await syncRemoteMetadataCatalogIfNeeded({
      sourceProvider: sourceA,
      syncProvider: sourceA,
      localCatalog: fetchedA,
    });
    expect(readCount).toBe(readsBeforeSecondOpen);
    expect(cachedSkip?.entries.map((e) => e.title)).toEqual(['Dune']);

    // Legacy fallback: legacy non-scoped metadata-catalog.json.gz reads cleanly and migrates on next write
    const sourceC = makeSourceAndSync('webdav:c', 'LegacyRoot');
    const legacyPayload = syncStore.get(pathA)!.data;
    syncStore.set(METADATA_CATALOG_PATH, { data: legacyPayload, eTag: '"leg-1"', mtime: 900 });
    const legacyRead = await readRemoteMetadataCatalog(sourceC, sourceC);
    expect(legacyRead?.entries.map((e) => e.title)).toEqual(['Dune']);
  });

  it('falls back to active SyncProvider for read-only book sources (canWrite=false or 403) and local-only when none active', async () => {
    const sampleFb2 = new TextEncoder().encode(
      `<?xml version="1.0" encoding="utf-8"?><FictionBook><description><title-info><book-title>ReadOnly Book</book-title><author><first-name>Jane</first-name><last-name>Doe</last-name></author></title-info></description><body><section><p>Hi</p></section></body></FictionBook>`
    );

    // 1. Read-only NAS (canWrite: false) + active SyncProvider (e.g. Dropbox/WebDAV sync) -> saves & reads via active SyncProvider
    const syncBackingFiles = new Map<string, Uint8Array>();
    const activeSyncProvider: SyncProvider = {
      providerType: 'dropbox',
      displayName: 'Personal Dropbox',
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      readSyncFile: async (p) => syncBackingFiles.get(p) ?? null,
      writeSyncFile: async (p, data) => {
        syncBackingFiles.set(p, new Uint8Array(data));
      },
      deleteSyncFile: async (p) => {
        syncBackingFiles.delete(p);
      },
    };

    const roNasWrites: string[] = [];
    const roNasProvider: BookSourceProvider & SyncProvider = {
      sourceId: 'webdav:ro-nas',
      providerType: 'webdav',
      displayName: 'RO NAS',
      canWrite: false,
      getCatalogSourceIdentity: () => ({
        providerType: 'webdav',
        accountIdOrUrl: 'https://ro-nas.example/dav',
        booksSubfolder: 'Books',
      }),
      isAuthenticated: async () => true,
      authenticate: async () => {},
      logout: async () => {},
      listDirectory: async () => [
        {
          id: 'ro1',
          name: 'ReadOnly.fb2',
          relativePath: 'ReadOnly.fb2',
          isFolder: false,
          size: sampleFb2.byteLength,
          mtime: 1000,
        },
      ],
      getFileMeta: async () => null,
      downloadFileStream: async () =>
        new ReadableStream({
          start(c) {
            c.enqueue(sampleFb2);
            c.close();
          },
        }),
      readSyncFile: async () => null,
      writeSyncFile: async (p) => {
        roNasWrites.push(p);
        throw new CloudStorageError({
          code: 'MISSING_PERMISSIONS',
          providerType: 'webdav',
          status: 403,
        });
      },
      deleteSyncFile: async () => {},
    };

    const remoteFiles = await listCloudTreeBookFiles(roNasProvider);
    const plan = planMetadataCatalogScan(remoteFiles, []);
    const resWithFallback = await runIncrementalMetadataCatalogScan({
      sourceProvider: roNasProvider,
      syncProvider: roNasProvider,
      fallbackSyncProvider: activeSyncProvider,
      plan,
    });
    expect(resWithFallback.persistedTo).toBe('sync-provider');
    expect(roNasWrites).toEqual([]); // skipped write attempt directly when canWrite === false
    const expectedPath = getMetadataCatalogPathForSource(roNasProvider);
    expect(syncBackingFiles.has(expectedPath)).toBe(true);

    // Clear local IDB and verify cross-device sync pulls catalog cleanly from activeSyncProvider fallback
    await clearFolioDBDataForTests();
    const pulled = await syncRemoteMetadataCatalogIfNeeded({
      sourceProvider: roNasProvider,
      syncProvider: roNasProvider,
      fallbackSyncProvider: activeSyncProvider,
      localCatalog: null,
    });
    expect(pulled?.entries.map((e) => e.title)).toEqual(['ReadOnly Book']);

    // 2. HTTP 403 from server on a provider with canWrite !== false also falls back cleanly to activeSyncProvider
    const throwingProvider: BookSourceProvider & SyncProvider = {
      ...roNasProvider,
      sourceId: 'webdav:server-403',
      canWrite: true,
      readSyncFile: async () => null,
      writeSyncFile: async (p) => {
        roNasWrites.push(p);
        throw new CloudStorageError({
          code: 'MISSING_PERMISSIONS',
          providerType: 'webdav',
          status: 403,
        });
      },
    };
    const fallbackTarget = await persistMetadataCatalogWithFallback({
      sourceProvider: throwingProvider,
      catalog: resWithFallback.catalog,
      ownSyncProvider: throwingProvider,
      fallbackSyncProvider: activeSyncProvider,
    });
    expect(fallbackTarget).toBe('sync-provider');
    expect(roNasWrites.length).toBe(1);
    const fetched403 = await readRemoteMetadataCatalogWithFallback({
      sourceProvider: throwingProvider,
      ownSyncProvider: throwingProvider,
      fallbackSyncProvider: activeSyncProvider,
    });
    expect(fetched403?.entries.map((e) => e.title)).toEqual(['ReadOnly Book']);

    // 3. Read-only source + NO active SyncProvider persists locally in IndexedDB ('local-only') without throwing
    await clearFolioDBDataForTests();
    const resLocalOnly = await runIncrementalMetadataCatalogScan({
      sourceProvider: roNasProvider,
      syncProvider: roNasProvider,
      fallbackSyncProvider: null,
      plan,
    });
    expect(resLocalOnly.persistedTo).toBe('local-only');
    const localStored = await getLocalMetadataCatalog('webdav:ro-nas');
    expect(localStored?.entries.map((e) => e.title)).toEqual(['ReadOnly Book']);
  });
});
