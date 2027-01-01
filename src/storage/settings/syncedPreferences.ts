import {
  DEFAULT_BODY_FONT,
  DEFAULT_HEADING_FONT,
  DEFAULT_STATUS_FONT,
  DEFAULT_TYPOGRAPHY,
  THEME_PRESETS,
} from '@/styles/themePresets';
import type {
  FontStyleSettings,
  MetadataCatalogSourceFlag,
  ReaderSettings,
  SyncedReaderSettings,
  SyncedTypographySettings,
  TapZoneGrid,
} from '@/types/reader';

import { DEFAULT_DEVICE_SETTINGS } from './devicePreferences';
import { sanitizeThemePreferences } from './themePreferences';

function nonEmptyString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value ? value : fallback;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function choice<T>(value: T | undefined, values: readonly T[], fallback: T): T {
  return value !== undefined && values.includes(value) ? value : fallback;
}

export const DEFAULT_TAP_ZONES: TapZoneGrid = {
  topLeft: 'prevPage',
  topCenter: 'navBack',
  topRight: 'nextPage',
  middleLeft: 'prevPage',
  middleCenter: 'toggleChrome',
  middleRight: 'nextPage',
  bottomLeft: 'prevPage',
  bottomCenter: 'toggleChrome',
  bottomRight: 'nextPage',
};

function syncedFont({
  sizePx: _sizePx,
  ...font
}: FontStyleSettings): Omit<FontStyleSettings, 'sizePx'> {
  return font;
}

const DEFAULT_SYNCED_SETTINGS: SyncedReaderSettings = {
  readingMode: 'paginated',
  pageTurnAnimation: 'slide',
  showProgressBarInFullscreen: true,
  showHeaderInFullscreen: false,
  showCloudAppKeys: false,
  charsPerPage: 1024,
  tapZones: { ...DEFAULT_TAP_ZONES },
  themeMode: 'auto',
  lightProfile: { ...THEME_PRESETS.day },
  darkProfile: { ...THEME_PRESETS.night },
  lightPresets: [],
  darkPresets: [],
  typography: {
    body: syncedFont(DEFAULT_BODY_FONT),
    heading: syncedFont(DEFAULT_HEADING_FONT),
    statusAndNotes: syncedFont(DEFAULT_STATUS_FONT),
    paragraphIndentEm: DEFAULT_TYPOGRAPHY.paragraphIndentEm,
    paragraphSpacing: DEFAULT_TYPOGRAPHY.paragraphSpacing,
    textAlign: DEFAULT_TYPOGRAPHY.textAlign,
    hyphenation: DEFAULT_TYPOGRAPHY.hyphenation,
  },
  metadataCatalogSources: {},
};

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  ...DEFAULT_SYNCED_SETTINGS,
  ...DEFAULT_DEVICE_SETTINGS,
  fontSize: DEFAULT_BODY_FONT.sizePx,
  typography: {
    ...DEFAULT_TYPOGRAPHY,
    body: { ...DEFAULT_BODY_FONT },
    heading: { ...DEFAULT_HEADING_FONT },
    statusAndNotes: { ...DEFAULT_STATUS_FONT },
  },
};

export const MIN_CHARS_PER_PAGE = 256;
export const MAX_CHARS_PER_PAGE = 8192;
export const CHARS_PER_PAGE_STEP = 64;

export function clampCharsPerPage(
  value: number,
  fallback = DEFAULT_SYNCED_SETTINGS.charsPerPage
): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(MIN_CHARS_PER_PAGE, Math.min(MAX_CHARS_PER_PAGE, Math.round(value)));
}

function sanitizeFontStyle(
  raw: Partial<FontStyleSettings> | undefined,
  fallback: FontStyleSettings
): Omit<FontStyleSettings, 'sizePx'> {
  if (!raw) return syncedFont(fallback);
  return {
    fontFamily: nonEmptyString(raw.fontFamily, fallback.fontFamily),

    bold: typeof raw.bold === 'boolean' ? raw.bold : fallback.bold,
    italic: typeof raw.italic === 'boolean' ? raw.italic : fallback.italic,
    letterSpacingEm:
      typeof raw.letterSpacingEm === 'number' && Number.isFinite(raw.letterSpacingEm)
        ? Math.max(-0.05, Math.min(0.25, Math.round(raw.letterSpacingEm * 100) / 100))
        : fallback.letterSpacingEm,
    lineHeight:
      typeof raw.lineHeight === 'number' && Number.isFinite(raw.lineHeight)
        ? Math.max(1.0, Math.min(2.2, Math.round(raw.lineHeight * 100) / 100))
        : fallback.lineHeight,
  };
}

function sanitizeSyncedTypography(
  raw: Partial<SyncedTypographySettings> | undefined
): SyncedTypographySettings {
  return {
    body: sanitizeFontStyle(raw?.body, DEFAULT_BODY_FONT),
    heading: sanitizeFontStyle(raw?.heading, DEFAULT_HEADING_FONT),
    statusAndNotes: sanitizeFontStyle(raw?.statusAndNotes, DEFAULT_STATUS_FONT),
    paragraphIndentEm: isFiniteNumber(raw?.paragraphIndentEm)
      ? Math.max(0, Math.min(3.5, Math.round(raw.paragraphIndentEm * 10) / 10))
      : DEFAULT_TYPOGRAPHY.paragraphIndentEm,
    paragraphSpacing: isFiniteNumber(raw?.paragraphSpacing)
      ? Math.max(0, Math.min(1.2, Math.round(raw.paragraphSpacing * 100) / 100))
      : DEFAULT_TYPOGRAPHY.paragraphSpacing,
    textAlign: choice(raw?.textAlign, ['justify', 'left'], DEFAULT_TYPOGRAPHY.textAlign),
    hyphenation:
      typeof raw?.hyphenation === 'boolean' ? raw.hyphenation : DEFAULT_TYPOGRAPHY.hyphenation,
  };
}

function sanitizeMetadataCatalogSources(
  raw: Record<string, MetadataCatalogSourceFlag> | undefined
): Record<string, MetadataCatalogSourceFlag> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, MetadataCatalogSourceFlag> = Object.create(null);
  for (const [key, entry] of Object.entries(raw)) {
    if (!key.trim()) continue;
    const e = entry as Partial<MetadataCatalogSourceFlag> | undefined;
    if (!e || typeof e.enabled !== 'boolean') continue;
    const updatedAt =
      typeof e.updatedAt === 'number' && Number.isFinite(e.updatedAt) && e.updatedAt > 0
        ? Math.floor(e.updatedAt)
        : 0;
    out[key] = { enabled: e.enabled, updatedAt };
  }
  return out;
}

/** Per-source newest-wins merge (remote wins ties) for catalog enable flags. */
export function mergeMetadataCatalogSourceFlags(
  local: Record<string, MetadataCatalogSourceFlag> | undefined,
  remote: Record<string, MetadataCatalogSourceFlag> | undefined
): Record<string, MetadataCatalogSourceFlag> {
  const merged = sanitizeMetadataCatalogSources(local);
  for (const [key, entry] of Object.entries(sanitizeMetadataCatalogSources(remote))) {
    const existing = merged[key];
    if (!existing || entry.updatedAt >= existing.updatedAt) {
      merged[key] = entry;
    }
  }
  return merged;
}

export function sanitizeSyncedSettings(
  raw: Partial<SyncedReaderSettings> | undefined
): SyncedReaderSettings {
  if (!raw) {
    return {
      ...DEFAULT_SYNCED_SETTINGS,
      tapZones: { ...DEFAULT_TAP_ZONES },
      lightProfile: { ...THEME_PRESETS.day },
      darkProfile: { ...THEME_PRESETS.night },
      lightPresets: [],
      darkPresets: [],
      typography: sanitizeSyncedTypography(undefined),
      metadataCatalogSources: {},
    };
  }
  const typography = sanitizeSyncedTypography(raw.typography);
  const light = sanitizeThemePreferences(raw.lightProfile, raw.lightPresets, 'day');
  const dark = sanitizeThemePreferences(raw.darkProfile, raw.darkPresets, 'night');
  return {
    readingMode: choice(
      raw.readingMode,
      ['paginated', 'chapter-scroll', 'continuous-scroll'],
      DEFAULT_SYNCED_SETTINGS.readingMode
    ),
    pageTurnAnimation: choice(
      raw.pageTurnAnimation,
      ['slide', 'fade', 'cover', 'none'],
      DEFAULT_SYNCED_SETTINGS.pageTurnAnimation
    ),
    showProgressBarInFullscreen:
      typeof raw.showProgressBarInFullscreen === 'boolean'
        ? raw.showProgressBarInFullscreen
        : DEFAULT_SYNCED_SETTINGS.showProgressBarInFullscreen,
    showHeaderInFullscreen:
      typeof raw.showHeaderInFullscreen === 'boolean'
        ? raw.showHeaderInFullscreen
        : DEFAULT_SYNCED_SETTINGS.showHeaderInFullscreen,
    showCloudAppKeys:
      typeof raw.showCloudAppKeys === 'boolean'
        ? raw.showCloudAppKeys
        : DEFAULT_SYNCED_SETTINGS.showCloudAppKeys,
    charsPerPage:
      typeof raw.charsPerPage === 'number'
        ? clampCharsPerPage(raw.charsPerPage, DEFAULT_SYNCED_SETTINGS.charsPerPage)
        : DEFAULT_SYNCED_SETTINGS.charsPerPage,

    tapZones: {
      ...DEFAULT_TAP_ZONES,
      ...raw.tapZones,
    },
    themeMode: choice(raw.themeMode, ['light', 'dark', 'auto'], DEFAULT_SYNCED_SETTINGS.themeMode),
    lightProfile: light.profile,
    darkProfile: dark.profile,
    lightPresets: light.presets,
    darkPresets: dark.presets,
    typography,
    metadataCatalogSources: sanitizeMetadataCatalogSources(raw.metadataCatalogSources),
  };
}
