import { invalidDoc, wordView, type WordTextRange } from '../binary';
import { readPieceTable } from '../textPieces';
import { WORD6_MIN_TEXT_OFFSET } from './word6Header';

export function* readWord6TextPieces(doc: Uint8Array, mainStory: WordTextRange) {
  if (doc.length < WORD6_MIN_TEXT_OFFSET) invalidDoc();
  const fib = wordView(doc);
  const clxStart = fib.getUint32(352, true); // fcClx
  const clxEnd = clxStart + fib.getUint32(356, true); // lcbClx
  if (clxStart < mainStory.offset || clxEnd > doc.length) invalidDoc();

  const { count, cpOffset, pieceOffset, view } = readPieceTable(
    doc.subarray(clxStart, clxEnd),
    mainStory.length
  );
  let start = 0;
  for (let index = 0; index < count; index++) {
    const end = view.getUint32(cpOffset + (index + 1) * 4, true);
    if (end <= start) invalidDoc();
    if (start < mainStory.length) {
      // Old PCDs store the actual byte offset. Text added by fast saves can lie beyond fcMac.
      const offset = view.getUint32(pieceOffset + index * 8 + 2, true);
      const length = Math.min(end, mainStory.length) - start;
      if (
        offset < mainStory.offset ||
        offset + length > doc.length ||
        (offset < clxEnd && clxStart < offset + length)
      )
        invalidDoc();
      yield { offset, length };
    }
    start = end;
  }
}
