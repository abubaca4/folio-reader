import { TolerantXmlTokenizer } from './xml/tolerantTokenizer';
import {
  fb2OpenTag,
  fb2RecoveryIndex,
  inheritSubtitleText,
  structuralBoundaries,
} from './xml/fb2Recovery';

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
  private readonly openStack: ReturnType<typeof fb2OpenTag>[] = [];

  constructor(
    private readonly handlers: TolerantXmlHandlers,
    private readonly options?: TolerantXmlOptions
  ) {
    this.tokenizer = new TolerantXmlTokenizer({
      open: (name, attrs, selfClosing) => this.pushOpenTag(name, attrs, selfClosing),
      text: (text) => this.handleText(text),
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

  private handleText(text: string) {
    const subtitle = this.openStack.at(-1)?.subtitleText;
    if (subtitle && !subtitle.visible && /\S/.test(text)) subtitle.visible = true;
    this.handlers.onText(text);
  }

  private pushOpenTag(name: string, attrs: Record<string, string>, selfClosing: boolean) {
    const tag = fb2OpenTag(name.toLowerCase(), attrs);
    const index = fb2RecoveryIndex(this.openStack, tag);
    const pending = this.closeThrough(index);
    return pending
      ? pending.then(() => this.open(name, attrs, tag, selfClosing))
      : this.open(name, attrs, tag, selfClosing);
  }

  private open(
    name: string,
    attrs: Record<string, string>,
    tag: ReturnType<typeof fb2OpenTag>,
    selfClosing: boolean
  ) {
    if (!selfClosing && !this.options?.voidTags?.has(tag.name)) {
      inheritSubtitleText(tag, this.openStack.at(-1));
      this.openStack.push(tag);
      return this.handlers.onOpenTag(name, attrs);
    }
    const pending = this.handlers.onOpenTag(name, attrs);
    return pending
      ? pending.then(() => this.handlers.onCloseTag(name))
      : this.handlers.onCloseTag(name);
  }

  private handleCloseTag(name: string) {
    const lower = name.toLowerCase();
    const isStructural = structuralBoundaries.has(lower);

    // Search downward for matching open tag without crossing outer structural boundaries
    // unless closing that structural tag itself.
    let matchIdx = -1;
    for (let i = this.openStack.length - 1; i >= 0; i--) {
      const entry = this.openStack[i]!.name;
      if (entry === lower) {
        matchIdx = i;
        break;
      }
      if (!isStructural && structuralBoundaries.has(entry)) {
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
      const pending = this.handlers.onCloseTag(this.openStack.pop()!.name);
      if (pending) return pending.then(() => this.closeThrough(index));
    }
  }
}
