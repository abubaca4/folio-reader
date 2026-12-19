import { describe, expect, it } from 'vitest';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { BookMetadata } from '@/types/book';
import { resolveChapterIndexForAnchor } from '@/reader/anchor';
import {
  buildChapterMetrics,
  computeGlobalPercent,
  getChapterTocStats,
  getVirtualPageNumber,
  virtualPageToLocation,
} from '@/reader/chapterMetrics';
import { inferBookFormatFromFileName } from '../registry';
import { pdfOutline } from './pdfParser';
import { pdfAssetUrls } from './pdfSource';

describe('document import and PDF navigation', () => {
  it('points PDF.js data assets at the deployment subpath, not the origin root', () => {
    expect(pdfAssetUrls('https://example.github.io/reader/#/reader/abc123')).toEqual({
      cMapUrl: 'https://example.github.io/reader/pdfjs/cmaps/',
      standardFontDataUrl: 'https://example.github.io/reader/pdfjs/standard_fonts/',
      wasmUrl: 'https://example.github.io/reader/pdfjs/wasm/',
      iccUrl: 'https://example.github.io/reader/pdfjs/iccs/',
    });
    expect(pdfAssetUrls('http://localhost:5173/#/library').cMapUrl).toBe(
      'http://localhost:5173/pdfjs/cmaps/'
    );
  });

  it('recognizes standalone documents case-insensitively', () => {
    for (const format of ['docx', 'doc', 'rtf', 'pdf', 'djvu']) {
      expect(inferBookFormatFromFileName('draft.' + format.toUpperCase())).toBe(format);
    }
  });

  it('resolves named destinations, references and nested page indices, ignoring broken links', async () => {
    const doc = {
      numPages: 115,
      getOutline: async () => [
        { title: ' Part ', dest: 'part', items: [{ title: 'Section', dest: [34], items: [] }] },
        { title: 'Broken', dest: [115], items: [] },
        { title: 'Group', dest: null, items: [{ title: 'End', dest: [114], items: [] }] },
      ],
      getDestination: async (name: string) => (name === 'part' ? [{ num: 83 }] : null),
      getPageIndex: async (ref: { num: number }) => (ref.num === 83 ? 33 : -1),
    } as unknown as PDFDocumentProxy;
    expect(await pdfOutline(doc)).toMatchObject([
      { title: 'Part', chapterIndex: 33, children: [{ title: 'Section', chapterIndex: 34 }] },
      { title: 'Group', chapterIndex: 114, children: [{ title: 'End', chapterIndex: 114 }] },
    ]);
  });

  it('recognizes short DjVu file names and indexes physical pages without chapters', () => {
    expect(inferBookFormatFromFileName('book.DJV')).toBe('djvu');
    const metrics = buildChapterMetrics({ format: 'djvu', chapterCount: 226 } as BookMetadata);
    expect(metrics.fixedPages).toBe(true);
    expect(virtualPageToLocation(metrics, 11).chapterIndex).toBe(10);
  });

  it('stops walking an excessively nested PDF outline', async () => {
    interface Node {
      title: string;
      dest: number[];
      items: Node[];
    }
    const node: Node = { title: 'Page', dest: [0], items: [] };
    node.items.push(node);
    const document = { numPages: 1, getOutline: async () => [node] } as unknown as PDFDocumentProxy;
    let [item] = await pdfOutline(document);
    let count = 0;
    while (item) {
      count++;
      [item] = item.children;
    }
    expect(count).toBe(65);
  });

  it('maps a saved page beyond the end of a shorter replacement to its last page', () => {
    const replacement = { format: 'pdf', chapterCount: 4 } as BookMetadata;
    const index = resolveChapterIndexForAnchor(replacement, {
      chapterId: 'pdf-9',
      chapterIndex: 9,
    });
    expect(index).toBe(3);
    expect(computeGlobalPercent(buildChapterMetrics(replacement), index, 0)).toBe(100);
  });

  it.each([1, 115])(
    'round-trips all physical pages of a %i-page PDF regardless of text settings',
    (chapterCount) => {
      const metrics = buildChapterMetrics(
        { format: 'pdf', chapterCount } as BookMetadata,
        [],
        8192
      );
      expect(metrics.totalVirtualPages).toBe(chapterCount);
      for (let i = 0; i < chapterCount; i++) {
        expect(getVirtualPageNumber(metrics, computeGlobalPercent(metrics, i, 0))).toBe(i + 1);
        expect(virtualPageToLocation(metrics, i + 1).chapterIndex).toBe(i);
        expect(getChapterTocStats(metrics, i).startPage).toBe(i + 1);
      }
    }
  );
});
