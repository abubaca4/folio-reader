import type { TocItem } from '@/types/book';
import { decodeBzz } from './djvuBzz';
import type { DjvuOutlineResult } from './djvuProtocol';

const utf8 = new TextDecoder();
const MAX_CHUNK = 4 * 1024 * 1024;

interface Bookmark {
  children: number;
  title: string;
  url: string;
}

async function bytes(blob: Blob, start: number, length: number) {
  const buffer = await blob.slice(start, start + length).arrayBuffer();
  if (buffer.byteLength !== length) throw new Error('Incomplete DjVu blob read');
  return new Uint8Array(buffer);
}

// DjVu v3 sections 8.3.2 and 8.3.3. Only named destinations need the
// compressed directory. Its component ordinals include non-page resources.
async function pageNames(blob: Blob, directorySize: number) {
  if (directorySize < 3 || directorySize > MAX_CHUNK) return;
  const header = await bytes(blob, 24, 3);
  if (header[0] !== 0x81) return;
  const count = new DataView(header.buffer).getUint16(1);
  const skip = 3 + count * 4;
  if (skip >= directorySize) return;
  const compressed = await bytes(blob, 24 + skip, directorySize - skip);
  try {
    return directoryNames(decodeBzz(compressed), count);
  } catch {
    return;
  }
}

function directoryNames(data: Uint8Array, count: number) {
  const names = new Map<string, number>();
  let pos = count * 4; // 24-bit sizes, then one flag byte per component.
  function string() {
    const end = data.indexOf(0, pos);
    if (end < 0) throw new Error('Incomplete DjVu directory');
    const value = utf8.decode(data.subarray(pos, end));
    pos = end + 1;
    return value;
  }
  let index = 0;
  try {
    for (let i = 0; i < count; i++) {
      const flags = data[count * 3 + i]!;
      const id = string();
      const name = flags & 128 ? string() : id;
      if (flags & 64) string();
      if ((flags & 63) === 1) {
        names.set(id, index);
        names.set(name, index++);
      }
    }
  } catch {
    return { names, complete: false };
  }
  return { names, complete: true };
}

function records(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = view.getUint16(0);
  let pos = 2;
  function string() {
    const length = view.getUint16(pos) * 256 + view.getUint8(pos + 2);
    pos += 3;
    if (pos + length > data.length) throw new Error('Truncated DjVu bookmark');
    const value = utf8.decode(data.subarray(pos, pos + length)).trim();
    pos += length;
    return value;
  }
  const items: Bookmark[] = [];
  for (let i = 0; i < count; i++) {
    try {
      items.push({ children: view.getUint8(pos++), title: string(), url: string() });
    } catch {
      break;
    }
  }
  return { items, truncatedRecords: items.length < count };
}

export async function readDjvuOutline(blob: Blob, numPages: number): Promise<DjvuOutlineResult> {
  const header = await bytes(blob, 0, Math.min(24, blob.size));
  const malformed: DjvuOutlineResult = { status: 'malformed', toc: [] };
  if (header.length < 16 || utf8.decode(header.subarray(0, 8)) !== 'AT&TFORM') return malformed;
  const view = new DataView(header.buffer);
  const end = view.getUint32(8) + 12;
  if (end < 16) return malformed;
  const truncatedForm = end > blob.size;
  if (utf8.decode(header.subarray(12, 16)) === 'DJVU') {
    return truncatedForm ? malformed : { status: 'absent', toc: [] };
  }
  if (header.length < 24 || utf8.decode(header.subarray(12, 20)) !== 'DJVMDIRM') return malformed;
  const result = await readBundledOutline(
    blob,
    numPages,
    Math.min(end, blob.size),
    view.getUint32(20)
  );
  return truncatedForm ? { status: 'malformed', toc: result.toc } : result;
}

async function readBundledOutline(
  blob: Blob,
  numPages: number,
  end: number,
  directorySize: number
): Promise<DjvuOutlineResult> {
  const absent: DjvuOutlineResult = { status: 'absent', toc: [] };
  const malformed: DjvuOutlineResult = { status: 'malformed', toc: [] };
  const nav = 24 + directorySize + (directorySize & 1);
  if (nav === end) return absent;
  if (nav + 8 > end) return malformed;
  const chunk = await bytes(blob, nav, 8);
  if (utf8.decode(chunk.subarray(0, 4)) !== 'NAVM') return absent;
  const size = new DataView(chunk.buffer).getUint32(4);
  if (size > MAX_CHUNK || nav + 8 + size > end) return malformed;

  const compressed = await bytes(blob, nav + 8, size);
  let parsed: ReturnType<typeof records>;
  try {
    parsed = records(decodeBzz(compressed));
  } catch {
    return malformed;
  }
  const { items, truncatedRecords } = parsed;
  const needsNames = items.some((item) => /^#./.test(item.url) && !/^#\d+$/.test(item.url));
  const pages = needsNames ? await pageNames(blob, directorySize) : undefined;
  const { toc, invalidTree } = buildToc(items, numPages, pages?.names);
  const complete = !truncatedRecords && !invalidTree && (!needsNames || pages?.complete);
  return { status: complete ? 'present' : 'malformed', toc };
}

function buildToc(items: Bookmark[], numPages: number, names?: Map<string, number>) {
  let cursor = 0;
  let invalidTree = false;
  function visit(out: TocItem[], depth: number) {
    if (depth > 64 || cursor >= items.length) {
      invalidTree = true;
      return;
    }
    const id = cursor++;
    const item = items[id]!;
    const children: TocItem[] = [];
    for (let i = 0; i < item.children && !invalidTree; i++) visit(children, depth + 1);
    const target = item.url.startsWith('#') ? item.url.slice(1) : '';
    const page = /^\d+$/.test(target) ? Number(target) - 1 : names?.get(target);
    const chapterIndex =
      page !== undefined && page >= 0 && page < numPages ? page : children[0]?.chapterIndex;
    if (!item.title || chapterIndex === undefined) {
      for (const child of children) out.push(child);
    } else {
      out.push({ id: 'djvu-toc-' + id, title: item.title, chapterIndex, children });
    }
  }
  const toc: TocItem[] = [];
  while (cursor < items.length && !invalidTree) visit(toc, 0);
  return { toc, invalidTree };
}
