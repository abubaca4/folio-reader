import { useEffect, useRef, useState } from 'preact/hooks';
import { getFootnote } from '@/storage';
import type { ChapterRecord, FootnoteRecord, ReadingAnchor } from '@/types/book';
import { COLUMN_GAP } from '../documentLayout/ColumnViewport';
interface PreviewFootnoteItem {
  id: string;
  label: string;
  previewText: string;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface PaginatedFootnoteOptions {
  proseRef: { current: HTMLDivElement | null };
  columnsRef: { current: HTMLDivElement | null };
  pathHash: string;
  chapter: ChapterRecord;
  pageIndex: number;
  layout: { pageWidth: number; pageHeight: number; scale: number };
  fontSize: number;
  origin: { anchor: ReadingAnchor } | null;
  geometryRevision: number;
  animateSlide: boolean;
}

export function usePaginatedFootnotes({
  proseRef,
  columnsRef,
  pathHash,
  chapter,
  pageIndex,
  layout,
  fontSize,
  origin,
  geometryRevision,
  animateSlide,
}: PaginatedFootnoteOptions) {
  const [previewFootnotes, setPreviewFootnotes] = useState<PreviewFootnoteItem[]>([]);
  const latchedPreviewKeyRef = useRef('');
  // Detect footnotes visible on the current page for the bottom preview bar (Paginated Mode ONLY).
  useEffect(() => {
    const prose = proseRef.current;
    const cols = columnsRef.current;
    if (!prose || !cols) {
      setPreviewFootnotes([]);
      return;
    }

    // Removing the preview changes the page height. Wait for the destination
    // anchor first so resizing cannot take us back to the page we just left.
    if (animateSlide && cols.getAnimations?.().some((a) => a.playState === 'running')) return;

    const previewKey = `${chapter.chapterIndex}:${origin?.anchor.blockIndex}:${origin?.anchor.charOffset}:${pageIndex}:${layout.pageWidth}:${layout.pageHeight}:${fontSize}`;
    const stride = layout.pageWidth + COLUMN_GAP;
    const colsRect = cols.getBoundingClientRect();
    const links = prose.querySelectorAll<HTMLAnchorElement>('a[data-footnote]');
    const visibleIds: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();

    links.forEach((link) => {
      const rects = link.getClientRects();
      const firstRect = rects[0] ?? link.getBoundingClientRect();
      if (!rects.length && link.closest('[hidden]')) return;
      if (!firstRect || (firstRect.width === 0 && firstRect.height === 0)) return;
      const colIdx = Math.floor(((firstRect.left - colsRect.left) / layout.scale + 2) / stride);
      if (colIdx === pageIndex) {
        const rawId = link.getAttribute('data-footnote') ?? '';
        if (rawId && !seen.has(rawId)) {
          seen.add(rawId);
          visibleIds.push({
            id: rawId,
            label: (link.textContent ?? '').trim() || rawId,
          });
        }
      }
    });

    if (visibleIds.length === 0) {
      // If we already latched footnotes for this exact page/width (to avoid layout oscillation
      // if the preview strip nudged a bottom-line ref onto page+1), keep it until page changes.
      if (latchedPreviewKeyRef.current === previewKey) {
        return;
      }
      setPreviewFootnotes([]);
      return;
    }

    latchedPreviewKeyRef.current = previewKey;
    let active = true;
    void (async () => {
      const items: PreviewFootnoteItem[] = [];
      for (const entry of visibleIds.slice(0, 3)) {
        const hashFrag = entry.id.includes('#') ? (entry.id.split('#')[1] ?? entry.id) : entry.id;
        const rec: FootnoteRecord | undefined =
          (await getFootnote(pathHash, entry.id)) ?? (await getFootnote(pathHash, hashFrag));
        if (!active) return;
        const text = rec ? stripHtmlTags(rec.html) : '';
        if (text) {
          items.push({
            id: entry.id,
            label: rec?.title || entry.label,
            previewText: text,
          });
        }
      }
      if (active) {
        setPreviewFootnotes(items);
      }
    })();

    return () => {
      active = false;
    };
  }, [
    pathHash,
    proseRef,
    columnsRef,
    chapter,
    pageIndex,
    layout.pageWidth,
    layout.pageHeight,
    layout.scale,
    fontSize,
    origin,
    geometryRevision,
    animateSlide,
  ]);

  return previewFootnotes;
}
