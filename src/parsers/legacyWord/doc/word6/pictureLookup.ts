import type { WordImage, WordImageBlock } from '../../wordBlocks';
import { wordView } from '../binary';
import type { WordCompoundFile } from '../compoundFile';
import { word6ObjectPreview } from './objectPreview';
import { word6CharacterBins } from './word6Header';
import { MAX_WORD6_PICTURE_BYTES, word6Picture } from './word6Picture';

const FKP_BYTES = 512;
const PICTURE_PROPERTIES = [0x75, 1, 0x44, 4]; // sprmCFSpec(1), sprmCPicLocation(4 bytes)
const MAX_OBJECT_PREVIEWS = 48;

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

function pictureReference(page: DataView, position: number) {
  const count = page.getUint8(FKP_BYTES - 1);
  const offsetsStart = (count + 1) * 4;
  const propertiesStart = offsetsStart + count;
  if (propertiesStart >= FKP_BYTES - 1) return undefined;
  const index = rangeIndex(page, count, position);
  if (index < 0) return undefined;
  const offset = page.getUint8(offsetsStart + index) * 2;
  if (offset < propertiesStart || offset + 9 > FKP_BYTES - 1) return undefined;
  if (!PICTURE_PROPERTIES.every((value, index) => page.getUint8(offset + 1 + index) === value))
    return undefined;
  const length = page.getUint8(offset);
  const location = page.getUint32(offset + 5, true);
  if (length === 8) return { location, embedded: false };
  // sprmCFOle2 changes the picture location into an ObjectPool storage ID.
  if (
    length === 10 &&
    offset + 11 <= FKP_BYTES - 1 &&
    page.getUint16(offset + 9, true) === 0x014b
  ) {
    return { location, embedded: true };
  }
  return undefined;
}

function createObjectPreviewLookup(file: WordCompoundFile | undefined) {
  const read = file?.optionalStreamReader(MAX_OBJECT_PREVIEWS, MAX_WORD6_PICTURE_BYTES);
  return (id: number): WordImage | undefined => {
    const metadata = read?.(['ObjectPool', `_${id}`], '\x03META');
    return metadata && word6ObjectPreview(metadata, id);
  };
}

export function createWord6PictureLookup(
  doc: Uint8Array,
  file?: WordCompoundFile
): (position: number) => WordImageBlock | undefined {
  const bins = word6CharacterBins(doc);
  // Word 6 stores 16-bit page numbers after the file offsets.
  const count = bins ? (bins.byteLength - 4) / 6 : 0;
  if (!bins || !Number.isInteger(count) || count < 1) return () => undefined;
  const pictures = new Map<number, string | undefined>();
  const objects = new Map<number, string | undefined>();
  const objectPreview = createObjectPreviewLookup(file);
  return (position) => {
    const index = rangeIndex(bins, count, position);
    if (index < 0) return undefined;
    const start = bins.getUint16((count + 1) * 4 + index * 2, true) * FKP_BYTES;
    if (!start || start + FKP_BYTES > doc.length) return undefined;
    const reference = pictureReference(wordView(doc.subarray(start, start + FKP_BYTES)), position);
    if (!reference) return undefined;
    const { location, embedded } = reference;
    const cache = embedded ? objects : pictures;
    if (cache.has(location)) {
      const assetId = cache.get(location);
      return assetId ? { kind: 'image', assetId } : undefined;
    }
    const image = embedded ? objectPreview(location) : word6Picture(doc, location);
    cache.set(location, image?.assetId);
    return image;
  };
}
