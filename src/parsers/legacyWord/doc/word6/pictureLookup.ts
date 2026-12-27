import type { WordImageBlock } from '../../wordBlocks';
import { wordView } from '../binary';
import { word6CharacterBins } from './word6Header';
import { word6Picture } from './word6Picture';

const FKP_BYTES = 512;
const PICTURE_PROPERTIES = [8, 0x75, 1, 0x44, 4]; // length, sprmCFSpec(1), sprmCPicLocation(4 bytes)

// Both the character bin table and each FKP start with sorted file offsets.
// The final offset terminates the last range.
function rangeIndex(view: DataView, count: number, position: number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (view.getUint32(middle * 4, true) <= position) low = middle + 1;
    else high = middle;
  }
  return low > 0 && position < view.getUint32(low * 4, true) ? low - 1 : -1;
}

function pictureOffset(page: DataView, position: number): number | undefined {
  const count = page.getUint8(FKP_BYTES - 1);
  const offsetsStart = (count + 1) * 4;
  const propertiesStart = offsetsStart + count;
  if (propertiesStart >= FKP_BYTES - 1) return undefined;
  const index = rangeIndex(page, count, position);
  if (index < 0) return undefined;
  const offset = page.getUint8(offsetsStart + index) * 2;
  if (offset < propertiesStart || offset + 9 > FKP_BYTES - 1) return undefined;
  if (!PICTURE_PROPERTIES.every((value, index) => page.getUint8(offset + index) === value))
    return undefined;
  return page.getUint32(offset + PICTURE_PROPERTIES.length, true);
}

export function createWord6PictureLookup(
  doc: Uint8Array
): (position: number) => WordImageBlock | undefined {
  const bins = word6CharacterBins(doc);
  // Word 6 stores 16-bit page numbers after the file offsets.
  const count = bins ? (bins.byteLength - 4) / 6 : 0;
  if (!bins || !Number.isInteger(count) || count < 1) return () => undefined;
  const seen = new Map<number, string | undefined>();
  return (position) => {
    const index = rangeIndex(bins, count, position);
    if (index < 0) return undefined;
    const start = bins.getUint16((count + 1) * 4 + index * 2, true) * FKP_BYTES;
    if (!start || start + FKP_BYTES > doc.length) return undefined;
    const offset = pictureOffset(wordView(doc.subarray(start, start + FKP_BYTES)), position);
    if (offset === undefined) return undefined;
    if (seen.has(offset)) {
      const assetId = seen.get(offset);
      return assetId ? { kind: 'image', assetId } : undefined;
    }
    const image = word6Picture(doc, offset);
    seen.set(offset, image?.assetId);
    return image;
  };
}
