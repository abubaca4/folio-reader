import { getLanguagePreference, setLanguagePreference } from '@/i18n';
import type { SyncProvider } from '@/storage/providers';
import {
  applyRemoteSyncedSettings,
  getSyncedSettingsUpdatedAt,
  loadSyncedSettings,
  mergeMetadataCatalogSourceFlags,
  setSyncedSettingsUpdatedAt,
} from '@/storage/settingsStore';
import type { SyncedReaderSettings } from '@/types/reader';
import {
  decodeJsonUtf8,
  encodeJsonUtf8,
  SYNC_SETTINGS_PATH,
  type RemoteSettingsFile,
} from './files';

type SettingsApplied = (settings: SyncedReaderSettings) => void;

function applyRemoteSettings(file: RemoteSettingsFile, at: number, onApplied?: SettingsApplied) {
  applyRemoteSyncedSettings(file.settings, at);
  onApplied?.(loadSyncedSettings());
  if (file.language === 'auto' || file.language === 'en' || file.language === 'ru') {
    setLanguagePreference(file.language);
  }
}

async function writeLocalSettings(provider: SyncProvider, updatedAt: number) {
  const payload: RemoteSettingsFile = {
    updatedAt,
    settings: loadSyncedSettings(),
    language: getLanguagePreference(),
  };
  await provider.writeSyncFile(SYNC_SETTINGS_PATH, encodeJsonUtf8(payload), 'application/json');
}

export async function syncSettingsWithProvider(
  provider: SyncProvider,
  localSettingsDirty: boolean,
  mode: 'merge' | 'push-only' | 'pull-only',
  now: () => number,
  onApplied?: SettingsApplied
): Promise<number> {
  if (mode === 'push-only') {
    const localUpdatedAt = getSyncedSettingsUpdatedAt();
    const effectiveUpdatedAt = localUpdatedAt > 0 ? localUpdatedAt : now();
    await writeLocalSettings(provider, effectiveUpdatedAt);
    setSyncedSettingsUpdatedAt(effectiveUpdatedAt);
    return effectiveUpdatedAt;
  }

  const remoteRaw = await provider.readSyncFile(SYNC_SETTINGS_PATH);
  const remoteFile = remoteRaw ? decodeJsonUtf8<RemoteSettingsFile>(remoteRaw) : null;
  const localUpdatedAt = getSyncedSettingsUpdatedAt();
  if (mode === 'pull-only') {
    if (!remoteFile) return localUpdatedAt;
    const remoteTime = remoteFile.updatedAt > 0 ? remoteFile.updatedAt : now();
    applyRemoteSettings(remoteFile, remoteTime, onApplied);
    return remoteTime;
  }
  return mergeRemoteSettings(provider, {
    remoteFile,
    localUpdatedAt,
    localSettingsDirty,
    now,
    onApplied,
  });
}

interface SettingsMerge {
  remoteFile: RemoteSettingsFile | null;
  localUpdatedAt: number;
  localSettingsDirty: boolean;
  now: () => number;
  onApplied?: SettingsApplied;
}

async function mergeRemoteSettings(provider: SyncProvider, input: SettingsMerge) {
  const { remoteFile, localUpdatedAt, localSettingsDirty, now } = input;
  const shouldPush =
    !remoteFile ||
    (localSettingsDirty && localUpdatedAt >= remoteFile.updatedAt) ||
    localUpdatedAt > remoteFile.updatedAt;

  const { flags, shouldUpdateRemoteFlags, settingsUpdatedAt } = applyLatestSettings(input);
  if (shouldPush) {
    const effectiveUpdatedAt = settingsUpdatedAt > 0 ? settingsUpdatedAt : now();
    await writeLocalSettings(provider, effectiveUpdatedAt);
    if (getSyncedSettingsUpdatedAt() === settingsUpdatedAt) {
      setSyncedSettingsUpdatedAt(effectiveUpdatedAt);
    }
    return effectiveUpdatedAt;
  }
  if (remoteFile && shouldUpdateRemoteFlags) {
    const payload: RemoteSettingsFile = {
      ...remoteFile,
      settings: { ...remoteFile.settings, metadataCatalogSources: flags },
    };
    await provider.writeSyncFile(SYNC_SETTINGS_PATH, encodeJsonUtf8(payload), 'application/json');
  }
  return settingsUpdatedAt;
}

function applyLatestSettings({ remoteFile, localUpdatedAt, onApplied }: SettingsMerge) {
  const localFlags = loadSyncedSettings().metadataCatalogSources;
  const remoteFlags = remoteFile?.settings?.metadataCatalogSources;
  const flags = mergeMetadataCatalogSourceFlags(localFlags, remoteFlags);
  const flagsDiffer = (current: typeof localFlags) =>
    Object.entries(flags).some(([key, flag]) => {
      const existing = current?.[key];
      return existing?.updatedAt !== flag.updatedAt || existing?.enabled !== flag.enabled;
    });

  const shouldPull = remoteFile && remoteFile.updatedAt > localUpdatedAt;
  if (shouldPull) {
    applyRemoteSettings(remoteFile, remoteFile.updatedAt, onApplied);
  } else if (flagsDiffer(localFlags)) {
    applyRemoteSyncedSettings({ metadataCatalogSources: flags });
    onApplied?.(loadSyncedSettings());
  }

  const settingsUpdatedAt = shouldPull ? remoteFile.updatedAt : localUpdatedAt;
  return { flags, shouldUpdateRemoteFlags: flagsDiffer(remoteFlags), settingsUpdatedAt };
}
