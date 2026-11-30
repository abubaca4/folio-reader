import { useEffect, useState } from 'preact/hooks';
import {
  DEFAULT_BODY_FONT,
  DEFAULT_HEADING_FONT,
  DEFAULT_STATUS_FONT,
  DEFAULT_TYPOGRAPHY,
  THEME_PRESETS,
} from '@/styles/themePresets';
import type {
  FontStyleSettings,
  ReaderSettings,
  TapZoneGrid,
  ThemeProfile,
  TypographySettings,
} from '@/types/reader';

const SETTINGS_STORAGE_KEY = 'folio-reader-settings-v1';
let memoryFallbackJson: string | null = null;
const settingsListeners = new Set<(next: ReaderSettings) => void>();

function readRawSettings(): string | null {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      return window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    }
  } catch {
    // Fallback to in-memory store in restricted contexts.
  }
  return memoryFallbackJson;
}

function writeRawSettings(json: string): void {
  memoryFallbackJson = json;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, json);
    }
  } catch {
    // Ignore storage quota errors for lightweight settings preference.
  }
}

export function resetSettingsMemoryFallbackForTests(): void {
  memoryFallbackJson = null;
}

export const DEFAULT_TAP_ZONES: TapZoneGrid = {
  topLeft: 'prevPage',
  topCenter: 'navBack',
  topRight: 'nextPage',
  middleLeft: 'prevPage',
  middleCenter: 'toggleChrome',
  middleRight: 'nextPage',
  bottomLeft: 'prevPage',
  bottomCenter: 'nextPage',
  bottomRight: 'nextPage',
};

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  readingMode: 'paginated',
  pageTurnAnimation: 'slide',
  showProgressBarInFullscreen: true,
  enableTapZones: true,
  enableSwipe: true,
  enablePinchZoom: true,
  fontSize: DEFAULT_BODY_FONT.sizePx,
  tapZones: { ...DEFAULT_TAP_ZONES },
  themeMode: 'auto',
  lightProfile: { ...THEME_PRESETS.day },
  darkProfile: { ...THEME_PRESETS.night },
  typography: {
    ...DEFAULT_TYPOGRAPHY,
    body: { ...DEFAULT_BODY_FONT },
    heading: { ...DEFAULT_HEADING_FONT },
    statusAndNotes: { ...DEFAULT_STATUS_FONT },
  },
};

function sanitizeProfile(raw: Partial<ThemeProfile> | undefined, fallback: ThemeProfile): ThemeProfile {
  if (!raw) return { ...fallback };
  return {
    presetId:
      raw.presetId === 'day' ||
      raw.presetId === 'sepia' ||
      raw.presetId === 'night' ||
      raw.presetId === 'amoled' ||
      raw.presetId === 'custom'
        ? raw.presetId
        : fallback.presetId,
    appBgColor: typeof raw.appBgColor === 'string' && raw.appBgColor ? raw.appBgColor : fallback.appBgColor,
    bgColor: typeof raw.bgColor === 'string' && raw.bgColor ? raw.bgColor : fallback.bgColor,
    surfaceElevated:
      typeof raw.surfaceElevated === 'string' && raw.surfaceElevated
        ? raw.surfaceElevated
        : fallback.surfaceElevated,
    borderColor: typeof raw.borderColor === 'string' && raw.borderColor ? raw.borderColor : fallback.borderColor,
    textColor: typeof raw.textColor === 'string' && raw.textColor ? raw.textColor : fallback.textColor,
    mutedColor: typeof raw.mutedColor === 'string' && raw.mutedColor ? raw.mutedColor : fallback.mutedColor,
    linkColor: typeof raw.linkColor === 'string' && raw.linkColor ? raw.linkColor : fallback.linkColor,
    statusBgColor:
      typeof raw.statusBgColor === 'string' && raw.statusBgColor
        ? raw.statusBgColor
        : fallback.statusBgColor,
    statusTextColor:
      typeof raw.statusTextColor === 'string' && raw.statusTextColor
        ? raw.statusTextColor
        : fallback.statusTextColor,
    backgroundAssetId: typeof raw.backgroundAssetId === 'string' ? raw.backgroundAssetId : undefined,
    backgroundOpacity:
      typeof raw.backgroundOpacity === 'number' && Number.isFinite(raw.backgroundOpacity)
        ? Math.max(0.05, Math.min(0.75, raw.backgroundOpacity))
        : fallback.backgroundOpacity,
  };
}

function sanitizeFontStyle(
  raw: Partial<FontStyleSettings> | undefined,
  fallback: FontStyleSettings,
  minSize: number,
  maxSize: number
): FontStyleSettings {
  if (!raw) return { ...fallback };
  return {
    fontFamily: typeof raw.fontFamily === 'string' && raw.fontFamily ? raw.fontFamily : fallback.fontFamily,
    sizePx:
      typeof raw.sizePx === 'number' && Number.isFinite(raw.sizePx)
        ? Math.max(minSize, Math.min(maxSize, Math.round(raw.sizePx)))
        : fallback.sizePx,
    bold: typeof raw.bold === 'boolean' ? raw.bold : fallback.bold,
    italic: typeof raw.italic === 'boolean' ? raw.italic : fallback.italic,
    letterSpacingEm:
      typeof raw.letterSpacingEm === 'number' && Number.isFinite(raw.letterSpacingEm)
        ? Math.max(-0.05, Math.min(0.25, Math.round(raw.letterSpacingEm * 100) / 100))
        : fallback.letterSpacingEm,
    lineHeight:
      typeof raw.lineHeight === 'number' && Number.isFinite(raw.lineHeight)
        ? Math.max(1.0, Math.min(2.6, Math.round(raw.lineHeight * 100) / 100))
        : fallback.lineHeight,
  };
}

function sanitizeTypography(
  raw: Partial<TypographySettings> | undefined,
  legacyFontSize?: number
): TypographySettings {
  const body = sanitizeFontStyle(raw?.body, DEFAULT_BODY_FONT, 12, 36);
  if (
    !raw?.body?.sizePx &&
    typeof legacyFontSize === 'number' &&
    Number.isFinite(legacyFontSize)
  ) {
    body.sizePx = Math.max(12, Math.min(36, Math.round(legacyFontSize)));
  }

  return {
    body,
    heading: sanitizeFontStyle(raw?.heading, DEFAULT_HEADING_FONT, 14, 48),
    statusAndNotes: sanitizeFontStyle(raw?.statusAndNotes, DEFAULT_STATUS_FONT, 10, 22),
    marginHorizontalPx:
      typeof raw?.marginHorizontalPx === 'number' && Number.isFinite(raw.marginHorizontalPx)
        ? Math.max(4, Math.min(72, Math.round(raw.marginHorizontalPx)))
        : DEFAULT_TYPOGRAPHY.marginHorizontalPx,
    marginVerticalPx:
      typeof raw?.marginVerticalPx === 'number' && Number.isFinite(raw.marginVerticalPx)
        ? Math.max(4, Math.min(48, Math.round(raw.marginVerticalPx)))
        : DEFAULT_TYPOGRAPHY.marginVerticalPx,
    paragraphIndentEm:
      typeof raw?.paragraphIndentEm === 'number' && Number.isFinite(raw.paragraphIndentEm)
        ? Math.max(0, Math.min(3.5, Math.round(raw.paragraphIndentEm * 10) / 10))
        : DEFAULT_TYPOGRAPHY.paragraphIndentEm,
    textAlign: raw?.textAlign === 'justify' || raw?.textAlign === 'left' ? raw.textAlign : DEFAULT_TYPOGRAPHY.textAlign,
    hyphenation:
      typeof raw?.hyphenation === 'boolean' ? raw.hyphenation : DEFAULT_TYPOGRAPHY.hyphenation,
    maxWidthPx:
      typeof raw?.maxWidthPx === 'number' && Number.isFinite(raw.maxWidthPx)
        ? Math.max(600, Math.min(1000, Math.round(raw.maxWidthPx)))
        : DEFAULT_TYPOGRAPHY.maxWidthPx,
    wakeLock: typeof raw?.wakeLock === 'boolean' ? raw.wakeLock : DEFAULT_TYPOGRAPHY.wakeLock,
  };
}

export function loadReaderSettings(): ReaderSettings {
  try {
    const raw = readRawSettings();
    if (!raw) {
      return {
        ...DEFAULT_READER_SETTINGS,
        tapZones: { ...DEFAULT_TAP_ZONES },
        lightProfile: { ...THEME_PRESETS.day },
        darkProfile: { ...THEME_PRESETS.night },
        typography: sanitizeTypography(undefined),
      };
    }
    const parsed = JSON.parse(raw) as Partial<ReaderSettings>;
    const typography = sanitizeTypography(parsed.typography, parsed.fontSize);
    return {
      readingMode:
        parsed.readingMode === 'paginated' ||
        parsed.readingMode === 'chapter-scroll' ||
        parsed.readingMode === 'continuous-scroll'
          ? parsed.readingMode
          : DEFAULT_READER_SETTINGS.readingMode,
      pageTurnAnimation:
        parsed.pageTurnAnimation === 'slide' ||
        parsed.pageTurnAnimation === 'fade' ||
        parsed.pageTurnAnimation === 'none'
          ? parsed.pageTurnAnimation
          : DEFAULT_READER_SETTINGS.pageTurnAnimation,
      showProgressBarInFullscreen:
        typeof parsed.showProgressBarInFullscreen === 'boolean'
          ? parsed.showProgressBarInFullscreen
          : DEFAULT_READER_SETTINGS.showProgressBarInFullscreen,
      enableTapZones:
        typeof parsed.enableTapZones === 'boolean'
          ? parsed.enableTapZones
          : DEFAULT_READER_SETTINGS.enableTapZones,
      enableSwipe:
        typeof parsed.enableSwipe === 'boolean'
          ? parsed.enableSwipe
          : DEFAULT_READER_SETTINGS.enableSwipe,
      enablePinchZoom:
        typeof parsed.enablePinchZoom === 'boolean'
          ? parsed.enablePinchZoom
          : DEFAULT_READER_SETTINGS.enablePinchZoom,
      fontSize: typography.body.sizePx,
      tapZones: {
        ...DEFAULT_TAP_ZONES,
        ...(parsed.tapZones ?? {}),
      },
      themeMode:
        parsed.themeMode === 'light' || parsed.themeMode === 'dark' || parsed.themeMode === 'auto'
          ? parsed.themeMode
          : DEFAULT_READER_SETTINGS.themeMode,
      lightProfile: sanitizeProfile(parsed.lightProfile, THEME_PRESETS.day),
      darkProfile: sanitizeProfile(parsed.darkProfile, THEME_PRESETS.night),
      typography,
    };
  } catch {
    return {
      ...DEFAULT_READER_SETTINGS,
      tapZones: { ...DEFAULT_TAP_ZONES },
      lightProfile: { ...THEME_PRESETS.day },
      darkProfile: { ...THEME_PRESETS.night },
      typography: sanitizeTypography(undefined),
    };
  }
}

export function saveReaderSettings(settings: ReaderSettings): void {
  let effectiveBodySize = settings.typography.body.sizePx;
  if (settings.fontSize !== settings.typography.body.sizePx) {
    const prev = loadReaderSettings();
    if (settings.typography.body.sizePx === prev.typography.body.sizePx) {
      effectiveBodySize = Math.max(12, Math.min(36, Math.round(settings.fontSize)));
    }
  }
  const normalized: ReaderSettings = {
    ...settings,
    fontSize: effectiveBodySize,
    typography: {
      ...settings.typography,
      body: {
        ...settings.typography.body,
        sizePx: effectiveBodySize,
      },
    },
  };
  writeRawSettings(JSON.stringify(normalized));
  for (const listener of settingsListeners) {
    listener(normalized);
  }
}

export function updateReaderSettings(
  updater: (prev: ReaderSettings) => ReaderSettings
): ReaderSettings {
  const next = updater(loadReaderSettings());
  saveReaderSettings(next);
  return next;
}

export function useReaderSettings(): [
  ReaderSettings,
  (updater: (prev: ReaderSettings) => ReaderSettings) => void,
] {
  const [settings, setSettings] = useState<ReaderSettings>(() => loadReaderSettings());

  useEffect(() => {
    const listener = (next: ReaderSettings) => setSettings(next);
    settingsListeners.add(listener);
    return () => {
      settingsListeners.delete(listener);
    };
  }, []);

  return [settings, updateReaderSettings];
}
