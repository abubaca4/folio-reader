import type { SaxesTagNS } from 'saxes';
import type { DocxPageGeometry } from '@/types/book';
import { wordAttribute } from './docxXml';
import type { Paragraph, ParagraphSheetStyle } from './documentTypes';

const FONT_STACKS = new Map([
  ['arial', 'Arial,sans-serif'],
  ['aptos', 'Aptos,Calibri,sans-serif'],
  ['calibri', 'Calibri,Arial,sans-serif'],
  ['cambria', 'Cambria,Georgia,serif'],
  ['courier new', "'Courier New',monospace"],
  ['georgia', 'Georgia,serif'],
  ['segoe ui', "'Segoe UI',sans-serif"],
  ['tahoma', 'Tahoma,sans-serif'],
  ['times new roman', "'Times New Roman','Liberation Serif',serif"],
  ['verdana', 'Verdana,sans-serif'],
]);

export interface SheetTypography {
  font?: string;
  size?: number;
  caps?: boolean;
}

export interface SheetParagraphFormat {
  line?: number;
  lineRule?: 'auto' | 'exact' | 'atLeast';
  left?: number;
  right?: number;
  indent?: number;
  before?: number;
  after?: number;
  rule?: number;
}

function integer(value: string | undefined, min: number, max: number): number | undefined {
  if (!value || !/^-?\d{1,5}$/.test(value)) return undefined;
  const number = Number(value);
  return number >= min && number <= max ? number : undefined;
}

export function readSheetTypography(format: SheetTypography, tag: SaxesTagNS): void {
  switch (tag.local) {
    case 'rFonts': {
      const family = wordAttribute(tag, 'ascii') ?? wordAttribute(tag, 'hAnsi');
      const font = family && FONT_STACKS.get(family.toLowerCase());
      if (font) format.font = font;
      break;
    }
    case 'sz': {
      const size = integer(wordAttribute(tag, 'val'), 2, 192);
      if (size !== undefined) format.size = size / 2;
      break;
    }
    case 'caps':
      format.caps = !['0', 'false', 'off'].includes(wordAttribute(tag, 'val') ?? '');
      break;
  }
}

export function readSheetParagraph(format: SheetParagraphFormat, tag: SaxesTagNS): void {
  switch (tag.local) {
    case 'ind':
      readIndent(format, tag);
      break;
    case 'spacing':
      readSpacing(format, tag);
      break;
    case 'bottom': {
      const value = wordAttribute(tag, 'val');
      const size = integer(wordAttribute(tag, 'sz'), 2, 96);
      if (value === 'none' || value === 'nil') format.rule = 0;
      else if (value === 'single' && size !== undefined) format.rule = size / 8;
      break;
    }
  }
}

function readIndent(format: SheetParagraphFormat, tag: SaxesTagNS): void {
  const left = integer(wordAttribute(tag, 'start') ?? wordAttribute(tag, 'left'), -7200, 14400);
  const right = integer(wordAttribute(tag, 'end') ?? wordAttribute(tag, 'right'), -7200, 14400);
  const hanging = integer(wordAttribute(tag, 'hanging'), 0, 7200);
  const firstLine = integer(wordAttribute(tag, 'firstLine'), 0, 7200);
  if (left !== undefined) format.left = left;
  if (right !== undefined) format.right = right;
  if (hanging !== undefined) format.indent = -hanging;
  else if (firstLine !== undefined) format.indent = firstLine;
}

function readSpacing(format: SheetParagraphFormat, tag: SaxesTagNS): void {
  const before = integer(wordAttribute(tag, 'before'), 0, 7200);
  const after = integer(wordAttribute(tag, 'after'), 0, 7200);
  const line = integer(wordAttribute(tag, 'line'), 1, 7200);
  const rule = wordAttribute(tag, 'lineRule');
  if (before !== undefined) format.before = before;
  if (after !== undefined) format.after = after;
  if (line !== undefined) format.line = line;
  if (rule === 'auto' || rule === 'exact' || rule === 'atLeast') format.lineRule = rule;
}

function autoLine(line: number): number {
  return Math.min(5, Math.max(0.5, (line * 1.15) / 240));
}

function lineHeight(format: SheetParagraphFormat): string | undefined {
  if (format.line === undefined) return undefined;
  if (format.lineRule === 'exact') return `${format.line / 20}pt`;
  if (format.lineRule === 'atLeast') return `max(1.15em,${format.line / 20}pt)`;
  return String(Number(autoLine(format.line).toFixed(4)));
}

export function blankLineHeight(format: SheetParagraphFormat, size = 12): number {
  const line = format.line ?? 240;
  const single = size * 1.15;
  const height =
    format.lineRule === 'exact'
      ? line / 20
      : format.lineRule === 'atLeast'
        ? Math.max(single, line / 20)
        : size * autoLine(line);
  return height + ((format.before ?? 0) + (format.after ?? 0)) / 20 + (format.rule ?? 0);
}

export function runProperties(format: SheetTypography, base: SheetTypography): string {
  const props: string[] = [];
  addTypography(props, '--docx-run', format, base);
  return props.length ? ` data-docx-run style="${props.join(';')}"` : '';
}

function addTypography(
  props: string[],
  prefix: string,
  format: SheetTypography,
  base: SheetTypography
): void {
  if (format.font !== undefined && format.font !== base.font)
    props.push(`${prefix}-font:${format.font}`);
  if (format.size !== undefined && format.size !== base.size)
    props.push(`${prefix}-size:${format.size}pt`);
  if (format.caps !== undefined && format.caps !== base.caps)
    props.push(`${prefix}-case:${format.caps ? 'uppercase' : 'none'}`);
}

function paragraphProperties(
  format: SheetParagraphFormat,
  typography: SheetTypography,
  gap: number
): string[] {
  const props: string[] = [];
  addTypography(props, '--docx', typography, {});
  const line = lineHeight(format);
  if (line) props.push(`--docx-line:${line}`);
  for (const key of ['left', 'right', 'indent', 'before', 'after'] as const) {
    const value = format[key];
    if (value !== undefined) props.push(`--docx-${key}:${value / 20}pt`);
  }
  if (format.rule !== undefined) props.push(`--docx-rule:${format.rule}pt`);
  if (gap) props.push(`--docx-gap:${Number(gap.toFixed(3))}pt`);
  return props;
}

export function sheetParagraphAttributes(
  paragraph: Paragraph,
  { format, typography, alignment }: ParagraphSheetStyle,
  gap: number,
  {
    explicitAlignment,
    listIndent,
    canMarkShort,
  }: {
    explicitAlignment?: Paragraph['alignment'];
    listIndent?: SheetParagraphFormat;
    canMarkShort?: boolean;
  }
): string {
  const layout = listIndent ? { ...format, ...listIndent, ...paragraph.sheet } : format;
  const blank = !paragraph.sheetVisible && paragraph.pendingPageBreak === undefined;
  const props = paragraphProperties(
    layout,
    blank ? { ...typography, ...paragraph.markTypography } : typography,
    gap
  );
  if (explicitAlignment) props.unshift(`text-align:${explicitAlignment}`);
  else if (alignment) props.unshift(`--docx-align:${alignment}`);
  const short =
    canMarkShort && paragraph.sheetVisible && paragraph.sheetSimple && paragraph.charCount <= 100;
  const list = listIndent && (layout.left ?? 0) > 0 ? ' data-docx-list-indent' : '';
  const marker = ` data-docx-p${blank ? ' data-docx-blank' : ''}${short ? ' data-docx-short' : ''}${list}`;
  return marker + (props.length ? ` style="${props.join(';')}"` : '');
}

export class DocxPageLayout {
  geometry: DocxPageGeometry | undefined;
  private section: Partial<DocxPageGeometry> | undefined;

  startSection(): void {
    if (!this.geometry) this.section = {};
  }

  read(tag: SaxesTagNS): void {
    if (!this.section) return;
    if (tag.local === 'pgSz') {
      this.section.width = integer(wordAttribute(tag, 'w'), 1440, 31680);
      this.section.height = integer(wordAttribute(tag, 'h'), 1440, 31680);
    } else if (tag.local === 'pgMar') {
      for (const edge of ['top', 'right', 'bottom', 'left'] as const)
        this.section[edge] = integer(wordAttribute(tag, edge), 0, 31680);
    }
  }

  endSection(): void {
    if (!this.section) return;
    const { width, height, top, right, bottom, left } = this.section;
    this.section = undefined;
    if (
      width !== undefined &&
      height !== undefined &&
      top !== undefined &&
      right !== undefined &&
      bottom !== undefined &&
      left !== undefined &&
      width - left - right >= 720 &&
      height - top - bottom >= 720
    )
      this.geometry = { width, height, top, right, bottom, left };
  }
}
