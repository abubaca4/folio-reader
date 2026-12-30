import type { FileEntry } from '@zip.js/zip.js';
import { decodeArchivePath } from '../archive/paths';
import { createFb3XmlParser, readFb3Xml } from './xml';

const TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
export const FB3_REL = 'http://www.fictionbook.org/FictionBook3/relationships/';
export const THUMBNAIL_REL = `${RELS_NS}/metadata/thumbnail`;
export const MAX_FB3_METADATA_BYTES = 2 * 1024 * 1024;

export function resolvePartPath(target: string, source = ''): string | undefined {
  const path = target.trim();
  if (/[?#]/.test(path)) return;
  const decoded = decodeArchivePath(path);
  // Reject control characters after resolving percent escapes in untrusted paths.
  // oxlint-disable-next-line eslint/no-control-regex
  if (!decoded || /^(?:\/\/|[\w+.-]+:)|[\\\u0000-\u001f]/.test(decoded)) return;
  const parts = decoded.startsWith('/') ? [] : source.split('/').slice(0, -1);
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/') || undefined;
}

export function createPartLookup(entries: FileEntry[]) {
  const paths = new Map<string, FileEntry>();
  const folded = new Map<string, FileEntry>();
  for (const entry of entries) {
    const path = resolvePartPath(entry.filename);
    if (!path) continue;
    paths.set(path, entry);
    const lower = path.toLowerCase();
    if (!folded.has(lower)) folded.set(lower, entry);
  }
  return (path?: string) =>
    (path && (paths.get(path) ?? folded.get(path.toLowerCase()))) || undefined;
}

export function relationshipPath(entry: FileEntry) {
  const path = resolvePartPath(entry.filename)!;
  const slash = path.lastIndexOf('/') + 1;
  return `${path.slice(0, slash)}_rels/${path.slice(slash)}.rels`;
}

export async function readFb3Types(entry?: FileEntry, signal?: AbortSignal) {
  const overrides = new Map<string, string>();
  const defaults = new Map<string, string>();
  if (!entry) return { overrides, defaults };
  const xml = createFb3XmlParser();
  xml.on('opentag', ({ uri, local, attributes }) => {
    if (uri !== TYPES_NS) return;
    const type = attributes.ContentType?.value.trim().toLowerCase();
    if (!type) return;
    if (local === 'Override') {
      const path = resolvePartPath(attributes.PartName?.value ?? '');
      if (path) overrides.set(path.toLowerCase(), type);
    } else if (local === 'Default') {
      const extension = attributes.Extension?.value.toLowerCase();
      if (extension) defaults.set(extension, type);
    }
  });
  await readFb3Xml(entry, xml, { maxBytes: MAX_FB3_METADATA_BYTES, signal });
  return { overrides, defaults };
}

interface Relationship {
  type: string;
  target: string;
  external: boolean;
}

export async function readFb3Relationships(
  entry: FileEntry | undefined,
  source: FileEntry | undefined,
  signal?: AbortSignal
) {
  const relationships = new Map<string, Relationship>();
  if (!entry) return relationships;
  const sourcePath = source && resolvePartPath(source.filename);
  const xml = createFb3XmlParser();
  xml.on('opentag', ({ uri, local, attributes }) => {
    if (uri !== RELS_NS || local !== 'Relationship') return;
    const id = attributes.Id?.value;
    const type = attributes.Type?.value;
    const external = attributes.TargetMode?.value.trim().toLowerCase() === 'external';
    const value = attributes.Target?.value ?? '';
    const target = external ? value : resolvePartPath(value, sourcePath);
    if (id && type && target && !(external && relationships.has(id))) {
      relationships.set(id, { type, target, external });
    }
  });
  await readFb3Xml(entry, xml, { maxBytes: MAX_FB3_METADATA_BYTES, signal });
  return relationships;
}
