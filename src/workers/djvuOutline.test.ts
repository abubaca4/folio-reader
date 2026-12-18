import { expect, it, vi } from 'vitest';
import { decodeBzz } from './djvuBzz';
import { readDjvuOutline } from './djvuOutline';

// Generated with djvu-bzz 0.46.0 from synthetic bookmarks (no private files).
// DIRM lists three pages and a shared dictionary before page two.
const directory = Buffer.from(
  'ffffd3bf9a1fd156219e5d62f8d75b50183d6a7f13d635ae2ae2523732799985292bdf14ef850c67',
  'hex'
);
const bookmarks = Buffer.from(
  'ffff8afe65d7025db2ad9dd0fce01322660dc5cfe9babff79e44907d6028aedb0e9a45f4b319c8330cb2946c769a' +
    'fe47324f25b5a66c0f16f72db191b284443591e8c48fe9f09b53dd418c4a6da19d2eb466368c8ebcc81f1b27090f',
  'hex'
);

function chunk(name: string, payload: Buffer) {
  const result = Buffer.alloc(8 + payload.length + (payload.length & 1));
  result.write(name);
  result.writeUInt32BE(payload.length, 4);
  result.set(payload, 8);
  return result;
}

function bundled(nav: Buffer | null, dir = directory) {
  const dirm = chunk('DIRM', Buffer.concat([Buffer.from([0x81, 0, 4]), Buffer.alloc(16), dir]));
  const form = chunk(
    'FORM',
    Buffer.concat([
      Buffer.from('DJVM'),
      dirm,
      ...(nav ? [chunk('NAVM', nav)] : []),
      chunk('FORM', Buffer.alloc(100_000)),
    ])
  );
  return new Blob([Buffer.from('AT&T'), form]);
}

it('reads hierarchical NAVM links and maps named page IDs without counting shared files', async () => {
  const file = bundled(bookmarks);
  const slices = vi.spyOn(file, 'slice');
  expect(await readDjvuOutline(file, 3)).toMatchObject([
    {
      title: 'Group',
      chapterIndex: 0,
      children: [
        { title: 'Intro', chapterIndex: 0 },
        { title: 'Chapter', chapterIndex: 1 },
      ],
    },
    { title: 'End', chapterIndex: 2 },
  ]);
  expect(slices.mock.calls.every(([, end]) => end !== undefined && end < 256)).toBe(true);
});

it('keeps valid numeric links when optional directory names cannot be read', async () => {
  const result = await readDjvuOutline(bundled(bookmarks, Buffer.from([1])), 3);
  expect(result[0]?.children.map((item) => item.title)).toEqual(['Intro']);
  expect(result[1]?.chapterIndex).toBe(2);
});

it('returns no contents for books with no NAVM and rejects oversized or truncated BZZ data', async () => {
  expect(await readDjvuOutline(bundled(null), 3)).toEqual([]);
  expect(() => decodeBzz(Uint8Array.of(0, 0, 0))).toThrow(/BZZ/);
  expect(() => decodeBzz(bookmarks.subarray(0, 10))).toThrow(/BZZ/);
});
