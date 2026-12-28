import { useCallback, useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { hydrateChapterImages } from '@/reader/chapterLoader';
import type { createMarkdownImageLoader } from '@/reader/markdown/chapterImages';
import type { BookMetadata, ChapterRecord } from '@/types/book';

// Border-box height is the spacer unit: measuring to the next sibling
// (including collapsed margins) overshoots when the next section is a
// loading placeholder or mid-mount, shifting everything below. The
// ~1-line margin-collapse difference at eviction is absorbed by the
// anchor stabilizer in the same commit.
const measureOccupied = (el: HTMLElement): number => el.offsetHeight;

type HeightMeasurement = (
  chapterIndex: number,
  height: number,
  resized?: boolean,
  resizedAboveViewport?: boolean
) => void;

function useChapterMetrics(
  sectionRef: { current: HTMLElement | null },
  chapter: ChapterRecord | undefined,
  pathHash: string,
  onHeightMeasured: HeightMeasurement
) {
  useEffect(() => {
    const el = sectionRef.current;
    if (!el || !chapter) return;

    const cleanupImages = hydrateChapterImages(el, pathHash, () => {
      if (sectionRef.current) {
        onHeightMeasured(chapter.chapterIndex, measureOccupied(sectionRef.current), true);
      }
    });

    onHeightMeasured(chapter.chapterIndex, measureOccupied(el));
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        onHeightMeasured(chapter.chapterIndex, measureOccupied(el));
        cleanupImages();
      };
    }

    const ro = new ResizeObserver(() => {
      if (sectionRef.current) {
        onHeightMeasured(chapter.chapterIndex, measureOccupied(sectionRef.current), true);
      }
    });
    ro.observe(el);

    return () => {
      // Final measure before unmount: the spacer replacing this section
      // (window eviction) must use the height the content actually occupied
      // at eviction time, not an earlier ResizeObserver sample taken before
      // fonts/images settled — otherwise everything below shifts by the
      // difference (visible jerk when crossing chapter boundaries).
      onHeightMeasured(chapter.chapterIndex, measureOccupied(el));
      cleanupImages();
      ro.disconnect();
    };
  }, [sectionRef, pathHash, chapter, onHeightMeasured]);
}

export function MountedChapterSection({
  book,
  chapter,
  onHeightMeasured,
  registerRef,
  loadMarkdownImages,
  getTopChromeInset,
}: {
  book: BookMetadata;
  chapter: ChapterRecord | undefined;
  onHeightMeasured: HeightMeasurement;
  registerRef: (el: HTMLElement | null) => void;
  loadMarkdownImages?: ReturnType<typeof createMarkdownImageLoader>;
  getTopChromeInset?: () => number;
}) {
  const { t } = useI18n();
  const sectionRef = useRef<HTMLElement>(null);
  const onHeightMeasuredRef = useRef(onHeightMeasured);
  onHeightMeasuredRef.current = onHeightMeasured;

  // Callback-ref registration: runs during commit, before layout effects,
  // so the parent's positioning effect sees this section in the same commit
  // it mounts (a passive registration effect landed one commit too late and
  // positioning had to guess with stale rects).
  const setSectionRef = useCallback(
    (el: HTMLElement | null) => {
      sectionRef.current = el;
      registerRef(el);
    },
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Re-register when the placeholder becomes a measured chapter.
    [registerRef, chapter]
  );

  // Final occupied-height measure in a LAYOUT cleanup: runs synchronously
  // during commit, before this section is detached and replaced by its
  // spacer, so the recorded height (and the parent's stabilize capture of
  // the active section's top) still describe the pre-eviction layout.
  useLayoutEffect(() => {
    return () => {
      const el = sectionRef.current;
      if (el && chapter) {
        onHeightMeasured(chapter.chapterIndex, measureOccupied(el));
      }
    };
  }, [chapter, onHeightMeasured]);

  useChapterMetrics(sectionRef, chapter, book.pathHash, onHeightMeasured);

  useEffect(() => {
    const section = sectionRef.current;
    if (!loadMarkdownImages || !section || !chapter || book.format !== 'md') return;
    return loadMarkdownImages(section, (marker, reveal) => {
      const aboveViewport = marker.getBoundingClientRect().bottom <= (getTopChromeInset?.() ?? 0);
      reveal();
      onHeightMeasuredRef.current(chapter.chapterIndex, section.offsetHeight, true, aboveViewport);
    });
  }, [book.format, chapter, loadMarkdownImages, getTopChromeInset]);

  if (!chapter) {
    return (
      <section ref={setSectionRef} class="continuous-chapter continuous-chapter-loading">
        <p class="muted">
          {t(book.format === 'txt' ? 'reader.loadingText' : 'reader.loadingChapter')}
        </p>
      </section>
    );
  }

  return (
    <section
      ref={setSectionRef}
      class={
        book.format === 'txt' ? 'continuous-chapter continuous-text-section' : 'continuous-chapter'
      }
      data-continuous-chapter={chapter.chapterIndex}
    >
      <div
        class={book.format === 'md' ? 'reader-prose markdown-body' : 'reader-prose'}
        data-testid={
          chapter.chapterIndex !== undefined
            ? `continuous-prose-${chapter.chapterIndex}`
            : undefined
        }
        dangerouslySetInnerHTML={{
          __html: chapter.html || `<p data-block="0">${t('reader.emptyChapter')}</p>`,
        }}
      />
    </section>
  );
}
