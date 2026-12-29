import { describe, expect, it } from 'vitest';
import {
  formatSourceUri,
  displaySourcePath,
  resolveCloudHistorySource,
  type BookSourceProvider,
  normalizeRelativePosixPath,
  parseSourceUri,
  stripSourceUriPrefix,
} from '@/storage/providers';
import {
  computeSampledContentHash,
  computeSampledHashFromSliceReader,
  findProgressTextEncoding,
  FULL_CONTENT_HASH_THRESHOLD_BYTES,
  matchBookIdentity,
  matchRemoteEntryProgress,
  normalizeFileName,
  normalizePathSuffix,
  type ProgressIndexEntry,
  SAMPLED_HASH_CHUNK_BYTES,
} from '../bookIdentity';

function makeIndexEntry(overrides: Partial<ProgressIndexEntry>): ProgressIndexEntry {
  return {
    bookId: 'book-default',
    contentHash: '0000000000000000000000000000000000000000000000000000000000000000',
    pathSuffix: 'books/default.epub',
    fileName: 'default.epub',
    p: 10,
    t: 1000,
    ...overrides,
  };
}

describe('synced TXT encoding', () => {
  it('uses the newest supported explicit choice for the same bytes', () => {
    const entry = makeIndexEntry({
      format: 'txt',
      contentHash: 'same-bytes',
      textEncoding: 'utf-8',
      textEncodingUpdatedAt: 4,
    });
    const entries = [
      entry,
      { ...entry, textEncoding: 'cp1251', textEncodingUpdatedAt: 5 },
      { ...entry, textEncoding: 'unsupported-encoding', textEncodingUpdatedAt: 6 },
      { ...entry, contentHash: 'other-bytes', textEncodingUpdatedAt: 7 },
    ];
    expect(findProgressTextEncoding(entries, 'same-bytes')).toEqual({
      textEncoding: 'windows-1251',
      textEncodingUpdatedAt: 5,
    });
    expect(findProgressTextEncoding(entries, 'unknown-bytes')).toBeUndefined();
  });

  it('requires the large-file fingerprint even when sampled hashes match', () => {
    const entry = makeIndexEntry({
      format: 'txt',
      contentHash: 'same-samples',
      textEncoding: 'utf-8',
      textEncodingUpdatedAt: 4,
      textEncodingFingerprint: 'all-bytes',
    });
    expect(findProgressTextEncoding([entry], 'same-samples', 'all-bytes')?.textEncoding).toBe(
      'utf-8'
    );
    expect(
      findProgressTextEncoding([entry], 'same-samples', 'changed-outside-samples')
    ).toBeUndefined();
    expect(findProgressTextEncoding([entry], 'same-samples')).toBeUndefined();
  });
});

describe('canonical sourceUri helpers', () => {
  it.each([
    ['dropbox', 'dbid:ABC1234xyz', 'ABC1234xyz'],
    ['dropbox', 'Opaque+value@domain/123%', 'Opaque+value@domain/123%'],
    ['onedrive', 'User123.tenant', 'User123.tenant'],
  ] as const)(
    'resolves %s by the complete case-sensitive ID %s across devices',
    (providerType, accountLabel, visible) => {
      const relativePath = 'Книги/Story.epub';
      const uri = formatSourceUri({ providerType, accountLabel, relativePath });
      const parsed = parseSourceUri(uri);
      expect(parsed).toMatchObject({ accountLabel, relativePath, sourceUri: uri });
      expect(displaySourcePath(uri)).toContain(` · ${visible} · /Книги/Story.epub`);
      const provider = (sourceId: string, id: string) =>
        ({
          sourceId,
          providerType,
          displayName: accountLabel,
          getAccountLabel: () => id,
        }) as BookSourceProvider;
      const old = provider('device:default', accountLabel.toLowerCase());
      const correct = provider('device:other', accountLabel);
      const resolve = (sources: BookSourceProvider[]) =>
        resolveCloudHistorySource(sources, old.sourceId, parsed);
      expect(resolve([old, correct])).toBe(correct);
      expect(resolve([old])).toBeUndefined();
      expect(resolve([correct, provider('duplicate', accountLabel)])).toBeUndefined();
      expect(
        resolveCloudHistorySource(
          [correct],
          correct.sourceId,
          parseSourceUri(`${providerType}:/Story.epub`)
        )
      ).toBeUndefined();
    }
  );

  it('recovers a legacy Dropbox path without treating the truncated ID as an account match', () => {
    const uri = parseSourceUri('dbid:ABC1234@dropbox:/Story.epub');
    expect(uri?.relativePath).toBe('Story.epub');
    const provider = {
      sourceId: 'dropbox:default',
      providerType: 'dropbox',
      getAccountLabel: () => 'dbid:ABC1234xyz',
    } as BookSourceProvider;
    expect(resolveCloudHistorySource([provider], provider.sourceId, uri)).toBeUndefined();
  });

  it('formats, parses, and strips canonical <accountOrLabel>@<providerType>:/<relativePath> URIs', () => {
    const cloudUri = formatSourceUri({
      accountLabel: 'alex',
      providerType: 'dropbox',
      relativePath: '/BOOKS\\fanfics/SWvsWH40K.epub',
    });
    expect(cloudUri).toBe('alex@dropbox:/BOOKS/fanfics/SWvsWH40K.epub');

    const localUri = formatSourceUri({
      providerType: 'local',
      relativePath: 'Dune.fb2',
    });
    expect(localUri).toBe('local:/Dune.fb2');

    const archiveUri = formatSourceUri({
      accountLabel: 'nas',
      providerType: 'webdav',
      relativePath: 'sci-fi/pack.zip::02_Messiah.fb2',
    });
    expect(archiveUri).toBe('nas@webdav:/sci-fi/pack.zip::02_Messiah.fb2');

    expect(parseSourceUri(cloudUri)).toEqual({
      sourceUri: 'alex@dropbox:/BOOKS/fanfics/SWvsWH40K.epub',
      accountLabel: 'alex',
      providerType: 'dropbox',
      relativePath: 'BOOKS/fanfics/SWvsWH40K.epub',
    });
    expect(parseSourceUri(localUri)).toEqual({
      sourceUri: 'local:/Dune.fb2',
      accountLabel: undefined,
      providerType: 'local',
      relativePath: 'Dune.fb2',
    });
    expect(parseSourceUri('plain/relative/path.fb2')).toBeNull();

    expect(stripSourceUriPrefix(cloudUri)).toBe('BOOKS/fanfics/SWvsWH40K.epub');
    expect(stripSourceUriPrefix(localUri)).toBe('Dune.fb2');
    expect(stripSourceUriPrefix(archiveUri)).toBe('sci-fi/pack.zip::02_Messiah.fb2');
    expect(normalizeRelativePosixPath('/a/b/../c/./d.fb2')).toBe('a/c/d.fb2');
    expect(normalizePathSuffix(cloudUri)).toBe('books/fanfics/swvswh40k.epub');
    expect(normalizeFileName(archiveUri)).toBe('02_messiah.fb2');
  });
});

describe('computeSampledContentHash', () => {
  it('computes full SHA-256 for files <= 256 KB across Blob, ArrayBuffer, and Uint8Array', async () => {
    const data = new Uint8Array(FULL_CONTENT_HASH_THRESHOLD_BYTES);
    for (let i = 0; i < data.length; i += 1) {
      data[i] = i & 0xff;
    }

    const hashBytes = await computeSampledContentHash(data);
    const hashBuf = await computeSampledContentHash(data.buffer.slice(0));
    const hashBlob = await computeSampledContentHash(new Blob([data]));

    expect(hashBytes).toMatch(/^[a-f0-9]{64}$/);
    expect(hashBuf).toBe(hashBytes);
    expect(hashBlob).toBe(hashBytes);

    // Changing a single byte in the middle of a <= 256 KB file changes the full hash.
    const modified = data.slice();
    modified[80 * 1024] = (modified[80 * 1024] ?? 0) ^ 0xff;
    const hashModified = await computeSampledContentHash(modified);
    expect(hashModified).not.toBe(hashBytes);
  });

  it('samples only size + head/middle/tail 64 KB slices for files > 256 KB', async () => {
    const totalBytes = 1024 * 1024; // 1 MiB
    const sliceCalls: Array<{ start: number; end: number; len: number }> = [];

    const hashA = await computeSampledHashFromSliceReader(totalBytes, async (start, end) => {
      sliceCalls.push({ start, end, len: end - start });
      const out = new Uint8Array(end - start);
      out.fill((start >> 16) + 1);
      return out;
    });

    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(sliceCalls).toHaveLength(3);
    for (const call of sliceCalls) {
      expect(call.len).toBe(SAMPLED_HASH_CHUNK_BYTES);
    }

    // Same 1 MiB buffer with Blob input matches Uint8Array input, and detects head/mid/tail/size changes.
    const buf = new Uint8Array(totalBytes);
    buf.fill(42);
    const fullBlobHash = await computeSampledContentHash(new Blob([buf]));
    const fullUint8Hash = await computeSampledContentHash(buf);
    expect(fullBlobHash).toBe(fullUint8Hash);

    const headChanged = buf.slice();
    headChanged[10] = 99;
    expect(await computeSampledContentHash(headChanged)).not.toBe(fullUint8Hash);

    const midChanged = buf.slice();
    midChanged[Math.floor(totalBytes / 2)] = 99;
    expect(await computeSampledContentHash(midChanged)).not.toBe(fullUint8Hash);

    const tailChanged = buf.slice();
    tailChanged[totalBytes - 5] = 99;
    expect(await computeSampledContentHash(tailChanged)).not.toBe(fullUint8Hash);

    const sizeChanged = new Uint8Array(totalBytes + 17);
    sizeChanged.fill(42);
    expect(await computeSampledContentHash(sizeChanged)).not.toBe(fullUint8Hash);
  });
});

describe('matchBookIdentity (3-tier matcher + providerHash)', () => {
  it('Tier 1 matches exact contentHash across sources and renamed filenames', () => {
    const entries: ProgressIndexEntry[] = [
      makeIndexEntry({
        bookId: 'bk-sw',
        contentHash: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
        pathSuffix: 'books/fanfics/swvswh40k.epub',
        fileName: 'swvswh40k.epub',
        sourceUri: 'alex@dropbox:/BOOKS/fanfics/SWvsWH40K.epub',
        p: 63.5,
        t: 5000,
      }),
      makeIndexEntry({
        bookId: 'bk-other',
        contentHash: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
        pathSuffix: 'local/renamed-copy.epub',
        fileName: 'renamed-copy.epub',
        p: 5,
        t: 9000,
      }),
    ];

    const res = matchBookIdentity(entries, {
      contentHash: 'AAAA1111AAAA1111AAAA1111AAAA1111AAAA1111AAAA1111AAAA1111AAAA1111',
      pathOrUri: 'local:/renamed-copy.epub',
      fileName: 'renamed-copy.epub',
    });

    expect(res?.tier).toBe('contentHash');
    expect(res?.entry.bookId).toBe('bk-sw');
    expect(res?.entry.p).toBe(63.5);
  });

  it('Tier 1b matches providerHash for instant download-free cloud folder previews even after rename/move', () => {
    const entries: ProgressIndexEntry[] = [
      makeIndexEntry({
        bookId: 'bk-renamed',
        contentHash: 'hash-sw',
        pathSuffix: 'books/sci-fi/original.epub',
        fileName: 'original.epub',
        sourceUri: 'alex@dropbox:/BOOKS/Sci-Fi/Original.epub',
        providerHashes: {
          dropbox: 'dbx-content-hash-xyz',
        },
        p: 48.2,
        t: 7000,
      }),
    ];

    const remoteMatch = matchRemoteEntryProgress(entries, {
      relativePath: 'Archive/Reading/CompletelyDifferentName.epub',
      name: 'CompletelyDifferentName.epub',
      providerHash: 'DBX-CONTENT-HASH-XYZ',
      providerHashKey: 'dropbox:main',
    });

    expect(remoteMatch?.tier).toBe('providerHash');
    expect(remoteMatch?.entry.bookId).toBe('bk-renamed');
    expect(remoteMatch?.entry.p).toBe(48.2);

    // Mismatched provider type does not cross-match incompatible hash families
    const crossProviderMismatch = matchRemoteEntryProgress(entries, {
      relativePath: 'Unrelated/Other.epub',
      name: 'Other.epub',
      providerHash: 'DBX-CONTENT-HASH-XYZ',
      providerHashKey: 'webdav:nas',
    });
    expect(crossProviderMismatch).toBeNull();
  });

  it('does not assign the same identity by path across WebDAV hosts or by container hash across ZIP members', () => {
    const entry = makeIndexEntry({
      sourceUri: 'user~one@webdav:/Books/name.fb2',
      pathSuffix: 'Books/name.fb2',
      contentHash: 'one',
      fileName: 'name.fb2',
    });
    expect(
      matchBookIdentity([entry], {
        pathOrUri: 'user~two@webdav:/Books/name.fb2',
        fileName: 'name.fb2',
        contentHash: 'two',
      })
    ).toBeNull();
    expect(
      matchBookIdentity([entry], {
        pathOrUri: 'user~two@webdav:/Books/name.fb2',
        contentHash: 'one',
      })?.tier
    ).toBe('contentHash');
    expect(
      matchBookIdentity([{ ...entry, archiveInnerPath: 'a.fb2' }], {
        archiveInnerPath: 'b.fb2',
        contentHash: 'one',
      })
    ).toBeNull();
  });

  it('Tier 2 matches longest pathSuffix (>= 2 segments), strips sourceUri prefix, and handles updated editions', () => {
    const entries: ProgressIndexEntry[] = [
      makeIndexEntry({
        bookId: 'bk-shallow',
        contentHash: 'hash-old-1',
        pathSuffix: 'other/fanfics/swvswh40k.epub',
        fileName: 'swvswh40k.epub',
        title: 'Star Wars vs WH40K',
        author: 'A. Writer',
        p: 20,
        t: 4000,
      }),
      makeIndexEntry({
        bookId: 'bk-deep',
        contentHash: 'hash-old-2',
        pathSuffix: 'books/fanfics/swvswh40k.epub',
        fileName: 'swvswh40k.epub',
        sourceUri: 'alex@dropbox:/BOOKS/fanfics/SWvsWH40K.epub',
        title: 'Star Wars vs WH40K',
        author: 'A. Writer',
        p: 72.4,
        t: 3000,
      }),
    ];

    // New edition has a new contentHash & new Dropbox providerHash, and is opened from WebDAV with matching trailing path.
    const res = matchBookIdentity(entries, {
      contentHash: 'hash-new-edition',
      providerHash: 'dbx-new-edition',
      providerHashKey: 'dropbox',
      pathOrUri: 'nas@webdav:/media/library/BOOKS/fanfics/SWvsWH40K.epub',
      title: 'Star Wars vs WH40K (Ch. 80)',
      author: 'A. Writer',
    });

    expect(res?.tier).toBe('pathSuffix');
    expect(res?.entry.bookId).toBe('bk-deep');
    expect(res?.matchedSegments).toBe(3);
  });

  it('Tier 3 falls back to fileName and prevents generic filename collisions when metadata conflicts', () => {
    const entries: ProgressIndexEntry[] = [
      makeIndexEntry({
        bookId: 'bk-foundation',
        contentHash: 'hash-found',
        pathSuffix: 'asimov/book.fb2',
        fileName: 'book.fb2',
        title: 'Foundation',
        author: 'Isaac Asimov',
        p: 55,
        t: 5000,
      }),
      makeIndexEntry({
        bookId: 'bk-dune',
        contentHash: 'hash-dune',
        pathSuffix: 'herbert/book.fb2',
        fileName: 'book.fb2',
        title: 'Dune',
        author: 'Frank Herbert',
        p: 88,
        t: 4000,
      }),
    ];

    // Metadata selects the right generic `book.fb2` even in a flat local folder.
    const matchedDune = matchBookIdentity(entries, {
      contentHash: 'hash-dune-revised',
      pathOrUri: 'local:/imports/book.fb2',
      title: 'Dune',
      author: 'Frank Herbert',
    });
    expect(matchedDune?.tier).toBe('fileName');
    expect(matchedDune?.entry.bookId).toBe('bk-dune');

    // A completely different book also named `book.fb2` must NOT falsely match either entry.
    const unrelated = matchBookIdentity(entries, {
      contentHash: 'hash-hyperion',
      pathOrUri: 'local:/temp/book.fb2',
      title: 'Hyperion',
      author: 'Dan Simmons',
    });
    expect(unrelated).toBeNull();
  });

  it('matches cloud preview when only 1 path segment exists by falling back cleanly to Tier 3 fileName', () => {
    const entries: ProgressIndexEntry[] = [
      makeIndexEntry({
        bookId: 'bk-unique',
        contentHash: 'hash-unique',
        pathSuffix: 'oldfolder/doroga_domoy_10.fb2',
        fileName: 'doroga_domoy_10.fb2',
        p: 31.4,
        t: 6000,
      }),
    ];

    const res = matchRemoteEntryProgress(entries, {
      relativePath: 'doroga_domoy_10.fb2',
      name: 'doroga_domoy_10.fb2',
    });
    expect(res?.tier).toBe('fileName');
    expect(res?.entry.bookId).toBe('bk-unique');
  });
});
