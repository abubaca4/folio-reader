import { BlobReader, type FileEntry, ZipReader } from '@zip.js/zip.js';

const FACE_NAMES = ['regular', 'bold', 'italic', 'bold-italic'] as const;
type FaceName = (typeof FACE_NAMES)[number];
const MAX_FACE_BYTES = 8 * 1024 * 1024;
export const MAX_FONT_PACKAGE_BYTES = 4 * MAX_FACE_BYTES;

export async function readFontFamilyPackage(blob: Blob): Promise<
  Array<{
    data: ArrayBuffer;
    weight: '400' | '700';
    style: 'normal' | 'italic';
  }>
> {
  if (blob.size > MAX_FONT_PACKAGE_BYTES) throw new Error('Font package is too large');
  const zip = new ZipReader(new BlobReader(blob), { useWebWorkers: false });
  try {
    const entries = new Map<string, FileEntry>();
    for await (const entry of zip.getEntriesGenerator()) {
      // Allow accompanying license files; only register the named root-level faces.
      const name = /^(regular|bold|italic|bold-italic)\.(?:ttf|otf|woff2?)$/i
        .exec(entry.filename)?.[1]
        ?.toLowerCase();
      if (!name || entry.directory) continue;
      if (
        entries.has(name) ||
        entry.uncompressedSize <= 0 ||
        entry.uncompressedSize > MAX_FACE_BYTES
      ) {
        throw new Error('Duplicate or oversized font face');
      }
      entries.set(name, entry);
    }
    if (entries.size !== FACE_NAMES.length)
      throw new Error('Expected regular, bold, italic and bold-italic font files');
    const faces = [];
    for (const name of FACE_NAMES) {
      const entry = entries.get(name)!;
      const data = new Uint8Array(entry.uncompressedSize);
      let offset = 0;
      const sink = new WritableStream<Uint8Array>({
        write(chunk) {
          if (offset + chunk.length > data.length) throw new Error('Invalid font face length');
          data.set(chunk, offset);
          offset += chunk.length;
        },
      });
      await entry.getData(sink, { checkSignature: true });
      if (offset !== data.length) throw new Error('Incomplete font face');
      faces.push({ data: data.buffer, ...faceDescriptors(name) });
    }
    return faces;
  } finally {
    await zip.close();
  }
}

function faceDescriptors(name: FaceName) {
  return {
    weight: name.startsWith('bold') ? '700' : '400',
    style: name.endsWith('italic') ? 'italic' : 'normal',
  } as const;
}
