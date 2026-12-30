import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import {
  externalImageMarkup,
  isExternalImageReference,
  normalizeExternalImageUrl,
} from '../core/externalImages';
import { getAttr, stripHashPrefix } from './attributes';

const blocks = new Map<string, readonly [string, string]>([
  ['p', ['p', '']],
  ['v', ['p', 'fb2-verse']],
  ['subtitle', ['h3', 'fb2-subtitle']],
  ['title', ['div', 'fb2-poem-title']],
  ['epigraph', ['blockquote', 'fb2-epigraph']],
  ['cite', ['blockquote', 'fb2-cite']],
  ['poem', ['div', 'fb2-poem']],
  ['stanza', ['div', 'fb2-stanza']],
  ['text-author', ['p', 'fb2-text-author']],
  ['table', ['table', '']],
]);

const inlineTags = new Map([
  ['emphasis', 'em'],
  ['strong', 'strong'],
  ['sup', 'sup'],
  ['sub', 'sub'],
  ['code', 'code'],
  ['strikethrough', 's'],
  ['tr', 'tr'],
  ['td', 'td'],
  ['th', 'th'],
]);

function link(attrs: Record<string, string>) {
  const href = getAttr(attrs, 'l:href', 'xlink:href', 'href') ?? '';
  const type = getAttr(attrs, 'type')?.toLowerCase();
  if (type === 'note' || href.startsWith('#')) {
    const note = escapeAttr(stripHashPrefix(href));
    return `<a href="#fn-${note}" data-footnote="${note}" class="folio-footnote-ref">`;
  }
  if (/^https?:\/\//i.test(href)) {
    return `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">`;
  }
  return '<span>';
}

interface BodyBlock {
  hasBodyContent: boolean;
  blockCount: number;
  charCount: number;
}

export class Fb2Markup {
  depth = 0;
  hasBodyImage = false;
  private readonly links: ('a' | 'span')[] = [];

  open(name: string, attrs: Record<string, string>, body?: BodyBlock): string {
    const block = blocks.get(name);
    if (block) {
      const [tag, className] = block;
      const css = className ? ` class="${className}"` : '';
      const marker = name === 'stanza' ? '' : this.marker(body);
      this.depth++;
      return `<${tag}${css}${marker}>`;
    }
    if (name === 'image') return this.image(attrs, body);
    if (name === 'empty-line') {
      return `<div class="fb2-empty-line"${this.marker(body)} aria-hidden="true"></div>`;
    }
    if (name === 'a') {
      const html = link(attrs);
      this.links.push(html === '<span>' ? 'span' : 'a');
      return html;
    }
    if (name === 'emphasis' && body) body.hasBodyContent = true;
    const tag = inlineTags.get(name);
    return tag ? `<${tag}>` : '';
  }

  close(name: string): string {
    const block = blocks.get(name);
    if (block) {
      this.depth = Math.max(0, this.depth - 1);
      return `</${block[0]}>`;
    }
    const tag = name === 'a' ? this.links.pop() : inlineTags.get(name);
    return tag ? `</${tag}>` : '';
  }

  private image(attrs: Record<string, string>, body?: BodyBlock): string {
    const source = getAttr(attrs, 'l:href', 'xlink:href', 'href') ?? '';
    const alt = getAttr(attrs, 'alt') ?? '';
    const id = getAttr(attrs, 'id');
    const fragment = id ? ` id="${escapeAttr(id)}"` : '';
    if (isExternalImageReference(source)) {
      const url = normalizeExternalImageUrl(source);
      if (!url && !alt && !id) return '';
      if (body && (url || alt)) {
        this.hasBodyImage = true;
        body.charCount += alt.length;
      }
      const attributes = fragment + this.marker(body);
      return (
        externalImageMarkup(url, alt, attributes) ?? `<span${attributes}>${escapeHtml(alt)}</span>`
      );
    }
    const assetId = stripHashPrefix(source);
    if (!assetId) return '';
    if (body) this.hasBodyImage = true;
    return `<img data-asset="${escapeAttr(assetId)}" alt="${escapeAttr(alt)}" class="folio-book-image"${fragment}${this.marker(body)} />`;
  }

  private marker(body?: BodyBlock): string {
    if (!body || this.depth !== 0) return '';
    body.hasBodyContent = true;
    return ` data-block="${body.blockCount++}"`;
  }
}
