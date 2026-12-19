import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { type XmlAttributes, xmlAttribute } from '../xml/attributes';
import { createXmlParser } from '../xml/events';
import { type ExtractedCloudBookMetadata, stripStem } from './catalogMetadata';

const authorFields = ['first-name', 'middle-name', 'last-name', 'nickname'] as const;
type AuthorField = (typeof authorFields)[number];
type Field = AuthorField | 'book-title' | 'lang';

export function createFb2MetadataParser(fileName: string) {
  const meta: ExtractedCloudBookMetadata = { format: 'fb2', title: '', authors: [] };
  let language = '';
  let titleInfoDepth = 0;
  let authorDepth = 0;
  let depth = 0;
  let done = false;
  let author: Partial<Record<AuthorField, string>> = {};
  let capture: { field: Field; depth: number } | undefined;

  function flushAuthor() {
    const full = authorFields
      .slice(0, 3)
      .map((field) => author[field]?.trim())
      .filter(Boolean);
    const name = full.join(' ') || author.nickname?.trim();
    if (name) meta.authors.push(name);
    author = {};
    authorDepth = 0;
  }

  function readSequence(attrs: XmlAttributes) {
    if (meta.series) return;
    const series = xmlAttribute(attrs, 'name')?.trim();
    if (!series) return;
    meta.series = series;
    const number = xmlAttribute(attrs, 'number')?.trim();
    if (number && Number.isFinite(Number(number))) meta.seriesIndex = Number(number);
  }

  const parser = createXmlParser(
    {
      open(name, attrs) {
        if (done) return;
        depth++;
        if (name === 'title-info') titleInfoDepth = depth;
        if (!titleInfoDepth || capture) return;
        if (name === 'book-title' || name === 'lang') capture = { field: name, depth };
        else if (name === 'author') authorDepth = depth;
        else if (authorDepth && authorFields.includes(name as AuthorField)) {
          capture = { field: name as AuthorField, depth };
        } else if (name === 'sequence' && !authorDepth) {
          readSequence(attrs);
        }
      },
      text(value) {
        const field = capture?.field;
        if (!field || done) return;
        if (field === 'book-title') meta.title += value;
        else if (field === 'lang') language += value;
        else author[field] = (author[field] ?? '') + value;
      },
      close(name) {
        if (done) return;
        if (capture?.depth === depth) capture = undefined;
        if (authorDepth === depth) flushAuthor();
        if (titleInfoDepth === depth) titleInfoDepth = 0;
        depth--;
        if (name === 'description') done = true;
      },
    },
    true
  );

  return {
    parser,
    get done() {
      return done;
    },
    result() {
      if (authorDepth) flushAuthor();
      meta.title = meta.title.trim() || stripStem(fileName);
      const normalizedLang = normalizeBookLanguage(language.trim());
      if (normalizedLang) meta.language = normalizedLang;
      return meta;
    },
  };
}
