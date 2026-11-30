import type { ReadingAnchor } from './book';

export type ReadingMode = 'paginated' | 'chapter-scroll' | 'continuous-scroll';

export type PageTurnAnimation = 'slide' | 'fade' | 'none';

export type TapZoneAction =
  | 'prevPage'
  | 'nextPage'
  | 'navBack'
  | 'toggleChrome'
  | 'toc'
  | 'search'
  | 'bookmark'
  | 'none';

export type TapZoneKey =
  | 'topLeft'
  | 'topCenter'
  | 'topRight'
  | 'middleLeft'
  | 'middleCenter'
  | 'middleRight'
  | 'bottomLeft'
  | 'bottomCenter'
  | 'bottomRight';

export type TapZoneGrid = Record<TapZoneKey, TapZoneAction>;

export interface ReaderSettings {
  readingMode: ReadingMode;
  pageTurnAnimation: PageTurnAnimation;
  showProgressBarInFullscreen: boolean;
  enableTapZones: boolean;
  enableSwipe: boolean;
  enablePinchZoom: boolean;
  fontSize: number;
  tapZones: TapZoneGrid;
}

export interface ReaderLocationUpdate {
  chapterIndex: number;
  chapterTitle: string;
  chapterFraction: number;
  globalPercent: number;
  pageInChapter: number;
  totalPagesInChapter: number;
  anchor: ReadingAnchor;
}

export interface SearchMatch {
  id: string;
  chapterIndex: number;
  chapterTitle: string;
  blockIndex: number;
  charOffset: number;
  contextBefore: string;
  matchText: string;
  contextAfter: string;
  snippet: string;
  globalPercent: number;
}
