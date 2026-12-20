import { decodeEntities, stripInvalidXmlControlChars } from './entities';
import { parseTolerantAttributes } from './tolerantAttributes';
import type { XmlAttributes } from './attributes';

interface TokenHandlers {
  open(name: string, attrs: XmlAttributes, selfClosing: boolean): void | Promise<void>;
  close(name: string): void | Promise<void>;
  text(value: string): void;
}

const COMMENT = { start: '<!--', end: '-->', emit: false };
const CDATA = { start: '<![CDATA[', end: ']]>', emit: true };
const INCOMPLETE = -1;
const STRAY_LT = -2;
const MAX_CLOSE_TAG_LENGTH = 512;
const MAX_ENTITY_TAIL_LENGTH = 64;

function findTagEnd(input: string, start: number): number {
  let quote: string | undefined;
  const limit = Math.min(input.length, start + 8192);
  for (let i = start; i < limit; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    } else if (ch === '<') {
      return STRAY_LT;
    }
  }
  return input.length - start >= 8192 ? STRAY_LT : INCOMPLETE;
}

function textEnd(input: string, start: number, flush: boolean): number {
  if (flush) return input.length;
  const amp = input.lastIndexOf('&');
  const tailStart = Math.max(start, input.length - MAX_ENTITY_TAIL_LENGTH);
  if (amp >= tailStart && input.indexOf(';', amp) < 0) return amp;
  return input.length;
}

export class TolerantXmlTokenizer {
  private buffer = '';
  private delimited?: typeof COMMENT;
  private writePending?: void | Promise<void>;

  constructor(private readonly handlers: TokenHandlers) {}

  write(chunk: string): void | Promise<void> {
    if (!chunk) return;
    this.buffer += chunk;
    return this.drain(false);
  }

  close(): void | Promise<void> {
    return this.drain(true);
  }

  private drain(flush: boolean, start = 0): void | Promise<void> {
    const input = this.buffer;
    let pos = start;
    while (pos < input.length) {
      const next = this.readToken(input, pos, flush);
      if (next === pos) break;
      pos = next;
      const pending = this.writePending;
      if (pending) {
        this.writePending = undefined;
        return pending.then(() => this.drain(flush, pos));
      }
    }
    this.buffer = input.slice(pos);
  }

  private readToken(input: string, pos: number, flush: boolean): number {
    if (this.delimited) return this.readDelimited(input, pos, flush);

    const lt = input.indexOf('<', pos);
    if (lt !== pos) {
      const end = lt < 0 ? textEnd(input, pos, flush) : lt;
      const value = decodeEntities(input.slice(pos, end));
      if (value) this.handlers.text(value);
      return end;
    }

    if (!flush && input.length - pos < 12) return pos;
    for (const delimiter of [COMMENT, CDATA]) {
      if (input.startsWith(delimiter.start, pos)) {
        this.delimited = delimiter;
        return pos + delimiter.start.length;
      }
    }

    const next = input[pos + 1] ?? '';
    if (next === '/') return this.readCloseTag(input, pos, flush);
    if (next === '?' || next === '!') return this.readTag(input, pos, flush, true);
    if (/^[A-Za-z_:]$/.test(next)) return this.readTag(input, pos, flush, false);
    return this.emitStrayLt(pos);
  }

  private readDelimited(input: string, pos: number, flush: boolean): number {
    const delimiter = this.delimited!;
    const end = input.indexOf(delimiter.end, pos);
    if (end >= 0 || flush) {
      if (delimiter.emit) this.emitCdata(input.slice(pos, end < 0 ? input.length : end));
      this.delimited = undefined;
      return end < 0 ? input.length : end + delimiter.end.length;
    }

    // Keep only a suffix that can become the closing delimiter in the next chunk.
    let safeEnd = input.length;
    for (let size = Math.min(2, safeEnd - pos); size > 0; size--) {
      if (input.endsWith(delimiter.end.slice(0, size))) {
        safeEnd -= size;
        break;
      }
    }
    if (delimiter.emit) this.emitCdata(input.slice(pos, safeEnd));
    return safeEnd;
  }

  private emitCdata(raw: string): void {
    const value = stripInvalidXmlControlChars(raw);
    if (value) this.handlers.text(value);
  }

  private readCloseTag(input: string, pos: number, flush: boolean): number {
    const start = pos + 2;
    if (start === input.length) {
      this.handlers.text('</');
      return start;
    }
    if (!/^[A-Za-z_:]$/.test(input[start]!)) return this.emitStrayLt(pos);
    const raw = input.slice(start, pos + MAX_CLOSE_TAG_LENGTH);
    const end = raw.search(/[<>]/);
    if (end === -1) {
      return !flush && input.length - pos < MAX_CLOSE_TAG_LENGTH ? pos : this.emitStrayLt(pos);
    }
    if (raw[end] === '<') return this.emitStrayLt(pos);
    const [name] = raw.slice(0, end).trim().split(/\s/, 1);
    if (name) this.writePending = this.handlers.close(name);
    return start + end + 1;
  }

  private readTag(input: string, pos: number, flush: boolean, declaration: boolean): number {
    const end = findTagEnd(input, pos + (declaration ? 2 : 1));
    if (end === STRAY_LT) return this.emitStrayLt(pos);
    if (end === INCOMPLETE) {
      if (!flush) return pos;
      return declaration ? input.length : this.emitStrayLt(pos);
    }
    if (!declaration) this.emitOpenTag(input.slice(pos + 1, end));
    return end + 1;
  }

  private emitOpenTag(raw: string): void {
    const trimmed = raw.trimEnd();
    const selfClosing = trimmed.endsWith('/');
    const tag = selfClosing ? trimmed.slice(0, -1) : raw;
    const space = tag.search(/\s/);
    const name = space < 0 ? tag : tag.slice(0, space);
    const attrs = space < 0 ? {} : parseTolerantAttributes(tag.slice(space + 1));
    this.writePending = this.handlers.open(name, attrs, selfClosing);
  }

  private emitStrayLt(pos: number): number {
    this.handlers.text('<');
    return pos + 1;
  }
}
