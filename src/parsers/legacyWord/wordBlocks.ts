import type { MetafileSource } from '../metafile/renderMetafile';

export const WORD_CHAPTER_CHARS = 40 * 1024;

export const enum WordStyle {
  Bold = 1,
  Italic = 2,
  Underline = 4,
  Strike = 8,
}

export interface WordRun {
  text: string;
  style: number;
  imageMarkup?: string;
}

export interface WordParagraph {
  kind: 'paragraph';
  runs: WordRun[];
  heading?: number;
}

export interface WordImageBlock {
  kind: 'image';
  assetId: string;
  blob?: Blob | MetafileSource;
}

export interface WordImage extends WordImageBlock {
  blob: Blob;
}

export type WordBlock = WordParagraph | WordImageBlock;

export interface WordDetails {
  title?: string;
  authors?: string[];
}

export function rasterType(bytes: Uint8Array): string | undefined {
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return undefined;
}

function* splitParagraph(block: WordParagraph): Generator<WordParagraph> {
  let runs: WordRun[] = [];
  let length = 0;
  let heading = block.heading;
  for (const run of block.runs) {
    if (run.imageMarkup) {
      if (length + run.imageMarkup.length > WORD_CHAPTER_CHARS) {
        yield { kind: 'paragraph', runs, heading };
        heading = undefined;
        runs = [];
        length = 0;
      }
      runs.push(run);
      length += run.imageMarkup.length;
      continue;
    }
    let start = 0;
    while (run.text.length - start > WORD_CHAPTER_CHARS - length) {
      const limit = start + WORD_CHAPTER_CHARS - length;
      const breakAt = limit > start ? run.text.lastIndexOf(' ', limit - 1) : -1;
      const previousUnit = limit > start ? run.text.charCodeAt(limit - 1) : 0;
      let end = limit;
      if (breakAt >= Math.max(start, limit - 256)) end = breakAt + 1;
      else if (previousUnit >= 0xd800 && previousUnit <= 0xdbff) end--;
      if (end > start) runs.push({ text: run.text.slice(start, end), style: run.style });
      yield { kind: 'paragraph', runs, heading };
      heading = undefined;
      runs = [];
      length = 0;
      start = Math.max(start, end);
    }
    if (start < run.text.length) {
      runs.push({ text: run.text.slice(start), style: run.style });
      length += run.text.length - start;
    }
  }
  if (runs.length || !block.runs.length) yield { kind: 'paragraph', runs, heading };
}

export function* boundedBlocks(blocks: Iterable<WordBlock>): Generator<WordBlock> {
  for (const block of blocks) {
    if (block.kind === 'paragraph') yield* splitParagraph(block);
    else yield block;
  }
}
