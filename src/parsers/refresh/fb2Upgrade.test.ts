import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { getPlatform } from '@/platform';
import { getBookState, putBookMetadata, putBookState } from '@/storage/db';
import type { ReadingAnchor } from '@/types/book';
import { parserVersion } from '../core/parserVersion';
import { ingestFromOpfs } from '../import/ingest';
import { resetTestDatabase } from '@/storage/tests/database';
import { ensureLatestParserVersion } from './cachedBook';

beforeEach(resetTestDatabase);

it('auto re-parses stale parserVersion books when raw file exists in OPFS and preserves ReadingAnchor', async () => {
  const fb2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description>
    <title-info>
      <book-title>Upgrade Test</book-title>
      <lang>en</lang>
    </title-info>
  </description>
  <body>
    <title><p>Upgrade Test</p></title>
    <section><title><p>One</p></title><p>Alpha text</p></section>
    <section><title><p>Two</p></title><p>Target sentence here</p></section>
  </body>
</FictionBook>`;

  const platform = getPlatform();
  const opfsKey = 'raw_upgrade_test.fb2';
  await platform.fileStore.writeBytes(opfsKey, new TextEncoder().encode(fb2));

  const initial = await ingestFromOpfs(
    {
      opfsKey,
      relativePath: 'local/upgrade-test.fb2',
      fileName: 'upgrade-test.fb2',
    },
    platform.fileStore
  );
  expect(initial.kind).toBe('book');
  if (initial.kind !== 'book') return;

  const anchor: ReadingAnchor = {
    chapterId: 'sec-1',
    chapterIndex: 1,
    blockIndex: 1,
    charOffset: 7,
    contextBefore: 'Target ',
    contextAfter: 'sentence here',
    globalPercent: 60,
    updatedAt: 123456789,
  };
  await putBookState({
    pathHash: initial.metadata.pathHash,
    updatedAt: 123456789,
    percent: 60,
    anchor,
    bookmarks: [{ id: 'bm-1', label: 'Two', anchor, createdAt: 123456789 }],
  });

  // Simulate legacy cached entry from an older parser version with empty TOC and pinned state.
  const staleMeta = {
    ...initial.metadata,
    parserVersion: undefined,
    isPinned: true,
    toc: [],
  };
  await putBookMetadata(staleMeta);

  const upgraded = await ensureLatestParserVersion(staleMeta);
  expect(upgraded.parserVersion).toBe(parserVersion('fb2'));
  expect(upgraded.isPinned).toBe(true);
  expect(upgraded.toc.map((t) => t.title)).toEqual(['One', 'Two']);

  const savedState = await getBookState(upgraded.pathHash);
  expect(savedState?.anchor).toEqual(anchor);
  expect(savedState?.bookmarks).toHaveLength(1);

  // If raw file is missing from OPFS, returns cached metadata gracefully without throwing.
  const missingRawMeta = { ...upgraded, parserVersion: 0, opfsKey: 'missing_opfs_key' };
  expect(await ensureLatestParserVersion(missingRawMeta)).toEqual(upgraded);
  await putBookMetadata(missingRawMeta);
  const untouched = await ensureLatestParserVersion(missingRawMeta);
  expect(untouched.parserVersion).toBe(0);
});
