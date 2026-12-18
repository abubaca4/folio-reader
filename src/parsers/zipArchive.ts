import { BlobReader, BlobWriter, configure, type Entry, ZipReader } from '@zip.js/zip.js';
import type { BookFormat, ZipCodepage } from '@/types/book';

let configured = false;
function ensureZipConfigured(): void {
  if (!configured) {
    // We run inside our own Web Worker (or direct tests), so avoid nested worker spawning.
    configure({ useWebWorkers: false });
    configured = true;
  }
}

export interface ZipBookEntry {
  entryIndex: number;
  decodedPath: string;
  fileName: string;
  format: BookFormat;
  uncompressedSize: number;
  compressedSize: number;
}

const CP866_HIGH =
  'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ' +
  'абвгдежзийклмноп' +
  '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧' +
  '╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'рстуфхцчшщъыьэюя' +
  'ЁёЄєЇїЎў°∙·√№¤■\u00a0';

function decodeCp866Fallback(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    if (b < 0x80) {
      out += String.fromCharCode(b);
    } else {
      out += CP866_HIGH[b - 0x80] ?? '?';
    }
  }
  return out;
}

function decodeWithLabel(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    if (label === 'ibm866' || label === 'cp866') {
      return decodeCp866Fallback(bytes);
    }
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function isPureAscii(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if ((bytes[i] ?? 0) >= 0x80) return false;
  }
  return true;
}

/**
 * Scores a decoded Russian/ASCII filename to distinguish CP866 vs Windows-1251
 * when the ZIP UTF-8 flag is unset and raw bytes are not valid UTF-8.
 */
function scoreCyrillicFilename(decoded: string): number {
  let score = 0;
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    // Lowercase Cyrillic а-я, ё
    if ((code >= 0x0430 && code <= 0x044f) || code === 0x0451) {
      score += 4;
    } else if ((code >= 0x0410 && code <= 0x042f) || code === 0x0401) {
      // Uppercase Cyrillic А-Я, Ё
      score += 2;
    } else if ((code >= 0x20 && code <= 0x7e) || code === 0x2116) {
      score += 1;
    } else if (code >= 0x2500 && code <= 0x259f) {
      // Box-drawing glyphs strongly indicate mis-decoded Windows-1251 under CP866.
      score -= 10;
    } else {
      score -= 3;
    }
  }
  return score;
}

export function decodeZipFilename(
  rawFilename: Uint8Array,
  filenameUTF8: boolean,
  codepage: ZipCodepage = 'auto',
  fallbackFilename?: string
): string {
  if (rawFilename.byteLength === 0) {
    return fallbackFilename ?? '';
  }
  if (isPureAscii(rawFilename)) {
    return new TextDecoder('ascii').decode(rawFilename);
  }

  if (codepage === 'utf-8') {
    return decodeWithLabel(rawFilename, 'utf-8');
  }
  if (codepage === 'cp866') {
    return decodeWithLabel(rawFilename, 'ibm866');
  }
  if (codepage === 'windows-1251') {
    return decodeWithLabel(rawFilename, 'windows-1251');
  }

  // Auto mode
  if (filenameUTF8) {
    return decodeWithLabel(rawFilename, 'utf-8');
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(rawFilename);
  } catch {
    const cp866Candidate = decodeWithLabel(rawFilename, 'ibm866');
    const win1251Candidate = decodeWithLabel(rawFilename, 'windows-1251');
    return scoreCyrillicFilename(cp866Candidate) >= scoreCyrillicFilename(win1251Candidate)
      ? cp866Candidate
      : win1251Candidate;
  }
}

export function detectBookFormatFromName(fileName: string): BookFormat | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.fb2')) return 'fb2';
  if (lower.endsWith('.epub')) return 'epub';
  if (lower.endsWith('.txt')) return 'txt';
  return null;
}

function isIgnoredArchiveEntry(path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  return (
    normalized.startsWith('__MACOSX/') ||
    normalized.includes('/__MACOSX/') ||
    normalized.endsWith('/.DS_Store') ||
    normalized === '.DS_Store'
  );
}

export async function inspectZipArchive(
  blob: Blob,
  codepage: ZipCodepage = 'auto'
): Promise<ZipBookEntry[]> {
  ensureZipConfigured();
  const reader = new ZipReader(new BlobReader(blob), { useWebWorkers: false });
  try {
    const entries: Entry[] = await reader.getEntries();
    const books: ZipBookEntry[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || entry.directory) continue;
      const decodedPath = decodeZipFilename(
        entry.rawFilename ?? new Uint8Array(),
        Boolean(entry.filenameUTF8),
        codepage,
        entry.filename
      ).replace(/\\/g, '/');
      if (isIgnoredArchiveEntry(decodedPath)) continue;
      const format = detectBookFormatFromName(decodedPath);
      if (!format) continue;
      const parts = decodedPath.split('/');
      const fileName = parts[parts.length - 1] ?? decodedPath;
      books.push({
        entryIndex: i,
        decodedPath,
        fileName,
        format,
        uncompressedSize: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
      });
    }
    // Common sidecars should not turn a single packaged ebook into a collection.
    return books.some((book) => book.format !== 'txt')
      ? books.filter(
          (book) => !/^(?:read[ _-]?me|licen[cs]e|copyright|changelog)\.txt$/i.test(book.fileName)
        )
      : books;
  } finally {
    await reader.close();
  }
}

export async function extractZipEntryBlob(blob: Blob, entryIndex: number): Promise<Blob> {
  ensureZipConfigured();
  const reader = new ZipReader(new BlobReader(blob), { useWebWorkers: false });
  try {
    const entries = await reader.getEntries();
    const target = entries[entryIndex];
    if (!target || target.directory || !target.getData) {
      throw new Error(`Archive entry at index ${entryIndex} is missing or is a directory`);
    }
    return await target.getData(new BlobWriter());
  } finally {
    await reader.close();
  }
}
