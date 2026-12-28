import { SaxesParser } from 'saxes';

const MAX_SVG_CHARS = 256 * 1024;
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const SVG_ELEMENTS = new Set([
  'svg',
  'style',
  'title',
  'defs',
  'g',
  'marker',
  'rect',
  'circle',
  'ellipse',
  'line',
  'path',
  'polygon',
  'polyline',
  'text',
  'tspan',
]);

function safeAttribute(name: string, value: string) {
  if (/^(on|href$|src$)|:(?:href|src)$/i.test(name)) return false;
  if (name.startsWith('data-')) return true;
  if (/[\\@]/.test(value)) return false;
  return !/url\s*\(/i.test(value) || /^url\(#[\w-]+\)$/.test(value);
}

function safeSvg(svg: string): string | undefined {
  if (!svg.startsWith('<svg ') || svg.length > MAX_SVG_CHARS) return;
  // The renderer uses system fonts if its optional webfont imports are absent.
  const local = svg.replace(
    /^\s*@import url\('https:\/\/fonts\.googleapis\.com\/[^'\r\n]*'\);/gm,
    ''
  );
  const parser = new SaxesParser({ xmlns: true });
  const reject = () => {
    throw new Error('Unsupported Mermaid SVG');
  };
  let style: string | undefined;
  function collectStyle(text: string) {
    if (style !== undefined) style += text;
  }
  parser.on('doctype', reject);
  parser.on('processinginstruction', reject);
  parser.on('text', collectStyle);
  parser.on('cdata', collectStyle);
  parser.on('opentag', ({ name, uri, attributes }) => {
    if (style !== undefined || uri !== SVG_NAMESPACE || !SVG_ELEMENTS.has(name)) reject();
    if (name === 'style') style = '';
    for (const { name, value } of Object.values(attributes)) {
      if (!safeAttribute(name, value)) reject();
    }
  });
  parser.on('closetag', ({ name }) => {
    if (name !== 'style') return;
    if (/[\\@]|url\s*\(/i.test(style ?? '')) reject();
    style = undefined;
  });
  parser.write(local).close();
  return local;
}

function restoreGlobal(name: 'self' | 'document', descriptor?: PropertyDescriptor) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else Reflect.deleteProperty(globalThis, name);
}

let mermaid: Promise<typeof import('beautiful-mermaid')> | undefined;

async function loadMermaid() {
  if (typeof document !== 'undefined') return import('beautiful-mermaid');
  // ELK's bundled fake worker must take its module path during initialization.
  const documentProperty = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });
  try {
    return await import('beautiful-mermaid');
  } finally {
    restoreGlobal('document', documentProperty);
  }
}

export async function renderMermaidSvg(source: string): Promise<string | undefined> {
  try {
    const { renderMermaidSVG } = await (mermaid ??= loadMermaid());
    const self = Object.getOwnPropertyDescriptor(globalThis, 'self');
    const documentProperty = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const setTimeout = globalThis.setTimeout;
    try {
      // Reuse the fake-worker environment if ELK initializes lazily during rendering.
      if (typeof document === 'undefined') {
        Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });
      }
      Object.defineProperty(globalThis, 'self', {
        value: globalThis,
        writable: true,
        configurable: true,
      });
      return safeSvg(renderMermaidSVG(source, { font: 'Arial' }));
    } finally {
      restoreGlobal('self', self);
      restoreGlobal('document', documentProperty);
      globalThis.setTimeout = setTimeout;
    }
  } catch {
    return undefined;
  }
}
