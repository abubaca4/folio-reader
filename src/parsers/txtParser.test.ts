import 'fake-indexeddb/auto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { getBookChapters, getBookMetadata, IndexedDBFallbackFileStore, putBookMetadata } from '@/storage/db';
import { ingestFromOpfs } from './ingestService';
import { parserRegistry, type ParseContext } from './registry';
import { detectTextEncoding, TEXT_ENCODING_SAMPLE_BYTES } from './textEncoding';
import { TxtParser } from './txtParser';
import { extractZipEntryBlob, inspectZipArchive } from './zipArchive';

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
    const book = await new TxtParser().ingest(parseContext(new Blob([new Uint8Array(bytes)]), fileName));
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
});

describe('TXT parsing', () => {
  it('preserves a pinned TXT after a failed staged batch and can retry the same source', async () => {
    const store = new IndexedDBFallbackFileStore();
    const request = { fileName: 'staged.txt', relativePath: 'local/staged.txt', opfsKey: 'old-text' };
    await store.writeBytes(request.opfsKey, new TextEncoder().encode('original'));
    const first = await ingestFromOpfs(request, store);
    if (first.kind !== 'book') throw new Error('Expected TXT');
    const pinned = { ...first.metadata, isPinned: true };
    await putBookMetadata(pinned);
    const replacement = { ...request, opfsKey: 'new-text' };
    await store.writeBytes(replacement.opfsKey, new TextEncoder().encode('x'.repeat(500_000)));
    await expect(ingestFromOpfs({
      ...replacement,
      onProgress: p => {
        if (p.percent === 95) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      },
    }, store)).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await getBookMetadata(pinned.pathHash)).toEqual(pinned);
    expect((await getBookChapters(pinned.pathHash))[0]?.html).toContain('original');
    expect(await store.exists(request.opfsKey)).toBe(true);
    expect(await ingestFromOpfs(replacement, store)).toMatchObject({
      metadata: { isPinned: true, totalChars: 500_000, opfsKey: 'new-text' },
    });
    expect(await store.exists(request.opfsKey)).toBe(false);
  });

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
    expect(book).toMatchObject({ title: 'Literal', format: 'txt', textEncoding: 'utf-8', toc: [] });
    const saved = await getBookMetadata(book.pathHash);
    expect(saved).toEqual(book);
    const chapter = (await getBookChapters(book.pathHash))[0]!;
    const rendered = parseHtml(chapter.html);
    expect(rendered.querySelector('b')).toBeNull();
    expect(rendered.querySelector('[data-block="0"]')?.textContent).toBe('  a\n\n<b>&amp;</b>\n  ص🌉\n');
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
    expect(entry).toMatchObject({ decodedPath: 'folder/member.TXT', fileName: 'member.TXT', format: 'txt' });
    const blob = await extractZipEntryBlob(archive, entry!.entryIndex);
    const context = parseContext(blob, entry!.fileName);
    const book = await new TxtParser().ingest({ ...context, textEncoding: 'cp1251' });
    expect(book.textEncoding).toBe('windows-1251');
    const [chapter] = await getBookChapters(book.pathHash);
    expect(parseHtml(chapter!.html).textContent).toBe('ASCII entry');
  });
});
