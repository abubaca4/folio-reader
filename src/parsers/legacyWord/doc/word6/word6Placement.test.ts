import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { getPlatform } from '@/platform';
import { getAsset, getBookChapters, putBookMetadata } from '@/storage/db';
import type { ParseContext } from '../../../registry';
import { renderMetafile } from '../../../metafile/renderMetafile';
import { ensureLatestParserVersion } from '../../../refresh/cachedBook';
import { syntheticWord6 } from '../docFixture';
import { DocParser } from '../docParser';
import * as bitmap from './word6Picture';
import { syntheticWord6Picture } from './word6PictureFixture';

vi.mock('../../../metafile/renderMetafile', { spy: true });

const TEXT_START = 768;
const BIN_TABLE = 3584;
const PAGE_BYTES = 512;
const FIRST_PICTURE = 2048;
const HIDDEN_PICTURE = 2560;
const LAST_PICTURE = 3072;
const main =
  '\x01Before\x01after\r\x13hidden \x01\x14Result\x01\x15\rMissing\x01\rInvalid\x01\rAnother\x01\x01\r';

function writePicturePage(
  view: DataView,
  page: number,
  runs: [position: number, picture?: number][],
  end: number
) {
  const start = page * PAGE_BYTES;
  const bytes = new Uint8Array(view.buffer, view.byteOffset);
  for (const [index, [position, picture]] of runs.entries()) {
    view.setUint32(start + index * 4, position, true);
    if (picture === undefined) continue;
    const properties = 64 + index * 10;
    bytes[start + (runs.length + 1) * 4 + index] = properties / 2;
    bytes.set([8, 0x75, 1, 0x44, 4], start + properties);
    view.setUint32(start + properties + 5, picture, true);
  }
  view.setUint32(start + runs.length * 4, end, true);
  bytes[start + PAGE_BYTES - 1] = runs.length;
}

async function illustratedDoc(edit?: (doc: DataView) => void, version = 0x65): Promise<Blob> {
  const source = await syntheticWord6({ main, flags: 0x0008, version });
  const bytes = new Uint8Array(await source.arrayBuffer());
  const word = bytes.subarray(5 * PAGE_BYTES);
  const view = new DataView(word.buffer, word.byteOffset, word.byteLength);
  const markers: number[] = [];
  for (let index = main.indexOf('\x01'); index >= 0; index = main.indexOf('\x01', index + 1)) {
    markers.push(TEXT_START + index);
  }
  const intro = markers[1]!;
  const hidden = markers[2]!;
  const result = markers[3]!;
  const invalid = markers[5]!;
  const another = markers[6]!;
  writePicturePage(
    view,
    2,
    [
      [intro, FIRST_PICTURE],
      [intro + 1],
      [hidden, HIDDEN_PICTURE],
      [hidden + 1],
      [result, FIRST_PICTURE],
      [result + 1],
    ],
    invalid
  );
  writePicturePage(
    view,
    3,
    [[invalid, 0xffffffff], [invalid + 1], [another, LAST_PICTURE]],
    another + 1
  );
  view.setUint32(184, BIN_TABLE, true);
  view.setUint32(188, 16, true);
  view.setUint32(BIN_TABLE, intro, true);
  view.setUint32(BIN_TABLE + 4, invalid, true);
  view.setUint32(BIN_TABLE + 8, another + 1, true);
  view.setUint16(BIN_TABLE + 12, 2, true);
  view.setUint16(BIN_TABLE + 14, 3, true);
  for (const offset of [FIRST_PICTURE, HIDDEN_PICTURE, LAST_PICTURE]) {
    word.set(syntheticWord6Picture(), offset);
  }
  edit?.(view);
  return new Blob([bytes]);
}

function context(blob: Blob, fileName: string): ParseContext {
  return { blob, pathHash: fileName, relativePath: fileName, fileName, fileSize: blob.size };
}

function image(block: number, offset: number): string {
  return `<div data-block="${block}"><img class="folio-book-image" data-asset="doc-picture-${offset}" alt=""></div>`;
}

afterEach(() => vi.restoreAllMocks());

it('resolves pictures by marker position, shares repeated assets and skips hidden field instructions', async () => {
  const decode = vi.spyOn(bitmap, 'word6Picture');
  const book = await new DocParser().ingest(context(await illustratedDoc(), 'Pictures.doc'));
  const [chapter] = await getBookChapters(book.pathHash);
  expect(chapter?.html).toBe(
    '<p data-block="0">Before</p>' +
      image(1, FIRST_PICTURE) +
      '<p data-block="2">after</p><p data-block="3">Result</p>' +
      image(4, FIRST_PICTURE) +
      '<p data-block="5">Missing</p><p data-block="6">Invalid</p><p data-block="7">Another</p>' +
      image(8, LAST_PICTURE)
  );
  expect(book.totalChars).toBe('BeforeafterResultMissingInvalidAnother'.length);
  expect(decode.mock.calls.map(([, offset]) => offset)).toEqual([
    FIRST_PICTURE,
    0xffffffff,
    LAST_PICTURE,
  ]);
  expect(await getAsset(book.pathHash, `doc-picture-${FIRST_PICTURE}`)).toMatchObject({
    mimeType: 'image/bmp',
  });
  expect(await getAsset(book.pathHash, `doc-picture-${LAST_PICTURE}`)).toBeDefined();
  expect(await getAsset(book.pathHash, `doc-picture-${HIDDEN_PICTURE}`)).toBeUndefined();
});

it.each([
  ['misaligned character bin table length', (doc: DataView) => doc.setUint32(188, 17, true)],
  ['character bin table outside the stream', (doc: DataView) => doc.setUint32(184, 4090, true)],
  [
    'out-of-range FKP page numbers',
    (doc: DataView) => doc.setUint32(BIN_TABLE + 12, 0xffffffff, true),
  ],
  [
    'oversized FKP index',
    (doc: DataView) => {
      doc.setUint8(3 * PAGE_BYTES - 1, 255);
      doc.setUint8(4 * PAGE_BYTES - 1, 255);
    },
  ],
  [
    'out-of-bounds CHPX',
    (doc: DataView) => {
      for (const [page, slots] of [
        [2, [0, 2, 4]],
        [3, [0, 2]],
      ] as const) {
        const start = page * PAGE_BYTES;
        const count = doc.getUint8(start + PAGE_BYTES - 1);
        for (const slot of slots) doc.setUint8(start + (count + 1) * 4 + slot, 255);
      }
    },
  ],
])('keeps main story text when pictures have %s', async (_label, edit) => {
  const decode = vi.spyOn(bitmap, 'word6Picture');
  const book = await new DocParser().ingest(
    context(await illustratedDoc(edit), 'Malformed-picture.doc')
  );
  const [chapter] = await getBookChapters(book.pathHash);
  expect(chapter?.html).toBe(
    '<p data-block="0">Beforeafter</p><p data-block="1">Result</p><p data-block="2">Missing</p>' +
      '<p data-block="3">Invalid</p><p data-block="4">Another</p>'
  );
  expect(decode).not.toHaveBeenCalled();
});

it('restores pictures when a version 5 DOC is reopened from retained source bytes', async () => {
  const source = await illustratedDoc();
  const opfsKey = 'word6-retained-source';
  await getPlatform().fileStore.writeBytes(opfsKey, new Uint8Array(await source.arrayBuffer()));
  const decode = vi.spyOn(bitmap, 'word6Picture').mockReturnValue(undefined);
  const old = await new DocParser().ingest({ ...context(source, 'Word6-upgrade.doc'), opfsKey });
  decode.mockRestore();
  const cached = { ...old, parserVersion: 5 };
  await putBookMetadata(cached);
  expect((await getBookChapters(cached.pathHash))[0]?.html).not.toContain('data-asset');

  const updated = await ensureLatestParserVersion(cached);
  expect(updated).toMatchObject({ parserVersion: 7, pathHash: cached.pathHash, opfsKey });
  expect((await getBookChapters(updated.pathHash))[0]?.html).toContain(image(1, FIRST_PICTURE));
  expect(await getAsset(updated.pathHash, `doc-picture-${FIRST_PICTURE}`)).toMatchObject({
    mimeType: 'image/bmp',
  });
});

it('reparses retained Word 95 WMF pictures while keeping the BMP shortcut', async () => {
  const source = await illustratedDoc((doc) => doc.setUint16(FIRST_PICTURE + 58, 2, true), 0x68);
  const opfsKey = 'word95-retained-metafile';
  await getPlatform().fileStore.writeBytes(opfsKey, new Uint8Array(await source.arrayBuffer()));
  const render = vi.mocked(renderMetafile).mockResolvedValue(undefined);
  const old = await new DocParser().ingest({
    ...context(source, 'Word95-vector-upgrade.doc'),
    opfsKey,
  });
  const cached = { ...old, parserVersion: 6 };
  await putBookMetadata(cached);
  expect((await getBookChapters(cached.pathHash))[0]?.html).not.toContain(
    `doc-picture-${FIRST_PICTURE}`
  );
  render.mockClear().mockImplementation(async (_job, metafile) => {
    expect(metafile).toBeInstanceOf(Blob);
    expect(metafile.type).toBe('image/wmf');
    expect(new DataView(await (metafile as Blob).arrayBuffer()).getUint16(0, true)).toBe(2);
    return new Blob(['<svg/>'], { type: 'image/svg+xml' });
  });

  const updated = await ensureLatestParserVersion(cached);
  expect(updated).toMatchObject({ parserVersion: 7, pathHash: cached.pathHash, opfsKey });
  expect((await getBookChapters(updated.pathHash))[0]?.html).toContain(image(1, FIRST_PICTURE));
  expect(render).toHaveBeenCalledOnce();
  expect(await getAsset(updated.pathHash, `doc-picture-${FIRST_PICTURE}`)).toMatchObject({
    mimeType: 'image/svg+xml',
  });
  expect(await getAsset(updated.pathHash, `doc-picture-${LAST_PICTURE}`)).toMatchObject({
    mimeType: 'image/bmp',
  });
});
