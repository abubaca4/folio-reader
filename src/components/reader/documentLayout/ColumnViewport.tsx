import type { Ref } from 'preact';
import { useI18n } from '@/i18n';
import type { PageTurnAnimation } from '@/types/reader';
import type { SheetGeometry } from './sheetGeometry';

export const COLUMN_GAP = 32;

interface ColumnViewportProps {
  viewportRef: Ref<HTMLDivElement>;
  columnsRef: Ref<HTMLDivElement>;
  proseRef: Ref<HTMLDivElement>;
  html: string | undefined;
  layout: { pageWidth: number; pageHeight: number; scale: number };
  fontSize: number;
  pageIndex: number;
  animation: PageTurnAnimation;
  animateSlide: boolean;
  coverTurn: { dir: 'prev' | 'next'; seq: number } | null;
  onTransitionEnd: () => void;
  onCoverEnd: () => void;
  sheet: SheetGeometry | null;
}

export function ColumnViewport(props: ColumnViewportProps) {
  const { t } = useI18n();
  const { pageWidth, pageHeight, scale } = props.layout;
  const stride = pageWidth + COLUMN_GAP;
  const width = `${pageWidth}px`;
  const height = `${pageHeight}px`;
  const viewport = (
    <div
      ref={props.viewportRef}
      class="paginated-viewport"
      data-testid="paginated-viewport"
      style={{
        width,
        height,
        '--paginated-col-height': height,
        '--reader-font-size': `${props.fontSize}px`,
      }}
    >
      <div
        ref={props.columnsRef}
        class={`paginated-columns ${props.animateSlide && props.animation === 'slide' ? 'paginated-slide-transition' : ''}`}
        data-testid="paginated-columns"
        onTransitionEnd={(e) => {
          if (e.target === e.currentTarget && e.propertyName === 'transform')
            props.onTransitionEnd();
        }}
        style={{
          width,
          height,
          columnWidth: width,
          columnGap: `${COLUMN_GAP}px`,
          transform: `translate3d(-${props.pageIndex * stride}px, 0px, 0)`,
        }}
      >
        <div
          ref={props.proseRef}
          class="reader-prose paginated-prose"
          data-testid="reader-chapter-content"
          dangerouslySetInnerHTML={{
            __html: props.html || `<p data-block="0">${t('reader.emptyChapter')}</p>`,
          }}
        />
      </div>
      {props.animation === 'cover' && props.coverTurn && (
        <div
          key={`cover-${props.coverTurn.seq}`}
          class={`paginated-cover-flap paginated-cover-flap-${props.coverTurn.dir}`}
          data-testid="paginated-cover-flap"
          aria-hidden="true"
          onAnimationEnd={props.onCoverEnd}
        />
      )}
    </div>
  );
  return props.sheet ? (
    <div
      class="document-sheet"
      data-testid="document-sheet"
      style={{
        width: `${props.sheet.width * scale}px`,
        height: `${props.sheet.height * scale}px`,
      }}
    >
      <div
        class="document-sheet-paper"
        style={{
          padding: `${props.sheet.top}px ${props.sheet.right}px ${props.sheet.bottom}px ${props.sheet.left}px`,
          transform: `scale(${scale})`,
        }}
      >
        {viewport}
      </div>
    </div>
  ) : (
    viewport
  );
}
