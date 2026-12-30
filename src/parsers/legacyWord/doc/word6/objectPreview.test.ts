import { describe, expect, it } from 'vitest';
import { wordView } from '../binary';
import { word6ObjectPreview } from './objectPreview';
import { syntheticWord6Picture } from './word6PictureFixture';

const WMF = 8;
const WINDOW = WMF + 18;
const PALETTE = WINDOW + 2 * 10;
const PALETTE_COLORS = 284;
const SELECT = PALETTE + 10 + 4 * PALETTE_COLORS;
const BLIT = SELECT + 8 + 6;
const DIB = BLIT + 26;
const PIXELS = DIB + 40 + 8;
const REALIZE = PIXELS + 8;
const EOF = REALIZE + 6;

function syntheticPreview(padding = 0): Uint8Array<ArrayBuffer> {
  const meta = new Uint8Array(EOF + 6 + padding);
  const view = wordView(meta);
  view.setUint16(0, WMF, true);
  view.setUint16(WMF, 1, true);
  view.setUint16(WMF + 2, 9, true);
  view.setUint16(WMF + 4, 0x0300, true);
  view.setUint32(WMF + 6, (EOF + 6 - WMF) / 2, true);
  const record = (start: number, end: number, type: number) => {
    view.setUint32(start, (end - start) / 2, true);
    view.setUint16(start + 4, type, true);
  };
  record(WINDOW, WINDOW + 10, 0x020b);
  record(WINDOW + 10, PALETTE, 0x020c);
  record(PALETTE, SELECT, 0x00f7);
  view.setUint16(PALETTE + 6, 0x0300, true);
  view.setUint16(PALETTE + 8, PALETTE_COLORS, true);
  record(SELECT, SELECT + 8, 0x0234);
  record(SELECT + 8, BLIT, 0x0035);
  record(BLIT, REALIZE, 0x0b41);
  view.setUint32(BLIT + 6, 0x00cc0020, true);
  view.setInt16(BLIT + 10, 2, true);
  view.setInt16(BLIT + 12, 3, true);
  view.setInt16(BLIT + 18, 2, true);
  view.setInt16(BLIT + 20, 3, true);
  const picture = syntheticWord6Picture();
  meta.set(picture.subarray(58 + 18 + 8 + 28, picture.length - 6), DIB);
  record(REALIZE, EOF, 0x0035);
  record(EOF, EOF + 6, 0);
  meta.fill(0xff, EOF + 6);
  return meta;
}

describe('word6ObjectPreview', () => {
  it('extracts just the indexed DIB from a padded META subarray', async () => {
    const preview = syntheticPreview(3);
    const backing = new Uint8Array(preview.length + 7);
    backing.set(preview, 7);
    const image = word6ObjectPreview(backing.subarray(7), 427);
    expect(image).toMatchObject({ kind: 'image', assetId: 'doc-object-427' });
    expect(image?.blob.type).toBe('image/bmp');
    const bmp = new Uint8Array(await image!.blob.arrayBuffer());
    const header = wordView(bmp);
    expect(header.getUint16(0, true)).toBe(0x4d42);
    expect(header.getUint32(2, true)).toBe(bmp.length);
    expect(header.getUint32(10, true)).toBe(14 + PIXELS - DIB);
    expect(bmp.subarray(14)).toEqual(preview.subarray(DIB, REALIZE));
  });

  it('rejects every truncated prefix of the declared META preview', () => {
    const preview = syntheticPreview();
    for (let length = 0; length < preview.length; length++) {
      expect(word6ObjectPreview(preview.subarray(0, length), 427)).toBeUndefined();
    }
  });

  it.each([
    ['META prefix', 0, 7],
    ['WMF type', WMF, 2],
    ['WMF header size', WMF + 2, 8],
    ['WMF version', WMF + 4, 0x0100],
    ['invalid palette version', PALETTE + 6, 0x0400],
    ['palette entry count', PALETTE + 8, 1],
    ['unhandled command', SELECT + 4, 0x041b],
    ['nonzero source origin', BLIT + 14, 1],
    ['cropped source width', BLIT + 12, 2],
    ['mirrored destination width', BLIT + 20, 0xffff],
    ['unhandled command after the bitmap', REALIZE + 4, 0x041b],
    ['missing EOF code', EOF + 4, 0x0035],
  ])('skips %s', (_case, offset, value) => {
    const preview = syntheticPreview();
    wordView(preview).setUint16(offset, value, true);
    expect(word6ObjectPreview(preview, 427)).toBeUndefined();
  });

  it.each([
    ['WMF extent shorter than header', WMF + 6, 9],
    ['WMF extent ends before EOF', WMF + 6, (EOF - WMF) / 2],
    ['zero-size setup record', WINDOW, 0],
    ['overlong palette record', PALETTE, 0xffffffff],
    ['short DIBStretchBlt record', BLIT, 3],
    ['unsupported raster operation', BLIT + 6, 0x00ee0086],
    ['bitmap compression', DIB + 16, 1],
    ['bitmap bytes omit row padding', DIB + 20, 6],
    ['incorrect bitmap palette length', DIB + 32, 3],
    ['wrong EOF size', EOF, 4],
  ])('skips %s', (_case, offset, value) => {
    const preview = syntheticPreview();
    wordView(preview).setUint32(offset, value, true);
    expect(word6ObjectPreview(preview, 427)).toBeUndefined();
  });

  it('skips a DIB with a pixel beyond the palette', () => {
    const preview = syntheticPreview();
    preview[PIXELS] = 2;
    expect(word6ObjectPreview(preview, 427)).toBeUndefined();
  });

  it.each([
    ['more than one bitmap', BLIT, REALIZE, 1],
    ['too many WMF records', WINDOW, WINDOW + 10, 64],
  ])('skips %s', (_case, start, end, extraRecords) => {
    const preview = syntheticPreview();
    const record = preview.subarray(start, end);
    const extraBytes = extraRecords * record.length;
    const longer = new Uint8Array(preview.length + extraBytes);
    longer.set(preview.subarray(0, start));
    for (let i = 0; i < extraRecords; i++) longer.set(record, start + i * record.length);
    longer.set(preview.subarray(start), start + extraBytes);
    wordView(longer).setUint32(WMF + 6, (longer.length - WMF) / 2, true);
    expect(word6ObjectPreview(longer, 427)).toBeUndefined();
  });
});
