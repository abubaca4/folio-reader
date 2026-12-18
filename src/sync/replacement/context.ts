import { verifyContextAtOffset } from '@/reader/anchor';
import type { ReadingAnchor } from '@/types/book';
interface ExtractedHtmlBlock {
  blockIndex: number;
  text: string;
  startChar: number;
}

export function extractBlocksFromChapterHtml(html: string): {
  blocks: ExtractedHtmlBlock[];
  totalChars: number;
} {
  const blocks: ExtractedHtmlBlock[] = [];
  let cursor = 0;

  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
      const els = doc.querySelectorAll('[data-block]');
      if (els.length > 0) {
        els.forEach((el, fallbackIdx) => {
          const text = el.textContent ?? '';
          const idxRaw = el.getAttribute('data-block');
          const blockIndex = idxRaw !== null ? Number.parseInt(idxRaw, 10) : fallbackIdx;
          blocks.push({
            blockIndex: Number.isFinite(blockIndex) ? blockIndex : fallbackIdx,
            text,
            startChar: cursor,
          });
          cursor += text.length;
        });
        return { blocks, totalChars: cursor };
      }
    } catch {
      // Fall through to regex/plain-text fallback cleanly.
    }
  }

  const blockRe = /data-block=["'](\d+)["'][^>]*>([\s\S]*?)<\/[a-z0-9-]+>/gi;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) {
    const blockIndex = Number.parseInt(m[1]!, 10) || blocks.length;
    const text = m[2]!.replace(/<[^>]+>/g, '');
    blocks.push({ blockIndex, text, startChar: cursor });
    cursor += text.length;
  }
  if (blocks.length === 0 && html) {
    const plain = html.replace(/<[^>]+>/g, '');
    blocks.push({ blockIndex: 0, text: plain, startChar: 0 });
    cursor = plain.length;
  }
  return { blocks, totalChars: cursor };
}

export function resolveAnchorPositionInChapterHtml(
  chapter: ReturnType<typeof extractBlocksFromChapterHtml>,
  anchor: ReadingAnchor,
  requireFullContext = false
): {
  blockIndex: number;
  charOffset: number;
  charPosInChapter: number;
  totalChapterChars: number;
  matchedByContext: boolean;
} | null {
  const { blocks, totalChars } = chapter;
  if (blocks.length === 0) return null;

  const exactBlock = blocks.find((b) => b.blockIndex === anchor.blockIndex);
  if (exactBlock) {
    const clamped = Math.max(0, Math.min(exactBlock.text.length, anchor.charOffset));
    if (verifyContextAtOffset(exactBlock.text, clamped, anchor)) {
      return {
        blockIndex: exactBlock.blockIndex,
        charOffset: clamped,
        charPosInChapter: exactBlock.startChar + clamped,
        totalChapterChars: totalChars,
        matchedByContext: anchor.contextBefore.length > 0 || anchor.contextAfter.length > 0,
      };
    }
  }

  const combinedNeedle = `${anchor.contextBefore}${anchor.contextAfter}`;
  if (combinedNeedle.length >= 4) {
    for (const block of blocks) {
      const idx = block.text.indexOf(combinedNeedle);
      if (idx >= 0) {
        const offset = idx + anchor.contextBefore.length;
        return {
          blockIndex: block.blockIndex,
          charOffset: offset,
          charPosInChapter: block.startChar + offset,
          totalChapterChars: totalChars,
          matchedByContext: true,
        };
      }
    }
    if (requireFullContext) return null;
    const probeAfter = anchor.contextAfter.trim();
    const probeBefore = anchor.contextBefore.trim();
    for (const block of blocks) {
      if (probeAfter.length >= 4) {
        const idx = block.text.indexOf(probeAfter);
        if (idx >= 0) {
          return {
            blockIndex: block.blockIndex,
            charOffset: idx,
            charPosInChapter: block.startChar + idx,
            totalChapterChars: totalChars,
            matchedByContext: true,
          };
        }
      }
      if (probeBefore.length >= 4) {
        const idx = block.text.indexOf(probeBefore);
        if (idx >= 0) {
          const offset = idx + probeBefore.length;
          return {
            blockIndex: block.blockIndex,
            charOffset: offset,
            charPosInChapter: block.startChar + offset,
            totalChapterChars: totalChars,
            matchedByContext: true,
          };
        }
      }
    }
  }

  return null;
}
