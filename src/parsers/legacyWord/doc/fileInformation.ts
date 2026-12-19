import { invalidDoc, wordView } from './binary';

// The FIB identifies the table stream and the locations of its indexed records.
export function readFib(doc: Uint8Array) {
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
