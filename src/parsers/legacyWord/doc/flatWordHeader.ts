import { wordEncoding, wordView, type WordTextRange } from './binary';

const FLAT_FIB_BYTES = 56;
const FLAT_MIN_TEXT_OFFSET = 0x180;

export function flatWordVersion(identifier: number, version: number) {
  if (identifier === 0xa59b && version === 0x21) return 'Microsoft Word 1.0';
  if (identifier === 0xa5db && version === 0x2d) return 'Microsoft Word 2.0';
  return undefined;
}

export function readFlatWordFib(
  header: Uint8Array,
  fileSize: number
): WordTextRange | { error: string } | undefined {
  if (header.length < 4) return undefined;
  const view = wordView(header);
  if (!flatWordVersion(view.getUint16(0, true), view.getUint16(2, true))) return undefined;
  if (header.length < FLAT_FIB_BYTES) return { error: 'Invalid Word document structure' };

  const flags = view.getUint16(10, true);
  if (flags & 0x8100) return { error: 'Encrypted DOC files are unsupported' };
  // The supported full-save layout may set fHasPic.
  if (flags & ~0x0008) return { error: 'Unsupported DOC version' };

  const offset = view.getUint32(24, true);
  const textEnd = view.getUint32(28, true);
  const length = view.getUint32(52, true);
  if (!length || offset < FLAT_MIN_TEXT_OFFSET || textEnd > fileSize || offset + length > textEnd) {
    return { error: 'Invalid Word document structure' };
  }
  return { offset, length, encoding: wordEncoding(view.getUint16(6, true)) };
}
