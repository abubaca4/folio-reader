import { MAX_METAFILE_RECORDS } from './metafileLimits';

const PLACEABLE_WMF = 0x9ac6cdd7;
const WMF_WINDOW_ORIGIN = 0x020b;
const WMF_WINDOW_EXTENT = 0x020c;
const WMF_SET_MAP_MODE = 0x0103;
const WMF_SET_BK_MODE = 0x0102;
const WMF_SET_BK_COLOR = 0x0201;
const WMF_SET_TEXT_COLOR = 0x0209;
const MM_TEXT = 1;
const MAX_WMF_SETUP_RECORDS = 32;

function isWmfSetup(bytes: DataView, offset: number, words: number, type: number) {
  if (type === WMF_SET_MAP_MODE)
    return words === 4 && bytes.getUint16(offset + 6, true) === MM_TEXT;
  if (type === WMF_SET_BK_MODE) return words === 4;
  return words === 5 && (type === WMF_SET_BK_COLOR || type === WMF_SET_TEXT_COLOR);
}

function findWmfWindowRecord(bytes: DataView, offset: number, expectedType: number) {
  for (let count = 0; count <= MAX_WMF_SETUP_RECORDS && offset + 6 <= bytes.byteLength; count++) {
    const words = bytes.getUint32(offset, true);
    const type = bytes.getUint16(offset + 4, true);
    if (words < 3 || offset + words * 2 > bytes.byteLength) return;
    if (type === expectedType && words === 5) return offset;
    if (!isWmfSetup(bytes, offset, words, type)) return;
    offset += words * 2;
  }
}

export function alignPlaceableViewBox(bytes: DataView, svg: string) {
  // The placeable bounds are in logical coordinates. When the initial WMF
  // window describes exactly those bounds, playback has already offset the
  // drawing by the window origin and the viewBox needs the same offset.
  if (
    bytes.byteLength < 22 + 18 ||
    bytes.getUint32(0, true) !== PLACEABLE_WMF ||
    bytes.getUint16(24, true) !== 9
  )
    return svg;
  const origin = findWmfWindowRecord(bytes, 22 + 18, WMF_WINDOW_ORIGIN);
  if (origin === undefined) return svg;
  const extent = findWmfWindowRecord(bytes, origin + 10, WMF_WINDOW_EXTENT);
  if (extent === undefined) return svg;
  const left = bytes.getInt16(6, true);
  const top = bytes.getInt16(8, true);
  const right = bytes.getInt16(10, true);
  const bottom = bytes.getInt16(12, true);
  const x = bytes.getInt16(origin + 8, true);
  const y = bytes.getInt16(origin + 6, true);
  const endX = x + bytes.getInt16(extent + 8, true);
  const endY = y + bytes.getInt16(extent + 6, true);
  if (
    Math.min(x, endX) !== left ||
    Math.max(x, endX) !== right ||
    Math.min(y, endY) !== top ||
    Math.max(y, endY) !== bottom
  )
    return svg;
  const size = `${right - left} ${bottom - top}`;
  return svg.replace(
    ` viewBox="${left} ${top} ${size}"`,
    ` viewBox="${left - x} ${top - y} ${size}"`
  );
}

const EMF_SIGNATURE = 0x464d4520;
const EMF_WINDOW_EXTENT = 9;
const EMF_SET_MAP_MODE = 17;
const EMF_OTHER_EXTENTS = new Set([11, 31, 32]);

function isEmfNonTextMapping(bytes: DataView, offset: number, size: number, type: number) {
  if (type === EMF_SET_MAP_MODE)
    return size !== 12 || bytes.getUint32(offset + 8, true) !== MM_TEXT;
  return EMF_OTHER_EXTENTS.has(type);
}

export function normalizeEmfTextExtents(bytes: DataView) {
  if (
    bytes.byteLength < 88 ||
    bytes.getUint32(0, true) !== 1 ||
    bytes.getUint32(40, true) !== EMF_SIGNATURE
  )
    return;
  const windowExtents = [];
  let offset = bytes.getUint32(4, true);
  if (offset < 88) return;
  for (let count = 0; offset < bytes.byteLength; count++) {
    if (count >= MAX_METAFILE_RECORDS || offset + 8 > bytes.byteLength) return;
    const type = bytes.getUint32(offset, true);
    const size = bytes.getUint32(offset + 4, true);
    if (size < 8 || size % 4 || offset + size > bytes.byteLength) return;
    if (isEmfNonTextMapping(bytes, offset, size, type)) return;
    if (type === EMF_WINDOW_EXTENT && size === 16) windowExtents.push(offset);
    offset += size;
  }
  // With MM_TEXT mapping, GDI ignores changes to the extents.
  // Keep the 1:1 mapping and let metafile-rs apply any origin changes.
  for (const extent of windowExtents) {
    bytes.setInt32(extent + 8, 1, true);
    bytes.setInt32(extent + 12, 1, true);
  }
}
