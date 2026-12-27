import { wordView } from '../binary';

export function syntheticWord6Picture(): Uint8Array<ArrayBuffer> {
  const wmf = 58;
  const setup = wmf + 18;
  const stretch = setup + 8;
  const dib = stretch + 28;
  const pixels = dib + 40 + 8;
  const eof = pixels + 8;
  const bytes = new Uint8Array(eof + 6);
  const view = wordView(bytes);
  view.setUint32(0, bytes.length, true);
  view.setUint16(4, wmf, true);
  view.setUint16(6, 8, true); // MM_ANISOTROPIC
  view.setUint16(wmf, 1, true);
  view.setUint16(wmf + 2, 9, true);
  view.setUint16(wmf + 4, 0x0300, true);
  view.setUint32(wmf + 6, (bytes.length - wmf) / 2, true);
  const stretchWords = (eof - stretch) / 2;
  view.setUint32(wmf + 12, stretchWords, true);
  view.setUint32(setup, 4, true);
  view.setUint16(setup + 4, 0x0107, true); // SetStretchBltMode
  view.setUint16(setup + 6, 3, true); // COLORONCOLOR
  view.setUint32(stretch, stretchWords, true);
  view.setUint16(stretch + 4, 0x0f43, true);
  view.setUint32(stretch + 6, 0x00cc0020, true); // SRCCOPY
  view.setInt16(stretch + 12, 2, true); // Source height
  view.setInt16(stretch + 14, 3, true); // Source width
  view.setInt16(stretch + 20, 2, true); // Destination height
  view.setInt16(stretch + 22, 3, true); // Destination width
  view.setUint32(dib, 40, true);
  view.setInt32(dib + 4, 3, true);
  view.setInt32(dib + 8, 2, true);
  view.setUint16(dib + 12, 1, true); // Planes
  view.setUint16(dib + 14, 8, true); // Bits per pixel
  view.setUint32(dib + 20, eof - pixels, true);
  view.setUint32(dib + 32, 2, true); // Palette entries
  bytes.set([0, 0, 0, 0, 0x20, 0x40, 0x60, 0], dib + 40);
  // A 3x2 indexed bitmap with bottom-up rows padded to four bytes.
  bytes.set([0, 1, 0, 0xfe, 1, 0, 1, 0xfe], pixels);
  view.setUint32(eof, 3, true);
  return bytes;
}
