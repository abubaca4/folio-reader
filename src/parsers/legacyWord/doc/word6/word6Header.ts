import { wordView } from '../binary';

export const WORD6_TEXT_HEADER_BYTES = 56;
// The common FIB includes the first 38 table entries and five 16-bit fields.
const WORD6_MIN_TEXT_OFFSET = 0x192;
const ENCRYPTED = 0x8100;
const FAST_SAVED = 0x00f4; // fComplex and cQuickSaves
const UNSUPPORTED_LAYOUT = 0x7203; // Template, glossary, 1Table, extended characters, reserved.

const CYRILLIC_LANGUAGES = new Set([0x02, 0x19, 0x22, 0x23, 0x2f]);

export function word6Version(bytes: Uint8Array): number | undefined {
  if (bytes.length < 4) return undefined;
  const view = wordView(bytes);
  const identifier = view.getUint16(0, true);
  if (identifier === 0xa5dc || identifier === 0xa5ec) return view.getUint16(2, true);
  return undefined;
}

export interface Word6Text {
  offset: number;
  length: number;
  encoding: 'windows-1251' | 'windows-1252';
}

function isWindowsWord6Version(version: number | undefined): boolean {
  return version === 0x65 || version === 0x66 || version === 0x68 || version === 0x69;
}

export function word6CharacterBins(doc: Uint8Array): DataView | undefined {
  if (doc.length < WORD6_MIN_TEXT_OFFSET) return undefined;
  const view = wordView(doc);
  const offset = view.getUint32(184, true); // fcPlcfbteChpx
  const length = view.getUint32(188, true); // lcbPlcfbteChpx
  if (offset < WORD6_MIN_TEXT_OFFSET || offset + length > doc.length) return undefined;
  return wordView(doc.subarray(offset, offset + length));
}

export function readWord6Fib(
  header: Uint8Array,
  streamLength: number
): Word6Text | { error: string } | undefined {
  if (!isWindowsWord6Version(word6Version(header))) return undefined;
  if (header.length < WORD6_TEXT_HEADER_BYTES) return { error: 'Invalid Word document structure' };
  const view = wordView(header);
  const flags = view.getUint16(10, true);
  if (flags & ENCRYPTED) return { error: 'Encrypted DOC files are unsupported' };
  if (flags & FAST_SAVED) return { error: 'Fast-saved Word 6/95 DOC files are unsupported' };
  // Only the Windows, single-byte document layout is supported.
  if (flags & UNSUPPORTED_LAYOUT || view.getUint8(18) !== 0 || view.getUint16(20, true) !== 0) {
    return { error: 'Unsupported DOC version' };
  }
  const offset = view.getUint32(24, true);
  const textEnd = view.getUint32(28, true);
  const length = view.getUint32(52, true);
  if (
    !length ||
    offset < WORD6_MIN_TEXT_OFFSET ||
    textEnd > streamLength ||
    offset + length > textEnd
  ) {
    return { error: 'Invalid Word document structure' };
  }

  const lid = view.getUint16(6, true);
  const encoding = CYRILLIC_LANGUAGES.has(lid & 0x03ff) ? 'windows-1251' : 'windows-1252';
  return { offset, length, encoding };
}
