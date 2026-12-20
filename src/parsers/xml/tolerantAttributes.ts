import { decodeEntities } from './entities';

export function parseTolerantAttributes(attrChunk: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = attrChunk.length;

  while (i < len) {
    while (i < len && /\s/.test(attrChunk[i]!)) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrChunk[i]!)) i++;
    const name = attrChunk.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }

    while (i < len && /\s/.test(attrChunk[i]!)) i++;
    if (attrChunk[i] !== '=') {
      attrs[name] = '';
      continue;
    }
    i++; // skip '='
    while (i < len && /\s/.test(attrChunk[i]!)) i++;
    if (i >= len) {
      attrs[name] = '';
      break;
    }

    const value = readValue(attrChunk, i);
    attrs[name] = decodeEntities(value.raw);
    i = value.next;
  }

  return attrs;
}

function readValue(input: string, start: number): { raw: string; next: number } {
  const quote = input[start];
  if (quote === '"' || quote === "'") {
    const close = input.indexOf(quote, start + 1);
    if (close < 0) return { raw: input.slice(start + 1), next: input.length };
    return { raw: input.slice(start + 1, close), next: close + 1 };
  }
  let end = start;
  while (end < input.length && !/[\s>]/.test(input[end]!)) end++;
  return { raw: input.slice(start, end), next: end };
}
