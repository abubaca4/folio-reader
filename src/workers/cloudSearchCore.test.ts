import { describe, expect, it } from 'vitest';
import {
  CloudSearchWorkerClient,
  type SearchWorkerLike,
} from '@/components/library/cloudSearchClient';
import type { CloudFileEntry } from '@/storage/providers';
import type { MetadataCatalogEntry } from '@/sync/metadataCatalog';
import {
  type CloudSearchWorkerInboundMessage,
  type CloudSearchWorkerOutboundMessage,
  createCloudSearchDataset,
  executeCloudSearch,
} from './cloudSearchCore';

describe('cloudSearchCore & CloudSearchWorkerClient', () => {
  it('filters 2,600+ books quickly with strict separation between filename mode and "By metadata" mode', () => {
    const fileEntries: CloudFileEntry[] = [];
    const catalogEntries: MetadataCatalogEntry[] = [];

    for (let i = 1; i <= 2650; i++) {
      const padded = String(i).padStart(4, '0');
      const isSpecial = i === 1337;
      const folder = i % 2 === 0 ? 'ShelfA' : 'ShelfB';
      const relPath = isSpecial
        ? 'ShelfA/generic-volume.fb2'
        : `${folder}/archive-book-${padded}.fb2`;
      fileEntries.push({
        id: relPath,
        name: relPath.split('/').pop()!,
        relativePath: relPath,
        isFolder: false,
        size: 1024 + i,
        mtime: 1_000_000 + i,
      });
      catalogEntries.push({
        path: relPath,
        size: 1024 + i,
        lastModified: 1_000_000 + i,
        format: 'fb2',
        title: isSpecial ? 'Solaris Chronicles' : `Standard Tome ${padded}`,
        authors: isSpecial ? ['Stanislaw Lem'] : [`Author ${padded}`],
        series: isSpecial ? 'Classic SciFi Series' : undefined,
        seriesIndex: isSpecial ? 1 : undefined,
        indexedAt: 2_000_000,
      });
    }

    const dataset = createCloudSearchDataset(fileEntries, catalogEntries);
    expect(dataset.files).toHaveLength(2650);
    expect(dataset.catalogItems).toHaveLength(2650);

    // Filename mode must NOT match author/title/series-only hits ("Stanislaw" is not in "generic-volume.fb2")
    const filenameOnly = executeCloudSearch(dataset, {
      query: 'Stanislaw',
      mode: 'filename',
      currentPath: '',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
    });
    expect(filenameOnly).toHaveLength(0);

    // Filename mode DOES match files by filename/path
    const filenameMatch = executeCloudSearch(dataset, {
      query: 'generic-volume',
      mode: 'filename',
      currentPath: '',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
    });
    expect(filenameMatch.map((e) => e.relativePath)).toEqual(['ShelfA/generic-volume.fb2']);

    // "By metadata" mode DOES match strictly by title/author/series, even when filename has neither
    const byAuthor = executeCloudSearch(dataset, {
      query: 'Lem',
      mode: 'metadata',
      currentPath: '',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
    });
    expect(byAuthor.map((e) => e.relativePath)).toEqual(['ShelfA/generic-volume.fb2']);

    const bySeries = executeCloudSearch(dataset, {
      query: 'Classic SciFi',
      mode: 'metadata',
      currentPath: 'ShelfA',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
    });
    expect(bySeries.map((e) => e.relativePath)).toEqual(['ShelfA/generic-volume.fb2']);

    // "By metadata" mode does NOT return a book whose filename matches ("generic-volume") unless its metadata matches
    const metadataRejectsFilenameOnly = executeCloudSearch(dataset, {
      query: 'generic-volume',
      mode: 'metadata',
      currentPath: '',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
    });
    expect(metadataRejectsFilenameOnly).toHaveLength(0);
  });

  it('matches strictly against entry.name (not ancestor folder names) in default filename mode', () => {
    const dataset = createCloudSearchDataset(
      [
        {
          id: 'dir1',
          name: 'Алексей Глушановский',
          relativePath: 'Алексей Глушановский',
          isFolder: true,
          size: 0,
          mtime: 1000,
        },
        {
          id: 'dir2',
          name: 'Путь демона',
          relativePath: 'Алексей Глушановский/Путь демона',
          isFolder: true,
          size: 0,
          mtime: 1000,
        },
        {
          id: 'f1',
          name: 'Glushanovskiy.fb2.zip',
          relativePath: 'Алексей Глушановский/Путь демона/Glushanovskiy.fb2.zip',
          isFolder: false,
          size: 512_000,
          mtime: 2000,
        },
      ],
      []
    );

    const results = executeCloudSearch(dataset, {
      query: 'алексей',
      mode: 'filename',
      currentPath: '',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
    });

    expect(results.map((r) => r.relativePath)).toEqual(['Алексей Глушановский']);
  });

  it('gives the first remote entry precedence over cached names at the same path', () => {
    const cached = {
      id: 'cached',
      name: 'dune.fb2',
      relativePath: 'Shelf/dune.fb2',
      isFolder: false,
      size: 1,
      mtime: 1,
    };
    const remote = {
      ...cached,
      id: 'remote',
      name: 'messiah.fb2',
      relativePath: '/shelf//DUNE.fb2',
    };
    const dataset = createCloudSearchDataset([cached], []);
    const options = {
      mode: 'filename',
      currentPath: 'SHELF',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
      remoteEntries: [remote, cached],
    } as const;

    expect(executeCloudSearch(dataset, { ...options, query: 'dune' })).toEqual([]);
    expect(executeCloudSearch(dataset, { ...options, query: 'messiah' })).toEqual([remote]);
  });

  it('ignores stale worker responses using monotonic requestId tracking', async () => {
    const posted: CloudSearchWorkerInboundMessage[] = [];
    const fakeWorker: SearchWorkerLike = {
      onmessage: null,
      postMessage(msg) {
        posted.push(msg);
      },
      terminate() {},
    };

    const client = new CloudSearchWorkerClient(fakeWorker);

    const p1 = client.search({
      query: 'd',
      mode: 'filename',
      currentPath: '',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
    });
    const req1 = (posted.at(-1) as { requestId: number }).requestId;

    const p2 = client.search({
      query: 'dune',
      mode: 'filename',
      currentPath: '',
      sortField: 'name',
      sortDir: 'asc',
      foldersFirst: true,
    });
    const req2 = (posted.at(-1) as { requestId: number }).requestId;
    expect(req2).toBeGreaterThan(req1);

    // Simulate out-of-order stale response for req1 arriving AFTER req2 was dispatched
    fakeWorker.onmessage?.({
      data: {
        type: 'searchResult',
        requestId: req1,
        entries: [
          {
            id: 'stale',
            name: 'stale.fb2',
            relativePath: 'stale.fb2',
            isFolder: false,
            size: 1,
            mtime: 1,
          },
        ],
      } satisfies CloudSearchWorkerOutboundMessage,
    } as MessageEvent<CloudSearchWorkerOutboundMessage>);

    // p1 was superseded when p2 started so it resolves to null cleanly
    expect(await p1).toBeNull();

    // Deliver req2 response -> resolves to req2 entries
    fakeWorker.onmessage?.({
      data: {
        type: 'searchResult',
        requestId: req2,
        entries: [
          {
            id: 'dune',
            name: 'Dune.fb2',
            relativePath: 'Dune.fb2',
            isFolder: false,
            size: 1,
            mtime: 1,
          },
        ],
      } satisfies CloudSearchWorkerOutboundMessage,
    } as MessageEvent<CloudSearchWorkerOutboundMessage>);

    const r2 = await p2;
    expect(r2?.map((e) => e.name)).toEqual(['Dune.fb2']);
    client.dispose();
  });
});
