import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { getAsset, getBookChapters } from '@/storage/db';
import { wordView } from '../binary';
import { WordCompoundFile } from '../compoundFile';
import { syntheticFastSavedWord6 } from '../docFixture';
import { DocParser } from '../docParser';
import * as previews from './objectPreview';

const SECTOR = 512;
const OBJECT_ID = 427;
const ASSET = `doc-object-${OBJECT_ID}`;
const FIRST = 'Start\x01After\r\x13hidden\x01';
const SECOND = ' instruction\x14Result\x01\x15\rEnd\x01';
const METADATA = [8, 41];

function writePictureFormatting(fib: DataView) {
  const bytes = new Uint8Array(fib.buffer, fib.byteOffset, fib.byteLength);
  const page = 1536;
  const bins = 3072;
  const markers = [
    800 + SECOND.indexOf('\x01'),
    800 + SECOND.lastIndexOf('\x01'),
    1100 + FIRST.indexOf('\x01'),
    1100 + FIRST.lastIndexOf('\x01'),
  ];
  for (const [index, position] of markers.entries()) {
    fib.setUint32(page + 4 * index, position, true);
    const chpx = 32 + index * 12;
    bytes[page + 20 + index] = chpx / 2;
    bytes.set([10, 0x75, 1, 0x44, 4], page + chpx);
    fib.setUint32(page + chpx + 5, index === 1 ? 999 : OBJECT_ID, true);
    fib.setUint16(page + chpx + 9, 0x014b, true);
  }
  fib.setUint32(page + 16, 1100 + FIRST.length, true);
  bytes[page + SECTOR - 1] = markers.length;
  fib.setUint32(184, bins, true);
  fib.setUint32(188, 10, true);
  fib.setUint32(bins, markers[0]!, true);
  fib.setUint32(bins + 4, 1100 + FIRST.length, true);
  fib.setUint16(bins + 8, 3, true);
}

function entryOffset(index: number) {
  return (index < 4 ? SECTOR : 12 * SECTOR) + index * 128;
}

function directoryEntry(view: DataView, index: number, name: string, type: number) {
  const offset = entryOffset(index);
  for (let unit = 0; unit < name.length; unit++) {
    view.setUint16(offset + unit * 2, name.charCodeAt(unit), true);
  }
  view.setUint16(offset + 64, (name.length + 1) * 2, true);
  view.setUint8(offset + 66, type);
  for (const link of [68, 72, 76]) view.setUint32(offset + link, 0xffffffff, true);
  return offset;
}

async function illustratedFastSave(edit?: (file: DataView) => void) {
  const source = await syntheticFastSavedWord6({
    first: FIRST,
    second: SECOND,
    changeHeader: writePictureFormatting,
  });
  const bytes = new Uint8Array(15 * SECTOR);
  bytes.set(new Uint8Array(await source.arrayBuffer()));
  const view = wordView(bytes);
  view.setUint32(2 * SECTOR, 12, true);
  view.setUint32(2 * SECTOR + 12 * 4, 13, true);
  view.setUint32(2 * SECTOR + 13 * 4, 0xfffffffe, true);

  view.setUint32(entryOffset(0) + 120, 128, true);
  view.setUint32(entryOffset(1) + 72, 4, true);
  const pool = directoryEntry(view, 4, 'ObjectPool', 1);
  view.setUint32(pool + 72, 5, true);
  view.setUint32(pool + 76, 6, true);
  const decoy = directoryEntry(view, 5, '\x03META', 2);
  view.setUint32(decoy + 120, 2, true);
  const object = directoryEntry(view, 6, `_${OBJECT_ID}`, 1);
  view.setUint32(object + 76, 8, true);
  const metadata = directoryEntry(view, 8, '\x03META', 2);
  view.setUint32(metadata + 116, 1, true);
  view.setUint32(metadata + 120, METADATA.length, true);
  view.setUint32(3 * SECTOR + 4, 0xfffffffe, true);
  bytes.set([8, 99], 4 * SECTOR);
  bytes.set(METADATA, 4 * SECTOR + 64);
  edit?.(view);
  return new Blob([bytes]);
}

async function importWithPreviewMock(blob: Blob, fileName: string) {
  const decode = vi.spyOn(previews, 'word6ObjectPreview').mockImplementation((meta, id) => {
    expect([...meta]).toEqual(METADATA);
    return {
      kind: 'image',
      assetId: `doc-object-${id}`,
      blob: new Blob(['bmp'], { type: 'image/bmp' }),
    };
  });
  const book = await new DocParser().ingest({
    blob,
    fileName,
    fileSize: blob.size,
    pathHash: fileName,
    relativePath: fileName,
  });
  const [chapter] = await getBookChapters(book.pathHash);
  return { book, chapter, decode };
}

afterEach(() => vi.restoreAllMocks());

it('places the referenced preview in logical text order and reuses the asset', async () => {
  const { book, chapter, decode } = await importWithPreviewMock(
    await illustratedFastSave(),
    'Object.doc'
  );
  const image = (index: number) =>
    `<div data-block="${index}"><img class="folio-book-image" data-asset="${ASSET}" alt=""></div>`;
  expect(chapter?.html).toBe(
    '<p data-block="0">Start</p>' +
      image(1) +
      '<p data-block="2">After</p><p data-block="3">Result</p>' +
      image(4) +
      '<p data-block="5">End</p>'
  );
  expect(decode).toHaveBeenCalledExactlyOnceWith(Uint8Array.from(METADATA), OBJECT_ID);
  expect(await getAsset(book.pathHash, ASSET)).toMatchObject({ mimeType: 'image/bmp' });
});

it.each([
  ['a missing linked storage', entryOffset(4) + 76, 0xffffffff],
  ['a cyclic object directory tree', entryOffset(6) + 72, 6],
  ['a root directory entry reused as a nested stream', entryOffset(6) + 76, 5],
  ['an oversized META stream', entryOffset(8) + 120, 0xffffffff],
  ['a broken META mini chain', 3 * SECTOR + 4, 1],
])('keeps fast-saved text with %s and a root META decoy', async (_label, offset, value) => {
  const blob = await illustratedFastSave((view) => view.setUint32(offset, value, true));
  const { chapter, decode } = await importWithPreviewMock(blob, 'Invalid object.doc');
  expect(chapter?.html).toBe(
    '<p data-block="0">StartAfter</p><p data-block="1">Result</p><p data-block="2">End</p>'
  );
  expect(decode).not.toHaveBeenCalled();
});

it('bounds optional stream attempts and charges bytes before reading malformed chains', async () => {
  const blob = await illustratedFastSave((view) => view.setUint32(3 * SECTOR + 4, 1, true));
  const file = new WordCompoundFile(new Uint8Array(await blob.arrayBuffer()));
  const path = ['ObjectPool', `_${OBJECT_ID}`];
  const readAttempts = file.optionalStreamReader(1, 16);
  const readBytes = file.optionalStreamReader(5, 2);
  for (const read of [readAttempts, readBytes]) {
    expect(read(path, '\x03META')).toBeUndefined();
    expect(read([], '\x03META')).toBeUndefined();
  }
  expect(file.getStream('\x03META')).toEqual(Uint8Array.of(8, 99));
});
