import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { getPlatform } from '@/platform';
import {
  getAsset,
  getBookChapters,
  getChapter,
  IndexedDBFallbackFileStore,
  putBookMetadata,
  putChaptersBatch,
} from '@/storage/db';
import { parserVersion } from '../core/parserVersion';
import { loadEpubChapter } from '../epub/chapter';
import { ingestFromOpfs } from '../import/ingest';
import { ensureLatestParserVersion } from '../refresh/cachedBook';
import { persistedOutput } from './output';
import { resetTestDatabase } from '@/storage/tests/database';
import { buildSampleEpubBlob } from './sampleEpub';

beforeEach(resetTestDatabase);

it('opens EPUB lazily (only metadata, TOC, cover) and extracts chapters + images on demand', async () => {
  const store = new IndexedDBFallbackFileStore();
  const epubBlob = await buildSampleEpubBlob();
  await store.writeFromStream('raw_epub', epubBlob.stream());

  const result = await ingestFromOpfs(
    {
      opfsKey: 'raw_epub',
      relativePath: 'local/lazy.epub',
      fileName: 'lazy.epub',
    },
    store
  );

  expect(result.kind).toBe('book');
  if (result.kind !== 'book') return;
  const meta = result.metadata;
  expect(meta.title).toBe('Lazy EPUB');
  expect(await persistedOutput(meta)).toMatchInlineSnapshot(`
      {
        "blocks": [],
        "chapterCount": 2,
        "chapterIds": [
          "OEBPS/text/ch1.xhtml",
          "OEBPS/text/ch2.xhtml",
        ],
        "chapterWeights": [
          400,
          400,
        ],
        "format": "epub",
        "navigation": [
          [
            "epub-toc-0",
            0,
          ],
          [
            "epub-toc-1",
            1,
          ],
        ],
        "totalChars": 800,
      }
    `);
  expect(meta.authors).toEqual(['Alice Writer']);
  expect(meta.chapterCount).toBe(2);
  expect(meta.toc.map((t) => t.title)).toEqual(['First Chapter', 'Second Chapter']);
  expect(meta.toc[0]?.anchorId).toBe('start');
  expect(meta.coverAssetId).toBe('OEBPS/images/cover.png');

  // Before chapter load: 0 chapters cached, fig1 not extracted yet, cover IS extracted.
  expect(await getBookChapters(meta.pathHash)).toHaveLength(0);
  expect(await getAsset(meta.pathHash, 'OEBPS/images/cover.png')).toBeDefined();
  expect(await getAsset(meta.pathHash, 'OEBPS/images/fig1.png')).toBeUndefined();

  // Load chapter 0 on demand
  const ch0 = await loadEpubChapter(meta, 0, store);
  expect(ch0.html).toContain('Hello EPUB');
  expect(ch0.html).toContain('id="start"');
  expect(ch0.html).toContain(
    '<span data-external-image="https://example.invalid/cover.png" data-block="4">External</span>'
  );
  expect(await getAsset(meta.pathHash, 'https://example.invalid/cover.png')).toBeUndefined();
  expect(await getAsset(meta.pathHash, 'OEBPS/images/missing%.png')).toBeUndefined();
  expect(ch0.html).toContain('data-footnote="fn1"');
  expect(ch0.html).toContain('data-asset="OEBPS/images/fig1.png"');
  expect(await getAsset(meta.pathHash, 'OEBPS/images/fig1.png')).toBeDefined();
  expect(await getChapter(meta.pathHash, 1)).toBeUndefined();
  expect((await loadEpubChapter(meta, 1, store)).html).toContain('Second chapter text.');
});

it('invalidates cached lazy chapters when upgrading to external image markup', async () => {
  const { fileStore } = getPlatform();
  const blob = await buildSampleEpubBlob();
  const opfsKey = 'epub-upgrade';
  await fileStore.writeFromStream(opfsKey, blob.stream());
  const result = await ingestFromOpfs(
    { opfsKey, relativePath: 'local/epub-upgrade.epub', fileName: 'epub-upgrade.epub' },
    fileStore
  );
  if (result.kind !== 'book') throw new Error('Expected EPUB');
  const stale = { ...result.metadata, parserVersion: 5 };
  await putBookMetadata(stale);
  const chapter = await loadEpubChapter(stale, 0, fileStore);
  await putChaptersBatch([
    { ...chapter, html: chapter.html.replace(/<span data-external-image[^<]+<\/span>/g, '') },
  ]);
  expect((await loadEpubChapter(stale, 0, fileStore)).html).not.toContain('data-external-image');

  const refreshed = await ensureLatestParserVersion(stale);
  expect(refreshed.parserVersion).toBe(parserVersion('epub'));
  expect(await getChapter(refreshed.pathHash, 0)).toBeUndefined();
  expect((await loadEpubChapter(refreshed, 0, fileStore)).html).toContain('data-external-image');
});
