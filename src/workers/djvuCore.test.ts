import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { djvuRenderDpi, DjvuSource } from './djvuCore';
import { DjvuTextSource } from './djvuTextSource';

vi.mock('djvu-rs', () => import('../../node_modules/djvu-rs/scalar/djvu_rs.js'));
vi.mock('../../node_modules/djvu-rs/scalar/djvu_rs_bg.wasm?url', () => ({
  default: readFileSync('node_modules/djvu-rs/scalar/djvu_rs_bg.wasm'),
}));

function chunk(type: string, payload: Buffer) {
  const bytes = Buffer.alloc(8 + payload.length + (payload.length % 2));
  bytes.write(type);
  bytes.writeUInt32BE(payload.length, 4);
  bytes.set(payload, 8);
  return bytes;
}

function form(type: string, chunks: Buffer[]) {
  return chunk('FORM', Buffer.concat([Buffer.from(type), ...chunks]));
}

const info = chunk('INFO', Buffer.from([0, 100, 0, 80, 25, 0, 44, 1, 22, 5]));
const text = chunk('TXTa', Buffer.concat([Buffer.from([0, 0, 5]), Buffer.from('hello')]));
const page = form('DJVU', [info, text]);

it('reads a rotated single-page DjVu and returns a bounded display bitmap', async () => {
  const source = await DjvuSource.open(new Blob([Buffer.from('AT&T'), page]));
  expect(source.numPages).toBe(1);
  const dimensions = await source.getPage(0);
  expect(dimensions).toEqual({ width: 80, height: 100, dpi: 300 });
  const bitmap = await source.render(0, dimensions, 40, 50);
  expect(bitmap).toMatchObject({ width: 40, height: 50 });
  expect(bitmap.pixels.byteLength).toBe(40 * 50 * 4);
  expect(await source.getText(0)).toMatchObject({ plain: 'hello' });
  expect(djvuRenderDpi({ width: 7263, height: 4784, dpi: 600 }, 8000, 8000)).toBe(249);
});

it('finds OCR through bundled component offsets without reading a scan payload', async () => {
  const shared = form('DJVI', []);
  const encodedScan = chunk('BG44', Buffer.alloc(300_000));
  const scannedPage = form('DJVU', [info, encodedScan, text]);
  const directory = Buffer.from([0x81, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const firstOffset = 16 + chunk('DIRM', directory).length;
  directory.writeUInt32BE(firstOffset, 3);
  directory.writeUInt32BE(firstOffset + shared.length, 7);
  directory.writeUInt32BE(firstOffset + shared.length + scannedPage.length, 11);
  const blob = new Blob([
    Buffer.from('AT&T'),
    form('DJVM', [chunk('DIRM', directory), shared, scannedPage, form('DJVU', [info])]),
  ]);
  const slice = vi.spyOn(blob, 'slice');
  const source = new DjvuTextSource(blob);
  expect(await source.readPage(0)).toEqual(
    new Uint8Array(Buffer.concat([Buffer.from('AT&T'), page]))
  );
  expect(await source.readPage(1)).toBeUndefined();
  expect(slice.mock.calls.every(([start = 0, end = blob.size]) => end - start < 32)).toBe(true);
});
