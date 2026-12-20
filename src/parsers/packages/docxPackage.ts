import type { FileEntry } from '@zip.js/zip.js';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { resolvePosixPath } from './paths';
import { withZipReader } from './zipReader';
import { detectXmlEncoding } from '../xml/encoding';

const OFFICE_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/';
const STRICT_NS = 'http://purl.oclc.org/ooxml/officeDocument/';
const PACKAGE_RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CORE_NS = 'http://purl.org/dc/elements/1.1/';
const TERMS_NS = 'http://purl.org/dc/terms/';
const XML_CHUNK_BYTES = 32 * 1024;
const MAX_AUXILIARY_XML_BYTES = 8 * 1024 * 1024;
export const MAX_DOCUMENT_XML_BYTES = 256 * 1024 * 1024;

export function isWordName(uri: string): boolean {
  return (
    uri === 'http://schemas.openxmlformats.org/wordprocessingml/2006/main' ||
    uri === 'http://purl.oclc.org/ooxml/wordprocessingml/main'
  );
}

export function isDrawingName(uri: string): boolean {
  return (
    uri === 'http://schemas.openxmlformats.org/drawingml/2006/main' ||
    uri === 'http://purl.oclc.org/ooxml/drawingml/main'
  );
}

export function wordAttribute(tag: SaxesTagNS, name: string): string | undefined {
  return Object.values(tag.attributes).find(
    (attribute) => attribute.local === name && isWordName(attribute.uri)
  )?.value;
}

export function relationshipAttribute(tag: SaxesTagNS, name: string): string | undefined {
  return tag.attributes[`r:${name}`]?.uri === `${OFFICE_NS}relationships`
    ? tag.attributes[`r:${name}`]?.value
    : Object.values(tag.attributes).find(
        (attribute) =>
          attribute.local === name &&
          (attribute.uri === `${OFFICE_NS}relationships` ||
            attribute.uri === `${STRICT_NS}relationships`)
      )?.value;
}

export function createDocxXmlParser(): SaxesParser<{ xmlns: true }> {
  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on('doctype', () => {
    throw new Error('DOCTYPE is unsupported in DOCX');
  });
  return parser;
}

export async function readDocxXml(
  entry: FileEntry,
  parser: SaxesParser<{ xmlns: true }>,
  maxBytes = MAX_AUXILIARY_XML_BYTES,
  onChunk?: (bytesRead: number) => Promise<void>
): Promise<void> {
  if (entry.uncompressedSize > maxBytes)
    throw new Error(`DOCX XML part is too large: ${entry.filename}`);
  let decoder: TextDecoder | undefined;
  let bytesRead = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      async write(bytes) {
        if (bytesRead + bytes.byteLength > maxBytes)
          throw new Error(`DOCX XML part is too large: ${entry.filename}`);
        decoder ??= new TextDecoder(detectXmlEncoding(bytes), { fatal: true });
        for (let start = 0; start < bytes.byteLength; start += XML_CHUNK_BYTES) {
          const chunk = bytes.subarray(start, start + XML_CHUNK_BYTES);
          parser.write(decoder.decode(chunk, { stream: true }));
          bytesRead += chunk.byteLength;
          if (onChunk) await onChunk(bytesRead);
        }
      },
    })
  );
  parser.write(decoder?.decode() ?? '').close();
}

interface DocxRelationship {
  type: string;
  target: string;
  external: boolean;
}

export interface DocxCoreMetadata {
  title?: string;
  creator?: string;
  language?: string;
  description?: string;
  year?: string;
}

export async function readDocxRelationships(
  entry: FileEntry | undefined
): Promise<Map<string, DocxRelationship>> {
  const relationships = new Map<string, DocxRelationship>();
  if (!entry) return relationships;
  const parser = createDocxXmlParser();
  parser.on('opentag', (tag) => {
    if (tag.uri !== PACKAGE_RELS_NS || tag.local !== 'Relationship') return;
    const id = tag.attributes.Id?.value;
    const type = tag.attributes.Type?.value;
    const target = tag.attributes.Target?.value;
    if (id && type && target)
      relationships.set(id, {
        type: type.slice(type.lastIndexOf('/') + 1),
        target,
        external: tag.attributes.TargetMode?.value === 'External',
      });
  });
  await readDocxXml(entry, parser);
  return relationships;
}

export function resolveDocxPart(source: string, target: string): string | undefined {
  if (!target || /^[\w+.-]+:|^\/\/|\\/.test(target)) return undefined;
  return resolvePosixPath(source, target);
}

export function relatedDocxPart(
  relationships: Map<string, DocxRelationship>,
  type: string,
  source: string,
  fallback: string
): string {
  const relationship = [...relationships.values()].find(
    (item) => item.type === type && !item.external
  );
  return (relationship && resolveDocxPart(source, relationship.target)) || fallback;
}

export interface DocxPackage {
  entries: Map<string, FileEntry>;
  documentPath: string;
  documentEntry: FileEntry;
  corePath: string;
  relationshipsPath: string;
}

export function withDocxPackage<T>(
  blob: Blob,
  read: (packageParts: DocxPackage) => Promise<T>
): Promise<T> {
  return withZipReader(blob, async (reader) => {
    const entries = new Map<string, FileEntry>();
    for await (const entry of reader.getEntriesGenerator()) {
      if (!entry.directory) entries.set(entry.filename, entry);
    }
    const relationships = await readDocxRelationships(entries.get('_rels/.rels'));
    const documentPath = relatedDocxPart(relationships, 'officeDocument', '', 'word/document.xml');
    const corePath = relatedDocxPart(relationships, 'core-properties', '', 'docProps/core.xml');
    const documentEntry = entries.get(documentPath);
    if (!documentEntry) throw new Error('DOCX document part is missing');
    const slash = documentPath.lastIndexOf('/') + 1;
    const relationshipsPath = `${documentPath.slice(0, slash)}_rels/${documentPath.slice(slash)}.rels`;
    return read({ entries, documentPath, documentEntry, corePath, relationshipsPath });
  });
}

export async function readDocxCoreMetadata(
  entry: FileEntry | undefined
): Promise<DocxCoreMetadata> {
  const metadata: DocxCoreMetadata = {};
  if (!entry) return metadata;
  const parser = createDocxXmlParser();
  let field: keyof DocxCoreMetadata | undefined;
  let text = '';
  parser.on('opentag', (tag) => {
    if (
      tag.uri === CORE_NS &&
      ['title', 'creator', 'description', 'language'].includes(tag.local)
    ) {
      field = tag.local as keyof DocxCoreMetadata;
    } else if (tag.uri === TERMS_NS && tag.local === 'created') {
      field = 'year';
    }
  });
  parser.on('text', (value) => {
    if (field) text += value;
  });
  parser.on('closetag', (tag) => {
    if (!field || (tag.local !== field && !(field === 'year' && tag.local === 'created'))) return;
    const trimmed = text.trim();
    const value = field === 'year' ? trimmed.match(/^\d{4}(?=-|$)/)?.[0] : trimmed;
    if (value) metadata[field] = value;
    text = '';
    field = undefined;
  });
  await readDocxXml(entry, parser);
  return metadata;
}
