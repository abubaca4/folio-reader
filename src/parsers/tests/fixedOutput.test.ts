import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { installParserPrompts } from '../core/prompts';
import { importBookStream } from '../import/client';
import { forgetPdfPassword, recallPdfPassword } from '../pdfPassword';
import { PdfParser } from '../fixedPage/pdfParser';
import { parserRegistry } from '../registry';
import { persistedOutput } from './output';

const { onDataRange, destroy, getDocument, workerOptions } = vi.hoisted(() => ({
  onDataRange: vi.fn(),
  destroy: vi.fn(async () => {}),
  getDocument: vi.fn(),
  workerOptions: { workerSrc: '' },
}));

vi.mock('pdfjs-dist/legacy/build/pdf.min.mjs?url', () => ({ default: 'pdfjs-dist' }));
vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({
  default: '/reader/assets/pdf.worker.min.mjs',
}));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: workerOptions,
  PDFDataRangeTransport: class {
    onDataRange = onDataRange;
    constructor(
      readonly length: number,
      readonly initialData: Uint8Array
    ) {}
  },
  getDocument,
}));

function loadedPdf() {
  return {
    destroy,
    promise: Promise.resolve({
      numPages: 3,
      getOutline: async () => [{ title: 'Page', dest: [1], items: [] }],
      getMetadata: async () => ({ info: { Title: 'Paper' } }),
    }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  forgetPdfPassword('locked.pdf');
});

it.each(['pdf', 'djvu'] as const)(
  'persists physical page metadata without text rows for %s',
  async (format) => {
    getDocument.mockImplementation(loadedPdf);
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

function pdfContext(blob: Blob) {
  return {
    blob,
    pathHash: 'locked.pdf',
    relativePath: 'locked.pdf',
    fileName: 'locked.pdf',
    fileSize: blob.size,
  };
}

it('loads PDFs using bounded ranges and the local worker URL', async () => {
  const blob = new Blob([new Uint8Array(256 * 1024)]);
  const readWholeBlob = vi.spyOn(blob, 'arrayBuffer');
  const slice = vi.spyOn(blob, 'slice');
  getDocument.mockImplementation(({ range }) => {
    range.requestDataRange(200_000, 200_016);
    return {
      ...loadedPdf(),
      promise: vi
        .waitFor(() => expect(onDataRange).toHaveBeenCalledOnce())
        .then(() => loadedPdf().promise),
    };
  });

  await new PdfParser().parse(pdfContext(blob));
  expect(readWholeBlob).not.toHaveBeenCalled();
  expect(slice.mock.calls).toEqual([
    [0, 128 * 1024],
    [200_000, 200_016],
  ]);
  expect(getDocument).toHaveBeenCalledWith(
    expect.objectContaining({
      range: expect.objectContaining({ length: blob.size }),
      disableStream: true,
      disableAutoFetch: true,
    })
  );
  expect(onDataRange).toHaveBeenCalledWith(200_000, new Uint8Array(16));
  expect(workerOptions.workerSrc).toBe('/reader/assets/pdf.worker.min.mjs');
  expect(destroy).toHaveBeenCalledOnce();
});

it('destroys every rejected PDF attempt before retrying or cancelling', async () => {
  getDocument.mockImplementation(({ password }) => ({
    destroy,
    promise: Promise.reject({ name: 'PasswordException', code: password ? 2 : 1 }),
  }));
  const requestPdfPassword = vi.fn(async (incorrect: boolean) => {
    expect(destroy).toHaveBeenCalledTimes(requestPdfPassword.mock.calls.length);
    return incorrect && requestPdfPassword.mock.calls.length === 3 ? null : 'repeat';
  });
  const context = { ...pdfContext(new Blob(['locked'])), requestPdfPassword };

  await expect(new PdfParser().ingest(context)).rejects.toMatchObject({ name: 'AbortError' });
  expect(requestPdfPassword.mock.calls.map(([incorrect]) => incorrect)).toEqual([
    false,
    true,
    true,
  ]);
  expect(recallPdfPassword(context.pathHash)).toBeUndefined();
});

it('opens an encrypted PDF through the dedicated route and relays password retries', async () => {
  const parserWorker = vi.fn(function () {
    throw new Error('Generic parser worker should not start for PDF');
  });
  vi.stubGlobal('Worker', parserWorker);
  getDocument.mockImplementation(({ password }) =>
    password === 'correct'
      ? loadedPdf()
      : { destroy, promise: Promise.reject({ name: 'PasswordException', code: password ? 2 : 1 }) }
  );
  const pdf = vi.fn().mockResolvedValueOnce('wrong').mockResolvedValueOnce('correct');
  installParserPrompts({ text: vi.fn(), pdf });
  const file = new File(['locked'], 'dedicated.pdf');
  const result = await importBookStream({
    fileName: file.name,
    relativePath: 'local/' + file.name,
    stream: file.stream(),
  });

  expect(result).toMatchObject({ kind: 'book', metadata: { title: 'Paper', chapterCount: 3 } });
  expect(parserWorker).not.toHaveBeenCalled();
  expect(pdf.mock.calls.map(([request]) => request.incorrect)).toEqual([false, true]);
  expect(destroy).toHaveBeenCalledTimes(3);
  if (result.kind === 'book') forgetPdfPassword(result.metadata.pathHash);
});

it.each(['loading', 'prompt', 'metadata'])(
  'closes the PDF loading task when aborted during %s',
  async (phase) => {
    const pending = vi.fn(() => new Promise<never>(() => {}));
    getDocument.mockImplementation(() => {
      if (phase === 'loading') return { destroy, promise: pending() };
      if (phase === 'prompt')
        return { destroy, promise: Promise.reject({ name: 'PasswordException', code: 1 }) };
      const task = loadedPdf();
      return { destroy, promise: task.promise.then((doc) => ({ ...doc, getMetadata: pending })) };
    });
    const controller = new AbortController();
    const context = { ...pdfContext(new Blob(['locked'])), requestPdfPassword: pending };
    const parsed = new PdfParser().parse(context, controller.signal);
    await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
    controller.abort();
    await expect(parsed).rejects.toMatchObject({ name: 'AbortError' });
    expect(destroy).toHaveBeenCalledOnce();
  }
);

it('rejects invalid PDF page counts before reading the outline', async () => {
  const getOutline = vi.fn();
  getDocument.mockReturnValue({ destroy, promise: Promise.resolve({ numPages: 0, getOutline }) });
  await expect(new PdfParser().parse(pdfContext(new Blob(['pdf'])))).rejects.toThrow(
    'Invalid PDF page count'
  );
  expect(getOutline).not.toHaveBeenCalled();
  expect(destroy).toHaveBeenCalledOnce();
});
