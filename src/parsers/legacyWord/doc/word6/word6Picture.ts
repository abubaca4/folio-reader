import { MAX_METAFILE_BYTES } from '../../../metafile/metafileLimits';
import type { WordImage } from '../../wordBlocks';
import { wordView } from '../binary';

const PICF_HEADER_BYTES = 58;
export const WMF_HEADER_BYTES = 18;
export const WMF_RECORD_HEADER_BYTES = 6;
const STRETCH_DIB = 0x0f43;
const STRETCH_DIB_PARAMETERS_END = 28;
const BITMAP_INFO_BYTES = 40;
const BMP_HEADER_BYTES = 14;
export const MAX_WORD6_PICTURE_BYTES = 16 * 1024 * 1024;
const MAX_BITMAP_PIXELS = 8 * 1024 * 1024;
export const MAX_WMF_RECORDS = 64;

const WMF_SETUP_RECORD_WORDS = new Map([
  [0x020b, 5], // SetWindowOrg
  [0x020c, 5], // SetWindowExt
  [0x0209, 5], // SetTextColor
  [0x0201, 5], // SetBkColor
  [0x0107, 4], // SetStretchBltMode
]);

export function word6Picture(doc: Uint8Array, offset: number): WordImage | undefined {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 8 > doc.length) return undefined;
  const view = wordView(doc);
  const size = view.getUint32(offset, true);
  const start = offset + PICF_HEADER_BYTES;
  const end = offset + size;
  if (
    size > MAX_WORD6_PICTURE_BYTES ||
    end > doc.length ||
    start + WMF_HEADER_BYTES + WMF_RECORD_HEADER_BYTES > end ||
    view.getUint16(offset + 4, true) !== PICF_HEADER_BYTES ||
    view.getUint16(offset + 6, true) !== 8
  ) {
    return undefined;
  }
  const stretchDib = findStretchDib(view, start, end);
  const blob =
    stretchDib === undefined
      ? undefined
      : stretchDibBitmap(doc, view, stretchDib, end - WMF_RECORD_HEADER_BYTES);
  const assetId = `doc-picture-${offset}`;
  if (!blob) {
    if (end - start > MAX_METAFILE_BYTES || !hasWmfHeader(view, start, end)) return undefined;
    return {
      kind: 'image',
      assetId,
      blob: new Blob([new Uint8Array(doc.subarray(start, end))], { type: 'image/wmf' }),
    };
  }
  return { kind: 'image', assetId, blob };
}

function hasWmfHeader(view: DataView, start: number, end: number): boolean {
  // The standard WMF header follows the 22-byte placeable header when present.
  if (view.getUint32(start, true) === 0x9ac6cdd7) start += 22;
  if (start + WMF_HEADER_BYTES + WMF_RECORD_HEADER_BYTES > end) return false;
  const type = view.getUint16(start, true);
  const version = view.getUint16(start + 4, true);
  return (
    (type === 1 || type === 2) &&
    view.getUint16(start + 2, true) === WMF_HEADER_BYTES / 2 &&
    (version === 0x0100 || version === 0x0300) &&
    view.getUint32(start + 6, true) * 2 === end - start
  );
}

function findStretchDib(view: DataView, start: number, end: number): number | undefined {
  if (
    view.getUint16(start, true) !== 1 ||
    view.getUint16(start + 2, true) !== WMF_HEADER_BYTES / 2 ||
    view.getUint16(start + 4, true) !== 0x0300 ||
    view.getUint32(start + 6, true) * 2 !== end - start
  ) {
    return undefined;
  }
  // Extract a single raster from a WMF containing only setup, StretchDIB and EOF.
  let pos = start + WMF_HEADER_BYTES;
  for (let count = 0; count < MAX_WMF_RECORDS && pos + WMF_RECORD_HEADER_BYTES <= end; count++) {
    const words = view.getUint32(pos, true);
    const type = view.getUint16(pos + 4, true);
    const next = pos + words * 2;
    if (type === STRETCH_DIB)
      return next === end - WMF_RECORD_HEADER_BYTES && isWmfEnd(view, next) ? pos : undefined;
    if (next > end || words !== WMF_SETUP_RECORD_WORDS.get(type)) return undefined;
    pos = next;
  }
  return undefined;
}

export function isWmfEnd(view: DataView, offset: number): boolean {
  return view.getUint32(offset, true) === 3 && view.getUint16(offset + 4, true) === 0;
}

function stretchDibBitmap(
  doc: Uint8Array,
  view: DataView,
  record: number,
  end: number
): Blob | undefined {
  const start = record + STRETCH_DIB_PARAMETERS_END;
  if (
    start > end ||
    view.getUint32(record + 6, true) !== 0x00cc0020 || // SRCCOPY
    view.getUint16(record + 10, true) !== 0 || // RGB colors
    view.getUint32(record + 16, true) !== 0 || // Full source rectangle at (0, 0)
    view.getInt16(record + 20, true) <= 0 ||
    view.getInt16(record + 22, true) <= 0
  ) {
    return undefined;
  }
  return indexedBitmap(
    doc,
    view,
    start,
    end,
    view.getInt16(record + 14, true),
    view.getInt16(record + 12, true)
  );
}

export function indexedBitmap(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  sourceWidth: number,
  sourceHeight: number
): Blob | undefined {
  if (!hasSupportedDibHeader(view, start, end)) return undefined;
  const width = view.getInt32(start + 4, true);
  const height = view.getInt32(start + 8, true);
  if (
    width <= 0 ||
    height <= 0 ||
    width !== sourceWidth ||
    height !== sourceHeight ||
    width * height > MAX_BITMAP_PIXELS
  ) {
    return undefined;
  }
  const stride = Math.ceil(width / 4) * 4;
  const pixelBytes = stride * height;
  const declaredBytes = view.getUint32(start + 20, true);
  if (declaredBytes && declaredBytes !== pixelBytes) return undefined;
  const paletteSize = view.getUint32(start + 32, true) || 256;
  const pixelOffset = start + BITMAP_INFO_BYTES + paletteSize * 4;
  if (paletteSize > 256 || pixelOffset + pixelBytes !== end) return undefined;
  if (
    paletteSize < 256 &&
    !validPaletteIndices(view, { width, stride, pixelOffset, end, paletteSize })
  )
    return undefined;
  const header = new Uint8Array(BMP_HEADER_BYTES);
  const bmp = wordView(header);
  bmp.setUint16(0, 0x4d42, true); // BM
  bmp.setUint32(2, BMP_HEADER_BYTES + end - start, true);
  bmp.setUint32(10, BMP_HEADER_BYTES + pixelOffset - start, true);
  return new Blob([header, bytes.slice(start, end)], { type: 'image/bmp' });
}

function hasSupportedDibHeader(view: DataView, dib: number, end: number): boolean {
  return (
    dib + BITMAP_INFO_BYTES <= end &&
    view.getUint32(dib, true) === BITMAP_INFO_BYTES &&
    view.getUint16(dib + 12, true) === 1 && // Planes
    view.getUint16(dib + 14, true) === 8 &&
    view.getUint32(dib + 16, true) === 0 // BI_RGB, uncompressed
  );
}

function validPaletteIndices(
  view: DataView,
  {
    width,
    stride,
    pixelOffset,
    end,
    paletteSize,
  }: { width: number; stride: number; pixelOffset: number; end: number; paletteSize: number }
): boolean {
  for (let row = pixelOffset; row < end; row += stride) {
    for (let col = row; col < row + width; col++) {
      if (view.getUint8(col) >= paletteSize) return false;
    }
  }
  return true;
}
