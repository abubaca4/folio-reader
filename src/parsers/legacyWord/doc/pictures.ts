import { rasterType, type WordImage } from '../wordBlocks';
import { wordView } from './binary';

export function inlinePicture(data: Uint8Array | undefined, offset: number): WordImage | undefined {
  if (!data || offset + 68 > data.length) return undefined;
  const view = wordView(data);
  const limit = offset + view.getUint32(offset, true);
  const headerSize = view.getUint16(offset + 4, true);
  const format = view.getUint16(offset + 6, true);
  if (limit > data.length || headerSize < 68 || offset + headerSize >= limit) return undefined;
  let pos = offset + headerSize;
  if (format === 0x66) pos += 1 + data[pos]!;

  return readBlip(data, { pos, limit, offset });
}

function readBlip(
  data: Uint8Array,
  { pos, limit, offset }: { pos: number; limit: number; offset: number }
): WordImage | undefined {
  const view = wordView(data);
  // The shape container is followed by OfficeArt BLIPs, sometimes inside a File BLIP Store Entry.
  let recordLimit = limit;
  while (pos + 8 <= recordLimit) {
    const instance = view.getUint16(pos, true) >>> 4;
    const type = view.getUint16(pos + 2, true);
    const end = pos + 8 + view.getUint32(pos + 4, true);
    if (end > recordLimit) return undefined;
    if (type === 0xf007 && pos + 44 <= end) {
      const embeddedStart = pos + 44 + data[pos + 41]!;
      if (embeddedStart < end) {
        recordLimit = end;
        pos = embeddedStart;
        continue;
      }
    }
    if (type === 0xf01d || type === 0xf01e || type === 0xf02a) {
      const uids = [0x46b, 0x6e1, 0x6e3].includes(instance) ? 2 : 1;
      const bytes = data.subarray(pos + 9 + uids * 16, end);
      const mimeType = rasterType(bytes);
      if (mimeType)
        return {
          kind: 'image',
          assetId: `doc-picture-${offset}`,
          blob: new Blob([new Uint8Array(bytes)], { type: mimeType }),
        };
    }
    pos = end;
  }
  return undefined;
}
