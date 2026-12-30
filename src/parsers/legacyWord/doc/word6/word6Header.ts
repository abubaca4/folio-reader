import { wordEncoding, wordView, type WordTextRange } from '../binary';

export const WORD6_TEXT_HEADER_BYTES = 56;
// The common FIB includes the first 38 table entries and five 16-bit fields.
export const WORD6_MIN_TEXT_OFFSET = 0x192;
const ENCRYPTED = 0x8100;
const COMPLEX = 0x0004;
const QUICK_SAVES = 0x00f0;
const UNSUPPORTED_LAYOUT = 0x7203; // Template, glossary, 1Table, extended characters, reserved.

export function word6Version(bytes: Uint8Array): number | undefined {
  if (bytes.length < 4) return undefined;
  const view = wordView(bytes);
  const identifier = view.getUint16(0, true);
  if (identifier === 0xa5dc || identifier === 0xa5ec) return view.getUint16(2, true);
  return undefined;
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

export function probeWord6Fib(
  header: Uint8Array,
  streamLength: number
): (WordTextRange & { complex: boolean }) | { error: string } | undefined {
  if (!isWindowsWord6Version(word6Version(header))) return undefined;
  if (header.length < WORD6_TEXT_HEADER_BYTES) return { error: 'Invalid Word document structure' };
  const view = wordView(header);
  const flags = view.getUint16(10, true);
  if (flags & ENCRYPTED) return { error: 'Encrypted DOC files are unsupported' };
  // Only the Windows, single-byte document layout is supported.
  if (flags & UNSUPPORTED_LAYOUT || view.getUint8(18) !== 0 || view.getUint16(20, true) !== 0) {
    return { error: 'Unsupported DOC version' };
  }
  const complex = (flags & COMPLEX) !== 0;
  if (!complex && flags & QUICK_SAVES) return { error: 'Unsupported DOC version' };
  return readWord6TextRange(view, streamLength, complex);
}

function readWord6TextRange(view: DataView, streamLength: number, complex: boolean) {
  const offset = view.getUint32(24, true);
  const textEnd = view.getUint32(28, true);
  const length = view.getUint32(52, true);
  if (
    !length ||
    length > streamLength ||
    offset < WORD6_MIN_TEXT_OFFSET ||
    offset > textEnd ||
    textEnd > streamLength ||
    (!complex && offset + length > textEnd)
  ) {
    return { error: 'Invalid Word document structure' };
  }

  return { offset, length, encoding: wordEncoding(view.getUint16(6, true)), complex };
}
