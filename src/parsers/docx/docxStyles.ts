import type { FileEntry } from '@zip.js/zip.js';
import type { SaxesTagNS } from 'saxes';
import { createDocxXmlParser, isWordName, readDocxXml, wordAttribute } from './docxXml';

export interface RunFormat {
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
}

interface DocxStyle extends ParagraphFormat {
  parent?: string;
  name?: string;
  run: RunFormat;
}

export function readParagraphProperty(format: ParagraphFormat, tag: SaxesTagNS): void {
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
): Promise<Map<string, DocxStyle>> {
  const styles = new Map<string, DocxStyle>();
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
      style = { run: {} };
    } else if (style && name) {
      if (parent === 'style' && name === 'name') style.name = wordAttribute(tag, 'val');
      if (parent === 'style' && name === 'basedOn') style.parent = wordAttribute(tag, 'val');
      if (parent === 'pPr' || parent === 'numPr') readParagraphProperty(style, tag);
      if (parent === 'rPr') readRunProperty(style.run, tag);
    }
  });
  parser.on('closetag', () => {
    if (stack.pop() !== 'style' || !style || !styleId) return;
    style.outline ??= outlineFromName(style.name ?? styleId);
    style.tocLevel = tocLevelFromName(style.name ?? styleId);
    styles.set(styleId, style);
    style = undefined;
    styleId = undefined;
  });
  await readDocxXml(entry, parser, { signal });
  return styles;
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
  const resolved: DocxStyle = { run: {} };
  for (const style of chain.reverse()) {
    if (style.outline !== undefined) resolved.outline = style.outline;
    if (style.tocLevel !== undefined) resolved.tocLevel = style.tocLevel;
    if (style.alignment !== undefined) resolved.alignment = style.alignment;
    if (style.numId !== undefined) resolved.numId = style.numId;
    if (style.numLevel !== undefined) resolved.numLevel = style.numLevel;
    if (style.pageBreakBefore !== undefined) resolved.pageBreakBefore = style.pageBreakBefore;
    Object.assign(resolved.run, style.run);
  }
  resolved.outline ??= outlineFromName(id);
  resolved.tocLevel ??= tocLevelFromName(id);
  return resolved;
}
