import type { BookChapterMetrics } from '@/reader/chapterMetrics';
import type { DocxSheetFlow } from '@/reader/session/docxSheetFlow';
import type { BookMetadata, ChapterRecord, ReadingAnchor } from '@/types/book';
import type { PageTurnAnimation, ReaderLocationUpdate, TapZoneKey } from '@/types/reader';
import type { PaginatedTarget } from './paginated/readerTarget';
import { ColumnViewport } from './documentLayout/ColumnViewport';
import { SheetControls } from './documentLayout/SheetControls';
import { usePaginatedFootnotes } from './paginated/usePaginatedFootnotes';
import {
  usePaginatedInputState,
  paginatedPointerHandlers,
  paginatedTouchHandlers,
  usePaginatedMarginWheel,
} from './paginated/paginatedInput';
import {
  type ColumnState,
  useColumnState,
  useColumnPosition,
  useColumnStage,
  usePaginatedImages,
  usePaginatedTargets,
} from './paginated/usePaginatedColumns';
import {
  usePaginatedLocation,
  useVisiblePaginatedLocation,
} from './paginated/usePaginatedLocation';
import { usePaginatedTurns } from './paginated/usePaginatedTurns';

export { measureReaderTarget, type PaginatedTarget } from './paginated/readerTarget';

export interface PaginatedViewProps {
  sheet?: boolean;
  sheetFlow?: DocxSheetFlow;
  book: BookMetadata;
  chapter: ChapterRecord;
  metrics: BookChapterMetrics;
  animation: PageTurnAnimation;
  fontSize: number;
  layoutSignature?: string;
  initialTarget: PaginatedTarget;
  turnRequest: { direction: 'prev' | 'next'; seq: number; lines?: number } | null;
  enableTapZones: boolean;
  enableSwipe: boolean;
  enablePinchZoom: boolean;
  onRequestChapter: (targetChapterIndex: number, targetEnd: boolean) => void;
  onLocationChange: (loc: ReaderLocationUpdate) => void;
  onOpenFootnote: (noteId: string) => void;
  onTapZone: (zone: TapZoneKey) => void;
  onFontSizeChange: (nextFontSize: number) => void;
  anchorCaptureRef?: { current: (() => ReadingAnchor | null) | null };
  readerShellRef?: { current: HTMLDivElement | null };
}

export function PaginatedView(props: PaginatedViewProps) {
  const { sheet = false, book, chapter, fontSize, animation, onOpenFootnote } = props;
  const state = useColumnState(props);
  const {
    stageRef,
    viewportRef,
    columnsRef,
    proseRef,
    paper,
    fit,
    setFit,
    zoom,
    setZoom,
    layout,
    pageIndex,
    totalPages,
    animateSlide,
    setAnimateSlide,
    coverTurn,
    setCoverTurn,
    chapterEnd,
  } = state;
  const input = usePaginatedInputState(stageRef, fontSize);
  const column = useColumnPosition(props, state);
  useColumnStage(props.layoutSignature, state, column.measureLineHeightPx);
  usePaginatedTargets(props, state, column);
  const previewFootnotes = useVisibleFootnotePreview(props, state);
  const location = usePaginatedLocation(props, state);
  usePaginatedImages(props, state, location.captureCurrentAnchor);
  useVisiblePaginatedLocation(props, state, location.emitCurrentLocation);
  const { stepLine, turnPage } = usePaginatedTurns(
    props,
    state,
    column,
    location.captureCurrentAnchor
  );
  const pointerHandlers = paginatedPointerHandlers(props, state, input, turnPage, stepLine);
  usePaginatedMarginWheel(props.readerShellRef, pointerHandlers.onWheel);
  const touchHandlers = paginatedTouchHandlers(
    props,
    state,
    input,
    turnPage,
    stepLine,
    column.measureLineHeightPx
  );

  return (
    <div class="paginated-shell" data-testid="paginated-reader">
      <div
        ref={stageRef}
        class={`paginated-stage reader-touch-selectable ${sheet ? 'document-sheet-stage' : ''} ${input.longPress.selectionActive ? 'touch-selection-active' : ''}`}
        {...pointerHandlers}
        {...touchHandlers}
      >
        <ColumnViewport
          viewportRef={viewportRef}
          columnsRef={columnsRef}
          proseRef={proseRef}
          html={chapter.html}
          layout={layout}
          fontSize={fontSize}
          pageIndex={pageIndex}
          animation={animation}
          animateSlide={animateSlide}
          coverTurn={coverTurn}
          onTransitionEnd={() => setAnimateSlide(false)}
          onCoverEnd={() => setCoverTurn(null)}
          sheet={paper}
        />
      </div>

      {sheet && (
        <SheetControls
          fit={fit}
          onFit={(next) => {
            setFit(next);
            setZoom(1);
          }}
          zoom={zoom}
          onZoom={(next) => {
            setFit('width');
            setZoom(next);
          }}
          onTurn={turnPage}
          position={[pageIndex + 1, totalPages]}
          atStart={chapter.chapterIndex === 0 && pageIndex === 0}
          atEnd={chapterEnd === book.chapterCount && pageIndex === totalPages - 1}
        />
      )}

      <PaginatedFootnotePreview notes={previewFootnotes} onOpenFootnote={onOpenFootnote} />
    </div>
  );
}

function PaginatedFootnotePreview({
  notes,
  onOpenFootnote,
}: {
  notes: ReturnType<typeof usePaginatedFootnotes>;
  onOpenFootnote: PaginatedViewProps['onOpenFootnote'];
}) {
  if (!notes.length) return null;
  return (
    <div class="paginated-footnote-preview" data-testid="paginated-footnote-preview">
      {notes.map((fn) => (
        <button
          key={fn.id}
          type="button"
          class="paginated-footnote-item"
          onClick={(e) => {
            e.stopPropagation();
            onOpenFootnote(fn.id);
          }}
        >
          <span class="paginated-footnote-badge">{fn.label}</span>
          <span class="paginated-footnote-snippet">{fn.previewText}</span>
        </button>
      ))}
    </div>
  );
}

function useVisibleFootnotePreview(
  { book, chapter, fontSize }: PaginatedViewProps,
  { proseRef, columnsRef, pageIndex, layout, origin, geometryRevision, animateSlide }: ColumnState
) {
  return usePaginatedFootnotes({
    proseRef,
    columnsRef,
    pathHash: book.pathHash,
    chapter,
    pageIndex,
    layout,
    fontSize,
    origin,
    geometryRevision,
    animateSlide,
  });
}
