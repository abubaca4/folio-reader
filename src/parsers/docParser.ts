import type { BookMetadata } from '@/types/book';
import { WordCompoundFile, wordView } from './legacyWordCompound';
import {
  rasterType,
  saveWordBook,
  WordStyle,
  type WordBlock,
  type WordImage,
  type WordRun,
} from './legacyWordBook';
import type { BookFormatParser, ParseContext } from './core/contracts';

interface TextPiece {
  offset: number;
  charBytes: number;
  length: number;
}

interface PropertyRange {
  start: number;
  end: number;
  properties: Uint8Array;
  style?: number;
}

const BYTE_LENGTHS = [1, 1, 2, 4, 2, 2, 0, 3] as const;
const TOGGLE_STYLES = new Map([
  [0x0835, WordStyle.Bold],
  [0x0836, WordStyle.Italic],
  [0x0837, WordStyle.Strike],
  [0x0853, WordStyle.Strike],
  [0x2a3e, WordStyle.Underline],
]);
const UNICODE = new TextDecoder('utf-16le', { ignoreBOM: true });
const ANSI = new TextDecoder('windows-1252', { ignoreBOM: true });

function invalidDoc(): never {
  throw new Error('Invalid Word document structure');
}

// The FIB identifies the table stream and the locations of its indexed records.
function readFib(doc: Uint8Array) {
  if (doc.length < 34) invalidDoc();
  const view = wordView(doc);
  if (view.getUint16(0, true) !== 0xa5ec || view.getUint16(2, true) < 0xc1) {
    throw new Error('Unsupported DOC version');
  }
  const flags = view.getUint16(10, true);
  if (flags & 0x8100) throw new Error('Encrypted DOC files are unsupported');
  const longs = 34 + view.getUint16(32, true) * 2;
  if (longs + 2 > doc.length || view.getUint16(longs, true) < 4) invalidDoc();
  const pairs = longs + 2 + view.getUint16(longs, true) * 4;
  if (pairs + 2 > doc.length) invalidDoc();
  const pairCount = view.getUint16(pairs, true);
  if (pairs + 2 + pairCount * 8 > doc.length) invalidDoc();
  return {
    tableName: flags & 0x0200 ? '1Table' : '0Table',
    textLength: view.getUint32(longs + 14, true),
    tableRecord(table: Uint8Array, index: number): Uint8Array {
      if (index >= pairCount) return new Uint8Array();
      const offset = view.getUint32(pairs + 2 + index * 8, true);
      const length = view.getUint32(pairs + 6 + index * 8, true);
      if (length === 0) return new Uint8Array();
      if (offset + length > table.length) invalidDoc();
      return table.subarray(offset, offset + length);
    },
  };
}

// MS-DOC CLX maps logical text positions to the byte ranges of saved pieces.
function readTextPieces(clx: Uint8Array, textLength: number, docLength: number): TextPiece[] {
  if (textLength === 0) return [];
  if (textLength > docLength) invalidDoc();
  const view = wordView(clx);
  let offset = 0;
  while (clx[offset] === 1 && offset + 3 <= clx.length)
    offset += 3 + view.getUint16(offset + 1, true);
  if (clx[offset] !== 2 || offset + 5 > clx.length) invalidDoc();
  const length = view.getUint32(offset + 1, true);
  const count = (length - 4) / 12;
  const cpOffset = offset + 5;
  const pieceOffset = cpOffset + (count + 1) * 4;
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    cpOffset + length > clx.length ||
    view.getUint32(cpOffset, true) !== 0 ||
    view.getUint32(cpOffset + count * 4, true) < textLength
  )
    invalidDoc();

  const pieces: TextPiece[] = [];
  for (let index = 0; index < count; index++) {
    const start = view.getUint32(cpOffset + index * 4, true);
    if (start >= textLength) break;
    const end = Math.min(textLength, view.getUint32(cpOffset + (index + 1) * 4, true));
    const position = view.getUint32(pieceOffset + index * 8 + 2, true);
    const charBytes = position & 0x40000000 ? 1 : 2;
    const fileOffset = charBytes === 1 ? (position & 0x3fffffff) / 2 : position & 0x3fffffff;
    if (
      !Number.isInteger(fileOffset) ||
      end < start ||
      fileOffset + (end - start) * charBytes > docLength
    )
      invalidDoc();
    if (end > start) pieces.push({ offset: fileOffset, charBytes, length: end - start });
  }
  return pieces;
}

function* readSprms(bytes: Uint8Array): Generator<[number, Uint8Array]> {
  const view = wordView(bytes);
  let offset = 0;
  while (offset + 2 <= bytes.length) {
    const opcode = view.getUint16(offset, true);
    offset += 2;
    let length: number = BYTE_LENGTHS[opcode >>> 13]!;
    if (length === 0) {
      if (offset >= bytes.length) break;
      if (opcode === 0xd606 || opcode === 0xd608) {
        if (offset + 2 > bytes.length) break;
        length = view.getUint16(offset, true) - 1;
        offset += 2;
      } else {
        length = bytes[offset++]!;
      }
    }
    if (length < 0 || offset + length > bytes.length) break;
    yield [opcode, bytes.subarray(offset, offset + length)];
    offset += length;
  }
}

function readPropertyRanges(
  doc: Uint8Array,
  pageTable: Uint8Array,
  paragraph: boolean
): PropertyRange[] {
  const count = (pageTable.length - 4) / 8;
  if (!Number.isInteger(count) || count < 1) return [];
  const table = wordView(pageTable);
  const ranges: PropertyRange[] = [];
  const seen = new Set<number>();
  for (let index = 0; index < count; index++) {
    const pageStart = (table.getUint32((count + 1 + index) * 4, true) & 0x003fffff) * 512;
    if (pageStart + 512 > doc.length || seen.has(pageStart)) continue;
    seen.add(pageStart);
    const page = doc.subarray(pageStart, pageStart + 512);
    const view = wordView(page);
    const entries = page[511]!;
    const stride = paragraph ? 13 : 1;
    const positionsLength = (entries + 1) * 4;
    const propertiesStart = positionsLength + entries * stride;
    if (propertiesStart >= 511) continue;
    for (let entry = 0; entry < entries; entry++) {
      const start = view.getUint32(entry * 4, true);
      const end = view.getUint32((entry + 1) * 4, true);
      const offset = page[positionsLength + entry * stride]! * 2;
      if (start >= end || offset < propertiesStart || offset >= 511) continue;
      const byteLength = page[offset]!;
      if (!paragraph && offset + 1 + byteLength <= 511) {
        ranges.push({ start, end, properties: page.subarray(offset + 1, offset + 1 + byteLength) });
      } else if (paragraph) {
        const payloadStart = offset + (byteLength ? 1 : 2);
        const payloadLength = byteLength ? byteLength * 2 - 1 : page[offset + 1]! * 2;
        if (payloadLength < 2 || payloadStart + payloadLength > 511) continue;
        ranges.push({
          start,
          end,
          style: view.getUint16(payloadStart, true),
          properties: page.subarray(payloadStart + 2, payloadStart + payloadLength),
        });
      }
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

function findRange(ranges: PropertyRange[], offset: number): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle]!.start <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function headingAt(ranges: PropertyRange[], offset: number): number | undefined {
  const range = ranges[findRange(ranges, offset) - 1];
  if (!range || range.end <= offset) return undefined;
  if (range.style && range.style <= 9) return range.style;
  for (const [opcode, operand] of readSprms(range.properties)) {
    if (opcode === 0x2640 && operand[0]! < 9) return operand[0]! + 1;
  }
  return undefined;
}

function inlinePicture(data: Uint8Array | undefined, offset: number): WordImage | undefined {
  if (!data || offset + 68 > data.length) return undefined;
  const view = wordView(data);
  const limit = offset + view.getUint32(offset, true);
  const headerSize = view.getUint16(offset + 4, true);
  const format = view.getUint16(offset + 6, true);
  if (limit > data.length || headerSize < 68 || offset + headerSize >= limit) return undefined;
  let pos = offset + headerSize;
  if (format === 0x66) pos += 1 + data[pos]!;

  // The shape container is followed by OfficeArt BLIPs, sometimes inside a File BLIP Store Entry.
  let recordLimit = limit;
  while (pos + 8 <= recordLimit) {
    const instance = view.getUint16(pos, true) >>> 4;
    const type = view.getUint16(pos + 2, true);
    const end = pos + 8 + view.getUint32(pos + 4, true);
    if (end > recordLimit) return undefined;
    if (type === 0xf007 && pos + 44 <= end) {
      const embeddedStart = pos + 44 + data[pos + 41]!;
      if (embeddedStart < end) {
        recordLimit = end;
        pos = embeddedStart;
        continue;
      }
    }
    if (type === 0xf01d || type === 0xf01e || type === 0xf02a) {
      const uids = [0x46b, 0x6e1, 0x6e3].includes(instance) ? 2 : 1;
      const bytes = data.subarray(pos + 9 + uids * 16, end);
      const mimeType = rasterType(bytes);
      if (mimeType)
        return {
          kind: 'image',
          assetId: `doc-picture-${offset}`,
          blob: new Blob([new Uint8Array(bytes)], { type: mimeType }),
        };
    }
    pos = end;
  }
  return undefined;
}

function characterProperties(range?: PropertyRange) {
  let style = 0;
  let picture: number | undefined;
  let binaryData = false;
  if (range) {
    for (const [opcode, operand] of readSprms(range.properties)) {
      const flag = TOGGLE_STYLES.get(opcode);
      if (flag) style = operand[0] === 0 || operand[0] === 128 ? style & ~flag : style | flag;
      if (opcode === 0x6a03 && operand.length === 4) picture = wordView(operand).getUint32(0, true);
      if (opcode === 0x0806) binaryData = operand[0] === 1;
    }
  }
  return { style, picture: binaryData ? undefined : picture };
}

function decodeUnicode(bytes: Uint8Array): string {
  // Adjacent Word pieces may split the code units of a surrogate pair.
  const view = wordView(bytes);
  const first = view.getUint16(0, true);
  const last = view.getUint16(bytes.length - 2, true);
  const looseStart = first >= 0xdc00 && first <= 0xdfff;
  const looseEnd = last >= 0xd800 && last <= 0xdbff;
  return (
    (looseStart ? String.fromCharCode(first) : '') +
    UNICODE.decode(bytes.subarray(looseStart ? 2 : 0, bytes.length - (looseEnd ? 2 : 0))) +
    (looseEnd ? String.fromCharCode(last) : '')
  );
}

function* docBlocks(
  doc: Uint8Array,
  data: Uint8Array | undefined,
  pieces: TextPiece[],
  paragraphs: PropertyRange[],
  characters: PropertyRange[],
  ctx: ParseContext
): Generator<WordBlock> {
  const fields: boolean[] = [];
  let hiddenFields = 0;
  let runs: WordRun[] = [];
  let imageInParagraph = false;
  const append = (text: string, style: number) => {
    if (!text || hiddenFields) return;
    const previous = runs.at(-1);
    if (previous?.style === style) previous.text += text;
    else runs.push({ text, style });
  };

  for (const [index, { offset, charBytes, length }] of pieces.entries()) {
    const source = doc.subarray(offset, offset + length * charBytes);
    let cursor = 0;
    while (cursor < length) {
      const position = offset + cursor * charBytes;
      const nextRange = findRange(characters, position);
      const current = characters[nextRange - 1];
      const active = current && current.end > position ? current : undefined;
      const boundary = active?.end ?? characters[nextRange]?.start ?? offset + length * charBytes;
      const end = Math.min(
        length,
        cursor + Math.max(1, Math.ceil((boundary - position) / charBytes))
      );
      const bytes = source.subarray(cursor * charBytes, end * charBytes);
      const text = charBytes === 1 ? ANSI.decode(bytes) : decodeUnicode(bytes);
      const { style, picture } = characterProperties(active);
      let start = 0;
      // oxlint-disable-next-line no-control-regex -- DOC control codes delimit text runs.
      for (const match of text.matchAll(/[\u0000-\u0008\u000a-\u001f]/g)) {
        append(text.slice(start, match.index), style);
        start = match.index + 1;
        const control = match[0];
        if (control === '\x13') {
          fields.push(false);
          hiddenFields++;
        } else if (control === '\x14' && fields.at(-1) === false) {
          fields[fields.length - 1] = true;
          hiddenFields--;
        } else if (control === '\x15' && fields.pop() === false) hiddenFields--;
        else if (control === '\x0b') append('\n', style);
        else if (control === '\r' || control === '\n' || control === '\x07' || control === '\x0c') {
          if (runs.length || (!imageInParagraph && !hiddenFields)) {
            const heading = headingAt(paragraphs, offset + (cursor + match.index) * charBytes);
            yield { kind: 'paragraph', runs, heading };
          }
          runs = [];
          imageInParagraph = false;
        } else if (control === '\x01' && picture !== undefined && !hiddenFields) {
          const image = inlinePicture(data, picture);
          if (image) {
            if (runs.length) yield { kind: 'paragraph', runs };
            runs = [];
            yield image;
            imageInParagraph = true;
          }
        } else if (control === '\x1e') append('\u2011', style);
        else if (control === '\x1f') append('\u00ad', style);
      }
      append(text.slice(start), style);
      cursor = end;
    }
    ctx.onProgress?.({
      stage: 'parsing',
      percent: 20 + Math.round(((index + 1) / pieces.length) * 75),
    });
  }
  if (runs.length) yield { kind: 'paragraph', runs };
}

export class DocParser implements BookFormatParser {
  readonly format = 'doc' as const;
  readonly extensions = ['.doc'] as const;

  canParse(fileName: string): boolean {
    return fileName.toLowerCase().endsWith('.doc');
  }

  async ingest(ctx: ParseContext): Promise<BookMetadata> {
    const file = new WordCompoundFile(new Uint8Array(await ctx.blob.arrayBuffer()));
    const doc = file.getStream('WordDocument');
    if (!doc) invalidDoc();
    const fib = readFib(doc);
    const table = file.getStream(fib.tableName);
    if (!table) invalidDoc();
    const pieces = readTextPieces(fib.tableRecord(table, 33), fib.textLength, doc.length);
    const paragraphs = readPropertyRanges(doc, fib.tableRecord(table, 13), true);
    const characters = readPropertyRanges(doc, fib.tableRecord(table, 12), false);
    const data = file.getStream('Data');
    return saveWordBook(
      ctx,
      this.format,
      docBlocks(doc, data, pieces, paragraphs, characters, ctx),
      {}
    );
  }
}
