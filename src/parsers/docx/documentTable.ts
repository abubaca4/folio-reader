import type { SaxesTagNS } from 'saxes';
import { wordAttribute } from './docxXml';
import {
  type Block,
  type Bookmark,
  CHAPTER_HTML,
  PARAGRAPH_CHARS,
  renderSheetBlock,
} from './documentTypes';

export class DocumentTable {
  private tableParts: string[] = [];
  private tableBookmarks: Bookmark[] = [];
  private tableDepth = 0;
  private readonly tableFrames: { opening: string; closing: string }[] = [];
  private tableLength = 0;
  private tableChars = 0;
  private tableHasContent = false;
  private tableSheetBreakBefore = false;
  private tableSheetSectionBefore: number | undefined;
  private readonly rowHeaders: boolean[] = [];
  private readonly cells: { tag: 'td' | 'th'; openingIndex: number }[] = [];

  constructor(private readonly emit: (block: Block) => void) {}

  get inside(): boolean {
    return this.tableDepth > 0;
  }

  open(name: string, parent: string | undefined, tag: SaxesTagNS): void {
    if (name === 'tbl') {
      this.tableDepth++;
      if (this.tableDepth > 1) this.openTableFrame('<table><tbody>', '</tbody></table>');
      return;
    }
    if (!this.tableDepth) return;
    switch (name) {
      case 'tr':
        this.rowHeaders.push(false);
        this.openTableFrame('<tr>', '</tr>');
        break;
      case 'tc': {
        const cellTag = this.rowHeaders.at(-1) ? 'th' : 'td';
        this.cells.push({ tag: cellTag, openingIndex: this.tableParts.length });
        this.openTableFrame(`<${cellTag}>`, `</${cellTag}>`);
        break;
      }
      case 'tblHeader':
        if (parent === 'trPr') this.setHeader(tag);
        break;
      case 'gridSpan':
        if (parent === 'tcPr') this.setSpan(tag);
        break;
    }
  }

  private setHeader(tag: SaxesTagNS): void {
    const value = wordAttribute(tag, 'val');
    if (this.rowHeaders.length)
      this.rowHeaders[this.rowHeaders.length - 1] =
        value !== '0' && value !== 'false' && value !== 'off';
  }

  private setSpan(tag: SaxesTagNS): void {
    const cell = this.cells.at(-1);
    const span = Number(wordAttribute(tag, 'val'));
    if (cell && Number.isInteger(span) && span > 1 && span <= 1000) {
      const opening = `<${cell.tag} colspan="${span}">`;
      this.tableParts[cell.openingIndex] = opening;
      this.tableFrames.at(-1)!.opening = opening;
    }
  }

  private openTableFrame(opening: string, closing: string): void {
    this.pushTableHtml(opening);
    this.tableFrames.push({ opening, closing });
  }

  private closeTableFrame(): void {
    const frame = this.tableFrames.pop();
    if (frame) this.pushTableHtml(frame.closing);
  }

  private pushTableHtml(html: string): void {
    this.tableParts.push(html);
    this.tableLength += html.length;
  }

  close(name: string): void {
    if (name === 'tc' && this.tableDepth) {
      this.cells.pop();
      this.closeTableFrame();
    } else if (name === 'tr' && this.tableDepth) {
      this.rowHeaders.pop();
      this.closeTableFrame();
      if (
        this.tableDepth === 1 &&
        (this.tableLength >= CHAPTER_HTML / 2 || this.tableChars >= PARAGRAPH_CHARS)
      ) {
        this.emitTableBlock();
      }
    } else if (name === 'tbl') {
      this.tableDepth--;
      if (this.tableDepth > 0) this.closeTableFrame();
      else this.emitTableBlock();
    }
  }

  private emitTableBlock(): void {
    if (!this.tableParts.length) return;
    const closing = this.tableFrames
      .map((frame) => frame.closing)
      .reverse()
      .join('');
    this.emit({
      html: `<table><tbody>${this.tableParts.join('')}${closing}</tbody></table>`,
      charCount: this.tableChars,
      bookmarks: this.tableBookmarks,
      sheetBreakBefore: this.tableSheetBreakBefore,
      sheetSectionBefore: this.tableSheetSectionBefore,
    });
    this.tableParts = [];
    this.tableBookmarks = [];
    this.tableLength = 0;
    this.tableChars = 0;
    this.tableHasContent = false;
    this.tableSheetBreakBefore = false;
    this.tableSheetSectionBefore = undefined;
    for (const { opening } of this.tableFrames) this.pushTableHtml(opening);
  }

  add(block: Block): void {
    const { html, charCount, bookmarks, sheetBreakBefore, sheetBreakOnly, sheetSectionBefore } =
      block;
    if (
      this.tableLength + html.length > CHAPTER_HTML / 2 ||
      this.tableChars + charCount > PARAGRAPH_CHARS
    )
      this.emitTableBlock();
    if (!this.tableHasContent && !sheetBreakOnly) {
      this.tableSheetBreakBefore = sheetBreakBefore === true;
      this.tableSheetSectionBefore = sheetSectionBefore;
    }
    this.pushTableHtml(
      renderSheetBlock({
        ...block,
        sheetBreakBefore: this.tableHasContent && sheetBreakBefore,
        sheetSectionBefore: this.tableHasContent ? sheetSectionBefore : undefined,
      })
    );
    this.tableHasContent ||= !sheetBreakOnly;
    this.tableChars += charCount;
    this.tableBookmarks.push(...bookmarks);
  }
}
