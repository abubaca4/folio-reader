import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { describe, expect, it, vi } from 'vitest';
import {
  syntheticDoc,
  syntheticFastSavedWord6,
  syntheticFlatWord,
  syntheticWord6,
} from '../legacyWord/doc/docFixture';
import { detectUnsupportedFormat } from './index';

function fixture(size: number, header: string) {
  const buffer = new ArrayBuffer(size);
  const bytes = new Uint8Array(buffer);
  bytes.set(Uint8Array.from(header, (character) => character.charCodeAt(0)));
  return buffer;
}

function wordFib(identifier: number, version: number) {
  const buffer = new ArrayBuffer(32);
  const view = new DataView(buffer);
  view.setUint16(0, identifier, true);
  view.setUint16(2, version, true);
  return buffer;
}

async function wordCompound(mini: boolean, version: number) {
  const buffer = await syntheticDoc().arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (mini) {
    const view = new DataView(buffer);
    view.setUint32(512 + 128 + 116, 0, true);
    view.setUint32(512 + 128 + 120, 64, true);
  }
  bytes.set(new Uint8Array(wordFib(0xa5dc, version)), (mini ? 4 : 5) * 512);
  return new Blob([buffer]);
}

function palm(type: string, version?: number, replica = false) {
  const buffer = new ArrayBuffer(180);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  bytes.set(new TextEncoder().encode(type), 60);
  view.setUint16(76, 2);
  view.setUint32(78, 96);
  view.setUint32(86, 164);
  if (version !== undefined) {
    bytes.set(new TextEncoder().encode('MOBI'), 112);
    view.setUint32(116, 52);
    view.setUint32(132, version);
  }
  if (replica) bytes.set(new TextEncoder().encode('%MOP'), 164);
  return new Blob([buffer]);
}

async function zip(entries: Record<string, string>) {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  for (const [name, contents] of Object.entries(entries)) {
    await writer.add(name, new TextReader(contents));
  }
  return writer.close();
}

const contentTypes = (parts: Record<string, string>) =>
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  Object.entries(parts)
    .map(([name, type]) => `<Override PartName="/${name}" ContentType="${type}"/>`)
    .join('') +
  '</Types>';

describe('unsupported format signatures', () => {
  it.each([
    [0xa59b, 0x21, 'Microsoft Word 1.0'],
    [0xa5db, 0x2d, 'Microsoft Word 2.0'],
    [0xa5dc, 0x65, 'Microsoft Word 6.0'],
    [0xa5ec, 0x66, 'Microsoft Word 6.0'],
    [0xa5dc, 0x67, 'Microsoft Word 6.0 for Macintosh'],
    [0xa5dc, 0x68, 'Microsoft Word 6/95'],
    [0xa5dc, 0x69, 'Microsoft Word 95'],
  ])('recognizes the Word FIB pair %i/%i in a renamed raw file', async (ident, version, name) => {
    await expect(
      detectUnsupportedFormat(new Blob([wordFib(ident, version)]), 'renamed.txt')
    ).resolves.toBe(name);
  });

  it.each([1, 2])(
    'allows flat Word %i DOC and recognizes the same file when renamed',
    async (version) => {
      const blob = syntheticFlatWord({ version, main: 'a'.repeat(5000) });
      await expect(detectUnsupportedFormat(blob, 'book.DOC')).resolves.toBeUndefined();
      await expect(detectUnsupportedFormat(blob, 'book.txt')).resolves.toBe(
        `Microsoft Word ${version}.0`
      );
    }
  );

  it('identifies an unsupported flat Word DOC', async () => {
    const blob = syntheticFlatWord({ changeHeader: (fib) => fib.setUint16(10, 4, true) });
    await expect(detectUnsupportedFormat(blob, 'book.doc')).resolves.toBe('Microsoft Word 2.0');
  });

  it.each([
    [false, 0x65, 'Microsoft Word 6.0'],
    [true, 0x69, 'Microsoft Word 95'],
  ])('recognizes Word in a CFB stream with mini storage %s', async (mini, version, name) => {
    const blob = await wordCompound(mini, version);
    await expect(detectUnsupportedFormat(blob, 'renamed.zip')).resolves.toBe(name);
  });

  it('uses ranges to probe a large compound file', async () => {
    const blob = new Blob([await wordCompound(false, 0x65), new Uint8Array(2 * 1024 * 1024)]);
    const slice = vi.spyOn(blob, 'slice');
    const fullRead = vi.spyOn(blob, 'arrayBuffer');
    await expect(detectUnsupportedFormat(blob, 'renamed.doc')).resolves.toBe('Microsoft Word 6.0');
    expect(fullRead).not.toHaveBeenCalled();
    expect(slice.mock.calls.every(([start, end]) => end! - start! <= 4096)).toBe(true);
  });

  it('allows supported Word 95 DOC and recognizes the same compound file when renamed', async () => {
    const blob = await syntheticWord6({ version: 0x69 });
    await expect(detectUnsupportedFormat(blob, 'book.DOC')).resolves.toBeUndefined();
    for (const name of ['book.txt', 'book.zip', 'book.bin']) {
      await expect(detectUnsupportedFormat(blob, name)).resolves.toBe('Microsoft Word 95');
    }
  });

  it.each([0x0100, 0x0010])('identifies Word 6 DOC with unsupported flags %i', async (flags) => {
    const blob = await syntheticWord6({ flags });
    await expect(detectUnsupportedFormat(blob, 'book.doc')).resolves.toBe('Microsoft Word 6.0');
  });

  it('allows fast-saved Word 6 DOC and identifies the same compound file when renamed', async () => {
    const blob = await syntheticFastSavedWord6();
    await expect(detectUnsupportedFormat(blob, 'book.DOC')).resolves.toBeUndefined();
    await expect(detectUnsupportedFormat(blob, 'renamed.zip')).resolves.toBe('Microsoft Word 6.0');
  });

  it('identifies Macintosh Word stored in a compound file', async () => {
    const blob = await syntheticWord6({
      version: 0x68,
      changeHeader: (fib) => fib.setUint8(18, 1),
    });
    await expect(detectUnsupportedFormat(blob, 'book.doc')).resolves.toBe('Microsoft Word 6/95');
  });

  it.each([
    ['TEXtREAd', undefined, false, 'PalmDOC'],
    ['PNRdPPrs', undefined, false, 'Palm eReader (PDB)'],
    ['BOOKMOBI', 6, false, 'Mobipocket / Kindle (MOBI / AZW / PRC)'],
    ['BOOKMOBI', 8, false, 'Kindle Format 8 (KF8 / AZW3)'],
    ['BOOKMOBI', 4, true, 'Kindle Print Replica (AZW4)'],
  ])('reads Palm type %s and MOBI header version %s', async (type, version, replica, name) => {
    await expect(
      detectUnsupportedFormat(palm(type, version, replica), 'renamed.prc')
    ).resolves.toBe(name);
  });

  it.each([
    ['TPZ0', 8, 'Kindle Topaz (AZW1 / TPZ)'],
    ['CONT\x02\x00', 18, 'Kindle KFX'],
    ['\xeaDRMION\xee', 12, 'Kindle KFX'],
    ['ITOLITLS', 40, 'Microsoft Reader (LIT)'],
    ['L\x00R\x00F\x00\x00\x00', 84, 'Sony BBeB (LRF / LRX)'],
    ['ITSF\x03\x00\x00\x00\x60\x00\x00\x00', 96, 'Microsoft Compiled HTML Help (CHM)'],
    ['Rar!\x1a\x07\x00', 16, 'RAR'],
    ['Rar!\x1a\x07\x01\x00', 15, 'RAR'],
    ['7z\xbc\xaf\x27\x1c\x00', 32, '7-Zip'],
    ['\x1f\x8b\x08', 20, 'Gzip'],
  ])('uses the binary signature of a renamed file', async (header, bytes, name) => {
    await expect(
      detectUnsupportedFormat(new Blob([fixture(bytes, header)]), 'renamed.bin')
    ).resolves.toBe(name);
  });

  it('uses an exact package layout or declared FB3 parts', async () => {
    const canonical = await zip({
      'fb3/description.xml':
        '<fb3-description xmlns="http://www.fictionbook.org/FictionBook3/description"/>',
      'fb3/body.xml': '<fb3-body/>',
    });
    const renamed = await zip({
      'description á.xml': '<description/>',
      'body.xml': '<body/>',
      '[Content_Types].xml': contentTypes({
        'description%20%C3%A1.xml': 'application/fb3-description+xml',
        'body.xml': 'application/fb3-body+xml',
      }),
    });
    await expect(detectUnsupportedFormat(canonical, 'book.zip')).resolves.toBe(
      'FictionBook 3 (FB3)'
    );
    await expect(detectUnsupportedFormat(renamed, 'book.txt')).resolves.toBe('FictionBook 3 (FB3)');
    await expect(detectUnsupportedFormat(canonical, 'book.FB3')).resolves.toBeUndefined();
    await expect(detectUnsupportedFormat(renamed, 'book.fb3')).resolves.toBeUndefined();
    const ambiguous = await zip({
      'fb3/description.xml': '<description/>',
      'fb3/body.xml': '<body/>',
    });
    await expect(detectUnsupportedFormat(ambiguous, 'book.fb3')).resolves.toBeUndefined();
  });

  it('identifies a ZIP package via an exact OpenDocument type or OOXML part', async () => {
    const odt = await zip({
      mimetype: 'application/vnd.oasis.opendocument.text',
      'content.xml': '<document/>',
    });
    const xlsx = await zip({
      'xl/workbook.xml': '<workbook/>',
      '[Content_Types].xml': contentTypes({
        'xl/workbook.xml':
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
      }),
    });
    await expect(detectUnsupportedFormat(odt, 'renamed.doc')).resolves.toBe(
      'OpenDocument Text (ODT)'
    );
    await expect(detectUnsupportedFormat(xlsx, 'renamed.zip')).resolves.toBe(
      'Microsoft Excel (XLSX)'
    );
  });

  it('recognizes the XPS package default only alongside a fixed document sequence', async () => {
    const content = {
      '[Content_Types].xml':
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="fdseq" ContentType="application/vnd.ms-package.xps-fixeddocumentsequence+xml"/>' +
        '</Types>',
    };
    const xps = await zip({
      ...content,
      'FixedDocumentSequence.fdseq': '<FixedDocumentSequence/>',
    });
    await expect(detectUnsupportedFormat(xps, 'renamed.zip')).resolves.toBe(
      'XML Paper Specification (XPS)'
    );
    await expect(detectUnsupportedFormat(await zip(content), 'wrong.xps')).resolves.toBeUndefined();
  });

  it('recognizes MHTML only from the initial MIME headers with a boundary', async () => {
    const headers =
      'MIME-Version: 1.0\r\nContent-Type: multipart/related;\r\n boundary="folio"\r\n\r\n';
    await expect(
      detectUnsupportedFormat(new Blob([headers, '--folio--']), 'renamed.mht')
    ).resolves.toBe('MHTML');
    await expect(
      detectUnsupportedFormat(new Blob(['Chapter one\n\n', headers]), 'book.txt')
    ).resolves.toBeUndefined();
  });

  it('distinguishes comic evidence from a generic mixed archive', async () => {
    const images = await zip({ '001.jpg': 'image' });
    const comic = await zip({ '001.jpg': 'image', 'ComicInfo.xml': '<ComicInfo/>' });
    const mixed = await zip({ '001.jpg': 'image', 'book.fb2': '<FictionBook/>' });
    const rar = new Blob([fixture(16, 'Rar!\x1a\x07\x00')]);
    await expect(detectUnsupportedFormat(images, 'images.zip')).resolves.toBeUndefined();
    await expect(detectUnsupportedFormat(images, 'images.cbz')).resolves.toBe(
      'Comic Book ZIP (CBZ)'
    );
    await expect(detectUnsupportedFormat(comic, 'images.zip')).resolves.toBe(
      'Comic Book ZIP (CBZ)'
    );
    await expect(detectUnsupportedFormat(mixed, 'mixed.cbz')).resolves.toBeUndefined();
    await expect(detectUnsupportedFormat(rar, 'comic.cbr')).resolves.toBe('RAR / CBR');
  });

  it.each([
    ['book.pdf', '%PDF-1.6\n'],
    ['book.djv', 'AT&TFORM\0\0\0\0DJVU'],
    ['book.fb2', '<?xml version="1.0"?><FictionBook/>'],
    ['book.rtf', '{\\rtf1 Plain text}'],
    ['book.txt', 'Some words about HTML and archives'],
    ['wrong.fb3', 'Plain text with a misleading file name'],
    ['wrong.azw3', 'BOOKMOBI'],
    ['partial.doc', '\xdc\xa5\x65\x00'],
    ['partial.chm', 'ITSF\x03\x00\x00\x00'],
    ['partial.zip', 'PK\x03\x04'],
    ['partial.7z', '7z\xbc\xaf\x27\x1c\x00'],
  ])('leaves supported, unknown and truncated input %s to the host', async (name, sample) => {
    await expect(
      detectUnsupportedFormat(new Blob([fixture(sample.length, sample)]), name)
    ).resolves.toBeUndefined();
  });

  it('leaves supported DOC, DOCX and EPUB inputs to the host', async () => {
    const docx = await zip({
      'word/document.xml': '<document/>',
      '[Content_Types].xml': contentTypes({
        'word/document.xml':
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
      }),
    });
    const epub = await zip({
      'META-INF/container.xml': '<container/>',
      mimetype: 'application/epub+zip',
    });
    await expect(detectUnsupportedFormat(syntheticDoc(), 'book.doc')).resolves.toBeUndefined();
    await expect(detectUnsupportedFormat(docx, 'book.docx')).resolves.toBeUndefined();
    await expect(detectUnsupportedFormat(epub, 'book.epub')).resolves.toBeUndefined();
  });
});
