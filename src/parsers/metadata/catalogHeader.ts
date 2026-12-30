import { BlobReader, type FileEntry, Reader } from '@zip.js/zip.js';
import { PAGE_BYTES, type HeaderPageReader } from './catalogHeaderPort';
import { type ExtractedCloudBookMetadata, type HeaderInfo, stripStem } from './catalogMetadata';
import { epubRootfilePath, parseEpubOpfMetadata } from './epubMetadata';
import { createFb2HeaderReader, FB2_HEADER_MAX_BYTES } from './fb2HeaderReader';
import { stripArchiveRoot } from '../archive/paths';
import { withZipReader } from '../archive/zipReader';
import { readMetadataXml } from './metadataZip';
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
    if (info.kind === 'fb3') return readFb3CatalogHeader(reader, info.fileName);
    return readZipEntriesMetadata(reader, info);
  }
  const limit = Math.min(info.size || FB2_HEADER_MAX_BYTES, FB2_HEADER_MAX_BYTES);
  const header = createFb2HeaderReader(limit, info.fileName);
  for (let start = 0; start < limit;) {
    const length = Math.min(PAGE_BYTES, limit - start);
    const blob =
      typeof source === 'function'
        ? await source(start, length)
        : source.slice(start, start + length);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (header.write(bytes) || bytes.length < length) break;
    start += bytes.length;
  }
  return header.result();
}

async function readFb3CatalogHeader(reader: Reader<unknown>, fileName: string) {
  const { readFb3Header, withFb3Entries } = await import('../fb3/package');
  return withFb3Entries(reader, async (entries): Promise<ExtractedCloudBookMetadata> => {
    const { title, authors, language, series, seriesNumber } = await readFb3Header(
      entries,
      fileName
    );
    const seriesIndex = seriesNumber ? Number(seriesNumber) : undefined;
    return {
      format: 'fb3',
      title,
      authors,
      language,
      series,
      seriesIndex: Number.isFinite(seriesIndex) ? seriesIndex : undefined,
    };
  });
}

async function readEpubMetadata(entries: FileEntry[], fileName: string) {
  const normalize = (name: string) => stripArchiveRoot(name).toLowerCase();
  const find = (name: string) => entries.find((e) => normalize(e.filename) === normalize(name));
  const container = find('META-INF/container.xml');
  if (container) {
    const path = epubRootfilePath(await readMetadataXml(container), true);
    const opf = path && find(path);
    if (opf) return parseEpubOpfMetadata(await readMetadataXml(opf), fileName);
  }
  return { format: 'epub', title: stripStem(fileName), authors: [] };
}

async function readZippedFb2Metadata(entries: FileEntry[], fileName: string) {
  const entry = entries.find((e) => e.filename.toLowerCase().endsWith('.fb2'));
  if (!entry) return { format: 'fb2.zip', title: stripStem(fileName), authors: [] };

  const header = createFb2HeaderReader(entry.uncompressedSize, fileName);
  const stop = new AbortController();
  try {
    await entry.getData(
      new WritableStream<Uint8Array>({
        write(chunk) {
          if (header.write(chunk)) stop.abort();
        },
      }),
      { signal: stop.signal }
    );
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  }
  return { ...header.result(), format: 'fb2.zip' };
}

async function readZipEntriesMetadata(
  reader: Reader<unknown>,
  info: HeaderInfo
): Promise<ExtractedCloudBookMetadata> {
  return withZipReader(reader, async (zipReader) => {
    const entries = (await zipReader.getEntries()).filter(
      (entry): entry is FileEntry => !entry.directory
    );
    return info.kind === 'epub'
      ? await readEpubMetadata(entries, info.fileName)
      : await readZippedFb2Metadata(entries, info.fileName);
  });
}
