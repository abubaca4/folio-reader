import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { ingestFromOpfs } from '@/parsers/ingestService';
import {
  DEFAULT_TAP_ZONES,
  IndexedDBFallbackFileStore,
  loadReaderSettings,
  resetFolioDBForTests,
  resetSettingsMemoryFallbackForTests,
  saveReaderSettings,
} from '@/storage';
import type { BookMetadata, ReadingAnchor } from '@/types/book';
import {
  buildAnchorFromBlock,
  resolveAnchorInContainer,
  resolveChapterIndexForAnchor,
} from './anchor';
import { searchBook } from './bookSearch';
import {
  buildChapterMetrics,
  computeGlobalPercent,
  getChapterTickPercents,
  getChapterTocStats,
  globalPercentToLocation,
  virtualPageToLocation,
} from './chapterMetrics';

function makeMeta(overrides?: Partial<BookMetadata>): BookMetadata {
  return {
    pathHash: 'book-1',
    relativePath: 'local/book-1.fb2',
    fileName: 'book-1.fb2',
    format: 'fb2',
    title: 'Test Book',
    authors: ['Author'],
    genres: [],
    chapterCount: 3,
    totalChars: 6000,
    fileSize: 1024,
    isPinned: false,
    lastOpenedAt: 1000,
    addedAt: 1000,
    chapterWeights: [1500, 3000, 1500],
    chapterIds: ['intro', 'body-1', 'epilogue'],
    toc: [],
    ...overrides,
  };
}

describe('reader metrics, anchoring, search & settings', () => {
  beforeEach(async () => {
    resetFolioDBForTests();
    const dbs = await indexedDB.databases();
    for (const info of dbs) {
      if (info.name) {
        await new Promise<void>((resolve, reject) => {
          const req = indexedDB.deleteDatabase(info.name!);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          req.onblocked = () => resolve();
        });
      }
    }
    resetSettingsMemoryFallbackForTests();
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear();
    }
  });

  it('computes chapter metrics, virtual pages, ticks, and round-trips percent locations', () => {
    const meta = makeMeta();
    const metrics = buildChapterMetrics(meta);
    expect(metrics.totalWeight).toBe(6000);
    expect(metrics.totalVirtualPages).toBe(4);
    expect(metrics.cumulativeStarts).toEqual([0, 1500, 4500]);

    expect(computeGlobalPercent(metrics, 1, 0.5)).toBe(50);
    expect(globalPercentToLocation(metrics, 50)).toEqual({
      chapterIndex: 1,
      chapterFraction: 0.5,
    });

    const pageLoc = virtualPageToLocation(metrics, 3);
    expect(pageLoc.chapterIndex).toBe(1);
    expect(getChapterTocStats(metrics, 1)).toEqual({
      startPercent: 25,
      startPage: 2,
      pageLength: 2,
    });
    expect(getChapterTickPercents(metrics)).toEqual([25, 75]);
  });

  it('resolves ReadingAnchor by chapterId even if new prologue shifts chapterIndex', () => {
    const updatedBook = makeMeta({
      chapterCount: 4,
      chapterIds: ['prologue', 'intro', 'body-1', 'epilogue'],
    });
    const resolvedIdx = resolveChapterIndexForAnchor(updatedBook, {
      chapterId: 'body-1',
      chapterIndex: 1,
    });
    expect(resolvedIdx).toBe(2);
  });

  it('captures and resolves ReadingAnchor exactly and via fuzzy context search after chapter edits', () => {
    const container = document.createElement('div');
    container.innerHTML = [
      '<p data-block="0">Opening paragraph before anything happened.</p>',
      '<p data-block="1">The quick brown fox jumps over the lazy dog near the river.</p>',
      '<p data-block="2">Closing remark for this chapter.</p>',
    ].join('');

    const block1 = container.querySelector('[data-block="1"]')!;
    const phrase = 'jumps over';
    const offset = (block1.textContent ?? '').indexOf(phrase);
    const anchor: ReadingAnchor = buildAnchorFromBlock(
      { chapterId: 'body-1', chapterIndex: 1 },
      block1,
      offset,
      33.3
    );

    const exact = resolveAnchorInContainer(container, anchor);
    expect(exact.matchQuality).toBe('exact');
    expect(exact.blockIndex).toBe(1);
    expect(exact.charOffset).toBe(offset);

    // Simulate updated edition: a new paragraph inserted before block 1, shifting blockIndex to 2.
    const editedContainer = document.createElement('div');
    editedContainer.innerHTML = [
      '<p data-block="0">Opening paragraph before anything happened.</p>',
      '<p data-block="1">Brand new paragraph inserted by author revision.</p>',
      '<p data-block="2">Updated prefix. The quick brown fox jumps over the lazy dog near the river.</p>',
      '<p data-block="3">Closing remark for this chapter.</p>',
    ].join('');

    const fuzzy = resolveAnchorInContainer(editedContainer, anchor);
    expect(fuzzy.matchQuality).toBe('fuzzy');
    expect(fuzzy.blockIndex).toBe(2);
    expect((fuzzy.blockEl?.textContent ?? '').slice(fuzzy.charOffset)).toMatch(/^jumps over/);
  });

  it('persists tap grid defaults and overrides in ReaderSettings', () => {
    const defaults = loadReaderSettings();
    expect(defaults.readingMode).toBe('paginated');
    expect(defaults.tapZones).toEqual(DEFAULT_TAP_ZONES);

    saveReaderSettings({
      ...defaults,
      readingMode: 'continuous-scroll',
      fontSize: 22,
      tapZones: { ...defaults.tapZones, bottomCenter: 'bookmark' },
    });

    const reloaded = loadReaderSettings();
    expect(reloaded.readingMode).toBe('continuous-scroll');
    expect(reloaded.fontSize).toBe(22);
    expect(reloaded.tapZones.bottomCenter).toBe('bookmark');
  });

  it('searches across FB2 and uncached EPUB chapters from beginning or current position', async () => {
    const store = new IndexedDBFallbackFileStore();
    const writer = new ZipWriter(new BlobWriter('application/epub+zip'), { useWebWorkers: false });
    await writer.add('mimetype', new TextReader('application/epub+zip'));
    await writer.add(
      'META-INF/container.xml',
      new TextReader(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`)
    );
    await writer.add(
      'content.opf',
      new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Search EPUB</dc:title></metadata>
  <manifest>
    <item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/>
    <item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="c0"/><itemref idref="c1"/></spine>
</package>`)
    );
    await writer.add(
      'c0.xhtml',
      new TextReader('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Alpha starlight beacon.</p></body></html>')
    );
    await writer.add(
      'c1.xhtml',
      new TextReader('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Beta starlight horizon.</p></body></html>')
    );
    const epubBlob = await writer.close();
    await store.writeFromStream('raw_search_epub', epubBlob.stream());

    const result = await ingestFromOpfs(
      { opfsKey: 'raw_search_epub', relativePath: 'local/search.epub', fileName: 'search.epub' },
      store
    );
    expect(result.kind).toBe('book');
    if (result.kind !== 'book') return;

    // Mock getPlatform().fileStore to our IndexedDBFallbackFileStore? Wait: default platform uses OPFS/fallback,
    // wait: getPlatform().fileStore in test env without browser OPFS falls back to IndexedDBFallbackFileStore automatically!
    const metrics = buildChapterMetrics(result.metadata);
    const fromStart = await searchBook({
      book: result.metadata,
      metrics,
      query: 'starlight',
      fromBeginning: true,
      currentChapterIndex: 1,
    });
    expect(fromStart.map((m) => m.chapterIndex)).toEqual([0, 1]);

    const fromCurrent = await searchBook({
      book: result.metadata,
      metrics,
      query: 'starlight',
      fromBeginning: false,
      currentChapterIndex: 1,
    });
    expect(fromCurrent.map((m) => m.chapterIndex)).toEqual([1, 0]);
  });
});
