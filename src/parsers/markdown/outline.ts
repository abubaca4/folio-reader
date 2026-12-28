import type { TocItem } from '@/types/book';
import { decodeEntities } from '../xml/entities';
import { Parser, type Token, type Tokens } from 'marked';

const MAX_HEADINGS = 4096;

export class MarkdownOutline {
  readonly toc: TocItem[] = [];
  readonly headings = new WeakMap<Token, TocItem>();
  readonly anchors = new Map<string, TocItem>();
  private readonly suffixes = new Map<string, number>();
  private readonly ancestors: { level: number; item: TocItem }[] = [];
  private readonly parser = new Parser();

  get full() {
    return this.anchors.size >= MAX_HEADINGS;
  }

  add(token: Tokens.Heading, chapterIndex: number) {
    if (this.full) return;
    const text = this.parser.parseInline(token.tokens, this.parser.textRenderer);
    const title = decodeEntities(text).trim().replace(/\s+/g, ' ').slice(0, 512);
    if (!title) return;
    const slug = this.slug(title);
    const id = `md-heading-${slug}`;
    const item = { id, title, chapterIndex, anchorId: id, children: [] };
    this.headings.set(token, item);
    this.anchors.set(slug, item);
    while ((this.ancestors.at(-1)?.level ?? 0) >= token.depth) this.ancestors.pop();
    (this.ancestors.at(-1)?.item.children ?? this.toc).push(item);
    this.ancestors.push({ level: token.depth, item });
  }

  private slug(title: string): string {
    const base =
      title
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
        .replace(/\s/g, '-') || 'heading';
    let slug = base;
    let suffix = this.suffixes.get(base) ?? 0;
    while (this.anchors.has(slug)) slug = `${base}-${++suffix}`;
    this.suffixes.set(base, suffix);
    return slug;
  }
}
