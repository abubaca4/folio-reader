import { useEffect, useState } from 'preact/hooks';
import {
  DEFAULT_BODY_FONT,
  DEFAULT_HEADING_FONT,
  DEFAULT_STATUS_FONT,
  DEFAULT_TYPOGRAPHY,
  DESKTOP_HEADING_MAX_PX,
  HEADING_MIN_PX,
  MOBILE_HEADING_DEFAULT_PX,
  MOBILE_HEADING_MAX_PX,
  THEME_PRESETS,
} from '@/styles/themePresets';
import type {
  CacheLimitPreset,
  DesktopMaxWidthMode,
  DeviceLocalSettings,
  FontStyleSettings,
  ReaderSettings,
  SyncedReaderSettings,
  SyncedTypographySettings,
  TapZoneGrid,
  ThemeProfile,
  TypographySettings,
} from '@/types/reader';

const SETTINGS_STORAGE_KEY = 'folio-reader-settings-v1';
const SETTINGS_TS_STORAGE_KEY = 'folio-reader-settings-ts-v1';
const DEVICE_SETTINGS_STORAGE_KEY = 'folio-reader-device-settings-v1';

let syncedMemoryFallbackJson: string | null = null;
let syncedTsMemoryFallback = 0;
let deviceMemoryFallbackJson: string | null = null;

const settingsListeners = new Set<(next: ReaderSettings) => void>();
const syncedSettingsDirtyListeners = new Set<(updatedAt: number) => void>();
const deviceSettingsListeners = new Set<(next: DeviceLocalSettings) => void>();

export function getSyncedSettingsUpdatedAt(): number {
  const raw = readRawFromStorage(SETTINGS_TS_STORAGE_KEY, String(syncedTsMemoryFallback || ''));
  const n = raw ? Number(raw) : 0;
  return Number.isFinite(n) && n > 0 ? n : syncedTsMemoryFallback;
}

export function setSyncedSettingsUpdatedAt(ts: number): void {
  const safe = Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0;
  syncedTsMemoryFallback = safe;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(SETTINGS_TS_STORAGE_KEY, String(safe));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

export function subscribeSyncedSettingsDirty(listener: (updatedAt: number) => void): () => void {
  syncedSettingsDirtyListeners.add(listener);
  return () => {
    syncedSettingsDirtyListeners.delete(listener);
  };
}

function recordLocalSyncedSettingsMutation(
  prevSerialized: string | null,
  nextSerialized: string
): void {
  if (prevSerialized === nextSerialized) return;
  const now = Date.now();
  setSyncedSettingsUpdatedAt(now);
  for (const listener of syncedSettingsDirtyListeners) {
    listener(now);
  }
}

function readRawFromStorage(key: string, fallback: string | null): string | null {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      return window.localStorage.getItem(key);
    }
  } catch {
    // Fallback to in-memory store in restricted contexts.
  }
  return fallback;
}

function writeRawToStorage(
  key: string,
  json: string,
  setFallback: (v: string) => void
): void {
  setFallback(json);
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(key, json);
    }
  } catch {
    // Ignore storage quota errors for lightweight settings preference.
  }
}

export function resetAllSettingsToDefaults(): void {
  syncedMemoryFallbackJson = null;
  syncedTsMemoryFallback = 0;
  deviceMemoryFallbackJson = null;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.removeItem === 'function') {
      window.localStorage.removeItem(SETTINGS_STORAGE_KEY);
      window.localStorage.removeItem(SETTINGS_TS_STORAGE_KEY);
      window.localStorage.removeItem(DEVICE_SETTINGS_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors.
  }
  notifyAllListeners(sanitizeSyncedSettings(undefined), { ...DEFAULT_DEVICE_SETTINGS });
}

export function resetSettingsMemoryFallbackForTests(): void {
  syncedMemoryFallbackJson = null;
  syncedTsMemoryFallback = 0;
  deviceMemoryFallbackJson = null;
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

const { sizePx: defaultDesktopHeadingSize, ...defaultSyncedHeading } = DEFAULT_HEADING_FONT;

export const DEFAULT_SYNCED_SETTINGS: SyncedReaderSettings = {
  readingMode: 'paginated',
  pageTurnAnimation: 'slide',
  showProgressBarInFullscreen: true,
  showHeaderInFullscreen: false,
  charsPerPage: 1024,
  fontSize: DEFAULT_BODY_FONT.sizePx,
  tapZones: { ...DEFAULT_TAP_ZONES },
  themeMode: 'auto',
  lightProfile: { ...THEME_PRESETS.day },
  darkProfile: { ...THEME_PRESETS.night },
  typography: {
    body: { ...DEFAULT_BODY_FONT },
    heading: { ...defaultSyncedHeading },
    statusAndNotes: { ...DEFAULT_STATUS_FONT },
    paragraphIndentEm: DEFAULT_TYPOGRAPHY.paragraphIndentEm,
    paragraphSpacing: DEFAULT_TYPOGRAPHY.paragraphSpacing,
    textAlign: DEFAULT_TYPOGRAPHY.textAlign,
    hyphenation: DEFAULT_TYPOGRAPHY.hyphenation,
  },
};

export const DEFAULT_DEVICE_SETTINGS: DeviceLocalSettings = {
  mobileHeadingSizePx: MOBILE_HEADING_DEFAULT_PX,
  desktopHeadingSizePx: defaultDesktopHeadingSize,
  desktopMaxWidthMode: 'auto',
  desktopMaxWidthPx: DEFAULT_TYPOGRAPHY.maxWidthPx,
  cacheLimitPreset: 'auto',
  marginHorizontalPx: DEFAULT_TYPOGRAPHY.marginHorizontalPx,
  marginVerticalPx: DEFAULT_TYPOGRAPHY.marginVerticalPx,
  wakeLock: DEFAULT_TYPOGRAPHY.wakeLock,
  enableTapZones: true,
  enableSwipe: true,
  enablePinchZoom: true,
  extendedReadingArea: false,
};

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  ...DEFAULT_SYNCED_SETTINGS,
  ...DEFAULT_DEVICE_SETTINGS,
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
        ? Math.max(1.0, Math.min(2.2, Math.round(raw.lineHeight * 100) / 100))
        : fallback.lineHeight,
  };
}

function sanitizeSyncedTypography(
  raw: Partial<SyncedTypographySettings> | undefined,
  legacyFontSize?: number
): SyncedTypographySettings {
  const body = sanitizeFontStyle(raw?.body, DEFAULT_BODY_FONT, 12, 36);
  if (
    !raw?.body?.sizePx &&
    typeof legacyFontSize === 'number' &&
    Number.isFinite(legacyFontSize)
  ) {
    body.sizePx = Math.max(12, Math.min(36, Math.round(legacyFontSize)));
  }

  const { sizePx: _sizePx, ...heading } = sanitizeFontStyle(raw?.heading, DEFAULT_HEADING_FONT, HEADING_MIN_PX, DESKTOP_HEADING_MAX_PX);
  return {
    body,
    heading,
    statusAndNotes: sanitizeFontStyle(raw?.statusAndNotes, DEFAULT_STATUS_FONT, 10, 22),
    paragraphIndentEm:
      typeof raw?.paragraphIndentEm === 'number' && Number.isFinite(raw.paragraphIndentEm)
        ? Math.max(0, Math.min(3.5, Math.round(raw.paragraphIndentEm * 10) / 10))
        : DEFAULT_TYPOGRAPHY.paragraphIndentEm,
    paragraphSpacing:
      typeof raw?.paragraphSpacing === 'number' && Number.isFinite(raw.paragraphSpacing)
        ? Math.max(0, Math.min(1.2, Math.round(raw.paragraphSpacing * 100) / 100))
        : DEFAULT_TYPOGRAPHY.paragraphSpacing,
    textAlign: raw?.textAlign === 'justify' || raw?.textAlign === 'left' ? raw.textAlign : DEFAULT_TYPOGRAPHY.textAlign,
    hyphenation:
      typeof raw?.hyphenation === 'boolean' ? raw.hyphenation : DEFAULT_TYPOGRAPHY.hyphenation,
  };
}

function sanitizeSyncedSettings(raw: Partial<SyncedReaderSettings> | undefined): SyncedReaderSettings {
  if (!raw) {
    return {
      ...DEFAULT_SYNCED_SETTINGS,
      tapZones: { ...DEFAULT_TAP_ZONES },
      lightProfile: { ...THEME_PRESETS.day },
      darkProfile: { ...THEME_PRESETS.night },
      typography: sanitizeSyncedTypography(undefined),
    };
  }
  const typography = sanitizeSyncedTypography(raw.typography, raw.fontSize);
  return {
    readingMode:
      raw.readingMode === 'paginated' ||
      raw.readingMode === 'chapter-scroll' ||
      raw.readingMode === 'continuous-scroll'
        ? raw.readingMode
        : DEFAULT_SYNCED_SETTINGS.readingMode,
    pageTurnAnimation:
      raw.pageTurnAnimation === 'slide' ||
      raw.pageTurnAnimation === 'fade' ||
      raw.pageTurnAnimation === 'cover' ||
      raw.pageTurnAnimation === 'none'
        ? raw.pageTurnAnimation
        : DEFAULT_SYNCED_SETTINGS.pageTurnAnimation,
    showProgressBarInFullscreen:
      typeof raw.showProgressBarInFullscreen === 'boolean'
        ? raw.showProgressBarInFullscreen
        : DEFAULT_SYNCED_SETTINGS.showProgressBarInFullscreen,
    showHeaderInFullscreen:
      typeof raw.showHeaderInFullscreen === 'boolean'
        ? raw.showHeaderInFullscreen
        : DEFAULT_SYNCED_SETTINGS.showHeaderInFullscreen,
    charsPerPage:
      typeof raw.charsPerPage === 'number'
        ? clampCharsPerPage(raw.charsPerPage, DEFAULT_SYNCED_SETTINGS.charsPerPage)
        : DEFAULT_SYNCED_SETTINGS.charsPerPage,
    fontSize: typography.body.sizePx,
    tapZones: {
      ...DEFAULT_TAP_ZONES,
      ...(raw.tapZones ?? {}),
    },
    themeMode:
      raw.themeMode === 'light' || raw.themeMode === 'dark' || raw.themeMode === 'auto'
        ? raw.themeMode
        : DEFAULT_SYNCED_SETTINGS.themeMode,
    lightProfile: sanitizeProfile(raw.lightProfile, THEME_PRESETS.day),
    darkProfile: sanitizeProfile(raw.darkProfile, THEME_PRESETS.night),
    typography,
  };
}

function sanitizeCacheLimitPreset(val: unknown): CacheLimitPreset {
  if (val === 'auto' || val === '500mb' || val === '1gb' || val === '2gb') {
    return val;
  }
  return DEFAULT_DEVICE_SETTINGS.cacheLimitPreset;
}

function sanitizeDesktopWidthMode(val: unknown): DesktopMaxWidthMode {
  return val === 'custom' || val === 'auto' ? val : DEFAULT_DEVICE_SETTINGS.desktopMaxWidthMode;
}

function sanitizeHeadingSize(value: unknown, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(HEADING_MIN_PX, Math.min(max, Math.round(value)))
    : fallback;
}

function sanitizeDeviceSettings(
  raw: Partial<DeviceLocalSettings> | undefined,
  legacyCombined?: Partial<ReaderSettings>
): DeviceLocalSettings {
  const legacyTypo = legacyCombined?.typography as Partial<TypographySettings> | undefined;

  const rawMaxWidthPx =
    typeof raw?.desktopMaxWidthPx === 'number' && Number.isFinite(raw.desktopMaxWidthPx)
      ? raw.desktopMaxWidthPx
      : typeof legacyTypo?.maxWidthPx === 'number' && Number.isFinite(legacyTypo.maxWidthPx)
        ? legacyTypo.maxWidthPx
        : DEFAULT_DEVICE_SETTINGS.desktopMaxWidthPx;

  const mode: DesktopMaxWidthMode =
    raw?.desktopMaxWidthMode !== undefined
      ? sanitizeDesktopWidthMode(raw.desktopMaxWidthMode)
      : typeof legacyTypo?.maxWidthPx === 'number' && legacyTypo.maxWidthPx !== 720 && legacyTypo.maxWidthPx !== 760
        ? 'custom'
        : DEFAULT_DEVICE_SETTINGS.desktopMaxWidthMode;

  return {
    mobileHeadingSizePx: sanitizeHeadingSize(raw?.mobileHeadingSizePx, MOBILE_HEADING_DEFAULT_PX, MOBILE_HEADING_MAX_PX),
    desktopHeadingSizePx: sanitizeHeadingSize(raw?.desktopHeadingSizePx, defaultDesktopHeadingSize, DESKTOP_HEADING_MAX_PX),
    desktopMaxWidthMode: mode,
    desktopMaxWidthPx: Math.max(400, Math.min(8192, Math.round(rawMaxWidthPx))),
    cacheLimitPreset: sanitizeCacheLimitPreset(raw?.cacheLimitPreset),
    marginHorizontalPx:
      typeof raw?.marginHorizontalPx === 'number' && Number.isFinite(raw.marginHorizontalPx)
        ? Math.max(4, Math.min(72, Math.round(raw.marginHorizontalPx)))
        : typeof legacyTypo?.marginHorizontalPx === 'number' && Number.isFinite(legacyTypo.marginHorizontalPx)
          ? Math.max(4, Math.min(72, Math.round(legacyTypo.marginHorizontalPx)))
          : DEFAULT_DEVICE_SETTINGS.marginHorizontalPx,
    marginVerticalPx:
      typeof raw?.marginVerticalPx === 'number' && Number.isFinite(raw.marginVerticalPx)
        ? Math.max(0, Math.min(48, Math.round(raw.marginVerticalPx)))
        : typeof legacyTypo?.marginVerticalPx === 'number' && Number.isFinite(legacyTypo.marginVerticalPx)
          ? Math.max(0, Math.min(48, Math.round(legacyTypo.marginVerticalPx)))
          : DEFAULT_DEVICE_SETTINGS.marginVerticalPx,
    wakeLock:
      typeof raw?.wakeLock === 'boolean'
        ? raw.wakeLock
        : typeof legacyTypo?.wakeLock === 'boolean'
          ? legacyTypo.wakeLock
          : DEFAULT_DEVICE_SETTINGS.wakeLock,
    enableTapZones:
      typeof raw?.enableTapZones === 'boolean'
        ? raw.enableTapZones
        : typeof legacyCombined?.enableTapZones === 'boolean'
          ? legacyCombined.enableTapZones
          : DEFAULT_DEVICE_SETTINGS.enableTapZones,
    enableSwipe:
      typeof raw?.enableSwipe === 'boolean'
        ? raw.enableSwipe
        : typeof legacyCombined?.enableSwipe === 'boolean'
          ? legacyCombined.enableSwipe
          : DEFAULT_DEVICE_SETTINGS.enableSwipe,
    enablePinchZoom:
      typeof raw?.enablePinchZoom === 'boolean'
        ? raw.enablePinchZoom
        : typeof legacyCombined?.enablePinchZoom === 'boolean'
          ? legacyCombined.enablePinchZoom
          : DEFAULT_DEVICE_SETTINGS.enablePinchZoom,
    extendedReadingArea:
      typeof raw?.extendedReadingArea === 'boolean'
        ? raw.extendedReadingArea
        : typeof legacyCombined?.extendedReadingArea === 'boolean'
          ? legacyCombined.extendedReadingArea
          : DEFAULT_DEVICE_SETTINGS.extendedReadingArea,
  };
}

function composeReaderSettings(
  synced: SyncedReaderSettings,
  device: DeviceLocalSettings
): ReaderSettings {
  return {
    ...synced,
    ...device,
    typography: {
      ...synced.typography,
      heading: { ...synced.typography.heading, sizePx: device.desktopHeadingSizePx },
      marginHorizontalPx: device.marginHorizontalPx,
      marginVerticalPx: device.marginVerticalPx,
      maxWidthPx: device.desktopMaxWidthPx,
      wakeLock: device.wakeLock,
    },
  };
}

function notifyAllListeners(synced: SyncedReaderSettings, device: DeviceLocalSettings): void {
  const combined = composeReaderSettings(synced, device);
  for (const listener of settingsListeners) {
    listener(combined);
  }
  for (const listener of deviceSettingsListeners) {
    listener(device);
  }
}

export function loadSyncedSettings(): SyncedReaderSettings {
  try {
    const raw = readRawFromStorage(SETTINGS_STORAGE_KEY, syncedMemoryFallbackJson);
    if (!raw) {
      return sanitizeSyncedSettings(undefined);
    }
    return sanitizeSyncedSettings(JSON.parse(raw) as Partial<SyncedReaderSettings>);
  } catch {
    return sanitizeSyncedSettings(undefined);
  }
}

export function saveSyncedSettings(synced: SyncedReaderSettings): void {
  const device = loadDeviceSettings();
  const prevRaw = readRawFromStorage(SETTINGS_STORAGE_KEY, syncedMemoryFallbackJson);
  const normalized = sanitizeSyncedSettings(synced);
  const nextRaw = JSON.stringify(normalized);
  writeRawToStorage(SETTINGS_STORAGE_KEY, nextRaw, (v) => {
    syncedMemoryFallbackJson = v;
  });
  recordLocalSyncedSettingsMutation(prevRaw, nextRaw);
  notifyAllListeners(normalized, device);
}

/**
 * Applies settings downloaded from cloud sync (`settings.json`).
 * Device-local settings (desktop column width, cache quota limit, device margins/toggles)
 * are stored separately and are never overwritten.
 */
export function applyRemoteSyncedSettings(
  remote: Partial<SyncedReaderSettings>,
  remoteUpdatedAt?: number
): ReaderSettings {
  const device = loadDeviceSettings();
  const current = loadSyncedSettings();
  const merged = sanitizeSyncedSettings({
    ...current,
    ...remote,
    lightProfile: remote.lightProfile
      ? { ...current.lightProfile, ...remote.lightProfile }
      : current.lightProfile,
    darkProfile: remote.darkProfile
      ? { ...current.darkProfile, ...remote.darkProfile }
      : current.darkProfile,
    tapZones: remote.tapZones ? { ...current.tapZones, ...remote.tapZones } : current.tapZones,
    typography: remote.typography
      ? {
          ...current.typography,
          ...remote.typography,
          body: remote.typography.body
            ? { ...current.typography.body, ...remote.typography.body }
            : current.typography.body,
          heading: remote.typography.heading
            ? { ...current.typography.heading, ...remote.typography.heading }
            : current.typography.heading,
          statusAndNotes: remote.typography.statusAndNotes
            ? { ...current.typography.statusAndNotes, ...remote.typography.statusAndNotes }
            : current.typography.statusAndNotes,
        }
      : current.typography,
  });
  writeRawToStorage(SETTINGS_STORAGE_KEY, JSON.stringify(merged), (v) => {
    syncedMemoryFallbackJson = v;
  });
  if (typeof remoteUpdatedAt === 'number' && remoteUpdatedAt > 0) {
    setSyncedSettingsUpdatedAt(remoteUpdatedAt);
  }
  notifyAllListeners(merged, device);
  return composeReaderSettings(merged, device);
}

export function loadDeviceSettings(): DeviceLocalSettings {
  try {
    const rawDevice = readRawFromStorage(DEVICE_SETTINGS_STORAGE_KEY, deviceMemoryFallbackJson);
    const raw = rawDevice ? JSON.parse(rawDevice) as Partial<DeviceLocalSettings> : undefined;
    if (raw?.desktopHeadingSizePx !== undefined) return sanitizeDeviceSettings(raw);

    const rawLegacy = readRawFromStorage(SETTINGS_STORAGE_KEY, syncedMemoryFallbackJson);
    const legacy = rawLegacy ? JSON.parse(rawLegacy) as Partial<ReaderSettings> : undefined;
    const previousSize = legacy?.typography?.heading?.sizePx;
    const device = sanitizeDeviceSettings({ ...raw, desktopHeadingSizePx: previousSize }, raw ? undefined : legacy);
    if (previousSize !== undefined) {
      // Migrate only the pre-existing local copy, before a remote settings pull can replace it.
      writeRawToStorage(DEVICE_SETTINGS_STORAGE_KEY, JSON.stringify(device), (v) => {
        deviceMemoryFallbackJson = v;
      });
    }
    return device;
  } catch {
    return { ...DEFAULT_DEVICE_SETTINGS };
  }
}

export function saveDeviceSettings(device: DeviceLocalSettings): void {
  const normalized = sanitizeDeviceSettings(device);
  writeRawToStorage(DEVICE_SETTINGS_STORAGE_KEY, JSON.stringify(normalized), (v) => {
    deviceMemoryFallbackJson = v;
  });
  notifyAllListeners(loadSyncedSettings(), normalized);
}

export function updateDeviceSettings(
  updater: (prev: DeviceLocalSettings) => DeviceLocalSettings
): DeviceLocalSettings {
  const next = updater(loadDeviceSettings());
  saveDeviceSettings(next);
  return next;
}

export function loadReaderSettings(): ReaderSettings {
  return composeReaderSettings(loadSyncedSettings(), loadDeviceSettings());
}

export function saveReaderSettings(settings: ReaderSettings): void {
  const prevSynced = loadSyncedSettings();
  const prevDevice = loadDeviceSettings();

  let effectiveBodySize = settings.typography.body.sizePx;
  if (settings.fontSize !== settings.typography.body.sizePx) {
    if (settings.typography.body.sizePx === prevSynced.typography.body.sizePx) {
      effectiveBodySize = Math.max(12, Math.min(36, Math.round(settings.fontSize)));
    }
  }

  const nextSynced = sanitizeSyncedSettings({
    readingMode: settings.readingMode,
    pageTurnAnimation: settings.pageTurnAnimation,
    showProgressBarInFullscreen: settings.showProgressBarInFullscreen,
    showHeaderInFullscreen: settings.showHeaderInFullscreen,
    charsPerPage: settings.charsPerPage,
    fontSize: effectiveBodySize,
    tapZones: settings.tapZones,
    themeMode: settings.themeMode,
    lightProfile: settings.lightProfile,
    darkProfile: settings.darkProfile,
    typography: {
      ...settings.typography,
      body: {
        ...settings.typography.body,
        sizePx: effectiveBodySize,
      },
    },
  });

  // Support callers updating either top-level DeviceLocalSettings fields or legacy typography.* mirrors.
  const typoMaxChanged = settings.typography.maxWidthPx !== prevDevice.desktopMaxWidthPx;
  const topMaxChanged = settings.desktopMaxWidthPx !== prevDevice.desktopMaxWidthPx;
  const resolvedWidthPx = topMaxChanged
    ? settings.desktopMaxWidthPx
    : typoMaxChanged
      ? settings.typography.maxWidthPx
      : settings.desktopMaxWidthPx;

  const resolvedWidthMode: DesktopMaxWidthMode =
    settings.desktopMaxWidthMode !== prevDevice.desktopMaxWidthMode
      ? settings.desktopMaxWidthMode
      : typoMaxChanged || topMaxChanged
        ? 'custom'
        : settings.desktopMaxWidthMode;

  const resolvedMarginX =
    settings.marginHorizontalPx !== prevDevice.marginHorizontalPx
      ? settings.marginHorizontalPx
      : settings.typography.marginHorizontalPx;

  const resolvedMarginY =
    settings.marginVerticalPx !== prevDevice.marginVerticalPx
      ? settings.marginVerticalPx
      : settings.typography.marginVerticalPx;

  const resolvedWakeLock =
    settings.wakeLock !== prevDevice.wakeLock
      ? settings.wakeLock
      : settings.typography.wakeLock;

  const nextDevice = sanitizeDeviceSettings({
    mobileHeadingSizePx: settings.mobileHeadingSizePx,
    desktopHeadingSizePx: settings.desktopHeadingSizePx !== prevDevice.desktopHeadingSizePx
      ? settings.desktopHeadingSizePx
      : settings.typography.heading.sizePx,
    desktopMaxWidthMode: resolvedWidthMode,
    desktopMaxWidthPx: resolvedWidthPx,
    cacheLimitPreset: settings.cacheLimitPreset,
    marginHorizontalPx: resolvedMarginX,
    marginVerticalPx: resolvedMarginY,
    wakeLock: resolvedWakeLock,
    enableTapZones: settings.enableTapZones,
    enableSwipe: settings.enableSwipe,
    enablePinchZoom: settings.enablePinchZoom,
    extendedReadingArea: settings.extendedReadingArea,
  });

  const prevSyncedRaw = JSON.stringify(prevSynced);
  const nextSyncedRaw = JSON.stringify(nextSynced);
  writeRawToStorage(SETTINGS_STORAGE_KEY, nextSyncedRaw, (v) => {
    syncedMemoryFallbackJson = v;
  });
  recordLocalSyncedSettingsMutation(prevSyncedRaw, nextSyncedRaw);
  writeRawToStorage(DEVICE_SETTINGS_STORAGE_KEY, JSON.stringify(nextDevice), (v) => {
    deviceMemoryFallbackJson = v;
  });
  notifyAllListeners(nextSynced, nextDevice);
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

export function useDeviceSettings(): [
  DeviceLocalSettings,
  (updater: (prev: DeviceLocalSettings) => DeviceLocalSettings) => void,
] {
  const [device, setDevice] = useState<DeviceLocalSettings>(() => loadDeviceSettings());

  useEffect(() => {
    const listener = (next: DeviceLocalSettings) => setDevice(next);
    deviceSettingsListeners.add(listener);
    return () => {
      deviceSettingsListeners.delete(listener);
    };
  }, []);

  return [device, updateDeviceSettings];
}
