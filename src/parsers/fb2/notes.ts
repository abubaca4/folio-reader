import type { FootnoteRecord } from '@/types/book';
import { getAttr } from './attributes';

interface Note {
  id: string;
  titleParts: string[];
  htmlParts: string[];
  inTitle: boolean;
}

export class Fb2Notes {
  private sectionDepth = 0;
  private note?: Note;

  constructor(
    private readonly pathHash: string,
    private readonly emit: (note: FootnoteRecord) => void | Promise<void>
  ) {}

  get target(): { kind: 'note' | 'noteTitle'; parts: string[] } | undefined {
    const note = this.note;
    if (!note) return undefined;
    return note.inTitle
      ? { kind: 'noteTitle', parts: note.titleParts }
      : { kind: 'note', parts: note.htmlParts };
  }

  open(name: string, attrs: Record<string, string>, topLevel: boolean): boolean {
    if (name === 'section' && ++this.sectionDepth === 1) {
      const id = getAttr(attrs, 'id');
      this.note = id ? { id, titleParts: [], htmlParts: [], inTitle: false } : undefined;
      return true;
    }
    if (name === 'title' && this.note && topLevel) {
      this.note.inTitle = true;
      return true;
    }
    if (name === 'p' && this.note?.inTitle && this.note.titleParts.length) {
      this.note.titleParts.push(' ');
    }
    return false;
  }

  close(name: string): boolean | Promise<void> {
    const note = this.note;
    if (name === 'title' && note?.inTitle) {
      note.inTitle = false;
      return true;
    }
    if (name !== 'section') return false;
    const finished = this.sectionDepth === 1;
    this.sectionDepth = Math.max(0, this.sectionDepth - 1);
    if (finished && note) {
      this.note = undefined;
      return (
        this.emit({
          pathHash: this.pathHash,
          noteId: note.id,
          title: note.titleParts.join('').trim() || undefined,
          html: note.htmlParts.join(''),
        }) ?? true
      );
    }
    return true;
  }
}
