import type { WordImage } from '../../wordBlocks';
import { wordView } from '../binary';
import {
  indexedBitmap,
  isWmfEnd,
  MAX_WMF_RECORDS,
  MAX_WORD6_PICTURE_BYTES,
  WMF_HEADER_BYTES,
  WMF_RECORD_HEADER_BYTES,
} from './word6Picture';

const META_HEADER_BYTES = 8;
const DIB_STRETCH_BLT = 0x0b41;
const DIB_PARAMETERS_END = 26;

export function word6ObjectPreview(meta: Uint8Array, objectId: number): WordImage | undefined {
  const start = META_HEADER_BYTES;
  const firstRecord = start + WMF_HEADER_BYTES;
  if (meta.length < firstRecord + WMF_RECORD_HEADER_BYTES || meta.length > MAX_WORD6_PICTURE_BYTES)
    return undefined;
  const view = wordView(meta);
  const end = start + view.getUint32(start + 6, true) * 2;
  if (
    view.getUint16(0, true) !== META_HEADER_BYTES ||
    view.getUint16(start, true) !== 1 ||
    view.getUint16(start + 2, true) !== WMF_HEADER_BYTES / 2 ||
    view.getUint16(start + 4, true) !== 0x0300 ||
    end > meta.length
  ) {
    return undefined;
  }
  // META streams can carry padding beyond the WMF extent.
  const bitmap = findPreviewBitmap(view, firstRecord, end);
  if (!bitmap) return undefined;
  const blob = previewBitmap(meta, view, bitmap.start, bitmap.end);
  return blob ? { kind: 'image', assetId: `doc-object-${objectId}`, blob } : undefined;
}

function findPreviewBitmap(
  view: DataView,
  firstRecord: number,
  end: number
): { start: number; end: number } | undefined {
  let bitmap: { start: number; end: number } | undefined;
  let pos = firstRecord;
  for (let count = 0; count < MAX_WMF_RECORDS && pos + WMF_RECORD_HEADER_BYTES <= end; count++) {
    const words = view.getUint32(pos, true);
    const next = pos + words * 2;
    if (words < WMF_RECORD_HEADER_BYTES / 2 || next > end) return undefined;
    const type = view.getUint16(pos + 4, true);
    if (type === 0) return next === end && isWmfEnd(view, pos) ? bitmap : undefined;
    if (type === DIB_STRETCH_BLT) {
      if (bitmap) return undefined;
      bitmap = { start: pos, end: next };
    } else if (!isPaletteRecord(view, pos, type, words) && !isWindowSetup(type, words, bitmap)) {
      return undefined;
    }
    pos = next;
  }
  return undefined;
}

function isPaletteRecord(view: DataView, pos: number, type: number, words: number): boolean {
  switch (type) {
    case 0x00f7: // CreatePalette
      return (
        words >= 5 &&
        view.getUint16(pos + 6, true) === 0x0300 &&
        words === 5 + 2 * view.getUint16(pos + 8, true)
      );
    case 0x0234: // SelectPalette
      return words === 4;
    case 0x0035: // RealizePalette
      return words === 3;
    default:
      return false;
  }
}

function isWindowSetup(
  type: number,
  words: number,
  bitmap: { start: number; end: number } | undefined
): boolean {
  return !bitmap && words === 5 && (type === 0x020b || type === 0x020c);
}

function previewBitmap(
  meta: Uint8Array,
  view: DataView,
  record: number,
  end: number
): Blob | undefined {
  const start = record + DIB_PARAMETERS_END;
  if (
    start > end ||
    view.getUint32(record + 6, true) !== 0x00cc0020 || // SRCCOPY
    view.getUint32(record + 14, true) !== 0 || // Full source rectangle at (0, 0)
    view.getInt16(record + 18, true) <= 0 ||
    view.getInt16(record + 20, true) <= 0
  ) {
    return undefined;
  }
  return indexedBitmap(
    meta,
    view,
    start,
    end,
    view.getInt16(record + 12, true),
    view.getInt16(record + 10, true)
  );
}
