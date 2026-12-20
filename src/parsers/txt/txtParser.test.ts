import 'fake-indexeddb/auto';
import { persistedOutput } from '../tests/output';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import iconv from 'iconv-lite';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  getBookChapters,
  getBookMetadata,
  IndexedDBFallbackFileStore,
  putBookMetadata,
} from '@/storage/db';
import { ingestFromOpfs } from '../import/ingest';
import { parserRegistry, type ParseContext } from '../registry';
import { detectTextEncoding, TEXT_ENCODING_SAMPLE_BYTES } from './textEncoding';
import { TxtParser } from './txtParser';
import { extractZipEntryBlob, inspectZipArchive } from '../archive/zipArchive';

function parseContext(blob: Blob, fileName: string): ParseContext {
  return { blob, fileName, relativePath: fileName, pathHash: fileName, fileSize: blob.size };
}

function parseHtml(html: string): HTMLElement {
  const element = document.createElement('div');
  element.innerHTML = html;
  return element;
}

describe('TXT encoding detection', () => {
  beforeAll(() => {
    execFileSync(process.execPath, [resolve('scripts/generate-encoding-fixtures.mjs')]);
  });

  it.each([
    ['utf-8', 'utf-8', 'café 🌉'],
    ['utf-8-bom', 'utf-8', 'café 🌉'],
    ['utf-16le-bom', 'utf-16le', 'café 🌉'],
    ['utf-16be-bom', 'utf-16be', 'café 🌉'],
    ['utf-16le', 'utf-16le', 'café 🌉'],
    ['utf-16be', 'utf-16be', 'café 🌉'],
    ['windows-1251', 'windows-1251', 'Вечером над рекой'],
    ['koi8-r', 'koi8-r', 'Вечером над рекой'],
    ['shift_jis', 'shift_jis', '川の上に霧'],
    ['euc-jp', 'euc-jp', '川の上に霧'],
    ['gb18030', 'gb18030', '河面上渐渐升起了雾'],
    ['big5', 'big5', '河面上漸漸升起了霧'],
    ['windows-1256', 'windows-1256', 'عند المساء'],
    ['iso-8859-6', 'iso-8859-6', 'عند المساء'],
  ])('decodes the %s fixture with its detected encoding', async (fixture, label, expectedText) => {
    const fileName = `${fixture}.txt`;
    const bytes = await readFile(resolve('test-books/encodings', fileName));
    expect(detectTextEncoding(bytes)).toBe(label);
    const book = await new TxtParser().ingest(
      parseContext(new Blob([new Uint8Array(bytes)]), fileName)
    );
    expect(book.textEncoding).toBe(label);
    const chapter = (await getBookChapters(book.pathHash))[0]!;
    const text = parseHtml(chapter.html).textContent;
    expect(text).toContain(expectedText);
    expect(text).not.toMatch(/[\uFEFF\uFFFD]/);
  });

  it('recognizes a UTF-8 prefix ending inside a multibyte character', () => {
    const bytes = new TextEncoder().encode('a'.repeat(TEXT_ENCODING_SAMPLE_BYTES - 1) + '界');
    expect(detectTextEncoding(bytes.subarray(0, TEXT_ENCODING_SAMPLE_BYTES))).toBe('utf-8');
  });

  it('recognizes short UTF-16 files without a BOM', () => {
    expect(detectTextEncoding(Uint8Array.of(0, 72, 0, 105))).toBe('utf-16be');
    expect(detectTextEncoding(Uint8Array.of(72, 0, 105, 0))).toBe('utf-16le');
  });

  it.each([
    ['utf-16be', 'utf-16be', 'Путник остановился у ворот. Ветер шелестел листвой.'],
    ['utf-16le', 'utf-16le', 'وجدت الرسالة فوق الطاولة وقرأت السطر الأول مرتين.'],
    ['ibm866', 'ibm866', 'Съешь же ещё этих мягких французских булок, да выпей чаю.'],
    ['maccyrillic', 'x-mac-cyrillic', 'За окном снег, а дома горит свет. Скоро все сядут ужинать.'],
    ['koi8-u', 'koi8-u', 'Вулицею поволі їхав велосипедист. Він привітався із сусідкою.'],
    ['windows-1252', 'windows-1252', 'El sábado por la mañana escuché una canción de mi niñez.'],
    [
      'iso-8859-2',
      'iso-8859-2',
      'Včelí úly stály v řadě u plotu. Děti je chvíli pozorovaly, než se rozběhly k louce.',
    ],
    [
      'windows-1254',
      'windows-1254',
      'Köyün girişindeki dükkân açıktı. İçeri girip sıcak bir çay ve iki simit aldık.',
    ],
    [
      'windows-1254',
      'windows-1254',
      'İstanbul’da yaşamak çok güzel. Çocuklar okula gidiyorlar ve öğretmenleriyle konuşuyorlar. '.repeat(
        10
      ),
    ],
    [
      'windows-1258',
      'windows-1258',
      'Tôi đang ho\u0323c tiê\u0301ng Viê\u0323t ơ\u0309 Ha\u0300 Nô\u0323i.',
    ],
    ['windows-874', 'windows-874', 'คุณแม่ทำข้าวต้มไว้ให้ทุกคนก่อนออกจากบ้าน พ่อบอกว่าเราจะไปเยี่ยมยายตอนบ่าย'],
    [
      'euc-kr',
      'euc-kr',
      '친구가 창문을 열자 시원한 바람이 방 안으로 들어왔다. 우리는 음식을 나누어 먹으며 이야기를 했다.',
    ],
  ])('detects %s in an independent text sample', (codec, label, text) => {
    const bytes = new Uint8Array(iconv.encode(text, codec));
    const detected = detectTextEncoding(bytes);
    expect(detected).toBe(label);
    expect(new TextDecoder(detected).decode(bytes)).toBe(text);
  });

  it('recognizes an ISO-2022-JP shift sequence amid ASCII', () => {
    const bytes = new TextEncoder().encode('Chapter 1: \x1b$BF|K\\\x1b(B\n');
    expect(detectTextEncoding(bytes)).toBe('iso-2022-jp');
    expect(new TextDecoder('iso-2022-jp').decode(bytes)).toBe('Chapter 1: 日本\n');
  });

  it('detects legacy text after an ASCII preamble and tolerates a clipped multibyte character', () => {
    const text = iconv.encode('窓を開けると冷たい風が吹き込んできました。', 'shift_jis');
    const sample = new Uint8Array(TEXT_ENCODING_SAMPLE_BYTES).fill(0x20);
    sample.set(text, sample.length - text.length - 1);
    sample[sample.length - 1] = 0x82;
    expect(detectTextEncoding(sample)).toBe('shift_jis');
  });
});

describe('TXT parsing', () => {
  it.each(['AbortError', 'QuotaExceededError'])(
    'preserves a pinned TXT after %s during staging and can retry the same source',
    async (errorName) => {
      const store = new IndexedDBFallbackFileStore();
      const cancellation = new AbortController();
      const request = {
        fileName: 'staged.txt',
        relativePath: `local/${errorName}/staged.txt`,
        opfsKey: `old-text-${errorName}`,
      };
      await store.writeBytes(request.opfsKey, new TextEncoder().encode('original'));
      const first = await ingestFromOpfs(request, store);
      if (first.kind !== 'book') throw new Error('Expected TXT');
      const pinned = { ...first.metadata, isPinned: true };
      await putBookMetadata(pinned);
      const replacement = { ...request, opfsKey: `new-text-${errorName}` };
      await store.writeBytes(replacement.opfsKey, new TextEncoder().encode('x'.repeat(500_000)));
      await expect(
        ingestFromOpfs(
          {
            ...replacement,
            signal: cancellation.signal,
            onProgress: (p) => {
              if (p.percent !== 95) return;
              if (errorName === 'AbortError') cancellation.abort();
              else throw new DOMException('Quota exceeded', errorName);
            },
          },
          store
        )
      ).rejects.toMatchObject({ name: errorName });
      expect(await getBookMetadata(pinned.pathHash)).toEqual(pinned);
      expect((await getBookChapters(pinned.pathHash))[0]?.html).toContain('original');
      expect(await store.exists(request.opfsKey)).toBe(true);
      expect(await ingestFromOpfs(replacement, store)).toMatchObject({
        metadata: { isPinned: true, totalChars: 500_000, opfsKey: replacement.opfsKey },
      });
      expect(await store.exists(request.opfsKey)).toBe(false);
    }
  );

  it('keeps literal markup, whitespace and newlines across stream chunks', async () => {
    const bytes = new TextEncoder().encode('  a\r\n\r\n<b>&amp;</b>\r  ص🌉\n');
    class FragmentedBlob extends Blob {
      override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
        return new ReadableStream({
          start(controller) {
            for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
            controller.close();
          },
        });
      }
    }
    const parser = await parserRegistry.findOrLoadForFileName('Literal.TXT');
    expect(parser?.format).toBe('txt');
    const book = await parser!.ingest(parseContext(new FragmentedBlob([bytes]), 'Literal.TXT'));
    expect(await persistedOutput(book)).toMatchInlineSnapshot(`
      {
        "blocks": [
          1,
        ],
        "chapterCount": 1,
        "chapterIds": [
          "txt-0",
        ],
        "chapterWeights": [
          24,
        ],
        "format": "txt",
        "navigation": [],
        "totalChars": 24,
      }
    `);
    expect(book).toMatchObject({ title: 'Literal', format: 'txt', textEncoding: 'utf-8', toc: [] });
    const saved = await getBookMetadata(book.pathHash);
    expect(saved).toEqual(book);
    const chapter = (await getBookChapters(book.pathHash))[0]!;
    const rendered = parseHtml(chapter.html);
    expect(rendered.querySelector('b')).toBeNull();
    expect(rendered.querySelector('[data-block="0"]')?.textContent).toBe(
      '  a\n\n<b>&amp;</b>\n  ص🌉\n'
    );
  });

  it('bounds long paragraphs and preserves their text and structural anchors', async () => {
    const text = 'a'.repeat(40 * 1024 - 1) + '🌉' + '界'.repeat(370_000) + '\n\nEND';
    const context = parseContext(new Blob([text]), 'Long paragraph.txt');
    const parser = new TxtParser();
    const first = await parser.ingest(context);
    const chapters = await getBookChapters(first.pathHash);
    expect(chapters.length).toBeGreaterThan(8);
    expect(first.totalChars).toBe(text.length);
    expect(first.chapterWeights).toEqual(chapters.map(({ charCount }) => charCount));
    let offset = 0;
    for (const chapter of chapters) {
      expect(chapter.charCount).toBeLessThanOrEqual(40 * 1024);
      expect(chapter.cumulativeCharOffset).toBe(offset);
      expect(chapter.title).toBe('');
      const content = parseHtml(chapter.html).textContent;
      expect(content).toBe(text.slice(offset, offset + chapter.charCount));
      expect(content).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
      offset += chapter.charCount;
    }
    expect(offset).toBe(text.length);
    const second = await parser.ingest(context);
    expect(second.chapterIds).toEqual(first.chapterIds);
    expect(await getBookChapters(second.pathHash)).toEqual(chapters);
  });

  it('keeps a packaged book with a README on the single-book opening path', async () => {
    const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
    await writer.add('book.fb2', new TextReader('book'));
    await writer.add('README.txt', new TextReader('notes'));
    expect(await inspectZipArchive(await writer.close())).toMatchObject([{ fileName: 'book.fb2' }]);
  });

  it('dispatches TXT members from ZIP and uses an explicit encoding', async () => {
    const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
    await writer.add('folder/member.TXT', new TextReader('ASCII entry'));
    const archive = await writer.close();
    const [entry] = await inspectZipArchive(archive);
    expect(entry).toMatchObject({
      decodedPath: 'folder/member.TXT',
      fileName: 'member.TXT',
      format: 'txt',
    });
    const blob = await extractZipEntryBlob(archive, entry!.entryIndex);
    const context = parseContext(blob, entry!.fileName);
    const book = await new TxtParser().ingest({ ...context, textEncoding: 'cp1251' });
    expect(book.textEncoding).toBe('windows-1251');
    const [chapter] = await getBookChapters(book.pathHash);
    expect(parseHtml(chapter!.html).textContent).toBe('ASCII entry');
  });

  it('keeps standalone and ZIP chapter output identical during concurrent ingestion', async () => {
    const text = 'a'.repeat(340_000) + '\r\n<&>\0';
    const fileName = 'Concurrent.TXT';
    const store = new IndexedDBFallbackFileStore();
    const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
    await writer.add('folder/' + fileName, new TextReader(text));
    const zip = await writer.close();
    await store.writeBytes('concurrent-zip', new Uint8Array(await zip.arrayBuffer()));
    const parser = await parserRegistry.findOrLoadForFileName(fileName);
    const progress: number[] = [];
    const [standalone, packed] = await Promise.all([
      parser!.ingest({ ...parseContext(new Blob([text]), fileName), textEncoding: 'UTF-8' }),
      ingestFromOpfs(
        {
          fileName: 'Concurrent.zip',
          relativePath: 'books/Concurrent.zip',
          opfsKey: 'concurrent-zip',
          cachedWithoutReading: true,
          onProgress: ({ percent }) => progress.push(percent),
        },
        store
      ),
    ]);
    if (packed.kind !== 'book') throw new Error('Expected TXT');
    expect(packed.metadata).toMatchObject({
      title: standalone.title,
      parserVersion: standalone.parserVersion,
      textEncoding: standalone.textEncoding,
      archiveInnerPath: 'folder/' + fileName,
      opfsKey: 'concurrent-zip',
      fileSize: zip.size,
      lastOpenedAt: 0,
      cachedWithoutReading: true,
    });
    expect(await persistedOutput(packed.metadata)).toEqual(await persistedOutput(standalone));
    const chapters = await getBookChapters(packed.metadata.pathHash);
    expect(chapters.map((chapter) => ({ ...chapter, pathHash: standalone.pathHash }))).toEqual(
      await getBookChapters(standalone.pathHash)
    );
    expect(progress.filter((percent) => percent === 100)).toEqual([100]);
    expect(progress.at(-1)).toBe(100);
  });
});
