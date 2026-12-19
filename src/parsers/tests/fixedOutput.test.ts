import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { parserRegistry } from '../registry';
import { persistedOutput } from './output';

vi.mock('pdfjs-dist/legacy/build/pdf.min.mjs?url', () => ({ default: 'pdfjs-dist' }));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  PDFDataRangeTransport: class {},
  getDocument: () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      numPages: 3,
      getOutline: async () => [{ title: 'Page', dest: [1], items: [] }],
      getMetadata: async () => ({ info: { Title: 'Paper' } }),
    }),
  }),
}));

afterEach(() => vi.unstubAllGlobals());

it.each(['pdf', 'djvu'] as const)(
  'persists physical page metadata without text rows for %s',
  async (format) => {
    const id = format + '-toc-0';
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: { data: unknown }) => void;
        postMessage(job: { id: number; type: string }) {
          const result =
            job.type === 'open'
              ? 3
              : {
                  status: 'present',
                  toc: [{ id, title: 'Page', chapterIndex: 1, children: [] }],
                };
          this.onmessage?.({ data: { id: job.id, result } });
        }
        terminate() {}
      }
    );
    const parser = await parserRegistry.getOrLoadByFormat(format);
    const fileName = 'Paper.' + format;
    const book = await parser!.ingest({
      fileName,
      pathHash: fileName,
      relativePath: fileName,
      blob: new Blob(['test']),
      fileSize: 4,
      cachedWithoutReading: true,
    });
    expect(book).toMatchObject({
      title: 'Paper',
      lastOpenedAt: 0,
      cachedWithoutReading: true,
      isPinned: false,
    });
    expect(await persistedOutput(book)).toEqual({
      format,
      chapterCount: 3,
      totalChars: 0,
      navigation: [[id, 1]],
      blocks: [],
      chapterIds: undefined,
      chapterWeights: undefined,
    });
  }
);
