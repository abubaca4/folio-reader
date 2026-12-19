import { characterProperties, findRange, type PropertyRange } from './properties';
import { decodePiece, type TextPiece } from './textPieces';

export interface DocRun {
  text: string;
  position: number;
  charBytes: number;
  style: number;
  picture: number | undefined;
}

export function* readRuns(
  doc: Uint8Array,
  { offset, charBytes, length }: TextPiece,
  characters: PropertyRange[]
): Generator<DocRun> {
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
    yield {
      text: decodePiece(bytes, charBytes),
      position,
      charBytes,
      ...characterProperties(active),
    };
    cursor = end;
  }
}
