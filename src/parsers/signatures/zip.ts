import { Reader, type FileEntry } from '@zip.js/zip.js';
import { SaxesParser } from 'saxes';
import { decodeArchivePath, normalizeArchiveSlashes, stripArchiveRoot } from '../archive/paths';
import { streamZipEntry, withZipReader } from '../archive/zipReader';
import { createXmlDecoder } from '../xml/encoding';
import { readRange } from './bytes';

const MAX_ZIP_READ_BYTES = 1024 * 1024;
const MAX_ZIP_ENTRIES = 4096;
const MAX_XML_MARKER_BYTES = 64 * 1024;
const FB3_FORMAT = 'FictionBook 3 (FB3)';
const XPS_TYPE = 'application/vnd.ms-package.xps-fixeddocumentsequence+xml';
const OXPS_TYPE = 'application/vnd.openxps-fixeddocumentsequence+xml';

class ZipProbeReader extends Reader<Blob> {
  private remaining = MAX_ZIP_READ_BYTES;

  constructor(private readonly blob: Blob) {
    super(blob);
    this.size = blob.size;
  }

  override readUint8Array(index: number, length: number) {
    if (length > this.remaining) throw new Error('ZIP signature read limit exceeded');
    this.remaining -= length;
    return readRange(this.blob, index, length);
  }
}

const mimeFormats = new Map([
  ['application/vnd.oasis.opendocument.text', 'OpenDocument Text (ODT)'],
  ['application/vnd.oasis.opendocument.text-template', 'OpenDocument Text Template (OTT)'],
  ['application/vnd.oasis.opendocument.spreadsheet', 'OpenDocument Spreadsheet (ODS)'],
  [
    'application/vnd.oasis.opendocument.spreadsheet-template',
    'OpenDocument Spreadsheet Template (OTS)',
  ],
  ['application/vnd.oasis.opendocument.presentation', 'OpenDocument Presentation (ODP)'],
  [
    'application/vnd.oasis.opendocument.presentation-template',
    'OpenDocument Presentation Template (OTP)',
  ],
  ['application/vnd.oasis.opendocument.graphics', 'OpenDocument Drawing (ODG)'],
  ['application/vnd.oasis.opendocument.formula', 'OpenDocument Formula (ODF)'],
  ['application/vnd.sun.xml.writer', 'OpenOffice Writer (SXW)'],
  ['application/vnd.sun.xml.writer.template', 'OpenOffice Writer Template (STW)'],
  ['application/vnd.sun.xml.calc', 'OpenOffice Calc (SXC)'],
  ['application/vnd.sun.xml.impress', 'OpenOffice Impress (SXI)'],
]);

const partFormats = new Map([
  ['application/vnd.ms-word.document.macroEnabled.main+xml', 'Microsoft Word (DOCM)'],
  [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml',
    'Microsoft Word Template (DOTX)',
  ],
  [
    'application/vnd.ms-word.template.macroEnabledTemplate.main+xml',
    'Microsoft Word Template (DOTM)',
  ],
  [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
    'Microsoft Excel (XLSX)',
  ],
  ['application/vnd.ms-excel.sheet.macroEnabled.main+xml', 'Microsoft Excel (XLSM)'],
  ['application/vnd.ms-excel.sheet.binary.macroEnabled.main', 'Microsoft Excel (XLSB)'],
  [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
    'Microsoft PowerPoint (PPTX)',
  ],
  [
    'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml',
    'Microsoft PowerPoint (PPTM)',
  ],
  [XPS_TYPE, 'XML Paper Specification (XPS)'],
  [OXPS_TYPE, 'Open XML Paper Specification (OXPS)'],
]);

function packagePath(name: string) {
  return stripArchiveRoot(normalizeArchiveSlashes(decodeArchivePath(name))).toLowerCase();
}

async function readMarker(entry: FileEntry, maxBytes: number) {
  if (entry.encrypted || entry.uncompressedSize > maxBytes) return '';
  const marker = new Uint8Array(maxBytes);
  let length = 0;
  await streamZipEntry(entry, {
    maxBytes,
    tooLarge: 'ZIP signature marker exceeds size limit',
    write(bytes) {
      marker.set(bytes, length);
      length += bytes.length;
    },
  });
  const bytes = marker.subarray(0, length);
  return createXmlDecoder(bytes).decode(bytes);
}

async function readContentTypes(entry: FileEntry, files: Map<string, FileEntry>) {
  const manifest = await readMarker(entry, MAX_XML_MARKER_BYTES);
  if (!manifest) return undefined;
  const types = new Set<string>();
  const xml = new SaxesParser({ xmlns: true, position: false });
  xml.on('opentag', ({ uri, local, attributes }) => {
    if (uri !== 'http://schemas.openxmlformats.org/package/2006/content-types') return;
    const type = attributes.ContentType?.value;
    if (!type) return;
    if (local === 'Override' && files.has(packagePath(attributes.PartName?.value ?? ''))) {
      types.add(type);
    } else if (
      local === 'Default' &&
      [XPS_TYPE, OXPS_TYPE].includes(type) &&
      attributes.Extension?.value.toLowerCase() === 'fdseq' &&
      Array.from(files.keys()).some((path) => path.endsWith('.fdseq'))
    ) {
      types.add(type);
    }
  });
  xml.write(manifest).close();
  if (types.has('application/fb3-description+xml') && types.has('application/fb3-body+xml'))
    return FB3_FORMAT;
  const matches = new Set(Array.from(types, (type) => partFormats.get(type)).filter(Boolean));
  return matches.size === 1 ? matches.values().next().value : undefined;
}

async function hasFb3Layout(files: Map<string, FileEntry>) {
  const description = files.get('fb3/description.xml');
  if (!description || !files.has('fb3/body.xml')) return false;
  const text = await readMarker(description, MAX_XML_MARKER_BYTES);
  if (!text) return false;
  let matches: boolean | undefined;
  const xml = new SaxesParser({ xmlns: true, position: false });
  xml.on('opentag', ({ local, uri }) => {
    matches ??=
      local === 'fb3-description' && uri === 'http://www.fictionbook.org/FictionBook3/description';
  });
  xml.write(text).close();
  return matches === true;
}

function detectComic(files: Map<string, FileEntry>, suffix: string | undefined) {
  if (suffix !== '.cbz' && !files.has('comicinfo.xml')) return undefined;
  let pages = 0;
  for (const path of files.keys()) {
    if (path === 'comicinfo.xml' || path.startsWith('__macosx/') || path.endsWith('.ds_store'))
      continue;
    if (!/\.(?:png|jpe?g|gif|webp|avif|bmp|tiff?)$/.test(path)) return undefined;
    pages++;
  }
  return pages > 0 ? 'Comic Book ZIP (CBZ)' : undefined;
}

export async function detectZip(blob: Blob, suffix: string | undefined, allowFb3: boolean) {
  return withZipReader(new ZipProbeReader(blob), async (reader) => {
    const files = new Map<string, FileEntry>();
    let entries = 0;
    for await (const entry of reader.getEntriesGenerator()) {
      if (++entries > MAX_ZIP_ENTRIES) return undefined;
      if (!entry.directory) files.set(packagePath(entry.filename), entry);
    }
    if (files.has('meta-inf/container.xml')) return undefined;
    const mimetype = files.get('mimetype');
    if (mimetype && files.has('content.xml')) {
      const format = mimeFormats.get((await readMarker(mimetype, 128)).trim());
      if (format) return format;
    }
    const types = files.get('[content_types].xml');
    if (types) {
      const format = await readContentTypes(types, files);
      if (format) return format === FB3_FORMAT && allowFb3 ? undefined : format;
    }
    if (await hasFb3Layout(files)) return allowFb3 ? undefined : FB3_FORMAT;
    return detectComic(files, suffix);
  });
}
