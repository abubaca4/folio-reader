import { SaxesParser, type SaxesTagNS } from 'saxes';
import { MAX_DIMENSION, MAX_PIXELS, MAX_SVG_BYTES } from './metafileLimits';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const PNG_URL = 'data:image/png;base64,';
const DRAWABLES = new Set(['ellipse', 'image', 'path', 'polygon', 'polyline', 'rect', 'text']);
const CONTAINERS = new Set([
  'clipPath',
  'defs',
  'g',
  'linearGradient',
  'mask',
  'pattern',
  'stop',
  'tspan',
]);
const ATTRIBUTES = new Set([
  'clip-path',
  'clip-rule',
  'color-interpolation',
  'cx',
  'cy',
  'd',
  'direction',
  'dominant-baseline',
  'dy',
  'fill',
  'fill-rule',
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'gradientTransform',
  'gradientUnits',
  'height',
  'id',
  'image-rendering',
  'mask',
  'mask-type',
  'maskUnits',
  'offset',
  'opacity',
  'patternTransform',
  'patternUnits',
  'points',
  'preserveAspectRatio',
  'rx',
  'ry',
  'spreadMethod',
  'stop-color',
  'stroke',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-width',
  'text-anchor',
  'text-decoration',
  'transform',
  'unicode-bidi',
  'viewBox',
  'width',
  'x',
  'x1',
  'x2',
  'y',
  'y1',
  'y2',
]);
const PAINT_ATTRIBUTES = new Set(['clip-path', 'fill', 'mask', 'stroke']);
const MAX_ELEMENTS = 12_000;
const MAX_DEPTH = 64;

function reject(): never {
  throw new Error('Unsupported metafile SVG');
}

function checkedPixels(width: number, height: number) {
  if (!(width > 0 && width <= MAX_DIMENSION && height > 0 && height <= MAX_DIMENSION)) reject();
  return Math.ceil(width) * Math.ceil(height);
}

function pngPixels(value: string) {
  if (!value.startsWith(PNG_URL)) reject();
  const encoded = value.slice(PNG_URL.length);
  if (encoded.length < 32 || encoded.length % 4 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded))
    reject();
  const header = atob(encoded.slice(0, 32));
  if (header.slice(0, 16) !== '\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR') reject();
  const dimensions = new DataView(
    Uint8Array.from(header.slice(16), (ch) => ch.charCodeAt(0)).buffer
  );
  return checkedPixels(dimensions.getUint32(0), dimensions.getUint32(4));
}

function safeAttribute(name: string, value: string) {
  if (!ATTRIBUTES.has(name) || /[\\@]/.test(value)) return false;
  if (PAINT_ATTRIBUTES.has(name) && /[()]/.test(value))
    return /^(?:url\(#(?:clip|mask|paint)\d+\)|rgba\(\d{1,3},\d{1,3},\d{1,3},[01]\.\d{3}\))$/.test(
      value
    );
  return !/url\s*\(/i.test(value);
}

function validateAttributes({ name, attributes }: SaxesTagNS, isRoot: boolean) {
  let pixels = 0;
  for (const { name: attr, value, uri } of Object.values(attributes)) {
    if (isRoot && attr === 'xmlns' && uri === XMLNS_NS && value === SVG_NS) continue;
    if (uri) reject();
    if (attr === 'href' && name === 'image') {
      pixels += pngPixels(value);
    } else if (!safeAttribute(attr, value)) {
      reject();
    }
  }
  if (name === 'image' && !pixels) reject();
  return pixels;
}

function validateXml(svg: string) {
  const parser = new SaxesParser({ xmlns: true, position: false });
  let elements = 0;
  let depth = 0;
  let defsDepth = 0;
  let pixels = 0;
  let drawable = false;
  parser.on('doctype', reject);
  parser.on('processinginstruction', reject);
  parser.on('opentag', (tag) => {
    const { name, uri, attributes } = tag;
    if (uri !== SVG_NS || ++elements > MAX_ELEMENTS || ++depth > MAX_DEPTH) reject();
    if (depth === 1) {
      if (name !== 'svg') reject();
      pixels = checkedPixels(Number(attributes.width?.value), Number(attributes.height?.value));
    } else if (!DRAWABLES.has(name) && !CONTAINERS.has(name)) {
      reject();
    }
    if (name === 'defs' && !defsDepth) defsDepth = depth;
    if (DRAWABLES.has(name) && !defsDepth) drawable = true;
    pixels += validateAttributes(tag, depth === 1);
    if (pixels > MAX_PIXELS) reject();
  });
  parser.on('closetag', () => {
    if (defsDepth === depth) defsDepth = 0;
    depth--;
  });
  parser.write(svg).close();
  return drawable;
}

export function validatedSvg(svg: string): Blob | undefined {
  if (!svg.startsWith('<svg ') || svg.length > MAX_SVG_BYTES) return;
  try {
    if (!validateXml(svg)) return;
    const blob = new Blob([svg], { type: 'image/svg+xml' });
    if (blob.size <= MAX_SVG_BYTES) return blob;
  } catch {
    return undefined;
  }
}
