import type { TocItem } from '@/types/book';
import { decodeBzz } from './djvuBzz';

const utf8 = new TextDecoder();
const MAX_CHUNK = 4 * 1024 * 1024;

async function bytes(blob: Blob, start: number, length: number) {
  return new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
}

// DjVu v3 sections 8.3.2 and 8.3.3. Only named destinations need the
// compressed directory. Its component ordinals include non-page resources.
async function pageNames(blob: Blob, directorySize: number) {
  const names = new Map<string, number>();
  if (directorySize < 3 || directorySize > MAX_CHUNK) return names;
  const header = await bytes(blob, 24, 3);
  if (header[0] !== 0x81) return names;
  const count = new DataView(header.buffer).getUint16(1);
  const skip = 3 + count * 4;
  if (skip >= directorySize) return names;
  const data = decodeBzz(await bytes(blob, 24 + skip, directorySize - skip));
  let pos = count * 4; // 24-bit sizes, then one flag byte per component.
  function string() {
    const end = data.indexOf(0, pos);
    if (end < 0) throw new Error('Incomplete DjVu directory');
    const value = utf8.decode(data.subarray(pos, end));
    pos = end + 1;
    return value;
  }
  let index = 0;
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
  return names;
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
  return Array.from({ length: count }, () => ({
    children: view.getUint8(pos++),
    title: string(),
    url: string(),
  }));
}

export async function readDjvuOutline(blob: Blob, numPages: number): Promise<TocItem[]> {
  const header = await bytes(blob, 0, 24);
  if (
    header.length < 24 ||
    utf8.decode(header.subarray(0, 8)) !== 'AT&TFORM' ||
    utf8.decode(header.subarray(12, 20)) !== 'DJVMDIRM'
  )
    return [];
  const view = new DataView(header.buffer);
  const end = Math.min(blob.size, view.getUint32(8) + 12);
  const directorySize = view.getUint32(20);
  const nav = 24 + directorySize + (directorySize & 1);
  if (nav + 8 > end) return [];
  const chunk = await bytes(blob, nav, 8);
  if (utf8.decode(chunk.subarray(0, 4)) !== 'NAVM') return [];
  const size = new DataView(chunk.buffer).getUint32(4);
  if (size > MAX_CHUNK || nav + 8 + size > end) return [];

  const items = records(decodeBzz(await bytes(blob, nav + 8, size)));
  const names = items.some((item) => /^#./.test(item.url) && !/^#\d+$/.test(item.url))
    ? await pageNames(blob, directorySize).catch(() => undefined)
    : undefined;
  let cursor = 0;
  function visit(out: TocItem[], depth: number) {
    const id = cursor++;
    const item = items[id];
    if (!item || depth > 64) throw new Error('Invalid DjVu bookmark tree');
    const children: TocItem[] = [];
    for (let i = 0; i < item.children; i++) visit(children, depth + 1);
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
  while (cursor < items.length) visit(toc, 0);
  return toc;
}
