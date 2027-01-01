import type { ReadingAnchor } from './book';

export type ReadingMode = 'paginated' | 'chapter-scroll' | 'continuous-scroll';

export type PageTurnAnimation = 'slide' | 'fade' | 'cover' | 'none';

export type ThemeMode = 'light' | 'dark' | 'auto';

export type ThemePresetId = 'day' | 'sepia' | 'night' | 'amoled';

export type DesktopMaxWidthMode = 'auto' | 'custom';

export type CacheLimitPreset = 'auto' | '500mb' | '1gb' | '2gb';

export interface ThemeProfile {
  presetId: ThemePresetId | 'custom';
  customPresetName?: string;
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

export interface CustomThemePreset {
  name: string;
  profile: ThemeProfile;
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
  body: Omit<FontStyleSettings, 'sizePx'>;
  heading: Omit<FontStyleSettings, 'sizePx'>;
  statusAndNotes: Omit<FontStyleSettings, 'sizePx'>;
  paragraphIndentEm: number;
  paragraphSpacing: number;
  textAlign: 'justify' | 'left';
  hyphenation: boolean;
}

export interface TypographySettings extends SyncedTypographySettings {
  body: FontStyleSettings;
  heading: FontStyleSettings;
  statusAndNotes: FontStyleSettings;
  marginHorizontalPx: number;
  marginVerticalPx: number;
  maxWidthPx: number;
  wakeLock: boolean;
}

/** Per-source extended-metadata-catalog enable status, keyed by catalog sourceKey. */
export interface MetadataCatalogSourceFlag {
  enabled: boolean;
  updatedAt: number;
}

export interface SyncedReaderSettings {
  readingMode: ReadingMode;
  pageTurnAnimation: PageTurnAnimation;
  showProgressBarInFullscreen: boolean;
  showHeaderInFullscreen: boolean;
  showCloudAppKeys: boolean;
  charsPerPage: number;
  tapZones: TapZoneGrid;
  themeMode: ThemeMode;
  lightProfile: ThemeProfile;
  darkProfile: ThemeProfile;
  lightPresets: CustomThemePreset[];
  darkPresets: CustomThemePreset[];
  typography: SyncedTypographySettings;
  /**
   * Which book sources have the extended metadata catalog enabled, by
   * catalog sourceKey. Rides in synced settings so the status reaches other
   * devices through the active SyncProvider even when it never opens that
   * source's own cloud-config. Merged per-source by `updatedAt`.
   */
  metadataCatalogSources?: Record<string, MetadataCatalogSourceFlag>;
}

export interface DeviceLocalSettings {
  askDocumentLayout: boolean;
  loadExternalImages: boolean;
  brokenImages: 'show' | 'skip';
  mobileBodySizePx: number;
  desktopBodySizePx: number;
  mobileStatusSizePx: number;
  desktopStatusSizePx: number;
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
  /** Legacy mirror of the stored desktop body size. Runtime UI uses the viewport resolver. */
  fontSize: number;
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
