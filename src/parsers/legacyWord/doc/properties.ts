import { WordStyle } from '../wordBlocks';
import { wordView } from './binary';

export interface PropertyRange {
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

function readPropertyPage(page: Uint8Array, paragraph: boolean, ranges: PropertyRange[]): void {
  const view = wordView(page);
  const entries = page[511]!;
  const stride = paragraph ? 13 : 1;
  const positionsLength = (entries + 1) * 4;
  const propertiesStart = positionsLength + entries * stride;
  if (propertiesStart >= 511) return;
  for (let entry = 0; entry < entries; entry++) {
    const start = view.getUint32(entry * 4, true);
    const end = view.getUint32((entry + 1) * 4, true);
    const offset = page[positionsLength + entry * stride]! * 2;
    if (start >= end || offset < propertiesStart || offset >= 511) continue;
    const range = readPropertyEntry({ start, end }, page, offset, paragraph);
    if (range) ranges.push(range);
  }
}

function readPropertyEntry(
  bounds: Pick<PropertyRange, 'start' | 'end'>,
  page: Uint8Array,
  offset: number,
  paragraph: boolean
): PropertyRange | undefined {
  const byteLength = page[offset]!;
  if (!paragraph) {
    if (offset + 1 + byteLength > 511) return undefined;
    return { ...bounds, properties: page.subarray(offset + 1, offset + 1 + byteLength) };
  }
  const payloadStart = offset + (byteLength ? 1 : 2);
  const payloadLength = byteLength ? byteLength * 2 - 1 : page[offset + 1]! * 2;
  if (payloadLength < 2 || payloadStart + payloadLength > 511) return undefined;
  return {
    ...bounds,
    style: wordView(page).getUint16(payloadStart, true),
    properties: page.subarray(payloadStart + 2, payloadStart + payloadLength),
  };
}

export function readPropertyRanges(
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
    readPropertyPage(page, paragraph, ranges);
  }
  return ranges.sort((a, b) => a.start - b.start);
}

export function findRange(ranges: PropertyRange[], offset: number): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle]!.start <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function headingAt(ranges: PropertyRange[], offset: number): number | undefined {
  const range = ranges[findRange(ranges, offset) - 1];
  if (!range || range.end <= offset) return undefined;
  if (range.style && range.style <= 9) return range.style;
  for (const [opcode, operand] of readSprms(range.properties)) {
    if (opcode === 0x2640 && operand[0]! < 9) return operand[0]! + 1;
  }
  return undefined;
}

export function characterProperties(range?: PropertyRange) {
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
