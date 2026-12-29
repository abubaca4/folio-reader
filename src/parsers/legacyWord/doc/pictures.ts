import { MAX_METAFILE_BYTES } from '../../metafile/metafileLimits';
import { rasterType, type WordImageBlock } from '../wordBlocks';
import { wordView } from './binary';

export function inlinePicture(
  data: Uint8Array | undefined,
  offset: number,
  signal?: AbortSignal
): WordImageBlock | undefined {
  if (!data || offset + 68 > data.length) return undefined;
  const view = wordView(data);
  const limit = offset + view.getUint32(offset, true);
  const headerSize = view.getUint16(offset + 4, true);
  const format = view.getUint16(offset + 6, true);
  if (limit > data.length || headerSize < 68 || offset + headerSize >= limit) return undefined;
  let pos = offset + headerSize;
  if (format === 0x66) pos += 1 + data[pos]!;

  return readBlip(data, { pos, limit, offset, signal });
}

function readBlip(
  data: Uint8Array,
  {
    pos,
    limit,
    offset,
    signal,
  }: { pos: number; limit: number; offset: number; signal?: AbortSignal }
): WordImageBlock | undefined {
  const view = wordView(data);
  // The shape container is followed by OfficeArt BLIPs, sometimes inside a File BLIP Store Entry.
  let recordLimit = limit;
  while (pos + 8 <= recordLimit) {
    const versionAndInstance = view.getUint16(pos, true);
    const instance = versionAndInstance >>> 4;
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
    if ((type === 0xf01a || type === 0xf01b) && (versionAndInstance & 0xf) === 0) {
      const metafile = readMetafileBlip(data, pos, end, instance, type === 0xf01a, signal);
      if (metafile) return { kind: 'image', assetId: `doc-picture-${offset}`, blob: metafile };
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

function readMetafileBlip(
  data: Uint8Array,
  position: number,
  end: number,
  instance: number,
  emf: boolean,
  signal?: AbortSignal
) {
  const singleUid = emf ? 0x3d4 : 0x216;
  if (instance !== singleUid && instance !== singleUid + 1) return undefined;
  const header = position + 8 + (instance === singleUid ? 16 : 32);
  // MS-ODRAW OfficeArtMetafileHeader follows the one or two BLIP UIDs.
  const start = header + 34;
  if (start >= end) return undefined;
  const view = wordView(data);
  const size = view.getUint32(header, true);
  const storedSize = view.getUint32(header + 28, true);
  if (
    !size ||
    size > MAX_METAFILE_BYTES ||
    storedSize > MAX_METAFILE_BYTES ||
    storedSize !== end - start ||
    data[header + 33] !== 0xfe
  )
    return undefined;
  const type = emf ? 'image/emf' : 'image/wmf';
  const compression = data[header + 32];
  if (compression === 0xfe && size === storedSize) {
    return {
      type,
      size,
      read: () => Promise.resolve(new Blob([new Uint8Array(data.subarray(start, end))], { type })),
    };
  }
  if (compression === 0) {
    return {
      type,
      size,
      read: () => inflateMetafile(new Uint8Array(data.subarray(start, end)), size, type, signal),
    };
  }
  return undefined;
}

async function inflateMetafile(
  bytes: Uint8Array<ArrayBuffer>,
  size: number,
  mimeType: string,
  signal?: AbortSignal
): Promise<Blob | undefined> {
  if (typeof DecompressionStream === 'undefined') return undefined;
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('deflate'), { signal })
    .getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let written = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      written += value.byteLength;
      if (written > size) return undefined;
      parts.push(new Uint8Array(value));
    }
    if (written === size) return new Blob(parts, { type: mimeType });
  } catch {
    signal?.throwIfAborted();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return undefined;
}
