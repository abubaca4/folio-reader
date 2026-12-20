import { escapeAttr } from '@/utils/xmlSanitize';
import { resolvePosixPath } from '../packages/paths';
import type { XmlAttributes } from '../xml/attributes';

const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];
export const BLOCK_TAGS = new Set([
  'p',
  ...HEADINGS,
  'blockquote',
  'pre',
  'li',
  'table',
  'figure',
  'hr',
]);
export const VOID_TAGS = new Set(['br', 'hr', 'img']);
export const ALLOWED_HTML_TAGS = new Set([
  ...BLOCK_TAGS,
  'div',
  'span',
  'em',
  'i',
  'strong',
  'b',
  'u',
  's',
  'sup',
  'sub',
  'code',
  'ul',
  'ol',
  'thead',
  'tbody',
  'tr',
  'td',
  'th',
  'br',
  'figcaption',
  'section',
]);

export function fragmentId(name: string, attrs: XmlAttributes) {
  return attrs.id || attrs['xml:id'] || (name === 'a' ? attrs.name : undefined);
}

export function fragmentAttribute(id?: string) {
  return id ? ` id="${escapeAttr(id)}"` : '';
}

export function isFootnoteAside(attrs: XmlAttributes) {
  const type = (attrs['epub:type'] ?? '').toLowerCase();
  return (
    type.includes('footnote') ||
    type.includes('endnote') ||
    attrs.role?.toLowerCase() === 'doc-footnote'
  );
}

function isNoteReference(attrs: XmlAttributes, href: string) {
  return (
    attrs['epub:type']?.toLowerCase().includes('noteref') ||
    attrs.role?.toLowerCase() === 'doc-noteref' ||
    href.includes('#fn') ||
    href.includes('#note')
  );
}

function isWebUrl(href: string) {
  return /^https?:\/\//i.test(href);
}

export function anchorMarkup(attrs: XmlAttributes, chapterPath: string) {
  const id = fragmentId('a', attrs);
  const fragment = fragmentAttribute(id);
  const alias =
    attrs.name && attrs.name !== id ? `<span${fragmentAttribute(attrs.name)}></span>` : '';
  const href = attrs.href ?? '';
  if (href && isNoteReference(attrs, href)) {
    const [, hash] = href.split('#');
    const noteId = href.startsWith('#')
      ? href.slice(1)
      : resolvePosixPath(chapterPath, href) + (hash === undefined ? '' : `#${hash}`);
    const escaped = escapeAttr(noteId);
    return `${alias}<a href="#fn-${escaped}" data-footnote="${escaped}" class="folio-footnote-ref"${fragment}>`;
  }
  if (isWebUrl(href)) {
    return `${alias}<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer"${fragment}>`;
  }
  return `${alias}<a${fragment}>`;
}

export function imagePath(attrs: XmlAttributes, chapterPath: string) {
  const src = attrs.src ?? attrs['xlink:href'] ?? attrs.href ?? '';
  if (!src || src.startsWith('data:') || isWebUrl(src)) return '';
  return resolvePosixPath(chapterPath, src);
}
