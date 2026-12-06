import { BlobReader, BlobWriter, configure, type Entry, type FileEntry, Reader, TextWriter, ZipReader } from '@zip.js/zip.js';
import { SaxesParser } from 'saxes';
import { type BookSourceProvider, type CloudFileEntry } from '@/storage/providers';
import { normalizeBookLanguage } from '@/utils/bookLanguage';

let zipConfigured = false;
function ensureZipConfigured(): void {
  if (!zipConfigured) {
    configure({ useWebWorkers: false });
    zipConfigured = true;
  }
}

export interface ExtractedCloudBookMetadata {
  format: string;
  title: string;
  authors: string[];
  series?: string;
  seriesIndex?: number;
  language?: string;
}

const FB2_HEADER_STEP_BYTES = 64 * 1024;
const FB2_HEADER_MAX_BYTES = 512 * 1024;
const ZIP_RANGE_PAGE_BYTES = 64 * 1024;

function stripStem(fileName: string): string {
  return fileName
    .replace(/\.(fb2\.zip|fb2|epub|zip|7z|rar)$/i, '')
    .trim() || fileName;
}

function normalizeTagLocalName(name: string): string {
  const idx = name.indexOf(':');
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase();
}

function getAttrIgnoreCase(attrs: Record<string, string>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    if (attrs[key] !== undefined) return attrs[key];
  }
  const lowerEntries = Object.entries(attrs).map(([k, v]) => [normalizeTagLocalName(k), v] as const);
  for (const key of keys) {
    const target = normalizeTagLocalName(key);
    const hit = lowerEntries.find(([k]) => k === target);
    if (hit) return hit[1];
  }
  return undefined;
}

export function decodeXmlHeaderBytes(bytes: Uint8Array): string {
  if (bytes.byteLength >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes);
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes);
    }
  }
  const probe = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(512, bytes.byteLength)));
  const encMatch = /encoding\s*=\s*["']([^"']+)["']/i.exec(probe);
  const label = encMatch?.[1]?.trim().toLowerCase() || 'utf-8';
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/**
 * Parses FB2 `<description>` / `<title-info>` XML fragment into lightweight catalog metadata
 * without requiring `<body>` or `<binary>` sections.
 */
export function parseFb2DescriptionMetadata(
  xmlFragment: string,
  fallbackFileName: string
): ExtractedCloudBookMetadata {
  const closeIdx = xmlFragment.search(/<\/(?:[a-z0-9_-]+:)?description\s*>/i);
  const snippet =
    closeIdx >= 0
      ? `${xmlFragment.slice(0, closeIdx)}</description></FictionBook>`
      : xmlFragment;

  let title = '';
  const authors: string[] = [];
  let series: string | undefined;
  let seriesIndex: number | undefined;
  let language: string | undefined;

  let inTitleInfo = false;
  let inBookTitle = false;
  let inLang = false;
  let inAuthor = false;
  let authorField: 'firstName' | 'middleName' | 'lastName' | 'nickname' | null = null;
  let currentAuthor = { firstName: '', middleName: '', lastName: '', nickname: '' };

  const flushAuthor = () => {
    const full = [
      currentAuthor.firstName.trim(),
      currentAuthor.middleName.trim(),
      currentAuthor.lastName.trim(),
    ]
      .filter(Boolean)
      .join(' ');
    const resolved = full || currentAuthor.nickname.trim();
    if (resolved) authors.push(resolved);
    currentAuthor = { firstName: '', middleName: '', lastName: '', nickname: '' };
    authorField = null;
  };

  const parser = new SaxesParser({ xmlns: false, position: false });
  parser.on('error', () => {
    // Fault-tolerant recovery for partial/malformed XML tails
  });
  parser.on('opentag', (tag) => {
    const name = normalizeTagLocalName(tag.name);
    const attrs = tag.attributes as Record<string, string>;
    if (name === 'title-info') {
      inTitleInfo = true;
      return;
    }
    if (!inTitleInfo) return;
    if (name === 'book-title') {
      inBookTitle = true;
      return;
    }
    if (name === 'lang') {
      inLang = true;
      return;
    }
    if (name === 'author') {
      inAuthor = true;
      currentAuthor = { firstName: '', middleName: '', lastName: '', nickname: '' };
      authorField = null;
      return;
    }
    if (inAuthor) {
      if (name === 'first-name') authorField = 'firstName';
      else if (name === 'middle-name') authorField = 'middleName';
      else if (name === 'last-name') authorField = 'lastName';
      else if (name === 'nickname') authorField = 'nickname';
      return;
    }
    if (name === 'sequence' && !series) {
      const seqName = getAttrIgnoreCase(attrs, 'name')?.trim();
      if (seqName) {
        series = seqName;
        const numRaw = getAttrIgnoreCase(attrs, 'number')?.trim();
        if (numRaw) {
          const parsedNum = Number(numRaw);
          if (Number.isFinite(parsedNum)) {
            seriesIndex = parsedNum;
          }
        }
      }
    }
  });
  parser.on('text', (text) => {
    if (inBookTitle) title += text;
    else if (inLang) language = (language ?? '') + text;
    else if (inAuthor && authorField) currentAuthor[authorField] += text;
  });
  parser.on('closetag', (tag) => {
    const name = normalizeTagLocalName(tag.name);
    if (name === 'title-info') {
      inTitleInfo = false;
    } else if (name === 'book-title') {
      inBookTitle = false;
    } else if (name === 'lang') {
      inLang = false;
    } else if (name === 'author' && inAuthor) {
      flushAuthor();
      inAuthor = false;
    } else if (
      name === 'first-name' ||
      name === 'middle-name' ||
      name === 'last-name' ||
      name === 'nickname'
    ) {
      authorField = null;
    }
  });

  parser.write(snippet).close();

  const normalizedLang = language ? normalizeBookLanguage(language.trim()) : undefined;
  return {
    format: 'fb2',
    title: title.trim() || stripStem(fallbackFileName),
    authors,
    ...(series ? { series } : {}),
    ...(seriesIndex !== undefined ? { seriesIndex } : {}),
    ...(normalizedLang ? { language: normalizedLang } : {}),
  };
}

/**
 * Parses EPUB OPF XML metadata (`title`, `creator`, `language`, `belongs-to-collection` /
 * `group-position`, and `calibre:series` / `calibre:series_index`).
 */
export function parseEpubOpfMetadata(
  opfXml: string,
  fallbackFileName: string
): ExtractedCloudBookMetadata {
  let title = '';
  const authors: string[] = [];
  let series: string | undefined;
  let seriesIndex: number | undefined;
  let language: string | undefined;

  let captureTag: 'title' | 'creator' | 'language' | 'collection' | 'group-position' | null = null;
  let captureBuf = '';

  const parser = new SaxesParser({ xmlns: false, position: false });
  parser.on('error', () => {
    // Fault-tolerant recovery
  });
  parser.on('opentag', (tag) => {
    const local = normalizeTagLocalName(tag.name);
    const attrs = tag.attributes as Record<string, string>;
    if (local === 'title') {
      captureTag = 'title';
      captureBuf = '';
    } else if (local === 'creator') {
      captureTag = 'creator';
      captureBuf = '';
    } else if (local === 'language') {
      captureTag = 'language';
      captureBuf = '';
    } else if (local === 'meta') {
      const prop = attrs.property?.trim();
      if (prop === 'belongs-to-collection') {
        captureTag = 'collection';
        captureBuf = '';
      } else if (prop === 'group-position') {
        captureTag = 'group-position';
        captureBuf = '';
      } else if (attrs.name === 'calibre:series' && attrs.content?.trim() && !series) {
        series = attrs.content.trim();
      } else if (attrs.name === 'calibre:series_index' && attrs.content?.trim() && seriesIndex === undefined) {
        const parsedIdx = Number(attrs.content.trim());
        if (Number.isFinite(parsedIdx)) {
          seriesIndex = parsedIdx;
        }
      }
    }
  });
  parser.on('text', (text) => {
    if (captureTag) {
      captureBuf += text;
    }
  });
  parser.on('closetag', (tag) => {
    const local = normalizeTagLocalName(tag.name);
    if (!captureTag) return;
    const val = captureBuf.trim();
    if (captureTag === 'title' && local === 'title' && val && !title) {
      title = val;
    } else if (captureTag === 'creator' && local === 'creator' && val) {
      authors.push(val);
    } else if (captureTag === 'language' && local === 'language' && val && !language) {
      language = normalizeBookLanguage(val);
    } else if (captureTag === 'collection' && local === 'meta' && val && !series) {
      series = val;
    } else if (captureTag === 'group-position' && local === 'meta' && val && seriesIndex === undefined) {
      const parsedIdx = Number(val);
      if (Number.isFinite(parsedIdx)) {
        seriesIndex = parsedIdx;
      }
    }
    captureTag = null;
    captureBuf = '';
  });

  parser.write(opfXml).close();

  return {
    format: 'epub',
    title: title.trim() || stripStem(fallbackFileName),
    authors,
    ...(series ? { series } : {}),
    ...(seriesIndex !== undefined ? { seriesIndex } : {}),
    ...(language ? { language } : {}),
  };
}

async function readStreamChunks(
  stream: ReadableStream<Uint8Array>,
  shouldStop?: (accumulatedBytes: Uint8Array) => boolean
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const copy = new Uint8Array(value.byteLength);
        copy.set(value);
        parts.push(copy);
        total += copy.byteLength;
        if (shouldStop) {
          const merged = concatBytes(parts, total);
          if (shouldStop(merged)) {
            await reader.cancel().catch(() => {});
            return merged;
          }
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(parts, total);
}

function concatBytes(parts: readonly Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

class RangeFallbackToFullError extends Error {
  readonly fullBytes: Uint8Array;
  constructor(fullBytes: Uint8Array) {
    super('Server returned 200 OK instead of 206 Partial Content');
    this.fullBytes = fullBytes;
  }
}

/**
 * Custom `@zip.js/zip.js` Reader fetching only needed byte pages over HTTP `Range` requests
 * (primarily EOCD/Central Directory + `container.xml` + `.opf`) with paged caching.
 */
class HttpRangeZipReader extends Reader<void> {
  private readonly pages = new Map<number, Uint8Array>();
  private readonly pageSize: number;

  constructor(
    private readonly provider: BookSourceProvider,
    private readonly relativePath: string,
    fileSize: number,
    private readonly signal?: AbortSignal,
    pageSize = ZIP_RANGE_PAGE_BYTES
  ) {
    super();
    this.size = fileSize;
    this.pageSize = pageSize;
  }

  override async init(): Promise<void> {
    this.readable = this.createReadable();
  }

  override async readUint8Array(index: number, length: number): Promise<Uint8Array> {
    if (length <= 0 || index >= this.size) {
      return new Uint8Array(0);
    }
    const clampedLen = Math.min(length, this.size - index);
    const out = new Uint8Array(clampedLen);
    let written = 0;

    while (written < clampedLen) {
      if (this.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const absPos = index + written;
      const pageIndex = Math.floor(absPos / this.pageSize);
      const pageStart = pageIndex * this.pageSize;
      const pageEnd = Math.min(this.size - 1, pageStart + this.pageSize - 1);

      let page = this.pages.get(pageIndex);
      if (!page) {
        const resp = await this.provider.downloadFileRange!(this.relativePath, {
          startByte: pageStart,
          endByte: pageEnd,
          signal: this.signal,
        });
        const bytes = await readStreamChunks(resp.stream);
        if (resp.status === 200 && (pageStart > 0 || bytes.byteLength > this.pageSize * 2)) {
          throw new RangeFallbackToFullError(bytes);
        }
        if (resp.totalSize && resp.totalSize > 0) {
          this.size = resp.totalSize;
        }
        page = bytes;
        this.pages.set(pageIndex, page);
      }

      const inPageOffset = absPos - pageStart;
      if (inPageOffset >= page.byteLength) {
        break;
      }
      const avail = Math.min(clampedLen - written, page.byteLength - inPageOffset);
      out.set(page.subarray(inPageOffset, inPageOffset + avail), written);
      written += avail;
    }

    return written === clampedLen ? out : out.subarray(0, written);
  }
}

async function readFb2HeaderMetadata(
  provider: BookSourceProvider,
  entry: CloudFileEntry,
  signal?: AbortSignal
): Promise<ExtractedCloudBookMetadata> {
  const relPath = entry.relativePath;
  if (typeof provider.downloadFileRange === 'function') {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let totalBytes = 0;
    let totalRemoteSize = entry.size;

    while (offset < FB2_HEADER_MAX_BYTES) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const endByte =
        totalRemoteSize > 0
          ? Math.min(offset + FB2_HEADER_STEP_BYTES - 1, totalRemoteSize - 1)
          : offset + FB2_HEADER_STEP_BYTES - 1;
      if (endByte < offset) break;

      const resp = await provider.downloadFileRange(relPath, {
        startByte: offset,
        endByte,
        signal,
      });
      const chunkBytes = await readStreamChunks(resp.stream, (acc) => {
        if (resp.status === 200) {
          const text = decodeXmlHeaderBytes(acc);
          return /<\/(?:[a-z0-9_-]+:)?description\s*>/i.test(text);
        }
        return false;
      });
      chunks.push(chunkBytes);
      totalBytes += chunkBytes.byteLength;
      if (resp.totalSize && resp.totalSize > 0) {
        totalRemoteSize = resp.totalSize;
      }

      const decodedSoFar = decodeXmlHeaderBytes(concatBytes(chunks, totalBytes));
      if (/<\/(?:[a-z0-9_-]+:)?description\s*>/i.test(decodedSoFar)) {
        return parseFb2DescriptionMetadata(decodedSoFar, entry.name);
      }
      if (resp.status === 200 || chunkBytes.byteLength === 0) {
        return parseFb2DescriptionMetadata(decodedSoFar, entry.name);
      }
      offset += chunkBytes.byteLength;
      if (totalRemoteSize > 0 && offset >= totalRemoteSize) {
        return parseFb2DescriptionMetadata(decodedSoFar, entry.name);
      }
    }
    return parseFb2DescriptionMetadata(
      decodeXmlHeaderBytes(concatBytes(chunks, totalBytes)),
      entry.name
    );
  }

  const stream = await provider.downloadFileStream(relPath, signal);
  const bytes = await readStreamChunks(stream, (acc) => {
    const decoded = decodeXmlHeaderBytes(acc);
    return /<\/(?:[a-z0-9_-]+:)?description\s*>/i.test(decoded);
  });
  return parseFb2DescriptionMetadata(decodeXmlHeaderBytes(bytes), entry.name);
}

async function readZipEntriesMetadataFromReader(
  reader: Reader<unknown>,
  entry: CloudFileEntry,
  kind: 'epub' | 'fb2.zip'
): Promise<ExtractedCloudBookMetadata> {
  ensureZipConfigured();
  const zipReader = new ZipReader(reader);
  try {
    const entries: Entry[] = await zipReader.getEntries();
    const isFileEntry = (e: Entry): e is FileEntry => !e.directory;
    if (kind === 'epub') {
      const containerEntry = entries.find(
        (e): e is FileEntry =>
          isFileEntry(e) && e.filename.replace(/^\/+/, '').toLowerCase() === 'meta-inf/container.xml'
      );
      if (!containerEntry) {
        return { format: 'epub', title: stripStem(entry.name), authors: [] };
      }
      const containerXml = await containerEntry.getData(new TextWriter());
      const opfMatch = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
      const opfPath = opfMatch?.[1]?.replace(/^\/+/, '').toLowerCase();
      if (!opfPath) {
        return { format: 'epub', title: stripStem(entry.name), authors: [] };
      }
      const opfEntry = entries.find(
        (e): e is FileEntry =>
          isFileEntry(e) && e.filename.replace(/^\/+/, '').toLowerCase() === opfPath
      );
      if (!opfEntry) {
        return { format: 'epub', title: stripStem(entry.name), authors: [] };
      }
      const opfXml = await opfEntry.getData(new TextWriter());
      return parseEpubOpfMetadata(opfXml, entry.name);
    }

    // .fb2.zip / .zip -> find first .fb2 entry and stop reading immediately after </description>
    const fb2Entry = entries.find(
      (e): e is FileEntry => isFileEntry(e) && e.filename.toLowerCase().endsWith('.fb2')
    );
    if (!fb2Entry) {
      return { format: 'fb2.zip', title: stripStem(entry.name), authors: [] };
    }
    const blob = await fb2Entry.getData(new BlobWriter());
    const buf = new Uint8Array(await blob.slice(0, FB2_HEADER_MAX_BYTES).arrayBuffer());
    const xml = decodeXmlHeaderBytes(buf);
    const meta = parseFb2DescriptionMetadata(xml, entry.name);
    return { ...meta, format: 'fb2.zip' };
  } finally {
    await zipReader.close().catch(() => {});
  }
}

/**
 * Extracts title, authors, series/index, and language using bandwidth-saving HTTP Range
 * header reads where supported (FB2 first 64 KB up to `</description>`, EPUB/FB2.ZIP via
 * `HttpRangeZipReader`), gracefully falling back to stream download if `Range` is unsupported.
 */
export async function extractCloudBookHeaderMetadata(
  provider: BookSourceProvider,
  entry: CloudFileEntry,
  signal?: AbortSignal
): Promise<ExtractedCloudBookMetadata> {
  const lower = entry.name.trim().toLowerCase();
  if (lower.endsWith('.fb2')) {
    return readFb2HeaderMetadata(provider, entry, signal);
  }

  const zipKind: 'epub' | 'fb2.zip' | null = lower.endsWith('.epub')
    ? 'epub'
    : lower.endsWith('.fb2.zip') || lower.endsWith('.zip')
      ? 'fb2.zip'
      : null;

  if (!zipKind) {
    return {
      format: stripStem(entry.name) !== entry.name ? lower.split('.').pop() || 'file' : 'file',
      title: stripStem(entry.name),
      authors: [],
    };
  }

  if (typeof provider.downloadFileRange === 'function' && entry.size > 0) {
    try {
      const rangeReader = new HttpRangeZipReader(provider, entry.relativePath, entry.size, signal);
      return await readZipEntriesMetadataFromReader(rangeReader, entry, zipKind);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      if (err instanceof RangeFallbackToFullError) {
        const copy = new Uint8Array(err.fullBytes.byteLength);
        copy.set(err.fullBytes);
        return readZipEntriesMetadataFromReader(
          new BlobReader(new Blob([copy.buffer])),
          entry,
          zipKind
        );
      }
      // Fall back to full stream if Range zip reading failed on this server
    }
  }

  const stream = await provider.downloadFileStream(entry.relativePath, signal);
  const fullBytes = await readStreamChunks(stream);
  const copy = new Uint8Array(fullBytes.byteLength);
  copy.set(fullBytes);
  return readZipEntriesMetadataFromReader(
    new BlobReader(new Blob([copy.buffer])),
    entry,
    zipKind
  );
}
