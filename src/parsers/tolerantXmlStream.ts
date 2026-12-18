/**
 * Streaming, fault-tolerant XML/FB2 SAX parser designed for real-world malformed files.
 * - Handles chunk boundaries mid-tag, mid-comment, mid-CDATA, or mid-entity.
 * - Strips invalid XML 1.0 control characters.
 * - Tolerates unescaped `&` and stray `<` in text.
 * - Recovers cleanly from unmatched/overlapping inline or block closing tags without
 *   corrupting outer structural elements (`section`, `body`, `FictionBook`).
 */

const ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

const STRUCTURAL_BOUNDARIES = new Set([
  'fictionbook',
  'description',
  'title-info',
  'document-info',
  'publish-info',
  'body',
  'section',
  'annotation',
]);

const AUTO_CLOSE_P_BOUNDARIES = new Set([
  'fictionbook',
  'description',
  'title-info',
  'body',
  'section',
  'annotation',
  'title',
  'epigraph',
  'cite',
  'poem',
  'stanza',
  'table',
  'tr',
  'td',
  'th',
]);

// oxlint-disable-next-line no-control-regex -- Remove controls forbidden in XML 1.0.
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;

export function stripInvalidXmlControlChars(str: string): string {
  return str.replace(CONTROL_CHARS_RE, '');
}

export function decodeEntities(raw: string): string {
  if (!raw.includes('&')) {
    return stripInvalidXmlControlChars(raw);
  }
  const cleaned = stripInvalidXmlControlChars(raw);
  return cleaned.replace(/&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (full, body: string) => {
    const lower = body.toLowerCase();
    if (ENTITY_MAP[lower] !== undefined) {
      return ENTITY_MAP[lower]!;
    }
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
          return '';
        }
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
          return '';
        }
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    return full;
  });
}

function isTagNameStartChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 58;
}

function parseAttributes(attrChunk: string): Record<string, string> {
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

    const quote = attrChunk[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      const closeIdx = attrChunk.indexOf(quote, valStart);
      if (closeIdx >= 0) {
        attrs[name] = decodeEntities(attrChunk.slice(valStart, closeIdx));
        i = closeIdx + 1;
      } else {
        attrs[name] = decodeEntities(attrChunk.slice(valStart));
        i = len;
      }
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(attrChunk[i]!)) i++;
      attrs[name] = decodeEntities(attrChunk.slice(valStart, i));
    }
  }

  return attrs;
}

/**
 * Finds the end `>` of an opening tag starting after `<name`, ignoring `>` inside quotes.
 * Returns `-1` if incomplete. If an unquoted newline + `<tag` appears or tag exceeds 8192 chars,
 * returns `-2` to indicate a stray unclosed `<` in malformed text.
 */
function findTagClose(buf: string, startAfterLt: number): number {
  let quote: string | null = null;
  const limit = Math.min(buf.length, startAfterLt + 8192);
  for (let i = startAfterLt; i < limit; i++) {
    const ch = buf[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    } else if (ch === '<') {
      // Unquoted `<` inside an opening tag strongly suggests previous `<` was literal text.
      return -2;
    }
  }
  if (buf.length - startAfterLt >= 8192) {
    return -2;
  }
  return -1;
}

export interface TolerantXmlHandlers {
  onOpenTag: (name: string, attrs: Record<string, string>) => void;
  onText: (text: string) => void;
  onCloseTag: (name: string) => void;
}

export interface TolerantXmlOptions {
  voidTags?: Set<string>;
}

export class TolerantXmlStreamParser {
  private buffer = '';
  private readonly openStack: string[] = [];
  private readonly handlers: TolerantXmlHandlers;
  private readonly voidTags?: Set<string>;

  constructor(handlers: TolerantXmlHandlers, options?: TolerantXmlOptions) {
    this.handlers = handlers;
    this.voidTags = options?.voidTags;
  }

  write(chunk: string): void {
    if (!chunk) return;
    this.buffer += chunk;
    this.drain(false);
  }

  close(): void {
    this.drain(true);
    while (this.openStack.length > 0) {
      const popped = this.openStack.pop()!;
      this.handlers.onCloseTag(popped);
    }
  }

  private emitTextRaw(raw: string): void {
    if (!raw) return;
    const decoded = decodeEntities(raw);
    if (decoded) {
      this.handlers.onText(decoded);
    }
  }

  private pushOpenTag(name: string, attrs: Record<string, string>, selfClosing: boolean): void {
    const lower = name.toLowerCase();

    // Auto-close unclosed `<p>` / `<v>` if a new `<p>` opens within the same block scope.
    if (lower === 'p' || lower === 'v') {
      for (let i = this.openStack.length - 1; i >= 0; i--) {
        const entry = this.openStack[i]!;
        if (entry === 'p' || entry === 'v') {
          while (this.openStack.length > i) {
            const popped = this.openStack.pop()!;
            this.handlers.onCloseTag(popped);
          }
          break;
        }
        if (AUTO_CLOSE_P_BOUNDARIES.has(entry)) {
          break;
        }
      }
    }

    if (selfClosing || this.voidTags?.has(lower)) {
      this.handlers.onOpenTag(name, attrs);
      this.handlers.onCloseTag(name);
      return;
    }

    this.openStack.push(lower);
    this.handlers.onOpenTag(name, attrs);
  }

  private handleCloseTag(name: string): void {
    const lower = name.toLowerCase();
    const isStructural = STRUCTURAL_BOUNDARIES.has(lower);

    // Search downward for matching open tag without crossing outer structural boundaries
    // unless closing that structural tag itself.
    let matchIdx = -1;
    for (let i = this.openStack.length - 1; i >= 0; i--) {
      const entry = this.openStack[i]!;
      if (entry === lower) {
        matchIdx = i;
        break;
      }
      if (!isStructural && STRUCTURAL_BOUNDARIES.has(entry)) {
        // Inline/block tag was never opened within the current structural scope: ignore orphan close tag.
        break;
      }
    }

    if (matchIdx < 0) {
      return;
    }

    while (this.openStack.length > matchIdx) {
      const popped = this.openStack.pop()!;
      this.handlers.onCloseTag(popped);
    }
  }

  private drain(flush: boolean): void {
    let pos = 0;
    const buf = this.buffer;
    const len = buf.length;

    while (pos < len) {
      const lt = buf.indexOf('<', pos);
      if (lt < 0) {
        // Hold back trailing potentially split entity (e.g. "&am") when not flushing.
        let safeEnd = len;
        if (!flush) {
          const tailWindow = Math.max(pos, len - 16);
          const amp = buf.lastIndexOf('&', len - 1);
          if (amp >= tailWindow && buf.indexOf(';', amp) < 0) {
            safeEnd = amp;
          }
        }
        if (safeEnd > pos) {
          this.emitTextRaw(buf.slice(pos, safeEnd));
        }
        pos = safeEnd;
        break;
      }

      if (lt > pos) {
        this.emitTextRaw(buf.slice(pos, lt));
        pos = lt;
      }

      // Need enough lookahead at buffer end unless flushing.
      if (!flush && len - lt < 12) {
        break;
      }

      // 1. XML Comment <!-- ... -->
      if (buf.startsWith('<!--', lt)) {
        const end = buf.indexOf('-->', lt + 4);
        if (end < 0) {
          if (flush) {
            pos = len;
          }
          break;
        }
        pos = end + 3;
        continue;
      }

      // 2. CDATA <![CDATA[ ... ]]>
      if (buf.startsWith('<![CDATA[', lt)) {
        const end = buf.indexOf(']]>', lt + 9);
        if (end < 0) {
          if (flush) {
            const clean = stripInvalidXmlControlChars(buf.slice(lt + 9));
            if (clean) this.handlers.onText(clean);
            pos = len;
          }
          break;
        }
        const clean = stripInvalidXmlControlChars(buf.slice(lt + 9, end));
        if (clean) this.handlers.onText(clean);
        pos = end + 3;
        continue;
      }

      // 3. Processing instruction <?...?> or <!DOCTYPE ...>
      const afterLt = buf[lt + 1] ?? '';
      if (afterLt === '?' || afterLt === '!') {
        const gt = findTagClose(buf, lt + 2);
        if (gt === -1) {
          if (flush) {
            pos = len;
          }
          break;
        }
        if (gt === -2) {
          this.handlers.onText('<');
          pos = lt + 1;
          continue;
        }
        pos = gt + 1;
        continue;
      }

      // 4. Closing tag </name>
      if (afterLt === '/') {
        const nameStart = lt + 2;
        if (nameStart >= len) {
          if (flush) {
            this.handlers.onText('</');
            pos = len;
          }
          break;
        }
        if (!isTagNameStartChar(buf[nameStart]!)) {
          this.handlers.onText('<');
          pos = lt + 1;
          continue;
        }
        const gt = buf.indexOf('>', nameStart);
        if (gt < 0) {
          if (!flush && len - lt < 512) {
            break;
          }
          this.handlers.onText('<');
          pos = lt + 1;
          continue;
        }
        const rawInner = buf.slice(nameStart, gt).trim();
        const spaceIdx = rawInner.search(/\s/);
        const closeName = spaceIdx >= 0 ? rawInner.slice(0, spaceIdx) : rawInner;
        if (closeName) {
          this.handleCloseTag(closeName);
        }
        pos = gt + 1;
        continue;
      }

      // 5. Opening tag <name attrs...> or stray `<`
      if (!isTagNameStartChar(afterLt)) {
        this.handlers.onText('<');
        pos = lt + 1;
        continue;
      }

      const gt = findTagClose(buf, lt + 1);
      if (gt === -1) {
        if (flush) {
          this.handlers.onText('<');
          pos = lt + 1;
          continue;
        }
        break;
      }
      if (gt === -2) {
        this.handlers.onText('<');
        pos = lt + 1;
        continue;
      }

      let rawTag = buf.slice(lt + 1, gt);
      const trimmedEnd = rawTag.trimEnd();
      const selfClosing = trimmedEnd.endsWith('/');
      if (selfClosing) {
        rawTag = trimmedEnd.slice(0, -1);
      }

      const spaceIdx = rawTag.search(/\s/);
      const tagName = (spaceIdx >= 0 ? rawTag.slice(0, spaceIdx) : rawTag).trim();
      const attrPart = spaceIdx >= 0 ? rawTag.slice(spaceIdx + 1) : '';
      const attrs = attrPart ? parseAttributes(attrPart) : {};

      if (tagName) {
        this.pushOpenTag(tagName, attrs, selfClosing);
      }
      pos = gt + 1;
    }

    this.buffer = pos >= len ? '' : buf.slice(pos);
  }
}
