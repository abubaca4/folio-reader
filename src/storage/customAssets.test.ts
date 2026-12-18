import { describe, expect, it } from 'vitest';
import { sanitizeSfntMaxZones } from './customAssets';

function makeSfnt(maxZones: number, sfntVersion = 0x00010000): ArrayBuffer {
  const buf = new ArrayBuffer(64);
  const view = new DataView(buf);
  view.setUint32(0, sfntVersion);
  view.setUint16(4, 1); // numTables
  // Table record at 12: 'maxp', checksum, offset=32, length=32.
  const bytes = new Uint8Array(buf);
  bytes.set([0x6d, 0x61, 0x78, 0x70], 12);
  view.setUint32(12 + 8, 32);
  view.setUint32(12 + 12, 32);
  view.setUint32(32, 0x00010000); // maxp version 1.0
  view.setUint16(32 + 4, 293); // numGlyphs
  view.setUint16(32 + 14, maxZones);
  return buf;
}

describe('sanitizeSfntMaxZones', () => {
  it('patches maxZones 0 to 1 in a copy and leaves the source untouched', () => {
    const source = makeSfnt(0);
    const patched = sanitizeSfntMaxZones(source);
    expect(patched).not.toBe(source);
    const patchedBytes = patched instanceof Uint8Array ? patched : new Uint8Array(patched);
    expect(
      new DataView(patchedBytes.buffer, patchedBytes.byteOffset, patchedBytes.byteLength).getUint16(
        32 + 14
      )
    ).toBe(1);
    expect(new DataView(source).getUint16(32 + 14)).toBe(0);
    const before = new Uint8Array(makeSfnt(0));
    const after = patchedBytes;
    const diffs = [...after.keys()].filter((i) => before[i] !== after[i]);
    expect(diffs).toEqual([32 + 14 + 1]);
  });

  it('returns valid-maxZones, WOFF2, and truncated data unchanged (same reference)', () => {
    const valid = makeSfnt(2);
    expect(sanitizeSfntMaxZones(valid)).toBe(valid);
    const woff2 = makeSfnt(0, 0x774f4632); // 'wOF2'
    expect(sanitizeSfntMaxZones(woff2)).toBe(woff2);
    const truncated = new ArrayBuffer(10);
    expect(sanitizeSfntMaxZones(truncated)).toBe(truncated);
  });
});
