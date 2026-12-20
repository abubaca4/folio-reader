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
  onOpenTag: (name: string, attrs: Record<string, string>) => void;
  onText: (text: string) => void;
  onCloseTag: (name: string) => void;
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

  write(chunk: string): void {
    this.tokenizer.write(chunk);
  }

  close(): void {
    this.tokenizer.close();
    while (this.openStack.length > 0) {
      this.handlers.onCloseTag(this.openStack.pop()!);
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

    if (selfClosing || this.options?.voidTags?.has(lower)) {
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
}
