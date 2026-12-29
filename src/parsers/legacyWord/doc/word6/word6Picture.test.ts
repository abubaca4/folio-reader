import { describe, expect, it } from 'vitest';
import { wordView } from '../binary';
import { word6Picture } from './word6Picture';
import { syntheticWord6Picture } from './word6PictureFixture';

const WMF = 58;
const SETUP = WMF + 18;
const STRETCH = SETUP + 8;
const DIB = STRETCH + 28;
const PALETTE = DIB + 40;
const PIXELS = PALETTE + 8;
const EOF = PIXELS + 8;

describe('word6Picture', () => {
  it('wraps the indexed DIB and padded rows in a browser BMP', async () => {
    const picture = syntheticWord6Picture();
    const offset = 19;
    const backing = new Uint8Array(offset + picture.length + 30);
    const doc = backing.subarray(7);
    doc.set(picture, offset);
    const image = word6Picture(doc, offset);
    expect(image).toMatchObject({ kind: 'image', assetId: 'doc-picture-19' });
    expect(image?.blob.type).toBe('image/bmp');
    const bmp = new Uint8Array(await image!.blob.arrayBuffer());
    const header = wordView(bmp);
    expect(bmp.subarray(0, 2)).toEqual(Uint8Array.of(0x42, 0x4d));
    expect(header.getUint32(2, true)).toBe(bmp.length);
    expect(header.getUint32(10, true)).toBe(14 + 40 + 8);
    expect(header.getInt32(18, true)).toBe(3);
    expect(header.getInt32(22, true)).toBe(2);
    expect(bmp.subarray(54, 62)).toEqual(Uint8Array.of(0, 0, 0, 0, 0x20, 0x40, 0x60, 0));
    expect(bmp.subarray(62)).toEqual(Uint8Array.of(0, 1, 0, 0xfe, 1, 0, 1, 0xfe));
  });

  it('accepts a default 256-color palette and an unspecified BI_RGB byte count', async () => {
    const picture = syntheticWord6Picture();
    const extraPaletteBytes = 254 * 4;
    const doc = new Uint8Array(picture.length + extraPaletteBytes);
    doc.set(picture.subarray(0, PIXELS));
    doc.set(picture.subarray(PIXELS), PIXELS + extraPaletteBytes);
    const view = wordView(doc);
    view.setUint32(0, doc.length, true);
    view.setUint32(WMF + 6, (doc.length - WMF) / 2, true);
    view.setUint32(STRETCH, (EOF + extraPaletteBytes - STRETCH) / 2, true);
    view.setUint32(WMF + 12, view.getUint32(STRETCH, true), true);
    view.setUint32(DIB + 20, 0, true);
    view.setUint32(DIB + 32, 0, true);
    const image = word6Picture(doc, 0);
    const bmp = new DataView(await image!.blob.arrayBuffer());
    expect(bmp.getUint32(10, true)).toBe(14 + 40 + 256 * 4);
    expect(bmp.byteLength).toBe(14 + 40 + 256 * 4 + 8);
  });

  it('rejects invalid offsets and all truncated prefixes', () => {
    const doc = syntheticWord6Picture();
    for (const offset of [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER, doc.length]) {
      expect(word6Picture(doc, offset)).toBeUndefined();
    }
    for (let length = 0; length < doc.length; length++) {
      expect(word6Picture(doc.subarray(0, length), 0)).toBeUndefined();
    }
  });

  it.each([
    ['unsupported PICF header', 4, 60],
    ['unsupported mapping mode', 6, 0x66],
    ['unknown metafile type', WMF, 3],
    ['unknown metafile version', WMF + 4, 0x0200],
  ])('skips %s', (_case, offset, value) => {
    const doc = syntheticWord6Picture();
    wordView(doc).setUint16(offset, value, true);
    expect(word6Picture(doc, 0)).toBeUndefined();
  });

  it.each([
    ['metafile type outside the BMP shortcut', WMF, 2],
    ['metafile version outside the BMP shortcut', WMF + 4, 0x0100],
    ['unhandled WMF command', SETUP + 4, 0x0214],
    ['a vector instead of StretchDIB', STRETCH + 4, 0x041b],
    ['palette indices instead of colors', STRETCH + 10, 1],
    ['nonzero source origin', STRETCH + 16, 1],
    ['cropped source width', STRETCH + 14, 2],
    ['mirrored destination width', STRETCH + 22, 0xffff],
    ['incorrect plane count', DIB + 12, 2],
    ['unsupported color depth', DIB + 14, 4],
    ['missing EOF code', EOF + 4, 1],
  ])('hands off the WMF to the renderer for %s', (_case, offset, value) => {
    const doc = syntheticWord6Picture();
    wordView(doc).setUint16(offset, value, true);
    expect(word6Picture(doc, 0)?.blob.type).toBe('image/wmf');
  });

  it.each([
    ['PICF too long', 0, 0xffffffff],
    ['PICF too short', 0, 8],
    ['wrong WMF extent', WMF + 6, 10],
  ])('rejects %s', (_case, offset, value) => {
    const doc = syntheticWord6Picture();
    wordView(doc).setUint32(offset, value, true);
    expect(word6Picture(doc, 0)).toBeUndefined();
  });

  it.each([
    ['zero-size setup record', SETUP, 0],
    ['overlong setup record', SETUP, 0x7fffffff],
    ['short StretchDIB record', STRETCH, 3],
    ['unsupported raster operation', STRETCH + 6, 0x00ee0086],
    ['unsupported bitmap header', DIB, 12],
    ['zero width', DIB + 4, 0],
    ['negative height', DIB + 8, 0xffffffff],
    ['compression', DIB + 16, 1],
    ['image omits row padding', DIB + 20, 6],
    ['insufficient palette data', DIB + 32, 3],
    ['palette beyond 256 colors', DIB + 32, 257],
    ['missing EOF size', EOF, 0],
  ])('hands off the WMF to the renderer for %s', (_case, offset, value) => {
    const doc = syntheticWord6Picture();
    wordView(doc).setUint32(offset, value, true);
    expect(word6Picture(doc, 0)?.blob.type).toBe('image/wmf');
  });

  it('skips the BMP shortcut for a pixel beyond the palette', () => {
    const doc = syntheticWord6Picture();
    doc[PIXELS] = 2;
    expect(word6Picture(doc, 0)?.blob.type).toBe('image/wmf');
  });

  it('bounds the number of setup records it walks', () => {
    const picture = syntheticWord6Picture();
    const setup = picture.subarray(SETUP, STRETCH);
    const doc = new Uint8Array(picture.length + 64 * setup.length);
    doc.set(picture.subarray(0, SETUP));
    for (let i = 0; i < 65; i++) doc.set(setup, SETUP + i * setup.length);
    doc.set(picture.subarray(STRETCH), STRETCH + 64 * setup.length);
    const view = wordView(doc);
    view.setUint32(0, doc.length, true);
    view.setUint32(WMF + 6, (doc.length - WMF) / 2, true);
    expect(word6Picture(doc, 0)?.blob.type).toBe('image/wmf');
  });
});
