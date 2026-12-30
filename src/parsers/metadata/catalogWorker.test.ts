// @vitest-environment node
import 'fake-indexeddb/auto';
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import iconv from 'iconv-lite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installParserPrompts } from '@/parsers/core/prompts';
import { IndexedDBFallbackFileStore } from '@/storage/db';
import type { BookSourceProvider, RangeDownloadOptions } from '@/storage/providers';
import type { WorkerInboundMessage, WorkerOutboundMessage } from '@/workers/parserProtocol';
import { extractCoverBlobFromFile } from './coverExtractor';
import { extractCloudBookHeaderMetadata } from './headerMetadata';
import { importBookFromOpfsFile, importBookStream } from '../import/client';
import { SAMPLE_PNG } from '../tests/sampleImage';

// Exercise the real dispatcher with native structured cloning (including port transfer).
const requests: WorkerInboundMessage[] = [];
let dispatchReply: (event: Event) => boolean;
const scope = {
  location: new URL('http://localhost/reader/'),
  onmessage: undefined as ((event: { data: WorkerInboundMessage }) => Promise<void>) | undefined,
  postMessage(data: WorkerOutboundMessage) {
    dispatchReply(new MessageEvent('message', { data: structuredClone(data) }));
  },
};
class WorkerPort extends EventTarget {
  constructor() {
    super();
    dispatchReply = this.dispatchEvent.bind(this);
  }
  postMessage(msg: WorkerInboundMessage, transfer: Transferable[]) {
    const data = structuredClone(msg, { transfer });
    requests.push(data);
    void scope.onmessage?.({ data });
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
async function zip(files: Record<string, string | Uint8Array<ArrayBuffer>>) {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false, level: 0 });
  for (const [name, data] of Object.entries(files)) {
    await writer.add(
      name,
      typeof data === 'string' ? new TextReader(data) : new Uint8ArrayReader(data)
    );
  }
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

it('reads FB3 descriptions by cloud range and extracts their raw package thumbnail', async () => {
  const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const fb3 = 'http://www.fictionbook.org/FictionBook3';
  const archive = await zip({
    '_rels/.rels': `<Relationships xmlns="${rels}">
      <Relationship Id="book" Target="%D0%B0/META.XML" Type="${fb3}/relationships/Book"/>
      <Relationship Id="remote" Target="https://example.test/cover.png" TargetMode="External" Type="${rels}/metadata/thumbnail"/>
      <Relationship Id="cover" Target="/cover/./thumb.bin" Type="${rels}/metadata/thumbnail"/>
    </Relationships>`,
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Override PartName="/cover/thumb.bin" ContentType="image/png"/>
    </Types>`,
    'а/meta.xml': `<fb3-description xmlns="${fb3}/description">
      <title><main>Range &amp; cover</main></title>
      <sequence number="2"><title><main>Cycle</main></title></sequence>
      <fb3-relations>
        <subject link="translator"><title><main>Skip</main></title></subject>
        <subject link="author"><first-name>Alex</first-name><last-name>Writer</last-name></subject>
      </fb3-relations>
      <lang>en-GB</lang>
    </fb3-description>`,
    'а/_RELS/META.XML.RELS': `<Relationships xmlns="${rels}">
      <Relationship Id="body" Target="../text" Type="${fb3}/relationships/body"/>
    </Relationships>`,
    'cover/THUMB.bin': SAMPLE_PNG,
    text: 'Unused invalid body'.repeat(70_000),
  });
  let bytes = 0;
  const provider = {
    downloadFileRange: vi.fn(
      async (path: string, { startByte = 0, endByte = 0 }: RangeDownloadOptions) => {
        expect(path).toBe('books/test.FB3');
        bytes += endByte - startByte + 1;
        return { status: 206, stream: archive.slice(startByte, endByte + 1).stream() };
      }
    ),
    downloadFileStream: vi.fn(),
  };
  await expect(
    extractCloudBookHeaderMetadata(
      provider as unknown as BookSourceProvider,
      entry('test.FB3', archive.size)
    )
  ).resolves.toEqual({
    format: 'fb3',
    title: 'Range & cover',
    authors: ['Alex Writer'],
    language: 'en',
    series: 'Cycle',
    seriesIndex: 2,
  });
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(archive.size / 2);
  expect(provider.downloadFileStream).not.toHaveBeenCalled();
  const cover = await extractCoverBlobFromFile(new File([archive], 'test.FB3'));
  expect(cover?.type).toBe('image/png');
  expect(new Uint8Array(await cover!.arrayBuffer())).toEqual(SAMPLE_PNG);
  expect(requests.map((job) => job.type)).toEqual(['catalog', 'cover']);
});

it.each([
  ['<rect width="4" height="4"/>', 'image/svg+xml'],
  ['<script>run()</script>', undefined],
  ['<image href="https://example.test/cover.png"/>', undefined],
])('checks SVG cover markup %s from an FB3 package', async (markup, mime) => {
  const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const archive = await zip({
    '_rels/.rels': `<Relationships xmlns="${rels}"><Relationship Id="cover" Target="thumb.svg" Type="${rels}/metadata/thumbnail"/></Relationships>`,
    'fb3/description.xml':
      '<fb3-description xmlns="http://www.fictionbook.org/FictionBook3/description"/>',
    'fb3/body.xml': '',
    'thumb.svg': `<svg xmlns="http://www.w3.org/2000/svg">${markup}</svg>`,
  });
  const cover = await extractCoverBlobFromFile(new File([archive], 'cover.fb3'));
  expect(cover?.type).toBe(mime);
});

it('extracts upload covers in the worker and retains the no-worker fallback', async () => {
  const file = new File([await zip({ 'book.fb2': fb2 })], 'upload.fb2.zip');
  expect(await (await extractCoverBlobFromFile(file))?.text()).toBe('abc');
  vi.stubGlobal('Worker', undefined);
  expect(await (await extractCoverBlobFromFile(file))?.text()).toBe('abc');
  expect(requests.map((job) => job.type)).toEqual(['cover']);
});

it('cancels the FB2 cover stream as soon as its referenced binary is available', async () => {
  vi.stubGlobal('Worker', undefined);
  const file = new File([fb2], 'cover.fb2');
  const pull = vi
    .fn<(controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>) => void>()
    .mockImplementationOnce((controller) => controller.enqueue(new TextEncoder().encode(fb2)))
    .mockImplementation((controller) => controller.error(new Error('Read beyond the cover')));
  const cancel = vi.fn();
  vi.spyOn(file, 'stream').mockReturnValue(
    new ReadableStream({ pull, cancel }, { highWaterMark: 0 })
  );
  expect(await (await extractCoverBlobFromFile(file))?.text()).toBe('abc');
  expect(pull).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it.each([
  ['utf-16le', '\uFEFF', ''],
  ['utf-16be', '\uFEFF', '<?xml version="1.0" encoding="utf-16"?>'],
  ['utf-16be', '', '<?xml version="1.0" encoding="utf-16be"?>'],
  ['windows-1251', '', "<?xml version='1.0' encoding = 'Windows-1251'?>"],
  ['utf-8', '\uFEFF', ''],
  ['utf-8', '', '<?xml version="1.0" encoding="unknown"?>'],
])(
  'shares FB2 XML decoding for %s across catalog and cover',
  async (encoding, bom, declaration) => {
    const xml =
      `${declaration}<f:FictionBook><f:description><f:title-info>` +
      '<f:book-title>Книга &amp; <![CDATA[<notes>]]></f:book-title>' +
      '<f:author><f:first-name>Анна</f:first-name><f:last-name>Иванова</f:last-name></f:author>' +
      '<f:author><f:nickname>А. И.</f:nickname></f:author><f:lang>ru_RU</f:lang>' +
      '<f:sequence x:NAME="A &quot;series&quot;" x:NUMBER="2.5"/>' +
      '<f:coverpage><f:image x:HREF="#обложка&amp;1"/></f:coverpage>' +
      '</f:title-info></f:description><f:binary ID="обложка&amp;1" CONTENT-TYPE="image/png">' +
      '<![CDATA[YWJj]]></f:binary></f:FictionBook>';
    const file = new File([new Uint8Array(iconv.encode(bom + xml, encoding))], 'book.fb2');
    const provider = { downloadFileStream: async () => file.stream() };
    const meta = await extractCloudBookHeaderMetadata(
      provider as unknown as BookSourceProvider,
      entry(file.name, file.size)
    );
    expect(meta).toEqual({
      format: 'fb2',
      title: 'Книга & <notes>',
      authors: ['Анна Иванова', 'А. И.'],
      language: 'ru',
      series: 'A "series"',
      seriesIndex: 2.5,
    });
    const cover = await extractCoverBlobFromFile(file);
    expect(cover?.type).toBe('image/png');
    expect(await cover?.text()).toBe('abc');
  }
);

it('keeps reading a partial FB2 header past a fake close inside a comment', async () => {
  const file = new Blob([
    '<FictionBook encoding="windows-1251"><description><!-- </description>',
    'x'.repeat(65536),
    '--><title-info><book-title>Книга</book-title><author><nickname>Автор</nickname>',
  ]);
  const range = vi.fn(
    async (_path: string, { startByte = 0, endByte = 0 }: RangeDownloadOptions) => ({
      status: 206,
      stream: file.slice(startByte, endByte + 1).stream(),
    })
  );
  const provider = { downloadFileRange: range, downloadFileStream: vi.fn() };
  expect(
    await extractCloudBookHeaderMetadata(
      provider as unknown as BookSourceProvider,
      entry('partial.fb2', file.size)
    )
  ).toMatchObject({ title: 'Книга', authors: ['Автор'] });
  expect(range).toHaveBeenCalledTimes(2);
  expect(provider.downloadFileStream).not.toHaveBeenCalled();
});

it.each(['manifest', 'meta'])(
  'reads prefixed EPUB catalog and cover XML by %s',
  async (coverBy) => {
    const opf =
      '<?xml version="1.0" encoding="windows-1251"?>' +
      '<p:package><p:metadata><dc:title>Книга &amp; <b>text</b></dc:title>' +
      '<dc:creator>Анна</dc:creator><dc:language>ru</dc:language>' +
      '<p:meta x:property="belongs-to-collection">A &amp; B</p:meta>' +
      '<p:meta x:name="calibre:series_index" x:content="3"/>' +
      '<p:meta x:name="cover" x:content="pic&amp;1"/></p:metadata><p:manifest>' +
      '<p:item x:id="pic&amp;1" x:href="a&amp;b.png" x:media-type="image/png"' +
      (coverBy === 'manifest' ? ' x:properties="cover-image"' : '') +
      '/></p:manifest></p:package>';
    const archive = await zip({
      'META-INF/container.xml':
        '<c:container><!-- full-path="wrong.opf" --><c:rootfile c:full-path="dir/a&amp;b.opf"/></c:container>',
      'dir/a&b.opf': new Uint8Array(iconv.encode(opf, 'windows-1251')),
      'dir/a&b.png': 'image bytes',
    });
    const file = new File([archive], 'cover.epub');
    const provider = { downloadFileStream: async () => file.stream() };
    if (coverBy === 'meta') vi.stubGlobal('Worker', undefined);
    expect(
      await extractCloudBookHeaderMetadata(
        provider as unknown as BookSourceProvider,
        entry(file.name, file.size)
      )
    ).toEqual({
      format: 'epub',
      title: 'Книга & text',
      authors: ['Анна'],
      language: 'ru',
      series: 'A & B',
      seriesIndex: 3,
    });
    const cover = await extractCoverBlobFromFile(file);
    expect(cover?.type).toBe('image/png');
    expect(await cover?.text()).toBe('image bytes');
    expect(requests.map((job) => job.type)).toEqual(
      coverBy === 'manifest' ? ['catalog', 'cover'] : []
    );
  }
);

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

it.each([true, false])('prompts for TXT encoding with worker available=%s', async (useWorker) => {
  if (!useWorker) vi.stubGlobal('Worker', undefined);
  const text = vi.fn(async () => 'windows-1251');
  installParserPrompts({ text, pdf: vi.fn() });
  const file = new File(
    [new Uint8Array(iconv.encode(`Книга ${useWorker}`, 'windows-1251'))],
    `prompt-${useWorker}.txt`
  );
  const result = await importBookStream({
    fileName: file.name,
    relativePath: 'local/' + file.name,
    stream: file.stream(),
  });

  expect(result).toMatchObject({ kind: 'book', metadata: { textEncoding: 'windows-1251' } });
  expect(text).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      fileName: file.name,
      sample: new Uint8Array(await file.arrayBuffer()),
    }),
    undefined
  );
  if (useWorker) {
    // WorkerPort uses native structuredClone with the provided transfer list.
    expect(requests).toMatchObject([
      { type: 'ingest', payload: { encodingPort: expect.anything() } },
    ]);
  } else {
    expect(requests).toEqual([]);
  }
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
