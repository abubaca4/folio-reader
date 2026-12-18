import {
  BlobReader,
  configure,
  type Entry,
  type FileEntry,
  Reader,
  TextWriter,
  ZipReader,
} from '@zip.js/zip.js';
import { SaxesParser } from 'saxes';
import { PAGE_BYTES, type HeaderPageReader } from './catalogHeaderPort';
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

const FB2_HEADER_MAX_BYTES = 512 * 1024;
const endDescription = /<\/(?:[a-z0-9_-]+:)?description\s*>/i;

export function stripStem(fileName: string): string {
  return (
    fileName.replace(/\.(fb2\.zip|fb2|epub|txt|docx?|rtf|pdf|djvu?|zip|7z|rar)$/i, '').trim() ||
    fileName
  );
}

function normalizeTagLocalName(name: string): string {
  const idx = name.indexOf(':');
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase();
}

function getAttrIgnoreCase(attrs: Record<string, string>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    if (attrs[key] !== undefined) return attrs[key];
  }
  const lowerEntries = Object.entries(attrs).map(
    ([k, v]) => [normalizeTagLocalName(k), v] as const
  );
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
  const probe = new TextDecoder('latin1').decode(
    bytes.subarray(0, Math.min(512, bytes.byteLength))
  );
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
    closeIdx >= 0 ? `${xmlFragment.slice(0, closeIdx)}</description></FictionBook>` : xmlFragment;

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
      } else if (
        attrs.name === 'calibre:series_index' &&
        attrs.content?.trim() &&
        seriesIndex === undefined
      ) {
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
    } else if (
      captureTag === 'group-position' &&
      local === 'meta' &&
      val &&
      seriesIndex === undefined
    ) {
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

export interface HeaderInfo {
  kind: 'epub' | 'fb2.zip' | 'fb2';
  fileName: string;
  size: number;
}

class PagedZipReader extends Reader<void> {
  private pages = new Map<number, Promise<Uint8Array>>();

  constructor(
    size: number,
    private readPage: HeaderPageReader
  ) {
    super();
    this.size = size;
  }

  override async readUint8Array(index: number, length: number) {
    const bytes = new Uint8Array(Math.max(0, Math.min(length, this.size - index)));
    for (let used = 0; used < bytes.length;) {
      const pos = index + used;
      const start = pos - (pos % PAGE_BYTES);
      let pending = this.pages.get(start);
      if (!pending) {
        pending = this.readPage(start, Math.min(PAGE_BYTES, this.size - start)).then(
          async (blob) => new Uint8Array(await blob.arrayBuffer())
        );
        if (this.pages.size >= 8) this.pages.delete(this.pages.keys().next().value!);
        this.pages.set(start, pending);
      }
      const page = await pending;
      const part = page.subarray(pos - start, pos - start + bytes.length - used);
      if (!part.length) throw new Error('Unexpected end of ZIP range');
      bytes.set(part, used);
      used += part.length;
    }
    return bytes;
  }
}

export async function parseCatalogHeader(info: HeaderInfo, source: Blob | HeaderPageReader) {
  if (info.kind !== 'fb2') {
    const reader =
      typeof source === 'function' ? new PagedZipReader(info.size, source) : new BlobReader(source);
    return readZipEntriesMetadataFromReader(reader, info.fileName, info.kind);
  }
  const limit = Math.min(info.size || FB2_HEADER_MAX_BYTES, FB2_HEADER_MAX_BYTES);
  const buffer = new Uint8Array(limit);
  let xml = '';
  for (let start = 0; start < limit;) {
    const length = Math.min(PAGE_BYTES, limit - start);
    const blob =
      typeof source === 'function'
        ? await source(start, length)
        : source.slice(start, start + length);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    buffer.set(bytes, start);
    start += bytes.length;
    xml = decodeXmlHeaderBytes(buffer.subarray(0, start));
    if (endDescription.test(xml) || bytes.length < length) break;
  }
  return parseFb2DescriptionMetadata(xml, info.fileName);
}

async function readZipEntriesMetadataFromReader(
  reader: Reader<unknown>,
  fileName: string,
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
          isFileEntry(e) &&
          e.filename.replace(/^\/+/, '').toLowerCase() === 'meta-inf/container.xml'
      );
      if (!containerEntry) {
        return { format: 'epub', title: stripStem(fileName), authors: [] };
      }
      const containerXml = await containerEntry.getData(new TextWriter());
      const opfMatch = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
      const opfPath = opfMatch?.[1]?.replace(/^\/+/, '').toLowerCase();
      if (!opfPath) {
        return { format: 'epub', title: stripStem(fileName), authors: [] };
      }
      const opfEntry = entries.find(
        (e): e is FileEntry =>
          isFileEntry(e) && e.filename.replace(/^\/+/, '').toLowerCase() === opfPath
      );
      if (!opfEntry) {
        return { format: 'epub', title: stripStem(fileName), authors: [] };
      }
      const opfXml = await opfEntry.getData(new TextWriter());
      return parseEpubOpfMetadata(opfXml, fileName);
    }

    // .fb2.zip / .zip -> find first .fb2 entry and stop reading immediately after </description>
    const fb2Entry = entries.find(
      (e): e is FileEntry => isFileEntry(e) && e.filename.toLowerCase().endsWith('.fb2')
    );
    if (!fb2Entry) {
      return { format: 'fb2.zip', title: stripStem(fileName), authors: [] };
    }
    const buffer = new Uint8Array(Math.min(fb2Entry.uncompressedSize, FB2_HEADER_MAX_BYTES));
    let used = 0;
    const stop = new AbortController();
    try {
      await fb2Entry.getData(
        new WritableStream<Uint8Array>({
          write(chunk) {
            const part = chunk.subarray(0, buffer.length - used);
            buffer.set(part, used);
            used += part.length;
            if (
              used === buffer.length ||
              endDescription.test(decodeXmlHeaderBytes(buffer.subarray(0, used)))
            ) {
              stop.abort();
            }
          },
        }),
        { signal: stop.signal }
      );
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    }
    const xml = decodeXmlHeaderBytes(buffer.subarray(0, used));
    const meta = parseFb2DescriptionMetadata(xml, fileName);
    return { ...meta, format: 'fb2.zip' };
  } finally {
    await zipReader.close().catch(() => {});
  }
}
