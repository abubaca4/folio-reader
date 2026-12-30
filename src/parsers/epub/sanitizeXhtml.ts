import type { FootnoteRecord } from '@/types/book';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { resolvePosixPath } from '../archive/paths';
import {
  externalImageMarkup,
  isExternalImageReference,
  normalizeExternalImageUrl,
} from '../core/externalImages';
import { xmlAttribute, xmlLocalName, type XmlAttributes } from '../xml/attributes';
import { SimpleXmlWalker } from './xml';
import {
  ALLOWED_HTML_TAGS,
  BLOCK_TAGS,
  VOID_TAGS,
  anchorMarkup,
  fragmentAttribute,
  fragmentId,
  isFootnoteAside,
} from './xhtmlMarkup';

function isHeading(name: string) {
  return name === 'h1' || name === 'h2' || name === 'h3';
}

class ChapterMarkup {
  private inBody = false;
  private skipDepth = 0;
  private inTitle = false;
  private title = '';
  private heading?: string;
  private firstHeading = '';

  private readonly htmlParts: string[] = [];
  private readonly assets = new Set<string>();
  private readonly footnotes: FootnoteRecord[] = [];
  private charCount = 0;
  private blockCount = 0;
  private blockDepth = 0;
  private note?: { depth: number; id: string; parts: string[] };

  constructor(
    private readonly chapterPath: string,
    private readonly pathHash: string
  ) {}

  get result() {
    return {
      title: this.firstHeading || this.title.trim(),
      html: this.htmlParts.join(''),
      charCount: this.charCount,
      blockCount: this.blockCount,
      referencedAssets: [...this.assets],
      footnotes: this.footnotes,
    };
  }

  open(name: string, attrs: XmlAttributes) {
    if (name === 'title' && !this.inBody) {
      this.inTitle = true;
      return;
    }
    if (name === 'body') {
      this.inBody = true;
      return;
    }
    if (!this.inBody) return;
    if (this.skipDepth || name === 'script' || name === 'style') {
      this.skipDepth++;
      return;
    }

    if (this.note) {
      this.note.depth++;
    } else if (name === 'aside' && isFootnoteAside(attrs)) {
      this.note = { depth: 1, id: attrs.id ?? `fn-${this.footnotes.length}`, parts: [] };
      return;
    }

    this.openMarkup(name, attrs);
  }

  text(text: string) {
    if (this.inTitle) {
      this.title += text;
      return;
    }
    if (!this.inBody || this.skipDepth) return;
    this.countText(text);
    this.emit(escapeHtml(text));
  }

  private countText(text: string) {
    if (this.heading !== undefined) this.heading += text;
    if (!this.note) this.charCount += text.length;
  }

  close(name: string) {
    if (name === 'title' && this.inTitle) {
      this.inTitle = false;
      return;
    }
    if (name === 'body') {
      this.inBody = false;
      return;
    }
    if (!this.inBody) return;
    if (this.skipDepth) {
      this.skipDepth--;
      return;
    }
    if (this.closeNote()) return;

    if (isHeading(name) && this.heading !== undefined) {
      this.firstHeading = this.heading.replace(/\s+/g, ' ').trim();
      this.heading = undefined;
    }
    if (name === 'a') {
      this.emit('</a>');
    } else if (ALLOWED_HTML_TAGS.has(name) && !VOID_TAGS.has(name)) {
      if (BLOCK_TAGS.has(name) && !this.note) this.blockDepth = Math.max(0, this.blockDepth - 1);
      this.emit(`</${name}>`);
    }
  }

  private closeNote() {
    if (!this.note || --this.note.depth > 0) return false;
    const { id, parts } = this.note;
    if (id) this.footnotes.push({ pathHash: this.pathHash, noteId: id, html: parts.join('') });
    this.note = undefined;
    return true;
  }

  private openMarkup(name: string, attrs: XmlAttributes) {
    if (isHeading(name) && !this.firstHeading && !this.note) this.heading = '';
    if (name === 'a') {
      this.emit(anchorMarkup(attrs, this.chapterPath));
      return;
    }
    const fragment = fragmentAttribute(fragmentId(name, attrs));
    if (name === 'img' || name === 'image') {
      const source = attrs.src ?? xmlAttribute(attrs, 'href', 'xlink:href');
      if (source) this.emitImage(source, attrs.alt ?? attrs['aria-label'] ?? '', fragment);
    } else if (ALLOWED_HTML_TAGS.has(name)) {
      this.emitTag(name, fragment);
    }
  }

  private emitImage(source: string, alt: string, fragment: string) {
    if (isExternalImageReference(source)) {
      if (!alt && !fragment && !normalizeExternalImageUrl(source)) return;
      const block = this.blockAttribute();
      this.countText(alt);
      this.emit(
        externalImageMarkup(source, alt, fragment + block) ??
          `<span${fragment}${block}>${escapeHtml(alt)}</span>`
      );
      return;
    }
    const path = resolvePosixPath(this.chapterPath, source);
    if (!path) return;
    this.assets.add(path);
    const block = this.blockAttribute();
    this.emit(
      `<img data-asset="${escapeAttr(path)}" alt="${escapeAttr(alt)}" class="folio-book-image"${fragment}${block} />`
    );
  }

  private emitTag(name: string, fragment: string) {
    const isVoid = VOID_TAGS.has(name);
    let block = '';
    if (BLOCK_TAGS.has(name) && !this.note) {
      block = this.blockAttribute();
      if (!isVoid) this.blockDepth++;
    }
    this.emit(`<${name}${fragment}${block}${isVoid ? ' /' : ''}>`);
  }

  private blockAttribute() {
    return this.blockDepth === 0 && !this.note ? ` data-block="${this.blockCount++}"` : '';
  }

  private emit(html: string) {
    (this.note?.parts ?? this.htmlParts).push(html);
  }
}

export function sanitizeEpubXhtml(xhtml: string, chapterPath: string, pathHash: string) {
  const chapter = new ChapterMarkup(chapterPath, pathHash);
  new SimpleXmlWalker(
    (name, attrs) => chapter.open(xmlLocalName(name), attrs),
    (text) => chapter.text(text),
    (name) => chapter.close(xmlLocalName(name))
  ).parse(xhtml);
  return chapter.result;
}
