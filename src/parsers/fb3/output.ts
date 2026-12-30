import type { FileEntry } from '@zip.js/zip.js';
import type { ChapterRecord, FootnoteRecord } from '@/types/book';
import { escapeAttr } from '@/utils/xmlSanitize';
import type { ParseJob } from '../core/abstractBookParser';
import { readFb3Image } from './package';

const MAX_NAVIGATION_ITEMS = 65536;

interface Anchor {
  id: string;
  chapter?: number;
}

interface Image {
  id: string;
  entry: FileEntry;
  usable?: boolean;
}

export class Fb3Output {
  readonly chapterIds: string[] = [];
  readonly chapterWeights: number[] = [];
  totalChars = 0;
  private readonly anchors = new Map<string, Anchor>();
  private readonly anchorLookup: Anchor[] = [];
  private readonly images = new Map<string, Image>();
  private readonly imageLookup: Image[] = [];
  private cursor = 0;
  private chapters: Omit<ChapterRecord, 'pathHash'>[] = [];
  private notes: Omit<FootnoteRecord, 'pathHash'>[] = [];
  private readonly chaptersWithLinks: number[] = [];
  private readonly noteIds = new Set<string>();

  constructor(
    private readonly job: ParseJob,
    private readonly findImage: (src: string) => FileEntry | string | undefined
  ) {}

  private anchor(key: string) {
    let anchor = this.anchors.get(key);
    if (!anchor) {
      if (this.anchors.size >= MAX_NAVIGATION_ITEMS) throw new Error('Too many FB3 anchors');
      anchor = { id: `fb3-anchor-${this.anchorLookup.length}` };
      this.anchors.set(key, anchor);
      this.anchorLookup.push(anchor);
    }
    return anchor;
  }

  target(key: string) {
    const { id } = this.anchor(key);
    return ` data-fb3-target="${id.slice('fb3-anchor-'.length)}"`;
  }

  bookmark(key: string | undefined) {
    if (!key) return undefined;
    const anchor = this.anchor(key);
    if (anchor.chapter !== undefined) return undefined;
    anchor.chapter = this.chapterIds.length;
    return anchor.id;
  }

  image(src: string): { asset: string } | { external: string } | undefined {
    const entry = this.findImage(src);
    if (!entry) return undefined;
    if (typeof entry === 'string') return { external: entry };
    let image = this.images.get(entry.filename);
    if (!image) {
      image = { id: `fb3-image-${this.images.size}`, entry };
      this.images.set(entry.filename, image);
      this.imageLookup.push(image);
    }
    return { asset: image.id };
  }

  chapter(chapter: Omit<ChapterRecord, 'pathHash' | 'chapterIndex' | 'cumulativeCharOffset'>) {
    const chapterIndex = this.chapterIds.length;
    if (chapterIndex >= MAX_NAVIGATION_ITEMS) throw new Error('Too many FB3 chapters');
    this.chapters.push({ ...chapter, chapterIndex, cumulativeCharOffset: this.totalChars });
    this.chapterIds.push(chapter.chapterId);
    this.chapterWeights.push(Math.max(1, chapter.charCount));
    this.totalChars += chapter.charCount;
  }

  note(note: Omit<FootnoteRecord, 'pathHash'>) {
    if (this.noteIds.has(note.noteId)) return;
    if (this.noteIds.size >= MAX_NAVIGATION_ITEMS) throw new Error('Too many FB3 notes');
    this.noteIds.add(note.noteId);
    this.notes.push(note);
  }

  async drain() {
    const { writer } = this.job;
    while (this.cursor < this.imageLookup.length) {
      this.job.throwIfAborted();
      const image = this.imageLookup[this.cursor++]!;
      const blob = await readFb3Image(image.entry, this.job.signal);
      image.usable = Boolean(blob);
      if (blob) await writer.asset({ assetId: image.id, mimeType: blob.type, blob });
    }
    for (const chapter of this.chapters) {
      this.job.throwIfAborted();
      chapter.html = this.filterImages(chapter.html);
      if (chapter.html.includes('<a data-fb3-target=')) {
        this.chaptersWithLinks.push(chapter.chapterIndex);
      }
      await writer.chapter(chapter);
    }
    this.chapters = [];
    for (const note of this.notes) {
      this.job.throwIfAborted();
      await writer.footnote({ ...note, html: this.filterImages(note.html) });
    }
    this.notes = [];
  }

  private filterImages(html: string) {
    if (!html.includes(' data-asset=')) return html;
    return html.replace(
      /<img data-asset="fb3-image-(\d+)" alt="([^"]*)" class="folio-book-image"([^>]*)>/g,
      (markup, index: string, alt: string, attributes: string) =>
        this.imageLookup[Number(index)]?.usable ? markup : `<span${attributes}>${alt}</span>`
    );
  }

  async resolveLinks() {
    const { writer } = this.job;
    for (let start = 0; start < this.chaptersWithLinks.length; start += 8) {
      const chapters: ChapterRecord[] = [];
      for (const index of this.chaptersWithLinks.slice(start, start + 8)) {
        this.job.throwIfAborted();
        const chapter = await writer.readChapter(index);
        if (chapter) chapters.push(chapter);
      }
      for (const chapter of chapters) {
        this.job.throwIfAborted();
        const html = chapter.html.replace(/<a data-fb3-target="(\d+)"/g, (_, key: string) => {
          const anchor = this.anchorLookup[Number(key)];
          return anchor?.chapter === undefined
            ? '<a'
            : `<a href="#${escapeAttr(anchor.id)}" data-fb3-chapter="${anchor.chapter}"`;
        });
        await writer.chapter({ ...chapter, html });
      }
    }
  }
}
