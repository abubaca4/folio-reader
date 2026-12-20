import { TolerantXmlTokenizer } from './xml/tolerantTokenizer';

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

interface TolerantXmlHandlers {
  onOpenTag: (name: string, attrs: Record<string, string>) => void | Promise<void>;
  onText: (text: string) => void;
  onCloseTag: (name: string) => void | Promise<void>;
}

interface TolerantXmlOptions {
  voidTags?: Set<string>;
}

export class TolerantXmlStreamParser {
  private readonly tokenizer: TolerantXmlTokenizer;
  private readonly openStack: string[] = [];

  constructor(
    private readonly handlers: TolerantXmlHandlers,
    private readonly options?: TolerantXmlOptions
  ) {
    this.tokenizer = new TolerantXmlTokenizer({
      open: (name, attrs, selfClosing) => this.pushOpenTag(name, attrs, selfClosing),
      text: handlers.onText,
      close: (name) => this.handleCloseTag(name),
    });
  }

  write(chunk: string): void | Promise<void> {
    return this.tokenizer.write(chunk);
  }

  close(): void | Promise<void> {
    const pending = this.tokenizer.close();
    return pending ? pending.then(() => this.closeThrough(0)) : this.closeThrough(0);
  }

  private pushOpenTag(name: string, attrs: Record<string, string>, selfClosing: boolean) {
    const lower = name.toLowerCase();
    const pending = this.autoCloseParagraph(lower);
    return pending
      ? pending.then(() => this.open(name, attrs, selfClosing))
      : this.open(name, attrs, selfClosing);
  }

  private autoCloseParagraph(lower: string) {
    // Auto-close unclosed `<p>` / `<v>` if a new `<p>` opens within the same block scope.
    if (lower === 'p' || lower === 'v') {
      for (let i = this.openStack.length - 1; i >= 0; i--) {
        const entry = this.openStack[i]!;
        if (entry === 'p' || entry === 'v') {
          return this.closeThrough(i);
        }
        if (AUTO_CLOSE_P_BOUNDARIES.has(entry)) {
          break;
        }
      }
    }
  }

  private open(name: string, attrs: Record<string, string>, selfClosing: boolean) {
    const lower = name.toLowerCase();
    if (!selfClosing && !this.options?.voidTags?.has(lower)) {
      this.openStack.push(lower);
      return this.handlers.onOpenTag(name, attrs);
    }
    const pending = this.handlers.onOpenTag(name, attrs);
    return pending
      ? pending.then(() => this.handlers.onCloseTag(name))
      : this.handlers.onCloseTag(name);
  }

  private handleCloseTag(name: string) {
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

    return this.closeThrough(matchIdx);
  }

  private closeThrough(index: number): void | Promise<void> {
    while (this.openStack.length > index) {
      const pending = this.handlers.onCloseTag(this.openStack.pop()!);
      if (pending) return pending.then(() => this.closeThrough(index));
    }
  }
}
