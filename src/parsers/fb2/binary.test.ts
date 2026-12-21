import { describe, expect, it } from 'vitest';
import { Fb2Binary } from './binary';
import { extractCoverBlob } from '../metadata/coverExtraction';

const jpeg = [0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9];
const encode = (bytes: readonly number[]) => btoa(String.fromCharCode(...bytes));

function readBinary(parts: readonly string[], mimeType = 'image/jpeg') {
  const binary = new Fb2Binary({ id: 'cover', 'content-type': mimeType });
  for (const part of parts) binary.write(part);
  return binary.finish('book')!.blob;
}

describe('FB2 binary assets', () => {
  it('decodes split quartets, whitespace and an unpadded tail', async () => {
    const binary = new Fb2Binary({ id: 'cover.png', 'content-type': 'image/png' });
    for (const piece of ['A', 'AE\n', 'C Aw', 'Q\t']) binary.write(piece);
    const asset = binary.finish('book');
    expect(asset).toMatchObject({ assetId: 'cover.png', mimeType: 'image/png', pathHash: 'book' });
    expect(asset?.blob.type).toBe('image/png');
    expect(new Uint8Array(await asset!.blob.arrayBuffer())).toEqual(
      new Uint8Array([0, 1, 2, 3, 4])
    );
  });

  it.each([{ bytes: jpeg }, { bytes: [0xff, 0xd8, 0xff, 0x01, 0x02, 0xff, 0xd9, 0x0d, 0x0a] }])(
    'preserves JPEG bytes and optional CRLF before a corrupt terminal quartet for every split',
    async ({ bytes }) => {
      const corrupt = encode(bytes) + 'Z\r\n=\t= =\n';
      for (let offset = 0; offset <= corrupt.length; offset++) {
        const blob = readBinary([corrupt.slice(0, offset), corrupt.slice(offset)]);
        expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array(bytes));
      }
      const blob = readBinary([...corrupt]);
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array(bytes));
    }
  );

  it('preserves a valid padded JPEG when the padding spans chunks', async () => {
    const bytes = [0xff, 0xd8, 0xff, 0xd9];
    const blob = readBinary([...encode(bytes)]);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array(bytes));
  });

  it.each([
    { encoded: 'Y!W@J\u0000jZ', expected: 'abc' },
    { encoded: 'YWJjZ===ZGVm', expected: 'abcdef' },
    { encoded: 'YQ===\r\nYg==Y2Q=', expected: 'abcd' },
    { encoded: ' = ?==A= ', expected: '' },
  ])(
    'recovers bytes across junk or malformed padding in $encoded',
    async ({ encoded, expected }) => {
      for (let split = 0; split <= encoded.length; split++) {
        const parts = [encoded.slice(0, split), encoded.slice(split)];
        expect(await readBinary(parts, 'image/png').text()).toBe(expected);
      }
      expect(await readBinary([...encoded], 'image/png').text()).toBe(expected);
    }
  );

  it('applies the same recovery to the FB2 cover thumbnail source', async () => {
    const xml =
      '<FictionBook><description><title-info><coverpage><image href="#cover"/>' +
      '</coverpage></title-info></description><binary id="cover" content-type="image/jpeg">' +
      encode(jpeg) +
      'Z===</binary></FictionBook>';
    const blob = await extractCoverBlob(new Blob([xml]), 'cover.fb2', 'auto');
    expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(new Uint8Array(jpeg));
  });

  it('uses recovered bytes for a cover defined before its reference', async () => {
    const xml =
      '<FictionBook><binary id="cover" content-type="image/png">Y!Q==Yg==</binary>' +
      '<description><title-info><coverpage><image href="#cover"/>' +
      '</coverpage></title-info></description></FictionBook>';
    const blob = await extractCoverBlob(new Blob([xml]), 'cover.fb2', 'auto');
    expect(blob?.type).toBe('image/png');
    expect(await blob?.text()).toBe('ab');
  });
});
