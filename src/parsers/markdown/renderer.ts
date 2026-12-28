import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { Renderer, type Tokens } from 'marked';
import { decodeEntities } from '../xml/entities';
import type { MarkdownOutline } from './outline';

function httpsImageUrl(href: string) {
  const destination = decodeEntities(href);
  if (!/^https:\/\/[^\s/?#@\\]+(?:[/?#]|$)/i.test(destination)) return;
  try {
    const url = new URL(destination);
    if (!url.username && !url.password) return url.href;
  } catch {
    return;
  }
}

function fragmentSlug(href: string) {
  try {
    return decodeURIComponent(href.slice(1));
  } catch {
    return '';
  }
}

export class MarkdownRenderer extends Renderer {
  readonly diagrams = new WeakMap<Tokens.Code, string>();

  constructor(private readonly outline: MarkdownOutline) {
    super();
  }

  override heading(token: Tokens.Heading): string {
    const item = this.outline.headings.get(token);
    const heading = super.heading(token);
    return item ? heading.replace('>', ` id="${escapeAttr(item.id)}">`) : heading;
  }

  override html(token: Tokens.HTML | Tokens.Tag): string {
    const text = escapeHtml(token.text);
    return token.block ? `<pre tabindex="0">${text}</pre>` : text;
  }

  override text(token: Tokens.Text | Tokens.Escape): string {
    // Inside a raw HTML tag such as <script>, Marked marks text as already escaped.
    if ('escaped' in token && token.escaped) return escapeHtml(token.text);
    return super.text(token);
  }

  override image(token: Tokens.Image): string {
    const alt = escapeHtml(
      decodeEntities(this.parser.parseInline(token.tokens, this.parser.textRenderer))
    );
    const url = httpsImageUrl(token.href);
    return url ? `<span data-md-image="${escapeAttr(url)}">${alt}</span>` : alt;
  }

  override link(token: Tokens.Link): string {
    const { href } = token;
    const text = token.autolink ? escapeHtml(token.text) : this.parser.parseInline(token.tokens);
    if (href.startsWith('#')) {
      const target = this.outline.anchors.get(fragmentSlug(href));
      if (!target) return text;
      const fragment = encodeURIComponent(target.id);
      return `<a href="#${fragment}" data-md-chapter="${target.chapterIndex}">${text}</a>`;
    }
    if (!/^(?:https?:\/\/|mailto:)/i.test(href)) return text;
    const title = token.title ? ` title="${escapeAttr(token.title)}"` : '';
    return `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer"${title}>${text}</a>`;
  }

  override code(token: Tokens.Code): string {
    const asset = this.diagrams.get(token);
    if (asset) {
      return `<div class="markdown-diagram-scroll" tabindex="0"><img class="folio-book-image markdown-diagram" data-asset="${asset}" alt="Mermaid"></div>`;
    }
    return super.code(token).replace('<pre>', '<pre tabindex="0">');
  }

  override table(token: Tokens.Table): string {
    return `<div class="markdown-table" tabindex="0">${super.table(token)}</div>`;
  }

  override listitem(token: Tokens.ListItem): string {
    const item = super.listitem(token);
    return token.task ? item.replace('<li>', '<li class="task-list-item">') : item;
  }
}
