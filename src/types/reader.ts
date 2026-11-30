import type { ReadingAnchor } from './book';

export type ReadingMode = 'paginated' | 'chapter-scroll' | 'continuous-scroll';

export type PageTurnAnimation = 'slide' | 'fade' | 'none';

export type ThemeMode = 'light' | 'dark' | 'auto';

export type ThemePresetId = 'day' | 'sepia' | 'night' | 'amoled';

export interface ThemeProfile {
  presetId: ThemePresetId | 'custom';
  appBgColor: string;
  bgColor: string;
  surfaceElevated: string;
  borderColor: string;
  textColor: string;
  mutedColor: string;
  linkColor: string;
  statusBgColor: string;
  statusTextColor: string;
  backgroundAssetId?: string;
  backgroundOpacity: number;
}

export interface FontStyleSettings {
  fontFamily: string;
  sizePx: number;
  bold: boolean;
  italic: boolean;
  letterSpacingEm: number;
  lineHeight: number;
}

export interface TypographySettings {
  body: FontStyleSettings;
  heading: FontStyleSettings;
  statusAndNotes: FontStyleSettings;
  marginHorizontalPx: number;
  marginVerticalPx: number;
  paragraphIndentEm: number;
  textAlign: 'justify' | 'left';
  hyphenation: boolean;
  maxWidthPx: number;
  wakeLock: boolean;
}

export interface CustomAssetRecord {
  id: string;
  kind: 'font' | 'background';
  name: string;
  fileName: string;
  mimeType: string;
  blob: Blob;
  data?: ArrayBuffer;
  addedAt: number;
}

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
  themeMode: ThemeMode;
  lightProfile: ThemeProfile;
  darkProfile: ThemeProfile;
  typography: TypographySettings;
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
