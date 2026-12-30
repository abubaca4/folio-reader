import type { FileEntry } from '@zip.js/zip.js';
import type { SaxesAttributeNS } from 'saxes';
import { streamZipEntry } from '../archive/zipReader';
import { createXmlDecoder } from '../xml/encoding';
import { createFb3XmlParser } from './xml';

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_SVG_BYTES = 2 * 1024 * 1024;
const SVG_MIME = 'image/svg+xml';
const SVG_NS = 'http://www.w3.org/2000/svg';
const mimeByEntry = new WeakMap<FileEntry, string>();
const activeSvgTags = new Set([
  'animate',
  'animatecolor',
  'animatemotion',
  'animatetransform',
  'a',
  'discard',
  'foreignobject',
  'script',
  'set',
  'style',
]);
const mimeByExtension = new Map([
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['gif', 'image/gif'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['png', 'image/png'],
  ['svg', SVG_MIME],
  ['webp', 'image/webp'],
]);
const rasterAndSvg = new Set(mimeByExtension.values());

export function markFb3Image(entry: FileEntry, mime?: string) {
  const type = mime ?? mimeByExtension.get(entry.filename.split('.').pop()!.toLowerCase());
  if (!type || !rasterAndSvg.has(type)) return undefined;
  mimeByEntry.set(entry, type);
  return entry;
}

function passiveSvg(bytes: Uint8Array) {
  const xml = createFb3XmlParser();
  let elements = 0;
  let depth = 0;
  xml.on('processinginstruction', rejectSvg);
  xml.on('opentag', ({ uri, local, attributes }) => {
    if (++depth === 1 && (uri !== SVG_NS || local !== 'svg')) rejectSvg();
    if (++elements > 12_000 || depth > 64 || activeSvgTags.has(local.toLowerCase())) rejectSvg();
    for (const attribute of Object.values(attributes)) validateSvgAttribute(attribute);
  });
  xml.on('closetag', () => depth--);
  xml.write(createXmlDecoder(bytes).decode(bytes)).close();
  return elements > 0;
}

function validateSvgAttribute({ local, uri, value }: SaxesAttributeNS) {
  if (uri === 'http://www.w3.org/2000/xmlns/') return;
  const name = local.toLowerCase();
  const clean = value.trim();
  if (name.startsWith('on') || name === 'base') rejectSvg();
  if (name === 'href' || name === 'src') {
    if (!/^#[\w.-]+$/.test(clean)) rejectSvg();
    return;
  }
  const remaining = clean.replace(/url\(\s*(['"]?)#[\w.-]+\1\s*\)/gi, '');
  if (/url\s*\(/i.test(remaining)) rejectSvg();
  if (name === 'style' && /[\\@]|\/\*|image-set\s*\(/i.test(clean)) rejectSvg();
}

function rejectSvg(): never {
  throw new Error('Unsupported FB3 SVG image');
}

function matchesRaster(bytes: Uint8Array, mime: string) {
  const header = String.fromCharCode(...bytes);
  switch (mime) {
    case 'image/png':
      return header.startsWith('\x89PNG\r\n\x1a\n');
    case 'image/jpeg':
      return header.startsWith('\xff\xd8\xff');
    case 'image/gif':
      return /^GIF8[79]a/.test(header);
    case 'image/webp':
      return header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP';
    case 'image/bmp':
      return header.startsWith('BM');
    case 'image/avif':
      return header.slice(4, 12) === 'ftypavif' || header.slice(4, 12) === 'ftypavis';
    default:
      return false;
  }
}

export async function readFb3Image(entry: FileEntry, signal?: AbortSignal): Promise<Blob | null> {
  signal?.throwIfAborted();
  const type = mimeByEntry.get(entry);
  if (!type || entry.encrypted) return null;
  const chunks: Blob[] = [];
  try {
    await streamZipEntry(entry, {
      maxBytes: type === SVG_MIME ? MAX_SVG_BYTES : MAX_IMAGE_BYTES,
      tooLarge: 'FB3 image exceeds the size limit',
      signal,
      write(bytes) {
        chunks.push(new Blob([bytes.slice()]));
      },
    });
    const blob = new Blob(chunks, { type });
    const safe =
      type === SVG_MIME
        ? passiveSvg(new Uint8Array(await blob.arrayBuffer()))
        : matchesRaster(new Uint8Array(await blob.slice(0, 12).arrayBuffer()), type);
    signal?.throwIfAborted();
    return safe ? blob : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}
