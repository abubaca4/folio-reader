import { getDefaults, Lexer, Tokenizer, walkTokens, type Token, type Tokens } from 'marked';
import { MarkdownOutline } from './outline';

const CHAPTER_CHARS = 48 * 1024;
const CHAPTER_BLOCKS = 192;
const TABLE_CELLS = 4096;

class MarkdownTokenizer extends Tokenizer {
  override table(source: string) {
    const table = this.rules.block.table.exec(source);
    if (!table) return;
    const columns = table[2]!.split('|').length;
    const rows = table[3]?.split('\n').length ?? 0;
    // GFM pads short rows to the width of the header. Check before tokenizing cells.
    if (columns * (rows + 1) > TABLE_CELLS) return;
    return super.table(source);
  }
}

function* boundedTokens(tokens: Token[]) {
  for (const token of tokens) {
    if (token.type === 'space' || token.type === 'def') continue;
    if (token.raw.length <= CHAPTER_CHARS) {
      yield token;
      continue;
    }
    const text = token.type === 'code' ? token.text : token.raw;
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + CHAPTER_CHARS, text.length);
      const lastUnit = text.charCodeAt(end - 1);
      if (end < text.length && lastUnit >= 0xd800 && lastUnit <= 0xdbff) end--;
      const raw = text.slice(start, end);
      yield { type: 'code', raw, text: raw } as const;
      start = end;
    }
  }
}

export function planMarkdown(source: string) {
  const outline = new MarkdownOutline();
  const chapters: Token[][] = [[]];
  let chapter = chapters[0]!;
  let chars = 0;
  const options = { ...getDefaults(), gfm: true, tokenizer: new MarkdownTokenizer() };
  for (const token of boundedTokens(Lexer.lex(source, options))) {
    const beginsSection = token.type === 'heading' && !outline.full;
    if (
      chapter.length &&
      (beginsSection ||
        chars + token.raw.length > CHAPTER_CHARS ||
        chapter.length >= CHAPTER_BLOCKS)
    ) {
      chapter = [];
      chapters.push(chapter);
      chars = 0;
    }
    const chapterIndex = chapters.length - 1;
    walkTokens([token], (nested) => {
      if (nested.type === 'heading') outline.add(nested as Tokens.Heading, chapterIndex);
    });
    chapter.push(token);
    chars += token.raw.length;
  }
  return { outline, chapters };
}
