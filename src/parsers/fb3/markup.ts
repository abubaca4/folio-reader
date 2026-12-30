import type { SaxesTagNS } from 'saxes';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { externalImageMarkup } from '../core/externalImages';
import type { Fb3Output } from './output';

const XLINK_NS = 'http://www.w3.org/1999/xlink';

export function attribute(tag: SaxesTagNS, name: string) {
  const attribute = tag.attributes[name];
  return attribute?.uri === '' && attribute.value.length <= 2048 ? attribute.value : undefined;
}

function href(tag: SaxesTagNS) {
  const link = Object.values(tag.attributes).find(
    (attribute) => attribute.uri === XLINK_NS && attribute.local === 'href'
  );
  return (link?.value ?? attribute(tag, 'href') ?? '').trim();
}

function fragment(href: string) {
  try {
    return decodeURIComponent(href.slice(1));
  } catch {
    return href.slice(1);
  }
}

interface Markup {
  element: string;
  css?: string;
  text?: boolean;
  style?: string;
}

const blocks = new Map<string, Markup>([
  ['title', { element: 'div', css: 'fb2-poem-title', text: true }],
  ['p', { element: 'p', text: true }],
  ['subtitle', { element: 'h3', css: 'fb2-subtitle', text: true }],
  ['epigraph', { element: 'blockquote', css: 'fb2-epigraph' }],
  ['blockquote', { element: 'blockquote', css: 'fb2-cite' }],
  ['annotation', { element: 'div' }],
  ['subscription', { element: 'div', css: 'fb2-text-author' }],
  ['div', { element: 'div' }],
  ['poem', { element: 'div', css: 'fb2-poem' }],
  ['stanza', { element: 'div', css: 'fb2-stanza' }],
  ['marker', { element: 'div' }],
  ['pre', { element: 'pre' }],
  ['ol', { element: 'ol' }],
  ['ul', { element: 'ul' }],
  ['li', { element: 'li', text: true }],
  ['table', { element: 'div', css: 'table-wrap' }],
  ['tr', { element: 'tr' }],
  ['th', { element: 'th', text: true }],
  ['td', { element: 'td', text: true }],
]);

const inline = new Map<string, Markup>([
  ['strong', { element: 'strong' }],
  ['em', { element: 'em' }],
  ['underline', { element: 'u' }],
  ['strikethrough', { element: 's' }],
  ['sub', { element: 'sub' }],
  ['sup', { element: 'sup' }],
  ['code', { element: 'code' }],
  ['spacing', { element: 'span', style: 'letter-spacing: 0.1em' }],
  ['smallcaps', { element: 'span', style: 'font-variant: small-caps' }],
  ['span', { element: 'span' }],
]);

function safeTableSpan(tag: SaxesTagNS, name: string) {
  const value = attribute(tag, name);
  return value && /^[1-9]\d{0,2}$/.test(value) ? ` ${name}="${value}"` : '';
}

export interface MarkupFrame {
  close?: string;
  text?: boolean;
  reference?: string;
  textAtOpen?: number;
  pendingListItem?: boolean;
  tableRows?: boolean;
  title?: boolean;
}

interface MarkupContext {
  attributes: string;
  pre: boolean;
  heading: boolean;
  verse: boolean;
  note: boolean;
}

export function isMarkup(name: string) {
  return blocks.has(name) || inline.has(name) || ['a', 'note', 'br', 'img'].includes(name);
}

function anchorMarkup(tag: SaxesTagNS, output: Fb3Output, ctx: MarkupContext) {
  const ref = href(tag);
  if (ref.length <= 2048) {
    if (/^https?:\/\/[^\s\\]/i.test(ref)) {
      return [` href="${escapeAttr(ref)}" target="_blank" rel="noopener noreferrer"`, 'a'];
    }
    if (!ctx.note && ref.length > 1 && ref.startsWith('#')) {
      return [output.target(fragment(ref)), 'a'];
    }
  }
  return ['', 'span'];
}

function imageMarkup(tag: SaxesTagNS, output: Fb3Output, attributes: string) {
  const source = output.image(attribute(tag, 'src') ?? '');
  const alt = attribute(tag, 'alt') ?? '';
  if (source && 'asset' in source) {
    return {
      html: `<img data-asset="${source.asset}" alt="${escapeAttr(alt)}" class="folio-book-image"${attributes}>`,
      image: true,
    };
  }
  const external = externalImageMarkup(source?.external, alt, attributes);
  return {
    html: external ?? `<span${attributes}>${escapeHtml(alt)}</span>`,
    image: Boolean(external),
    alt,
  };
}

function linkMarkup(tag: SaxesTagNS, output: Fb3Output, ctx: MarkupContext) {
  const { attributes } = ctx;
  if (tag.local === 'a') {
    const [attrs, element] = anchorMarkup(tag, output, ctx);
    return { html: `<${element}${attrs}${attributes}>`, close: `</${element}>`, text: true };
  }
  const note = href(tag).replace(/^#/, '');
  if (!note || note.length > 2048 || ctx.note) {
    return { html: `<span${attributes}>`, close: '</span>', text: true };
  }
  const ref = escapeAttr(note);
  return {
    html: `<a href="#fn-${ref}" data-footnote="${ref}" class="folio-footnote-ref"${attributes}>`,
    close: '</a>',
    text: true,
    reference: note,
  };
}

function elementMarkup(tag: SaxesTagNS, ctx: MarkupContext) {
  const { local: name } = tag;
  let layout = blocks.get(name) ?? inline.get(name)!;
  if (name === 'p') {
    if (ctx.pre) layout = { element: 'span', text: true };
    else if (ctx.heading) layout = { element: 'h2', css: 'fb2-chapter-title', text: true };
    else if (ctx.verse) layout = { element: 'p', css: 'fb2-verse', text: true };
  }
  const { element, css, style, text } = layout;
  const classAttr = css ? ` class="${css}"` : '';
  const styleAttr = style ? ` style="${style}"` : '';
  const cell =
    name === 'td' || name === 'th'
      ? safeTableSpan(tag, 'colspan') + safeTableSpan(tag, 'rowspan')
      : '';
  return {
    html: `<${element}${classAttr}${styleAttr}${cell}${ctx.attributes}>`,
    close: `</${element}>${name === 'p' && ctx.pre ? '\n' : ''}`,
    text,
  };
}

interface RenderedMarkup {
  html: string;
  alt?: string;
  image?: boolean;
  close?: string;
  text?: boolean;
  reference?: string;
}

export function openMarkup(tag: SaxesTagNS, output: Fb3Output, ctx: MarkupContext): RenderedMarkup {
  switch (tag.local) {
    case 'br':
      return { html: `<br${ctx.attributes}>` };
    case 'img':
      return imageMarkup(tag, output, ctx.attributes);
    case 'a':
    case 'note':
      return linkMarkup(tag, output, ctx);
    default:
      return elementMarkup(tag, ctx);
  }
}
