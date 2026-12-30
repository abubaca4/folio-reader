import type { FileEntry } from '@zip.js/zip.js';
import type { BookFormat, ZipCodepage } from '@/types/book';
import { CYRILLIC_PAIRS } from '../core/cyrillicLetterPairs';
import { archiveMemberFormat } from '../core/formats';
import { detectLegacyFilenameEncoding } from '../txt/legacyEncodingScoring';
import { normalizeArchiveSlashes } from './paths';
import { readZipEntryBlob, withZipReader } from './zipReader';

interface ZipFilename {
  decodedPath: string;
  displayPath?: string;
}

type CyrillicCodepage = 'ibm866' | 'windows-1251';

interface ZipFilenameGuess extends ZipFilename {
  cyrillicCodepage?: CyrillicCodepage;
}

const MAX_FILENAME_SAMPLE_BYTES = 512;

export interface ZipBookEntry extends ZipFilename {
  entryIndex: number;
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

function countCyrillicPairs(decoded: string): number {
  const lowercase = decoded.toLowerCase();
  let count = 0;
  for (let i = 1; i < lowercase.length; i++) {
    if (CYRILLIC_PAIRS.has(lowercase.slice(i - 1, i + 1))) count++;
  }
  return count;
}

function decodeLegacyFilename(bytes: Uint8Array): ZipFilenameGuess {
  const cp866 = decodeWithLabel(bytes, 'ibm866');
  const win1251 = decodeWithLabel(bytes, 'windows-1251');
  const difference = scoreCyrillicFilename(win1251) - scoreCyrillicFilename(cp866);
  if (difference > 0) return { decodedPath: win1251, cyrillicCodepage: 'windows-1251' };
  // Keep the historical Auto path for persisted member lookups and hashes.
  if (difference === 0 && countCyrillicPairs(win1251) > countCyrillicPairs(cp866)) {
    return { decodedPath: cp866, displayPath: win1251, cyrillicCodepage: 'windows-1251' };
  }
  return { decodedPath: cp866, cyrillicCodepage: 'ibm866' };
}

function decodeZipPath(
  rawFilename: Uint8Array,
  filenameUTF8: boolean,
  codepage: ZipCodepage = 'auto',
  fallbackFilename?: string
): ZipFilenameGuess {
  if (rawFilename.byteLength === 0) {
    return { decodedPath: fallbackFilename ?? '' };
  }
  if (codepage !== 'auto') {
    return {
      decodedPath: decodeWithLabel(rawFilename, codepage === 'cp866' ? 'ibm866' : codepage),
    };
  }

  // Auto mode
  if (filenameUTF8) {
    return { decodedPath: decodeWithLabel(rawFilename, 'utf-8') };
  }

  try {
    return { decodedPath: new TextDecoder('utf-8', { fatal: true }).decode(rawFilename) };
  } catch {
    return decodeLegacyFilename(rawFilename);
  }
}

function decodeStrictFilename(bytes: Uint8Array, encoding: string): string | undefined {
  try {
    const path = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (!/\p{Cc}/u.test(path)) return path;
  } catch {
    // A malformed sequence or an unavailable decoder cannot improve the name.
  }
}

function guessDisplayPath(bytes: Uint8Array, names: ZipFilenameGuess): string | undefined {
  if (bytes.length > MAX_FILENAME_SAMPLE_BYTES) return names.displayPath;
  if (names.cyrillicCodepage) {
    const paths = new Map<string, string>();
    const encoding = detectLegacyFilenameEncoding((label) => {
      const path = decodeStrictFilename(bytes, label);
      if (path === undefined) return undefined;
      paths.set(label, path);
      const dot = path.lastIndexOf('.');
      return dot > 0 ? path.slice(0, dot) : path;
    }, names.cyrillicCodepage);
    if (encoding !== names.cyrillicCodepage) {
      const path = paths.get(encoding);
      if (path !== names.decodedPath) return path;
    }
  } else if (bytes.includes(0x1b)) {
    const path = decodeStrictFilename(bytes, 'iso-2022-jp');
    if (path && /[\u3041-\u3096\u30a1-\u30fa\u4e00-\u9fff]/u.test(path)) return path;
  }
  return names.displayPath;
}

export function decodeZipFilename(
  rawFilename: Uint8Array,
  filenameUTF8: boolean,
  codepage: ZipCodepage = 'auto',
  fallbackFilename?: string
): string {
  const names = decodeZipPath(rawFilename, filenameUTF8, codepage, fallbackFilename);
  return codepage === 'auto' && !filenameUTF8
    ? (guessDisplayPath(rawFilename, names) ?? names.decodedPath)
    : names.decodedPath;
}

function isIgnoredArchiveEntry(path: string): boolean {
  return (
    path.startsWith('__MACOSX/') ||
    path.includes('/__MACOSX/') ||
    path.endsWith('/.DS_Store') ||
    path === '.DS_Store'
  );
}

function archiveBasename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function archiveDisplayCandidate(
  entry: FileEntry,
  rawFilename: Uint8Array,
  names: ZipFilenameGuess,
  codepage: ZipCodepage
): string | undefined {
  if (codepage !== 'auto') return undefined;
  const unicodePath = entry.extraFieldUnicodePath;
  if (unicodePath?.valid) {
    // zip.js verifies the version and CRC but decodes the path non-fatally.
    if (decodeStrictFilename(unicodePath.data.subarray(5), 'utf-8')) return entry.filename;
    const rawNames = decodeZipPath(rawFilename, false);
    return guessDisplayPath(rawFilename, rawNames) ?? rawNames.decodedPath;
  }
  if (!entry.filenameUTF8) return guessDisplayPath(rawFilename, names);
}

function applyDisplayPaths(books: ZipBookEntry[]): void {
  if (!books.some((book) => book.displayPath)) return;
  const occupiedPaths = new Set(books.map((book) => book.decodedPath));
  const suggestions = new Set<string>();
  for (const { displayPath } of books) {
    if (!displayPath) continue;
    if (suggestions.has(displayPath)) occupiedPaths.add(displayPath);
    suggestions.add(displayPath);
  }
  for (const book of books) {
    if (!book.displayPath) continue;
    if (occupiedPaths.has(book.displayPath)) delete book.displayPath;
    else book.fileName = archiveBasename(book.displayPath);
  }
}

export async function inspectZipArchive(
  blob: Blob,
  codepage: ZipCodepage = 'auto'
): Promise<ZipBookEntry[]> {
  return withZipReader(blob, async (reader) => {
    const entries = await reader.getEntries();
    const books: ZipBookEntry[] = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || entry.directory) continue;
      const rawFilename = entry.rawFilename ?? new Uint8Array();
      const names = decodeZipPath(
        rawFilename,
        Boolean(entry.filenameUTF8),
        codepage,
        entry.filename
      );
      const decodedPath = normalizeArchiveSlashes(names.decodedPath);
      if (isIgnoredArchiveEntry(decodedPath)) continue;
      const format = archiveMemberFormat(decodedPath);
      if (!format) continue;
      const candidate = archiveDisplayCandidate(entry, rawFilename, names, codepage);
      const displayPath = candidate && normalizeArchiveSlashes(candidate);
      books.push({
        entryIndex: i,
        decodedPath,
        fileName: archiveBasename(decodedPath),
        ...(displayPath && archiveMemberFormat(displayPath) === format && { displayPath }),
        format,
        uncompressedSize: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
      });
    }
    applyDisplayPaths(books);
    // Common sidecars should not turn a single packaged ebook into a collection.
    return books.some((book) => book.format !== 'txt')
      ? books.filter(
          (book) => !/^(?:read[ _-]?me|licen[cs]e|copyright|changelog)\.txt$/i.test(book.fileName)
        )
      : books;
  });
}

export async function extractZipEntryBlob(
  blob: Blob,
  entryIndex: number,
  signal?: AbortSignal
): Promise<Blob> {
  signal?.throwIfAborted();
  return withZipReader(blob, async (reader) => {
    const entries = await reader.getEntries();
    signal?.throwIfAborted();
    const target = entries[entryIndex];
    if (!target || target.directory || !target.getData) {
      throw new Error(`Archive entry at index ${entryIndex} is missing or is a directory`);
    }
    return await readZipEntryBlob(target, undefined, signal);
  });
}
