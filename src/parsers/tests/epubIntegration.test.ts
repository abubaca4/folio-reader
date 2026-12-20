import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import { getAsset, getBookChapters, getChapter, IndexedDBFallbackFileStore } from '@/storage/db';
import { loadEpubChapter } from '../epub/chapter';
import { ingestFromOpfs } from '../import/ingest';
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
  expect(ch0.html).not.toContain('example.invalid');
  expect(await getAsset(meta.pathHash, 'OEBPS/images/missing%.png')).toBeUndefined();
  expect(ch0.html).toContain('data-footnote="fn1"');
  expect(ch0.html).toContain('data-asset="OEBPS/images/fig1.png"');
  expect(await getAsset(meta.pathHash, 'OEBPS/images/fig1.png')).toBeDefined();
  expect(await getChapter(meta.pathHash, 1)).toBeUndefined();
  expect((await loadEpubChapter(meta, 1, store)).html).toContain('Second chapter text.');
});
