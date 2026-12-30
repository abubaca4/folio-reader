import type { FileEntry } from '@zip.js/zip.js';
import type { SaxesTagNS } from 'saxes';
import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { escapeHtml } from '@/utils/xmlSanitize';
import { MAX_FB3_METADATA_BYTES } from './parts';
import { createFb3XmlParser, readFb3Xml } from './xml';

const DESCRIPTION_NS = 'http://www.fictionbook.org/FictionBook3/description';

interface Fb3Metadata {
  title: string;
  authors: string[];
  genres: string[];
  language?: string;
  series?: string;
  seriesNumber?: string;
  year?: string;
  annotation?: string;
}

function attribute(tag: SaxesTagNS, name: string) {
  return (
    tag.attributes[name]?.value ??
    Object.values(tag.attributes).find((attr) => attr.uri === DESCRIPTION_NS && attr.local === name)
      ?.value
  )?.trim();
}

function yearOf(value?: string) {
  return /^\d{4}(?=$|-)/.exec(value ?? '')?.[0];
}

class Description {
  readonly metadata: Fb3Metadata;
  private readonly path: string[] = [];
  private capture?: { depth: number; text: string[]; apply: (text: string) => void };
  private author?: { name?: string; first?: string; middle?: string; last?: string };
  private seriesNumber?: string;
  private writtenYear?: string;
  private title?: string;
  private paperSeries?: string;

  constructor(fileName: string) {
    this.metadata = {
      title: fileName.replace(/\.fb3$/i, '').trim() || fileName,
      authors: [],
      genres: [],
    };
  }

  open(tag: SaxesTagNS) {
    const name = tag.uri === DESCRIPTION_NS ? tag.local : '';
    this.path.push(name);
    const depth = this.path.length;
    if (depth === 1 && name !== 'fb3-description') throw new Error('Invalid FB3 description');
    if (depth > 64) throw new Error('FB3 description nesting is too deep');
    if (this.capture) {
      if (name === 'br' || name === 'p') this.capture.text.push('\n');
      return;
    }
    this.readField(tag, this.path.slice(1));
  }

  private readField(tag: SaxesTagNS, path: string[]) {
    switch (path.join('/')) {
      case 'title/main':
        this.read((value) => (this.title ??= value));
        break;
      case 'lang':
        this.read((value) => (this.metadata.language ??= normalizeBookLanguage(value)));
        break;
      case 'annotation':
        this.read(
          (value) => (this.metadata.annotation ??= escapeHtml(value).replaceAll('\n', '<br>'))
        );
        break;
      case 'sequence':
        this.seriesNumber = attribute(tag, 'number');
        break;
      case 'sequence/title/main':
        this.read((value) => {
          if (this.metadata.series) return;
          this.metadata.series = value;
          this.metadata.seriesNumber = this.seriesNumber;
        });
        break;
      case 'paper-publish-info':
        this.metadata.year ??= yearOf(attribute(tag, 'year'));
        break;
      case 'paper-publish-info/sequence':
        this.read((value) => (this.paperSeries ??= value));
        break;
      case 'written/date':
        this.writtenYear ??= yearOf(attribute(tag, 'value'));
        this.read((value) => (this.writtenYear ??= yearOf(value)));
        break;
      case 'fb3-classification/class':
      case 'fb3-classification/subject':
        this.read((value) => this.metadata.genres.push(value));
        break;
      case 'fb3-relations/subject':
        this.startAuthor(attribute(tag, 'link'));
        break;
      default:
        this.readAuthor(path);
    }
  }

  private startAuthor(role?: string) {
    if (role === 'author' || role === 'co_author') this.author = {};
  }

  private read(apply: (text: string) => void) {
    this.capture = { depth: this.path.length, text: [], apply };
  }

  private readAuthor([relations, subject, name, child]: string[]) {
    const author = this.author;
    if (!author || relations !== 'fb3-relations' || subject !== 'subject') return;
    if (this.path.length === 5 && name === 'title' && child === 'main') {
      this.read((value) => (author.name ??= value));
      return;
    }
    if (this.path.length !== 4) return;
    if (name === 'first-name') this.read((value) => (author.first ??= value));
    if (name === 'middle-name') this.read((value) => (author.middle ??= value));
    if (name === 'last-name') this.read((value) => (author.last ??= value));
  }

  text(value: string) {
    this.capture?.text.push(value);
  }

  close() {
    const depth = this.path.length;
    if (this.capture?.depth === depth) {
      const { text, apply } = this.capture;
      this.capture = undefined;
      const value = text
        .join('')
        .replace(/[\t\r ]+/g, ' ')
        .replace(/ *\n[\s\n]*/g, '\n')
        .trim();
      if (value) apply(value);
    }
    if (this.path.pop() === 'subject' && depth === 3 && this.author) {
      const { name, first, middle, last } = this.author;
      const author = name || [first, middle, last].filter(Boolean).join(' ');
      if (author) this.metadata.authors.push(author);
      this.author = undefined;
    }
  }

  finish() {
    const metadata = this.metadata;
    metadata.title = this.title ?? metadata.title;
    metadata.year ??= this.writtenYear;
    metadata.series ??= this.paperSeries;
    metadata.authors = [...new Set(metadata.authors)];
    metadata.genres = [...new Set(metadata.genres)];
    return metadata;
  }
}

export async function readFb3Description(entry: FileEntry, fileName: string, signal?: AbortSignal) {
  const description = new Description(fileName);
  const xml = createFb3XmlParser();
  xml.on('opentag', (tag) => description.open(tag));
  xml.on('text', (value) => description.text(value));
  xml.on('cdata', (value) => description.text(value));
  xml.on('closetag', () => description.close());
  await readFb3Xml(entry, xml, { maxBytes: MAX_FB3_METADATA_BYTES, signal });
  return description.finish();
}
