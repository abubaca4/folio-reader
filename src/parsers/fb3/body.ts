import type { SaxesTagNS } from 'saxes';
import type { TocItem } from '@/types/book';
import { escapeHtml } from '@/utils/xmlSanitize';
import { attribute, isMarkup, openMarkup, type MarkupFrame } from './markup';
import type { Fb3Output } from './output';
import { createFb3XmlParser, FB3_BODY_NS } from './xml';

const MAX_DEPTH = 128;
const MAX_CHAPTER_HTML = 4 * 1024 * 1024;
const CHAPTER_HTML_TARGET = 256 * 1024;
const CHAPTER_BLOCK_TARGET = 512;
const MAX_TITLE = 512;
const MAX_NOTE_REFERENCES = 65536;

interface Section {
  title: string;
  key?: string;
  first?: number;
  anchor?: string;
  children: TocItem[];
}

interface Frame {
  name: string;
  skip?: boolean;
  markup?: MarkupFrame;
}

class Fragment {
  readonly parts: string[] = [];
  size = 0;
  chars = 0;
  blocks = 0;
  visible = 0;
  anchored = false;

  append(html: string) {
    if (!html) return;
    this.size += html.length;
    if (this.size > MAX_CHAPTER_HTML) throw new Error('FB3 content block is too large');
    this.parts.push(html);
  }

  get shouldSplit() {
    return this.size >= CHAPTER_HTML_TARGET || this.blocks >= CHAPTER_BLOCK_TARGET;
  }
}

function section(key?: string): Section {
  return { title: '', key, children: [] };
}

export class Fb3Body {
  readonly parser = createFb3XmlParser();
  readonly toc: TocItem[] = [];
  private readonly frames: Frame[] = [];
  private readonly sections: Section[] = [];
  private readonly intro = section();
  private fragment = new Fragment();
  private note?: Section;
  private readonly noteNumbers = new Map<string, number>();
  private readonly chapterKeys = new Set<string>();
  private introToc = false;
  private hasContent = false;
  private bytesWithEvents = 0;
  private hadEvent = false;

  constructor(
    private readonly output: Fb3Output,
    private readonly bookTitle: string
  ) {
    this.parser.on('opentag', (tag) => this.open(tag));
    this.parser.on('closetag', () => this.close());
    this.parser.on('text', (text) => this.text(text));
    this.parser.on('cdata', (text) => this.text(text));
    this.parser.on('comment', () => (this.hadEvent = true));
    this.parser.on('processinginstruction', () => (this.hadEvent = true));
  }

  checkChunk(bytesRead: number) {
    // An unfinished XML token can span multiple Saxes writes.
    if (this.hadEvent) this.bytesWithEvents = bytesRead;
    this.hadEvent = false;
    if (bytesRead - this.bytesWithEvents > MAX_CHAPTER_HTML) {
      throw new Error('FB3 XML token is too large');
    }
  }

  finish() {
    if (!this.hasContent) throw new Error('FB3 body contains no readable content');
  }

  private get current() {
    return this.note ?? this.sections.at(-1) ?? this.intro;
  }

  private open(tag: SaxesTagNS) {
    this.hadEvent = true;
    const parent = this.frames.at(-1);
    if (this.frames.length >= MAX_DEPTH) throw new Error('FB3 body is nested too deeply');
    const { local: name, uri } = tag;
    const frame: Frame = { name };
    this.frames.push(frame);
    if (!parent) {
      if (name !== 'fb3-body' || uri !== FB3_BODY_NS) throw new Error('Expected an FB3 body');
      this.intro.key = attribute(tag, 'id');
      return;
    }
    if (parent.skip || uri !== FB3_BODY_NS) {
      frame.skip = true;
      return;
    }
    if (this.openStructure(tag, parent)) return;
    if (isMarkup(name) && parent.name !== 'notes') {
      frame.markup = this.render(tag, parent);
    } else {
      frame.skip = true;
    }
  }

  private openStructure(tag: SaxesTagNS, parent: Frame) {
    switch (tag.local) {
      case 'section':
        if (parent.name !== 'fb3-body' && parent.name !== 'section') return false;
        this.emitChapter();
        this.sections.push(section(attribute(tag, 'id')));
        return true;
      case 'notes':
        if (parent.name !== 'fb3-body') return false;
        this.emitChapter();
        return true;
      case 'notebody':
        if (parent.name !== 'notes') return false;
        this.note = section(attribute(tag, 'id'));
        return true;
      default:
        return false;
    }
  }

  private render(tag: SaxesTagNS, parent: Frame): MarkupFrame {
    const { local: name } = tag;
    const top = !parent.markup;
    if (top && !this.note && this.fragment.shouldSplit) this.emitChapter();
    this.openContainerChild(parent, name);
    const title = name === 'title' && top;
    const rendered = openMarkup(tag, this.output, {
      attributes: this.markupAttributes(tag, top),
      heading: parent.markup?.title === true,
      pre: this.frames.some((frame) => frame.name === 'pre'),
      verse: parent.name === 'stanza',
      note: Boolean(this.note),
    });
    this.fragment.append(rendered.html);
    if (rendered.image) this.fragment.visible++;
    if (rendered.alt) this.trackText(rendered.alt);
    if (title || (name === 'p' && parent.markup?.title)) this.addTitle(' ');
    return {
      title,
      text: rendered.text ?? parent.markup?.text,
      close: rendered.close,
      reference: rendered.reference,
      textAtOpen: this.fragment.visible,
    };
  }

  private markupAttributes(tag: SaxesTagNS, top: boolean) {
    if (this.note) return '';
    const anchor = this.output.bookmark(attribute(tag, 'id'));
    if (anchor) this.fragment.anchored = true;
    const id = anchor ? ` id="${anchor}"` : '';
    const block = top ? ` data-block="${this.fragment.blocks++}"` : '';
    return id + block;
  }

  private openContainerChild(parent: Frame, name: string) {
    if ((parent.name === 'ol' || parent.name === 'ul') && parent.markup) {
      if (name === 'li' && parent.markup.pendingListItem) {
        this.fragment.append('</li>');
        parent.markup.pendingListItem = false;
      } else if ((name === 'ol' || name === 'ul') && !parent.markup.pendingListItem) {
        this.fragment.append('<li>');
        parent.markup.pendingListItem = true;
      }
    }
    if (parent.name === 'table' && name === 'tr' && parent.markup && !parent.markup.tableRows) {
      this.fragment.append('<table><tbody>');
      parent.markup.tableRows = true;
    }
  }

  private close() {
    this.hadEvent = true;
    const frame = this.frames.pop()!;
    if (frame.skip) return;
    if (frame.markup) this.closeMarkup(frame);
    else if (frame.name === 'section') this.closeSection();
    else if (frame.name === 'notebody') this.closeNote();
    else if (frame.name === 'fb3-body') this.emitChapter();
  }

  private closeMarkup({ name, markup }: Frame) {
    const { reference, textAtOpen, pendingListItem, tableRows, close } = markup!;
    if (reference && textAtOpen === this.fragment.visible) this.addNoteLabel(reference);
    if (pendingListItem) this.fragment.append('</li>');
    if (tableRows) this.fragment.append('</tbody></table>');
    const parent = this.frames.at(-1);
    if (name === 'li' && (parent?.name === 'ol' || parent?.name === 'ul') && parent.markup) {
      parent.markup.pendingListItem = true;
    } else if (close) {
      this.fragment.append(close);
    }
  }

  private addNoteLabel(reference: string) {
    let number = this.noteNumbers.get(reference);
    if (number === undefined) {
      if (this.noteNumbers.size >= MAX_NOTE_REFERENCES) {
        throw new Error('Too many FB3 note references');
      }
      number = this.noteNumbers.size + 1;
      this.noteNumbers.set(reference, number);
    }
    const label = `[${number}]`;
    this.fragment.append(label);
    this.trackText(label);
  }

  private text(text: string) {
    this.hadEvent = true;
    if (!this.frames.at(-1)?.markup?.text) return;
    // Saxes can deliver an entire text node in one event.
    if (text.length > MAX_CHAPTER_HTML) throw new Error('FB3 text node is too large');
    this.fragment.append(escapeHtml(text));
    this.trackText(text);
  }

  private trackText(text: string) {
    if (/\S/.test(text)) this.fragment.visible++;
    this.fragment.chars += text.length;
    if (this.frames.some((frame) => frame.markup?.title)) this.addTitle(text);
  }

  private addTitle(text: string) {
    const section = this.current;
    if (section.title.length < MAX_TITLE) {
      let normalized = text.replace(/\s+/g, ' ');
      if (!section.title || section.title.endsWith(' ')) normalized = normalized.trimStart();
      section.title += normalized.slice(0, MAX_TITLE - section.title.length);
    }
  }

  private closeSection() {
    this.emitChapter();
    const section = this.sections.pop()!;
    if (section.first === undefined) return;
    const parent = this.sections.at(-1);
    (parent?.children ?? this.toc).push(this.tocEntry(section, `Section ${section.first + 1}`));
  }

  private closeNote() {
    const note = this.note!;
    if (note.key && this.fragment.visible) {
      this.output.note({ noteId: note.key, html: this.fragment.parts.join('') });
    }
    this.fragment = new Fragment();
    this.note = undefined;
  }

  private emitChapter() {
    const content = this.fragment;
    this.fragment = new Fragment();
    if (!content.visible && !content.anchored) return;
    this.hasContent ||= content.visible > 0;
    const index = this.output.chapterIds.length;
    const anchors: string[] = [];
    for (const section of [this.intro, ...this.sections]) {
      if (section.first !== undefined) continue;
      section.first = index;
      section.anchor = this.output.bookmark(section.key);
      if (section.anchor) anchors.push(`<span id="${section.anchor}"></span>`);
    }
    const section = this.current;
    const key = section.first === index && section.key ? section.key : undefined;
    const chapterId =
      key && !this.chapterKeys.has(key) ? `fb3-section:${key}` : `fb3-chapter-${index}`;
    if (key) this.chapterKeys.add(key);
    this.output.chapter({
      chapterId,
      title: this.title(section) || this.bookTitle,
      html: anchors.join('') + content.parts.join(''),
      charCount: content.chars,
      blockCount: content.blocks,
    });
    if (section === this.intro && !this.introToc) {
      this.introToc = true;
      this.toc.push(this.tocEntry(section, this.bookTitle));
    }
  }

  private title(section: Section) {
    return section.title.replace(/\s+/g, ' ').trim();
  }

  private tocEntry(section: Section, fallback: string): TocItem {
    return {
      id: `fb3-toc-${section.first}-${this.sections.length}`,
      title: this.title(section) || fallback,
      chapterIndex: section.first!,
      anchorId: section.anchor,
      children: section.children,
    };
  }
}
