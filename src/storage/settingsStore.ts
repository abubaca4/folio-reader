import type { ReaderSettings, TapZoneGrid } from '@/types/reader';

const SETTINGS_STORAGE_KEY = 'folio-reader-settings-v1';
let memoryFallbackJson: string | null = null;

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
  fontSize: 18,
  tapZones: { ...DEFAULT_TAP_ZONES },
};

export function loadReaderSettings(): ReaderSettings {
  try {
    const raw = readRawSettings();
    if (!raw) {
      return { ...DEFAULT_READER_SETTINGS, tapZones: { ...DEFAULT_TAP_ZONES } };
    }
    const parsed = JSON.parse(raw) as Partial<ReaderSettings>;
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
      fontSize:
        typeof parsed.fontSize === 'number' && Number.isFinite(parsed.fontSize)
          ? Math.max(12, Math.min(36, Math.round(parsed.fontSize)))
          : DEFAULT_READER_SETTINGS.fontSize,
      tapZones: {
        ...DEFAULT_TAP_ZONES,
        ...(parsed.tapZones ?? {}),
      },
    };
  } catch {
    return { ...DEFAULT_READER_SETTINGS, tapZones: { ...DEFAULT_TAP_ZONES } };
  }
}

export function saveReaderSettings(settings: ReaderSettings): void {
  writeRawSettings(JSON.stringify(settings));
}
