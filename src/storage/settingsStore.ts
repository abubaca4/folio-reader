import { useEffect, useState } from 'preact/hooks';
import { THEME_PRESETS } from '@/styles/themePresets';
import type {
  DesktopMaxWidthMode,
  DeviceLocalSettings,
  ReaderSettings,
  SyncedReaderSettings,
  ThemeProfile,
} from '@/types/reader';

import {
  DEFAULT_DEVICE_SETTINGS,
  migrateDeviceSettings,
  sanitizeDeviceSettings,
} from './settings/devicePreferences';
import {
  mergeMetadataCatalogSourceFlags,
  sanitizeSyncedSettings,
} from './settings/syncedPreferences';

export { DEFAULT_DEVICE_SETTINGS } from './settings/devicePreferences';
export {
  CHARS_PER_PAGE_STEP,
  clampCharsPerPage,
  DEFAULT_READER_SETTINGS,
  DEFAULT_TAP_ZONES,
  MAX_CHARS_PER_PAGE,
  mergeMetadataCatalogSourceFlags,
  MIN_CHARS_PER_PAGE,
} from './settings/syncedPreferences';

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

function writeRawToStorage(key: string, json: string, setFallback: (v: string) => void): void {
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

function composeReaderSettings(
  synced: SyncedReaderSettings,
  device: DeviceLocalSettings
): ReaderSettings {
  return {
    ...synced,
    ...device,
    fontSize: device.desktopBodySizePx,
    typography: {
      ...synced.typography,
      body: { ...synced.typography.body, sizePx: device.desktopBodySizePx },
      heading: { ...synced.typography.heading, sizePx: device.desktopHeadingSizePx },
      statusAndNotes: { ...synced.typography.statusAndNotes, sizePx: device.desktopStatusSizePx },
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
 * Records one source's extended-metadata-catalog enable status into synced
 * settings (so the next settings push carries it through the active
 * SyncProvider to other devices). A strictly older `updatedAt` than the
 * stored entry is ignored; equal timestamps re-assert the flag.
 */
export function recordMetadataCatalogSourceFlag(
  sourceKey: string,
  enabled: boolean,
  updatedAt: number = Date.now()
): void {
  if (!sourceKey.trim()) return;
  const ts = Number.isFinite(updatedAt) ? Math.max(0, Math.floor(updatedAt)) : Date.now();
  const current = loadSyncedSettings();
  const existing = current.metadataCatalogSources?.[sourceKey];
  if (existing && existing.updatedAt > ts) return;
  saveSyncedSettings({
    ...current,
    metadataCatalogSources: {
      ...current.metadataCatalogSources,
      [sourceKey]: { enabled, updatedAt: ts },
    },
  });
}

function mergeRemoteThemeProfile(
  current: ThemeProfile,
  remote: Partial<ThemeProfile> | undefined
): ThemeProfile {
  if (!remote) return current;
  const id = remote.presetId;
  if (!id) return { ...current, ...remote };
  const builtIn =
    typeof id === 'string' && id !== 'custom' && Object.hasOwn(THEME_PRESETS, id)
      ? THEME_PRESETS[id]
      : undefined;
  // Full profiles omit optional fields when the remote selection has no name or background.
  return {
    ...(builtIn ?? current),
    customPresetName: undefined,
    backgroundAssetId: undefined,
    ...remote,
  };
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
    lightProfile: mergeRemoteThemeProfile(current.lightProfile, remote.lightProfile),
    darkProfile: mergeRemoteThemeProfile(current.darkProfile, remote.darkProfile),
    lightPresets: remote.lightPresets === undefined ? current.lightPresets : remote.lightPresets,
    darkPresets: remote.darkPresets === undefined ? current.darkPresets : remote.darkPresets,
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
    // Catalog flags merge per source by timestamp instead of whole-blob
    // replacement, so one device's toggle survives another's settings push.
    metadataCatalogSources: mergeMetadataCatalogSourceFlags(
      current.metadataCatalogSources,
      remote.metadataCatalogSources
    ),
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
    const raw = rawDevice ? (JSON.parse(rawDevice) as Partial<DeviceLocalSettings>) : undefined;
    if (
      raw?.desktopHeadingSizePx !== undefined &&
      raw.desktopBodySizePx !== undefined &&
      raw.desktopStatusSizePx !== undefined
    ) {
      return sanitizeDeviceSettings(raw);
    }

    const rawLegacy = readRawFromStorage(SETTINGS_STORAGE_KEY, syncedMemoryFallbackJson);
    const legacy = rawLegacy ? (JSON.parse(rawLegacy) as Partial<ReaderSettings>) : undefined;
    const { device, migratedSizes } = migrateDeviceSettings(raw, legacy);
    if (migratedSizes) {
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

  const nextSynced = sanitizeSyncedSettings({
    readingMode: settings.readingMode,
    pageTurnAnimation: settings.pageTurnAnimation,
    showProgressBarInFullscreen: settings.showProgressBarInFullscreen,
    showHeaderInFullscreen: settings.showHeaderInFullscreen,
    showCloudAppKeys: settings.showCloudAppKeys,
    charsPerPage: settings.charsPerPage,

    tapZones: settings.tapZones,
    themeMode: settings.themeMode,
    lightProfile: settings.lightProfile,
    darkProfile: settings.darkProfile,
    lightPresets: settings.lightPresets,
    darkPresets: settings.darkPresets,
    typography: settings.typography,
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
    settings.wakeLock !== prevDevice.wakeLock ? settings.wakeLock : settings.typography.wakeLock;

  const nextDevice = sanitizeDeviceSettings({
    ...settings,
    desktopBodySizePx:
      settings.desktopBodySizePx !== prevDevice.desktopBodySizePx
        ? settings.desktopBodySizePx
        : settings.typography.body.sizePx !== prevDevice.desktopBodySizePx
          ? settings.typography.body.sizePx
          : settings.fontSize,
    desktopStatusSizePx:
      settings.desktopStatusSizePx !== prevDevice.desktopStatusSizePx
        ? settings.desktopStatusSizePx
        : settings.typography.statusAndNotes.sizePx,
    desktopHeadingSizePx:
      settings.desktopHeadingSizePx !== prevDevice.desktopHeadingSizePx
        ? settings.desktopHeadingSizePx
        : settings.typography.heading.sizePx,
    desktopMaxWidthMode: resolvedWidthMode,
    desktopMaxWidthPx: resolvedWidthPx,
    marginHorizontalPx: resolvedMarginX,
    marginVerticalPx: resolvedMarginY,
    wakeLock: resolvedWakeLock,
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
