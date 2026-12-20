import { describe, expect, it } from 'vitest';
import { Fb2Binary } from './binary';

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
});
