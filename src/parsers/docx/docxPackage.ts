import type { FileEntry } from '@zip.js/zip.js';
import { resolvePosixPath } from '../packages/paths';
import { withZipReader } from '../packages/zipReader';
import { createDocxXmlParser, readDocxXml } from './docxXml';

const PACKAGE_RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CORE_NS = 'http://purl.org/dc/elements/1.1/';
const TERMS_NS = 'http://purl.org/dc/terms/';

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
  entry: FileEntry | undefined,
  signal?: AbortSignal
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
  await readDocxXml(entry, parser, { signal });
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
  read: (packageParts: DocxPackage) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  return withZipReader(blob, async (reader) => {
    const entries = new Map<string, FileEntry>();
    for await (const entry of reader.getEntriesGenerator()) {
      signal?.throwIfAborted();
      if (!entry.directory) entries.set(entry.filename, entry);
    }
    const relationships = await readDocxRelationships(entries.get('_rels/.rels'), signal);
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
  entry: FileEntry | undefined,
  signal?: AbortSignal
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
  await readDocxXml(entry, parser, { signal });
  return metadata;
}
