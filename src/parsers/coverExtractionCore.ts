import {
  BlobReader,
  BlobWriter,
  configure,
  type FileEntry,
  TextWriter,
  ZipReader,
} from '@zip.js/zip.js';
import { SaxesParser } from 'saxes';
import { decodeXmlHeaderBytes } from './catalogHeaderCore';
import { extractZipEntryBlob, inspectZipArchive } from './zipArchive';
import type { ZipCodepage } from '@/types/book';

let zipConfigured = false;
function ensureZipConfigured(): void {
  if (!zipConfigured) {
    configure({ useWebWorkers: false });
    zipConfigured = true;
  }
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

function base64ToBlob(base64: string, contentType: string): Blob | null {
  const cleaned = base64.replace(/\s+/g, '');
  if (!cleaned) return null;
  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: contentType || 'image/jpeg' });
  } catch {
    return null;
  }
}

function resolveRelativePath(baseDir: string, relHref: string): string {
  const combined = baseDir ? `${baseDir}/${relHref}` : relHref;
  const parts: string[] = [];
  for (const seg of combined.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function guessImageMime(pathOrType?: string): string {
  const lower = (pathOrType ?? '').toLowerCase();
  if (lower.endsWith('.png') || lower.includes('png')) return 'image/png';
  if (lower.endsWith('.webp') || lower.includes('webp')) return 'image/webp';
  if (lower.endsWith('.gif') || lower.includes('gif')) return 'image/gif';
  if (lower.endsWith('.svg') || lower.includes('svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

async function extractCoverBlobFromFb2(blob: Blob): Promise<Blob | null> {
  const headProbe = new Uint8Array(await blob.slice(0, 2048).arrayBuffer());
  const xmlEncodingText = decodeXmlHeaderBytes(headProbe);
  const encMatch = /encoding\s*=\s*["']([^"']+)["']/i.exec(xmlEncodingText);
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(encMatch?.[1]?.trim() || 'utf-8');
  } catch {
    decoder = new TextDecoder('utf-8');
  }

  let coverId = '';
  let inCoverpage = false;
  let capturingBinaryId: string | null = null;
  let capturingMime = 'image/jpeg';
  const binaryChunks: string[] = [];
  let matchedBlob: Blob | null = null;
  // When <coverpage> appears after or before <binary>, also remember first matching cover if encountered after coverId
  const fallbackBinaries = new Map<string, { mime: string; data: string }>();

  const parser = new SaxesParser({ xmlns: false, position: false });
  parser.on('error', () => {
    // Ignore minor XML syntax issues while extracting cover binary
  });
  parser.on('opentag', (tag) => {
    if (matchedBlob) return;
    const name = normalizeTagLocalName(tag.name);
    const attrs = tag.attributes as Record<string, string>;
    if (name === 'coverpage') {
      inCoverpage = true;
      return;
    }
    if (inCoverpage && name === 'image') {
      const href = getAttrIgnoreCase(attrs, 'l:href', 'xlink:href', 'href') ?? '';
      const cleaned = href.replace(/^#/, '').trim();
      if (cleaned && !coverId) {
        coverId = cleaned;
        const already = fallbackBinaries.get(coverId);
        if (already) {
          matchedBlob = base64ToBlob(already.data, already.mime);
        }
      }
      return;
    }
    if (name === 'binary') {
      const id = getAttrIgnoreCase(attrs, 'id')?.trim();
      if (!id) return;
      if (!coverId || id === coverId) {
        capturingBinaryId = id;
        capturingMime = getAttrIgnoreCase(attrs, 'content-type')?.trim() || 'image/jpeg';
        binaryChunks.length = 0;
      }
    }
  });
  parser.on('text', (txt) => {
    if (capturingBinaryId) {
      binaryChunks.push(txt);
    }
  });
  parser.on('closetag', (tag) => {
    const name = normalizeTagLocalName(tag.name);
    if (name === 'coverpage') {
      inCoverpage = false;
    } else if (name === 'binary' && capturingBinaryId) {
      const joined = binaryChunks.join('');
      binaryChunks.length = 0;
      if (coverId && capturingBinaryId === coverId) {
        matchedBlob = base64ToBlob(joined, capturingMime);
      } else if (!coverId && fallbackBinaries.size < 2) {
        fallbackBinaries.set(capturingBinaryId, { mime: capturingMime, data: joined });
      }
      capturingBinaryId = null;
    }
  });

  const stream = blob.stream();
  const reader = stream.getReader();
  try {
    while (!matchedBlob) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        parser.write(decoder.decode(value, { stream: true }));
      }
    }
    if (!matchedBlob) {
      const tail = decoder.decode();
      if (tail) parser.write(tail);
      parser.close();
    }
  } finally {
    reader.releaseLock();
  }

  if (!matchedBlob && coverId) {
    const delayed = fallbackBinaries.get(coverId);
    if (delayed) {
      matchedBlob = base64ToBlob(delayed.data, delayed.mime);
    }
  }
  return matchedBlob;
}

async function extractCoverBlobFromEpub(blob: Blob): Promise<Blob | null> {
  ensureZipConfigured();
  const reader = new ZipReader(new BlobReader(blob));
  try {
    const entries = await reader.getEntries();
    const byLower = new Map<string, FileEntry>();
    for (const entry of entries) {
      if (!entry.directory) {
        byLower.set(entry.filename.toLowerCase(), entry);
      }
    }
    const findEntry = (p: string): FileEntry | undefined => {
      const clean = p.replace(/^\/+/, '');
      let decoded = clean;
      try {
        decoded = decodeURIComponent(clean);
      } catch {
        // Ignore malformed URI sequences
      }
      return (
        entries.find(
          (e): e is FileEntry => !e.directory && (e.filename === clean || e.filename === decoded)
        ) ??
        byLower.get(clean.toLowerCase()) ??
        byLower.get(decoded.toLowerCase())
      );
    };

    const containerEntry = findEntry('META-INF/container.xml');
    if (!containerEntry) return null;
    const containerXml = await containerEntry.getData(new TextWriter());

    let opfPath = '';
    const cParser = new SaxesParser({ xmlns: false, position: false });
    cParser.on('opentag', (tag) => {
      if (normalizeTagLocalName(tag.name) === 'rootfile') {
        const fp = getAttrIgnoreCase(tag.attributes as Record<string, string>, 'full-path');
        if (fp && !opfPath) opfPath = fp;
      }
    });
    cParser.write(containerXml).close();
    if (!opfPath) return null;

    const opfEntry = findEntry(opfPath);
    if (!opfEntry) return null;
    const opfXml = await opfEntry.getData(new TextWriter());
    const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';

    let coverIdFromMeta = '';
    let coverHref = '';
    let coverMediaType = '';
    const manifestById = new Map<string, { href: string; mediaType: string }>();

    const opfParser = new SaxesParser({ xmlns: false, position: false });
    opfParser.on('opentag', (tag) => {
      const local = normalizeTagLocalName(tag.name);
      const attrs = tag.attributes as Record<string, string>;
      if (local === 'meta') {
        const name = getAttrIgnoreCase(attrs, 'name');
        const content = getAttrIgnoreCase(attrs, 'content');
        if (name === 'cover' && content) {
          coverIdFromMeta = content;
        }
      } else if (local === 'item') {
        const id = getAttrIgnoreCase(attrs, 'id') ?? '';
        const href = getAttrIgnoreCase(attrs, 'href') ?? '';
        const mediaType = getAttrIgnoreCase(attrs, 'media-type') ?? '';
        const props = getAttrIgnoreCase(attrs, 'properties') ?? '';
        if (href) {
          const fullHref = resolveRelativePath(opfDir, href);
          if (id) manifestById.set(id, { href: fullHref, mediaType });
          if (!coverHref && props.split(/\s+/).includes('cover-image')) {
            coverHref = fullHref;
            coverMediaType = mediaType;
          }
        }
      }
    });
    opfParser.write(opfXml).close();

    if (!coverHref && coverIdFromMeta) {
      const item = manifestById.get(coverIdFromMeta);
      if (item) {
        coverHref = item.href;
        coverMediaType = item.mediaType;
      }
    }
    if (!coverHref) return null;

    const coverEntry = findEntry(coverHref);
    if (!coverEntry) return null;
    const mime = coverMediaType || guessImageMime(coverHref);
    return await coverEntry.getData(new BlobWriter(mime));
  } finally {
    await reader.close();
  }
}

/**
 * Extracts only the raw cover image Blob directly from a local/uploaded `File` (`.fb2`,
 * `.fb2.zip`, `.zip`, `.epub`) without keeping full chapter payloads in IndexedDB or OPFS.
 */
export async function extractCoverBlob(
  file: Blob,
  fileName: string,
  zipCodepage: ZipCodepage
): Promise<Blob | null> {
  const lower = fileName.trim().toLowerCase();
  try {
    if (lower.endsWith('.epub')) {
      return await extractCoverBlobFromEpub(file);
    }
    if (lower.endsWith('.zip')) {
      const entries = await inspectZipArchive(file, zipCodepage);
      if (entries.length !== 1) return null;
      const single = entries[0]!;
      const innerBlob = await extractZipEntryBlob(file, single.entryIndex);
      if (single.format === 'epub') {
        return await extractCoverBlobFromEpub(innerBlob);
      }
      if (single.format === 'fb2') {
        return await extractCoverBlobFromFb2(innerBlob);
      }
      return null;
    }
    if (lower.endsWith('.fb2')) {
      return await extractCoverBlobFromFb2(file);
    }
    return null;
  } catch {
    return null;
  }
}
