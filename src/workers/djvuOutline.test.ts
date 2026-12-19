import { afterEach, expect, it, vi } from 'vitest';
import * as bzz from './djvuBzz';
import { readDjvuOutline } from './djvuOutline';
import type { DjvuRequest, DjvuResponse } from './djvuProtocol';

vi.mock('./djvuCore', () => ({ DjvuSource: {} }));
afterEach(() => vi.unstubAllGlobals());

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
const badBookmarks = bookmarks.subarray(0, 10);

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
  const result = await readDjvuOutline(file, 3);
  expect(result.status).toBe('present');
  expect(result.toc).toMatchObject([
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

it('keeps a parent and its valid descendants when the directory names are malformed', async () => {
  const result = await readDjvuOutline(bundled(bookmarks, Buffer.from([1])), 3);
  expect(result.status).toBe('malformed');
  expect(result.toc).toMatchObject([
    { title: 'Group', chapterIndex: 0, children: [{ title: 'Intro', chapterIndex: 0 }] },
    { title: 'End', chapterIndex: 2 },
  ]);
});

it('resolves earlier named links when the last directory record is truncated', async () => {
  const decoded = bzz.decodeBzz(directory);
  const decodedBookmarks = bzz.decodeBzz(bookmarks);
  const decode = vi
    .spyOn(bzz, 'decodeBzz')
    .mockReturnValueOnce(decodedBookmarks)
    .mockReturnValueOnce(decoded.subarray(0, decoded.length - 1));
  try {
    expect(await readDjvuOutline(bundled(bookmarks), 3)).toMatchObject({
      status: 'malformed',
      toc: [
        { title: 'Group', children: [{ title: 'Intro' }, { title: 'Chapter', chapterIndex: 1 }] },
        { title: 'End', chapterIndex: 2 },
      ],
    });
  } finally {
    decode.mockRestore();
  }
});

it('distinguishes absent NAVM from malformed compressed data', async () => {
  const standalone = new Blob([Buffer.from('AT&T'), chunk('FORM', Buffer.from('DJVU'))]);
  for (const file of [bundled(null), standalone]) {
    expect(await readDjvuOutline(file, 3)).toEqual({ status: 'absent', toc: [] });
  }
  expect(await readDjvuOutline(bundled(badBookmarks), 3)).toEqual({ status: 'malformed', toc: [] });
  expect(() => bzz.decodeBzz(Uint8Array.of(0, 0, 0))).toThrow(/BZZ/);
  expect(() => bzz.decodeBzz(badBookmarks)).toThrow(/BZZ/);
});

it('salvages the outline when the declared FORM length extends past the file', async () => {
  const blob = bundled(bookmarks);
  const truncated = blob.slice(0, blob.size - 500);
  expect(await readDjvuOutline(truncated, 3)).toMatchObject({
    status: 'malformed',
    toc: [
      { title: 'Group', chapterIndex: 0 },
      { title: 'End', chapterIndex: 2 },
    ],
  });
});

it('keeps valid descendants before a truncated bookmark record', async () => {
  const decoded = Buffer.concat([
    Buffer.from([0, 3, 2, 0, 0, 5]),
    Buffer.from('Group'),
    Buffer.from([0, 0, 0]),
    Buffer.from([0, 0, 0, 5]),
    Buffer.from('Intro'),
    Buffer.from([0, 0, 2]),
    Buffer.from('#1'),
    Buffer.from([0, 0, 0, 9]),
    Buffer.from('Part'),
  ]);
  const decode = vi.spyOn(bzz, 'decodeBzz').mockReturnValueOnce(decoded);
  try {
    expect(await readDjvuOutline(bundled(bookmarks), 3)).toMatchObject({
      status: 'malformed',
      toc: [{ title: 'Group', chapterIndex: 0, children: [{ title: 'Intro', chapterIndex: 0 }] }],
    });
  } finally {
    decode.mockRestore();
  }
});

function withReadFailure(offset: number) {
  const blob = bundled(bookmarks);
  const slice = blob.slice.bind(blob);
  vi.spyOn(blob, 'slice').mockImplementation((start, end) => {
    const part = slice(start, end);
    if (start === offset) {
      vi.spyOn(part, 'arrayBuffer').mockRejectedValue(
        new DOMException('Read failed', 'NotReadableError')
      );
    }
    return part;
  });
  return blob;
}

it('reports transient blob errors across the worker boundary and keeps processing later requests', async () => {
  const worker: {
    onmessage?: (event: { data: DjvuRequest }) => void;
    postMessage?: (response: DjvuResponse) => void;
  } = {};
  vi.stubGlobal('self', worker);
  await import('./djvu.worker');

  const read = (blob: Blob) =>
    new Promise<DjvuResponse>((resolve) => {
      worker.postMessage = resolve;
      worker.onmessage!({ data: { id: 1, type: 'outline', numPages: 3, blob } });
    });
  const directorySize = 19 + directory.length;
  const nav = 24 + directorySize + (directorySize & 1);
  for (const offset of [0, nav, nav + 8, 24, 43]) {
    expect(await read(withReadFailure(offset))).toEqual({ id: 1, error: 'Read failed' });
  }
  expect(await read(bundled(badBookmarks))).toEqual({
    id: 1,
    result: { status: 'malformed', toc: [] },
  });
  expect(await read(bundled(bookmarks))).toMatchObject({ result: { status: 'present' } });
});
