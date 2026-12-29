import { readFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
import { initSync, metafileToSvg } from '../../../vendor/metafile-rs/metafile_wasm.js';
import { renderMetafileSvg } from './metafileSvg';
import { validatedSvg } from './validateSvg';

beforeAll(() => {
  const wasm = readFileSync('vendor/metafile-rs/metafile_wasm_bg.wasm');
  initSync({ module: wasm });
});

function wmf(placeable: boolean, offset = false, setup: number[] = []) {
  const [x, y, dy] = offset ? [-150, -30, -100] : [0, 0, 100];
  const origin = [5, 0, 0x020b, y, x];
  const extent = [5, 0, 0x020c, dy, 100];
  const rect = [7, 0, 0x041b, y + dy * 0.8, x + 90, y + dy * 0.1, x + 20];
  const records = [...setup, ...origin, ...extent, ...rect, 3, 0, 0];
  const header = [1, 9, 0x0300, records.length + 9, 0, 0, 7, 0, 0];
  const placeableHeader = [
    0xcdd7,
    0x9ac6,
    0,
    x,
    Math.min(y, y + dy),
    x + 100,
    Math.max(y, y + dy),
    96,
    0,
    0,
  ];
  placeableHeader.push(placeableHeader.reduce((sum, word) => sum ^ word, 0));
  const words = [...(placeable ? placeableHeader : []), ...header, ...records];
  const bytes = new ArrayBuffer(words.length * 2);
  const view = new DataView(bytes);
  words.forEach((value, index) => view.setUint16(index * 2, value, true));
  return new Blob([bytes], { type: 'image/wmf' });
}

function emf(records: number[][] = []) {
  const setup = records.flat();
  const bounds = [1, 88, 0, 0, 100, 100, 0, 0, 2646, 2646];
  const header = [0x464d4520, 0x10000, 132 + setup.length * 4, 3 + records.length, 1];
  const device = [0, 0, 0, 96, 96, 25, 25];
  const rect = [43, 24, 20, 10, 90, 80];
  const eof = [14, 20, 0, 0, 20];
  const words = [...bounds, ...header, ...device, ...setup, ...rect, ...eof];
  const bytes = new ArrayBuffer(words.length * 4);
  const view = new DataView(bytes);
  words.forEach((value, index) => view.setUint32(index * 4, value, true));
  return new Blob([bytes], { type: 'image/emf' });
}

it.each([
  ['raw WMF', wmf(false), '<rect'],
  ['placeable WMF', wmf(true), '<rect'],
  ['EMF', emf(), '<path d="M 20 10 L 90 10 L 90 80 L 20 80 Z"'],
] as const)('renders a rectangle from %s with real WebAssembly', async (_name, input, shape) => {
  const svg = await renderMetafileSvg(input);
  expect(svg?.type).toBe('image/svg+xml');
  expect(await svg?.text()).toContain(shape);
});

it.each([
  ['directly', []],
  ['after SetBkColor', [5, 0, 0x0201, 0x1234, 0x56]],
  ['after SetMapMode MM_TEXT', [4, 0, 0x0103, 1]],
] as const)('aligns the inverted placeable WMF window set %s', async (_label, setup) => {
  const svg = await renderMetafileSvg(wmf(true, true, [...setup]));
  expect(await svg?.text()).toContain('viewBox="0 -100 100 100"');
});

const emfExtent = [9, 16, 200, 300];

it.each([
  ['implicit', []],
  ['explicit', [[17, 12, 1]]],
] as const)('preserves one-to-one mapping for %s EMF text mode', async (_label, setup) => {
  const svg = await renderMetafileSvg(emf([...setup.map((record) => [...record]), emfExtent]));
  expect(await svg?.text()).toContain('<path d="M 20 10 L 90 10 L 90 80 L 20 80 Z"');
});

it('preserves other EMF mapping modes', async () => {
  const input = emf([[17, 12, 8], emfExtent]);
  const baseline = metafileToSvg(new Uint8Array(await input.arrayBuffer())) as { svg: string };
  const result = await renderMetafileSvg(input);
  expect(await result?.text()).toBe(baseline.svg);
});

it('skips malformed and mislabeled input', async () => {
  expect(await renderMetafileSvg(new Blob(['bad'], { type: 'image/wmf' }))).toBeUndefined();
  expect(await renderMetafileSvg(new Blob([emf()], { type: 'image/wmf' }))).toBeUndefined();
});

const svg = (fragment: string, attributes = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" ${attributes}>${fragment}</svg>`;
const rectangle = '<rect width="100" height="100"/>';

it('accepts local SVG paint and PNG bitmap references', () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
  expect(
    validatedSvg(
      svg(
        `<defs><clipPath id="clip1">${rectangle}</clipPath></defs><image clip-path="url(#clip1)" href="data:image/png;base64,${png}"/><rect fill="rgba(10,20,30,0.250)"/>`
      )
    )?.type
  ).toBe('image/svg+xml');
});

it.each([
  '',
  '<defs><clipPath id="clip1"><rect/></clipPath></defs>',
  '<script>alert(1)</script><rect/>',
  '<foreignObject><rect/></foreignObject>',
  '<rect onload="a()"/>',
  '<rect style="fill:red"/>',
  '<rect fill="url(https://example.test/a.svg#paint)"/>',
  '<rect fill="u&#x72;l(https://example.test/a.svg#paint)"/>',
  '<rect fill="u\\72 l(https://example.test/a.svg#paint)"/>',
  '<image href="https://example.test/image.png"/>',
  '<image href="data:image/svg+xml;base64,PHN2Zy8+"/>',
  '<image href="data:image/png;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"/>',
  '<?xml-stylesheet href="https://example.test/s.css"?><rect/>',
  '<g><rect></g>',
  '<svg><rect/></svg>',
])('rejects unsupported SVG content %s', (fragment) => {
  expect(validatedSvg(svg(fragment))).toBeUndefined();
});

it('rejects declarations, oversized output and invalid dimensions', () => {
  expect(validatedSvg(`<!DOCTYPE svg>${svg(rectangle)}`)).toBeUndefined();
  expect(validatedSvg(svg(`<text>${'x'.repeat(2 * 1024 * 1024)}</text>`))).toBeUndefined();
  expect(validatedSvg(svg(rectangle).replace('width="100"', 'width="4200"'))).toBeUndefined();
});
