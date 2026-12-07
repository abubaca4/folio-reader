import type { ReadingAnchor } from './book';

export type ReadingMode = 'paginated' | 'chapter-scroll' | 'continuous-scroll';

export type PageTurnAnimation = 'slide' | 'fade' | 'cover' | 'none';

export type ThemeMode = 'light' | 'dark' | 'auto';

export type ThemePresetId = 'day' | 'sepia' | 'night' | 'amoled';

export type DesktopMaxWidthMode = 'auto' | 'custom';

export type CacheLimitPreset = 'auto' | '500mb' | '1gb' | '2gb';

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

export interface SyncedTypographySettings {
  body: FontStyleSettings;
  heading: Omit<FontStyleSettings, 'sizePx'>;
  statusAndNotes: FontStyleSettings;
  paragraphIndentEm: number;
  paragraphSpacing: number;
  textAlign: 'justify' | 'left';
  hyphenation: boolean;
}

export interface TypographySettings extends SyncedTypographySettings {
  heading: FontStyleSettings;
  marginHorizontalPx: number;
  marginVerticalPx: number;
  maxWidthPx: number;
  wakeLock: boolean;
}

export interface SyncedReaderSettings {
  readingMode: ReadingMode;
  pageTurnAnimation: PageTurnAnimation;
  showProgressBarInFullscreen: boolean;
  showHeaderInFullscreen: boolean;
  charsPerPage: number;
  fontSize: number;
  tapZones: TapZoneGrid;
  themeMode: ThemeMode;
  lightProfile: ThemeProfile;
  darkProfile: ThemeProfile;
  typography: SyncedTypographySettings;
}

export interface DeviceLocalSettings {
  mobileHeadingSizePx: number;
  desktopHeadingSizePx: number;
  desktopMaxWidthMode: DesktopMaxWidthMode;
  desktopMaxWidthPx: number;
  cacheLimitPreset: CacheLimitPreset;
  marginHorizontalPx: number;
  marginVerticalPx: number;
  wakeLock: boolean;
  enableTapZones: boolean;
  enableSwipe: boolean;
  enablePinchZoom: boolean;
  extendedReadingArea: boolean;
}

export interface ReaderSettings extends SyncedReaderSettings, DeviceLocalSettings {
  typography: TypographySettings;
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
  size?: number;
  sha256?: string;
  updatedAt?: number;
  deleted?: boolean;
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
