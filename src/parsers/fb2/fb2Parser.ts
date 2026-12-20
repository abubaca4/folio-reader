import { escapeHtml } from '@/utils/xmlSanitize';
import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';
import { TolerantXmlStreamParser } from '../tolerantXmlStream';
import { createXmlDecoder, XML_PROLOG_BYTES } from '../xml/encoding';
import { getAttr } from './attributes';
import { Fb2Binary } from './binary';
import { Fb2Description } from './description';
import { frontMatter } from './frontMatter';
import { Fb2Markup } from './markup';
import { Fb2Notes } from './notes';
import { Fb2Sections } from './sections';
import { feedXml } from './stream';

const VOID_TAGS = new Set(['empty-line', 'image']);
type Target = { kind: 'annotation' | 'title' | 'body' | 'note' | 'noteTitle'; parts: string[] };

class FictionBook {
  private readonly description: Fb2Description;
  private readonly sections: Fb2Sections;
  private readonly notes: Fb2Notes;
  private readonly markup = new Fb2Markup();
  private binary?: Fb2Binary;
  private target?: Target;
  private rootName?: string;
  private bodyMode?: 'main' | 'notes';
  private bodyDepth = 0;
  private seenMainBody = false;
  private readableText = false;

  constructor(private readonly job: ParseJob) {
    this.description = new Fb2Description(job.context.fileName);
    this.sections = new Fb2Sections(job.writer, () => this.description.metadata.title);
    this.notes = new Fb2Notes(job.context.pathHash, (record) => job.writer.footnote(record));
  }

  readonly xml = new TolerantXmlStreamParser(
    {
      onOpenTag: (name, attrs) => this.checkpoint(this.open(name.toLowerCase(), attrs)),
      onText: (text) => this.text(text),
      onCloseTag: (name) => this.checkpoint(this.close(name.toLowerCase())),
    },
    { voidTags: VOID_TAGS }
  );

  get output() {
    const chapters = this.sections.output;
    if (
      this.rootName !== 'fictionbook' ||
      !this.seenMainBody ||
      !(this.readableText || this.markup.hasBodyImage) ||
      !chapters.chapterCount
    ) {
      throw new Error('Expected a FictionBook document with readable body content');
    }

    const metadata = this.description.metadata;
    return {
      ...metadata,
      language: metadata.language || undefined,
      year: metadata.year || undefined,
      series: metadata.series || undefined,
      seriesNumber: metadata.seriesNumber || undefined,
      genres: metadata.genres.filter(Boolean),
      annotation: this.description.annotationParts.join('').trim() || undefined,
      ...chapters,
    };
  }

  private checkpoint(write: void | Promise<void>) {
    return write?.then(() => this.job.throwIfAborted());
  }

  private updateTarget() {
    if (this.description.inAnnotation) {
      this.target = { kind: 'annotation', parts: this.description.annotationParts };
      return;
    }
    if (this.bodyMode === 'notes') {
      this.target = this.notes.target;
      return;
    }
    const section = this.bodyMode === 'main' ? this.sections.current : undefined;
    this.target = section?.inTitle
      ? { kind: 'title', parts: section.titleParts }
      : section && { kind: 'body', parts: section.htmlParts };
  }

  private open(name: string, attrs: Record<string, string>) {
    this.rootName ??= name;
    if (name === 'binary') {
      this.binary = new Fb2Binary(attrs);
      return;
    }
    if (this.description.open(name, attrs)) {
      if (name === 'annotation') this.updateTarget();
      return;
    }
    if (name === 'body') return this.openBody(getAttr(attrs, 'name')?.toLowerCase());
    if (this.bodyMode === 'notes' && this.notes.open(name, attrs)) {
      this.updateTarget();
      return;
    }
    if (this.bodyMode === 'main') {
      return this.openSectionTag(name, attrs);
    }
    this.openMarkup(name, attrs);
  }

  private openBody(name?: string) {
    this.bodyDepth++;
    if (name === 'notes' || name === 'comments') {
      this.bodyMode = 'notes';
      return;
    }
    this.bodyMode = 'main';
    if (this.seenMainBody) return;
    this.seenMainBody = true;
    const chapter = frontMatter(this.description);
    if (chapter) return this.sections.frontMatter(chapter);
  }

  private openSectionTag(name: string, attrs: Record<string, string>) {
    if (name === 'section') {
      const write = this.sections.open(attrs);
      this.updateTarget();
      return write;
    }
    const section = this.sections.ensureIntro();
    if (name === 'title' && !this.markup.depth && !section.inTitle && !section.hasCapturedTitle) {
      section.inTitle = true;
      this.updateTarget();
      return;
    }
    if (section.inTitle) {
      if (name === 'p' && section.titleParts.length) section.titleParts.push(' ');
      return;
    }
    this.openMarkup(name, attrs);
  }

  private openMarkup(name: string, attrs: Record<string, string>) {
    const target = this.target;
    if (!target || target.kind === 'title' || target.kind === 'noteTitle') return;
    const body = target.kind === 'body' ? this.sections.current : undefined;
    const html = this.markup.open(name, attrs, body);
    if (html) target.parts.push(html);
  }

  private text(text: string) {
    if (this.binary) {
      this.binary.write(text);
      return;
    }
    if (this.description.text(text) || !this.target) return;
    const { kind, parts } = this.target;
    if (kind === 'title' || kind === 'noteTitle') {
      if (kind === 'title' && /\S/.test(text)) this.readableText = true;
      parts.push(text);
      return;
    }
    if (kind === 'body' && !this.countBodyText(text)) return;
    parts.push(escapeHtml(text));
  }

  private countBodyText(text: string) {
    const visible = /\S/.test(text);
    if (visible) this.readableText = true;
    if (!this.markup.depth && !visible) return false;
    const section = this.sections.current;
    if (section) {
      section.charCount += text.length;
      if (visible) section.hasBodyContent = true;
    }
    return true;
  }

  private close(name: string) {
    if (name === 'binary' && this.binary) {
      const asset = this.binary.finish(this.job.context.pathHash);
      this.binary = undefined;
      if (asset) return this.job.writer.asset(asset);
      return;
    }
    if (this.description.close(name)) {
      if (name === 'annotation') this.updateTarget();
      return;
    }
    if (name === 'body') return this.closeBody();
    const note = this.bodyMode === 'notes' && this.notes.close(name);
    if (note) {
      this.updateTarget();
      return note === true ? undefined : note;
    }
    return this.closeSectionTag(name);
  }

  private closeSectionTag(name: string) {
    const section = this.bodyMode === 'main' ? this.sections.current : undefined;
    if (section?.inTitle) {
      if (name === 'title') {
        section.captureTitle();
        this.updateTarget();
      }
      return;
    }
    if (section && name === 'section') {
      const write = this.sections.close(false);
      this.updateTarget();
      return write;
    }
    const target = this.target;
    if (target && target.kind !== 'title' && target.kind !== 'noteTitle') {
      const html = this.markup.close(name);
      if (html) target.parts.push(html);
    }
  }

  private closeBody() {
    this.bodyDepth = Math.max(0, this.bodyDepth - 1);
    const write = this.bodyMode === 'main' ? this.sections.finish() : undefined;
    if (write) return write.then(() => this.finishBody());
    this.finishBody();
  }

  private finishBody() {
    if (!this.bodyDepth) this.bodyMode = undefined;
    this.updateTarget();
  }
}

export class Fb2Parser extends AbstractBookParser {
  readonly format = 'fb2' as const;

  protected async parseBook(job: ParseJob) {
    const { blob } = job.context;
    const head = await blob.slice(0, XML_PROLOG_BYTES).arrayBuffer();
    const book = new FictionBook(job);
    await feedXml(job, createXmlDecoder(new Uint8Array(head)), book.xml);
    return book.output;
  }
}
