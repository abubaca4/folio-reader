import { invalidDoc, wordView } from './binary';

export interface TextPiece {
  offset: number;
  charBytes: number;
  length: number;
}

const UNICODE = new TextDecoder('utf-16le', { ignoreBOM: true });
const ANSI = new TextDecoder('windows-1252', { ignoreBOM: true });

// MS-DOC CLX maps logical text positions to the byte ranges of saved pieces.
export function readTextPieces(
  clx: Uint8Array,
  textLength: number,
  docLength: number
): TextPiece[] {
  if (textLength === 0) return [];
  if (textLength > docLength) invalidDoc();
  const { count, cpOffset, pieceOffset, view } = readPieceTable(clx, textLength);
  const pieces: TextPiece[] = [];
  for (let index = 0; index < count; index++) {
    const start = view.getUint32(cpOffset + index * 4, true);
    if (start >= textLength) break;
    const end = Math.min(textLength, view.getUint32(cpOffset + (index + 1) * 4, true));
    const position = view.getUint32(pieceOffset + index * 8 + 2, true);
    const piece = textPiece(position, start, end, docLength);
    if (piece.length) pieces.push(piece);
  }
  return pieces;
}

export function readPieceTable(clx: Uint8Array, textLength: number) {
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

  return { count, cpOffset, pieceOffset, view };
}

function textPiece(position: number, start: number, end: number, docLength: number): TextPiece {
  const charBytes = position & 0x40000000 ? 1 : 2;
  const fileOffset = charBytes === 1 ? (position & 0x3fffffff) / 2 : position & 0x3fffffff;
  if (
    !Number.isInteger(fileOffset) ||
    end < start ||
    fileOffset + (end - start) * charBytes > docLength
  )
    invalidDoc();
  return { offset: fileOffset, charBytes, length: end - start };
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

export function decodePiece(bytes: Uint8Array, charBytes: number): string {
  return charBytes === 1 ? ANSI.decode(bytes) : decodeUnicode(bytes);
}
