import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryFileStore } from '@/platform/tests/memoryFileStore';
import { nodeCompute } from '@/platform/tests/nodePlatform';
import {
  loadDeviceSettings,
  loadSyncedSettings,
  saveDeviceSettings,
  saveSyncedSettings,
  setSyncedSettingsUpdatedAt,
} from '@/storage';
import { CloudSyncEngine, type RemoteSettingsFile, SYNC_SETTINGS_PATH } from '../../syncEngine';

import { resetSyncEngineTestData, createMemorySyncProvider } from './fixtures';

describe('Synced settings', () => {
  beforeEach(resetSyncEngineTestData);

  it('syncs SyncedReaderSettings in settings.json while NEVER leaking or overwriting DeviceLocalSettings', async () => {
    const syncProvider = createMemorySyncProvider(true);
    saveDeviceSettings({
      ...loadDeviceSettings(),
      desktopMaxWidthMode: 'custom',
      desktopMaxWidthPx: 940,
      mobileBodySizePx: 21,
      desktopBodySizePx: 40,
      mobileHeadingSizePx: 22,
      desktopHeadingSizePx: 47,
      mobileStatusSizePx: 16,
      desktopStatusSizePx: 27,
      cacheLimitPreset: '2gb',
      extendedReadingArea: true,
    });
    const deviceBeforeSync = loadDeviceSettings();
    const baseSynced = loadSyncedSettings();
    saveSyncedSettings({
      ...baseSynced,
      themeMode: 'dark',
      typography: {
        ...baseSynced.typography,
        body: { ...baseSynced.typography.body, lineHeight: 1.6 },
        heading: { ...baseSynced.typography.heading, italic: true },
        statusAndNotes: { ...baseSynced.typography.statusAndNotes, lineHeight: 1.5 },
      },
    });

    const engine = new CloudSyncEngine({
      getSyncProvider: () => syncProvider,
      fileStore: createMemoryFileStore(),
      compute: nodeCompute,
      now: () => 50_000,
    });
    await engine.markSettingsDirty();
    await engine.syncNow();

    const uploaded = JSON.parse(
      new TextDecoder().decode(syncProvider.files.get(SYNC_SETTINGS_PATH)!)
    ) as RemoteSettingsFile;
    expect(uploaded.settings.typography).toMatchObject({
      body: { lineHeight: 1.6 },
      heading: { italic: true },
      statusAndNotes: { lineHeight: 1.5 },
    });
    const expectNoDeviceSettings = (settings: RemoteSettingsFile['settings']) => {
      expect(settings).not.toHaveProperty('fontSize');
      for (const key of Object.keys(deviceBeforeSync)) {
        expect(settings).not.toHaveProperty(key);
      }
      for (const group of ['body', 'heading', 'statusAndNotes'] as const) {
        expect(settings.typography[group]).not.toHaveProperty('sizePx');
      }
    };
    expectNoDeviceSettings(uploaded.settings);

    // A newer cloud payload can still contain legacy sizes and stray device-local fields.
    const rogueRemote = {
      updatedAt: uploaded.updatedAt + 10_000,
      settings: {
        ...uploaded.settings,
        fontSize: 26,
        typography: {
          ...uploaded.settings.typography,
          body: { ...uploaded.settings.typography.body, sizePx: 26, lineHeight: 1.8 },
          heading: { ...uploaded.settings.typography.heading, sizePx: 30, italic: false },
          statusAndNotes: {
            ...uploaded.settings.typography.statusAndNotes,
            sizePx: 19,
            lineHeight: 1.7,
          },
        },
        mobileBodySizePx: 27,
        desktopBodySizePx: 28,
        mobileHeadingSizePx: 28,
        desktopHeadingSizePx: 30,
        mobileStatusSizePx: 18,
        desktopStatusSizePx: 20,
        desktopMaxWidthPx: 600,
        extendedReadingArea: false,
      },
    };
    await syncProvider.writeSyncFile(
      SYNC_SETTINGS_PATH,
      new TextEncoder().encode(JSON.stringify(rogueRemote))
    );

    expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
    const pulled = loadSyncedSettings();
    expect(pulled.typography).toMatchObject({
      body: { lineHeight: 1.8 },
      heading: { italic: false },
      statusAndNotes: { lineHeight: 1.7 },
    });
    expectNoDeviceSettings(pulled);
    expect(loadDeviceSettings()).toEqual(deviceBeforeSync);
  });

  it.each([
    { localTs: 20_000, remoteTs: 10_000, winner: 'dark' },
    { localTs: 10_000, remoteTs: 20_000, winner: 'light' },
    { localTs: 10_000, remoteTs: 10_000, winner: 'dark' },
  ] as const)(
    'publishes the union of catalog flags with local settings at $localTs and remote at $remoteTs',
    async ({ localTs, remoteTs, winner }) => {
      const provider = createMemorySyncProvider();
      const onSyncedSettingsApplied = vi.fn();
      const engine = new CloudSyncEngine({
        getSyncProvider: () => provider,
        compute: nodeCompute,
        isOnline: () => true,
        onSyncedSettingsApplied,
      });
      const base = loadSyncedSettings();
      const flag = (enabled: boolean, updatedAt: number) => ({ enabled, updatedAt });
      saveSyncedSettings({
        ...base,
        themeMode: 'dark',
        metadataCatalogSources: {
          local: flag(true, 4_000),
          localNewer: flag(true, 7_000),
          tie: flag(true, 6_000),
        },
      });
      setSyncedSettingsUpdatedAt(localTs);
      const remote: RemoteSettingsFile = {
        updatedAt: remoteTs,
        settings: {
          ...base,
          themeMode: 'light',
          metadataCatalogSources: {
            remote: flag(true, 5_000),
            localNewer: flag(false, 6_000),
            tie: flag(false, 6_000),
          },
        },
      };
      await provider.writeSyncFile(
        SYNC_SETTINGS_PATH,
        new TextEncoder().encode(JSON.stringify(remote))
      );
      const write = vi.spyOn(provider, 'writeSyncFile');
      const expectedFlags = {
        local: flag(true, 4_000),
        localNewer: flag(true, 7_000),
        remote: flag(true, 5_000),
        tie: flag(false, 6_000),
      };
      expect((await engine.syncNow({ forcePull: true })).outcome).toBe('synced');
      expect(loadSyncedSettings()).toMatchObject({
        themeMode: winner,
        metadataCatalogSources: expectedFlags,
      });
      expect(onSyncedSettingsApplied).toHaveBeenCalledWith(
        expect.objectContaining({ metadataCatalogSources: expectedFlags })
      );
      const payload = JSON.parse(
        new TextDecoder().decode(provider.files.get(SYNC_SETTINGS_PATH)!)
      ) as RemoteSettingsFile;
      expect(payload.updatedAt).toBe(Math.max(localTs, remoteTs));
      expect(payload.settings).toMatchObject({
        themeMode: winner,
        metadataCatalogSources: expectedFlags,
      });

      write.mockClear();
      await engine.syncNow({ forcePull: true });
      expect(write.mock.calls.some(([path]) => path === SYNC_SETTINGS_PATH)).toBe(false);
    }
  );
});
