// @vitest-environment node
import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IndexedDBFallbackFileStore } from '@/storage/db';
import type { BookSourceProvider, RangeDownloadOptions } from '@/storage/providers';
import type { WorkerInboundMessage, WorkerOutboundMessage } from '@/workers/parser.worker';
import { extractCoverBlobFromFile } from './coverExtractor';
import { extractCloudBookHeaderMetadata } from './headerMetadata';
import { importBookFromOpfsFile } from './parserClient';
import { sanitizeEpubXhtml } from './epubParser';

// Exercise the real dispatcher with native structured cloning (including port transfer).
const requests: WorkerInboundMessage[] = [];
let dispatchReply: (event: MessageEvent) => void;
let receive: (event: { data: WorkerInboundMessage }) => Promise<void>;
const scope = {
  location: new URL('http://localhost/reader/'),
  set onmessage(handler: typeof receive) {
    receive = handler;
  },
  postMessage(data: WorkerOutboundMessage) {
    dispatchReply(new MessageEvent('message', { data: structuredClone(data) }));
  },
};
class WorkerPort extends EventTarget {
  constructor() {
    super();
    dispatchReply = (event) => this.dispatchEvent(event);
  }
  postMessage(msg: WorkerInboundMessage, transfer: Transferable[]) {
    const data = structuredClone(msg, { transfer });
    requests.push(data);
    void receive({ data });
  }
}
beforeEach(async () => {
  requests.length = 0;
  vi.stubGlobal('self', scope);
  vi.stubGlobal('Worker', WorkerPort);
  await import('@/workers/parser.worker');
});
afterEach(() => vi.unstubAllGlobals());

const fb2 =
  '<FictionBook><description><title-info><book-title>Two</book-title><coverpage><image href="#pic"/></coverpage></title-info></description><body><section><p>Text</p></section></body><binary id="pic" content-type="image/jpeg">YWJj</binary></FictionBook>';
async function zip(files: Record<string, string>) {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false, level: 0 });
  for (const [name, text] of Object.entries(files)) await writer.add(name, new TextReader(text));
  return writer.close();
}
const entry = (name: string, size: number) => ({
  name,
  relativePath: 'books/' + name,
  size,
  id: name,
  mtime: 1,
  isFolder: false,
});

it('extracts upload covers in the worker and retains the no-worker fallback', async () => {
  const file = new File([await zip({ 'book.fb2': fb2 })], 'upload.fb2.zip');
  expect(await (await extractCoverBlobFromFile(file))?.text()).toBe('abc');
  vi.stubGlobal('Worker', undefined);
  expect(await (await extractCoverBlobFromFile(file))?.text()).toBe('abc');
  expect(requests.map((job) => job.type)).toEqual(['cover']);
});

it('reparses the selected member by inner path using the existing OPFS intake API', async () => {
  const archive = await zip({ 'a.fb2': fb2.replace('Two', 'One'), 'dir/b.fb2': fb2 });
  await new IndexedDBFallbackFileStore().writeFromStream('worker-archive', archive.stream());
  const result = await importBookFromOpfsFile({
    opfsKey: 'worker-archive',
    fileName: 'books.zip',
    relativePath: 'local/books.zip',
    archiveInnerPath: 'dir/b.fb2',
  });
  expect(result).toMatchObject({
    kind: 'book',
    metadata: { title: 'Two', archiveInnerPath: 'dir/b.fb2' },
  });
  expect(requests).toMatchObject([{ type: 'ingest', payload: { archiveInnerPath: 'dir/b.fb2' } }]);
});

it.each([206, 200])(
  'parses EPUB over file-scoped range RPC (HTTP %i) without sending provider or path',
  async (status) => {
    const archive = await zip({
      'META-INF/container.xml': '<rootfile full-path="book.opf"/>',
      'book.opf': '<package><metadata><title>Range book</title></metadata></package>',
      'body.xhtml': 'x'.repeat(1024 * 1024),
    });
    let requested = 0;
    const range = vi.fn(
      async (path: string, { startByte = 0, endByte = 0 }: RangeDownloadOptions) => {
        expect(path).toBe('books/test.epub');
        requested += endByte - startByte + 1;
        return {
          status,
          stream: (status === 206 ? archive.slice(startByte, endByte + 1) : archive).stream(),
        };
      }
    );
    const provider = { downloadFileRange: range, downloadFileStream: vi.fn(), token: 'private' };
    const result = await extractCloudBookHeaderMetadata(
      provider as unknown as BookSourceProvider,
      entry('test.epub', archive.size)
    );
    expect(result.title).toBe('Range book');
    expect(requests).toHaveLength(1);
    const job = requests[0]!;
    expect(job.type).toBe('catalog');
    if (job.type === 'catalog') {
      expect(Object.keys(job.payload).sort()).toEqual(['info', 'port']);
      expect(job.payload.info).toEqual({ fileName: 'test.epub', kind: 'epub', size: archive.size });
    }
    expect(requested).toBeLessThan(archive.size / 2);
    if (status === 200) expect(range).toHaveBeenCalledTimes(1);
    expect(provider.downloadFileStream).not.toHaveBeenCalled();
  }
);

it('parses a stream-only FB2.ZIP in the worker without buffering the inflated book', async () => {
  const archive = await zip({ 'book.fb2': fb2.replace('Text', 'text '.repeat(300000)) });
  const provider = { downloadFileStream: vi.fn(async () => archive.stream()) };
  expect(
    await extractCloudBookHeaderMetadata(
      provider as unknown as BookSourceProvider,
      entry('book.fb2.zip', archive.size)
    )
  ).toMatchObject({ format: 'fb2.zip', title: 'Two' });
  expect(requests.map((job) => job.type)).toEqual(['catalog']);
  expect(requests[0]).toMatchObject({ payload: { blob: expect.any(Blob) } });
  expect(provider.downloadFileStream).toHaveBeenCalledTimes(1);
});

it('closes a stream-only FB2 after its first header page and propagates abort without a full download', async () => {
  const cancel = vi.fn();
  const first = new TextEncoder().encode(fb2.padEnd(65536));
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(first);
    },
    cancel,
  });
  const provider = { downloadFileStream: vi.fn(async () => stream) };
  expect(
    await extractCloudBookHeaderMetadata(
      provider as unknown as BookSourceProvider,
      entry('book.fb2', 0)
    )
  ).toMatchObject({ title: 'Two' });
  expect(cancel).toHaveBeenCalled();
  const controller = new AbortController();
  const aborting = {
    ...provider,
    downloadFileRange: () => {
      controller.abort();
      throw controller.signal.reason;
    },
  };
  await expect(
    extractCloudBookHeaderMetadata(
      aborting as unknown as BookSourceProvider,
      entry('book.epub', 100),
      controller.signal
    )
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(provider.downloadFileStream).toHaveBeenCalledTimes(1);
});

it('keeps escaped fragment targets on links, legacy named anchors, images and SVG image references', () => {
  const { html } = sanitizeEpubXhtml(
    '<body><a id="extern" href="https://example.com">ext</a><a id="ref" href="#fn1">note</a><a name="old"/><a name="alias" id="new" href="#internal"/><img id="fig&amp;1" src="fig.png"/><image xml:id="svgFig" href="fig.png"/></body>',
    'part.xhtml',
    'id'
  );
  for (const id of ['extern', 'ref', 'old', 'alias', 'new', 'fig&amp;1', 'svgFig'])
    expect(html).toContain(`id="${id}"`);
  expect(html).toContain('data-footnote="fn1"');
  expect(html).not.toContain('href="#internal"');
});
