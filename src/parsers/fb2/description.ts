import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { isExternalImageReference, normalizeExternalImageUrl } from '../core/externalImages';
import { getAttr, stripHashPrefix } from './attributes';

const AUTHOR_FIELDS = {
  'first-name': 'firstName',
  'middle-name': 'middleName',
  'last-name': 'lastName',
  nickname: 'nickname',
} as const;
type AuthorField = (typeof AUTHOR_FIELDS)[keyof typeof AUTHOR_FIELDS];

interface DescriptionMetadata {
  title: string;
  authors: string[];
  language?: string;
  year?: string;
  series?: string;
  seriesNumber?: string;
  genres: string[];
  coverAssetId?: string;
}

export class Fb2Description {
  readonly metadata: DescriptionMetadata;
  readonly annotationParts: string[] = [];
  inAnnotation = false;
  externalCover?: { url: string; alt: string };
  private readonly fallbackTitle: string;
  private inTitleInfo = false;
  private inBookTitle = false;
  private inLang = false;
  private dateText?: string;
  private inGenre = false;
  private inCoverpage = false;
  private author?: Partial<Record<AuthorField, string>>;
  private authorField?: AuthorField;

  constructor(fileName: string) {
    this.fallbackTitle = fileName.replace(/\.fb2$/i, '');
    this.metadata = { title: this.fallbackTitle, authors: [], genres: [] };
  }

  open(name: string, attrs: Record<string, string>): boolean {
    if (name === 'title-info') {
      this.inTitleInfo = true;
      return true;
    }
    if (!this.inTitleInfo) return false;

    if (name === 'book-title') {
      this.inBookTitle = true;
      this.metadata.title = '';
      return true;
    }
    if (name === 'author') {
      this.flushAuthor();
      return true;
    }
    if (this.author) {
      this.openAuthorField(name);
      return true;
    }
    return this.openDetail(name, attrs);
  }

  text(text: string): boolean {
    if (!this.inTitleInfo) return false;
    const metadata = this.metadata;
    if (this.inBookTitle) {
      metadata.title += text;
    } else if (this.author && this.authorField) {
      this.author[this.authorField] = (this.author[this.authorField] ?? '') + text;
    } else if (this.inLang) {
      metadata.language = (metadata.language ?? '') + text;
    } else if (this.dateText !== undefined) {
      this.dateText += text;
    } else if (this.inGenre && metadata.genres.length > 0) {
      const index = metadata.genres.length - 1;
      metadata.genres[index] = (metadata.genres[index] ?? '') + text;
    } else {
      return false;
    }
    return true;
  }

  close(name: string): boolean {
    if (!this.inTitleInfo) return false;
    if (name === 'title-info') {
      this.inTitleInfo = false;
      return true;
    }
    if (name === 'book-title') {
      this.inBookTitle = false;
      this.metadata.title = this.metadata.title.trim() || this.fallbackTitle;
      return true;
    }
    if (name === 'author' && this.author) {
      this.flushAuthor();
      this.author = undefined;
      return true;
    }
    if (this.author && Object.hasOwn(AUTHOR_FIELDS, name)) {
      this.authorField = undefined;
      return true;
    }
    return this.closeDetail(name);
  }

  private flushAuthor(): void {
    const author = this.author;
    if (author) {
      const full = [author.firstName, author.middleName, author.lastName]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join(' ');
      const name = full || author.nickname?.trim();
      if (name) this.metadata.authors.push(name);
    }
    this.author = {};
    this.authorField = undefined;
  }

  private openAuthorField(name: string): void {
    if (!Object.hasOwn(AUTHOR_FIELDS, name)) return;
    const field = AUTHOR_FIELDS[name as keyof typeof AUTHOR_FIELDS];
    const author = this.author!;
    if (author[field] || (field === 'firstName' && (author.lastName || author.nickname))) {
      this.flushAuthor();
    }
    this.authorField = field;
  }

  private openDetail(name: string, attrs: Record<string, string>): boolean {
    switch (name) {
      case 'lang':
        this.inLang = true;
        return true;
      case 'date':
        this.metadata.year ||= getAttr(attrs, 'value') || undefined;
        this.dateText = this.metadata.year ? undefined : '';
        return true;
      case 'genre':
        this.inGenre = true;
        this.metadata.genres.push('');
        return true;
      case 'sequence':
        if (!this.metadata.series) {
          this.metadata.series = getAttr(attrs, 'name');
          this.metadata.seriesNumber = getAttr(attrs, 'number');
        }
        return true;
      case 'annotation':
        this.inAnnotation = true;
        return true;
      case 'coverpage':
        this.inCoverpage = true;
        return true;
      case 'image':
        if (!this.inCoverpage) return false;
        this.readCover(attrs);
        return true;
      default:
        return false;
    }
  }

  private readCover(attrs: Record<string, string>) {
    const source = getAttr(attrs, 'l:href', 'xlink:href', 'href') ?? '';
    if (isExternalImageReference(source)) {
      if (this.externalCover) return;
      const url = normalizeExternalImageUrl(source);
      if (url) this.externalCover = { url, alt: getAttr(attrs, 'alt') ?? '' };
    } else {
      this.metadata.coverAssetId ||= stripHashPrefix(source) || undefined;
    }
  }

  private closeDetail(name: string): boolean {
    const metadata = this.metadata;
    switch (name) {
      case 'lang': {
        this.inLang = false;
        const language = metadata.language?.trim();
        metadata.language = language ? normalizeBookLanguage(language) : undefined;
        return true;
      }
      case 'date':
        metadata.year = (metadata.year ?? this.dateText)?.trim();
        this.dateText = undefined;
        return true;
      case 'genre': {
        this.inGenre = false;
        const index = metadata.genres.length - 1;
        if (index >= 0) metadata.genres[index] = (metadata.genres[index] ?? '').trim();
        return true;
      }
      case 'annotation':
        this.inAnnotation = false;
        return true;
      case 'coverpage':
        this.inCoverpage = false;
        return true;
      default:
        return false;
    }
  }
}
