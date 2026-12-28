import type { FileEntry } from '@zip.js/zip.js';
import type { SaxesTagNS } from 'saxes';
import { createDocxXmlParser, isWordName, readDocxXml, wordAttribute } from './docxXml';
import {
  readSheetParagraph,
  readSheetTypography,
  type SheetParagraphFormat,
  type SheetTypography,
} from './docxLayout';

export interface RunFormat extends SheetTypography {
  style?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  vertical?: 'sup' | 'sub' | 'baseline';
}

export interface ParagraphFormat {
  outline?: number;
  tocLevel?: number;
  alignment?: 'left' | 'right' | 'center' | 'justify';
  numId?: string;
  numLevel?: number;
  pageBreakBefore?: boolean;
  sheet: SheetParagraphFormat;
}

export interface DocxStyle extends ParagraphFormat {
  parent?: string;
  name?: string;
  run: RunFormat;
}

export interface DocxStyles {
  definitions: Map<string, DocxStyle>;
  defaults: DocxStyle;
  defaultParagraph?: string;
}

export function formatText(html: string, format: RunFormat, sheetMarkup: string): string {
  if (sheetMarkup) html = `<span${sheetMarkup}>${html}</span>`;
  if (format.vertical === 'sub' || format.vertical === 'sup')
    html = `<${format.vertical}>${html}</${format.vertical}>`;
  if (format.bold) html = `<strong>${html}</strong>`;
  if (format.italic) html = `<em>${html}</em>`;
  if (format.underline) html = `<u>${html}</u>`;
  if (format.strike) html = `<s>${html}</s>`;
  return html;
}

export function readParagraphProperty(format: ParagraphFormat, tag: SaxesTagNS): void {
  readSheetParagraph(format.sheet, tag);
  const value = wordAttribute(tag, 'val');
  if (tag.local === 'pageBreakBefore') format.pageBreakBefore = propertyEnabled(value);
  if (tag.local === 'outlineLvl' && value && /^\d$/.test(value)) format.outline = Number(value);
  if (tag.local === 'numId') format.numId = value;
  if (tag.local === 'ilvl' && value && /^[0-8]$/.test(value)) format.numLevel = Number(value);
  if (tag.local === 'jc') {
    if (value === 'center' || value === 'left' || value === 'right') format.alignment = value;
    else if (value === 'both') format.alignment = 'justify';
  }
}

function propertyEnabled(value: string | undefined): boolean {
  return value !== '0' && value !== 'false' && value !== 'off';
}

export function readRunProperty(format: RunFormat, tag: SaxesTagNS): void {
  readSheetTypography(format, tag);
  const value = wordAttribute(tag, 'val');
  const enabled = propertyEnabled(value);
  switch (tag.local) {
    case 'rStyle':
      format.style = value;
      break;
    case 'b':
      format.bold = enabled;
      break;
    case 'i':
      format.italic = enabled;
      break;
    case 'u':
      format.underline = enabled && value !== 'none';
      break;
    case 'strike':
    case 'dstrike':
      format.strike = enabled;
      break;
    case 'vertAlign':
      if (value === 'superscript') format.vertical = 'sup';
      else if (value === 'subscript') format.vertical = 'sub';
      else if (value === 'baseline') format.vertical = 'baseline';
      break;
  }
}

function outlineFromName(name: string): number | undefined {
  const level = name.match(/^heading\s*([1-9])$/i)?.[1];
  return level ? Number(level) - 1 : undefined;
}

function tocLevelFromName(name: string): number | undefined {
  const level = name.match(/^toc\s*([1-9])$/i)?.[1];
  return level ? Number(level) - 1 : undefined;
}

export async function readDocxStyles(
  entry: FileEntry | undefined,
  signal?: AbortSignal
): Promise<DocxStyles> {
  const styles: DocxStyles = { definitions: new Map(), defaults: { run: {}, sheet: {} } };
  if (!entry) return styles;
  const parser = createDocxXmlParser();
  const stack: string[] = [];
  let style: DocxStyle | undefined;
  let styleId: string | undefined;
  parser.on('opentag', (tag) => {
    const parent = stack.at(-1);
    const name = isWordName(tag.uri) ? tag.local : '';
    stack.push(name);
    if (name === 'style' && parent === 'styles') {
      styleId = wordAttribute(tag, 'styleId');
      style = { run: {}, sheet: {} };
      if (styleId && wordAttribute(tag, 'type') === 'paragraph' && isDefaultStyle(tag))
        styles.defaultParagraph = styleId;
    } else if (name) {
      readStyleProperty(style ?? styles.defaults, stack, tag);
    }
  });
  parser.on('closetag', () => {
    if (stack.pop() !== 'style' || stack.at(-1) !== 'styles') return;
    if (style && styleId) {
      style.outline ??= outlineFromName(style.name ?? styleId);
      style.tocLevel = tocLevelFromName(style.name ?? styleId);
      styles.definitions.set(styleId, style);
    }
    style = undefined;
    styleId = undefined;
  });
  await readDocxXml(entry, parser, { signal });
  return styles;
}

function isDefaultStyle(tag: SaxesTagNS): boolean {
  return ['1', 'true', 'on'].includes(wordAttribute(tag, 'default') ?? '');
}

function readStyleProperty(style: DocxStyle, path: string[], tag: SaxesTagNS): void {
  const parent = path.at(-2);
  const group = path.at(-3);
  if (parent === 'style' && tag.local === 'name') style.name = wordAttribute(tag, 'val');
  else if (parent === 'style' && tag.local === 'basedOn') style.parent = wordAttribute(tag, 'val');
  else if (
    (parent === 'pPr' && (group === 'style' || group === 'pPrDefault')) ||
    (group === 'pPr' && (parent === 'numPr' || parent === 'pBdr'))
  )
    readParagraphProperty(style, tag);
  else if (parent === 'rPr' && (group === 'style' || group === 'rPrDefault'))
    readRunProperty(style.run, tag);
}

export function resolveDocxStyle(styles: Map<string, DocxStyle>, id: string): DocxStyle {
  const chain: DocxStyle[] = [];
  const seen = new Set<string>();
  let current: string | undefined = id;
  while (current && !seen.has(current)) {
    seen.add(current);
    const style = styles.get(current);
    if (!style) break;
    chain.push(style);
    current = style.parent;
  }
  const resolved: DocxStyle = { run: {}, sheet: {} };
  for (const style of chain.reverse()) {
    if (style.outline !== undefined) resolved.outline = style.outline;
    if (style.tocLevel !== undefined) resolved.tocLevel = style.tocLevel;
    if (style.alignment !== undefined) resolved.alignment = style.alignment;
    if (style.numId !== undefined) resolved.numId = style.numId;
    if (style.numLevel !== undefined) resolved.numLevel = style.numLevel;
    if (style.pageBreakBefore !== undefined) resolved.pageBreakBefore = style.pageBreakBefore;
    Object.assign(resolved.run, style.run);
    Object.assign(resolved.sheet, style.sheet);
  }
  resolved.outline ??= outlineFromName(id);
  resolved.tocLevel ??= tocLevelFromName(id);
  return resolved;
}
