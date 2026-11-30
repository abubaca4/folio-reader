import { useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import {
  DEFAULT_TAP_ZONES,
  loadReaderSettings,
  saveReaderSettings,
} from '@/storage';
import type { ReaderSettings, TapZoneAction, TapZoneKey } from '@/types/reader';

const TAP_ZONE_KEYS: TapZoneKey[] = [
  'topLeft',
  'topCenter',
  'topRight',
  'middleLeft',
  'middleCenter',
  'middleRight',
  'bottomLeft',
  'bottomCenter',
  'bottomRight',
];

const TAP_ACTIONS: TapZoneAction[] = [
  'prevPage',
  'nextPage',
  'navBack',
  'toggleChrome',
  'toc',
  'search',
  'bookmark',
  'none',
];

export function SettingsView({
  themeMode,
}: {
  themeMode: 'light' | 'dark' | 'auto';
}) {
  const { t, preference } = useI18n();
  const [settings, setSettings] = useState<ReaderSettings>(() => loadReaderSettings());

  const update = (updater: (prev: ReaderSettings) => ReaderSettings) => {
    setSettings((prev) => {
      const next = updater(prev);
      saveReaderSettings(next);
      return next;
    });
  };

  return (
    <div class="library-stack" data-testid="settings-view">
      <section class="card">
        <h1 style={{ marginTop: 0 }}>{t('nav.settings')}</h1>
        <p>
          {t('language.label')}: {t(`language.${preference}`)}
        </p>
        <p style={{ marginBottom: 0 }}>
          {t('theme.label')}: {t(`theme.${themeMode}`)}
        </p>
      </section>

      <section class="card">
        <h2 style={{ marginTop: 0 }}>{t('settings.readerSection')}</h2>

        <div class="settings-toggles">
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={settings.showProgressBarInFullscreen}
              onChange={(e) =>
                update((p) => ({
                  ...p,
                  showProgressBarInFullscreen: (e.target as HTMLInputElement).checked,
                }))
              }
            />
            <span>{t('settings.showProgressFullscreen')}</span>
          </label>

          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={settings.enableTapZones}
              onChange={(e) =>
                update((p) => ({
                  ...p,
                  enableTapZones: (e.target as HTMLInputElement).checked,
                }))
              }
            />
            <span>{t('settings.enableTapZones')}</span>
          </label>

          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={settings.enableSwipe}
              onChange={(e) =>
                update((p) => ({
                  ...p,
                  enableSwipe: (e.target as HTMLInputElement).checked,
                }))
              }
            />
            <span>{t('settings.enableSwipe')}</span>
          </label>

          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={settings.enablePinchZoom}
              onChange={(e) =>
                update((p) => ({
                  ...p,
                  enablePinchZoom: (e.target as HTMLInputElement).checked,
                }))
              }
            />
            <span>{t('settings.enablePinchZoom')}</span>
          </label>
        </div>

        <div class="library-header-row" style={{ marginTop: '16px' }}>
          <h3 style={{ margin: 0 }}>{t('settings.tapZonesTitle')}</h3>
          <button
            type="button"
            class="nav-btn"
            onClick={() =>
              update((p) => ({ ...p, tapZones: { ...DEFAULT_TAP_ZONES } }))
            }
          >
            {t('settings.resetTapZones')}
          </button>
        </div>

        <div class="tap-grid-config" data-testid="tap-grid-config">
          {TAP_ZONE_KEYS.map((zoneKey) => (
            <label key={zoneKey} class="tap-zone-cell">
              <span class="tap-zone-label">{t(`settings.tapZone.${zoneKey}`)}</span>
              <select
                class="select-control"
                value={settings.tapZones[zoneKey]}
                onChange={(e) => {
                  const val = (e.target as HTMLSelectElement).value as TapZoneAction;
                  update((p) => ({
                    ...p,
                    tapZones: { ...p.tapZones, [zoneKey]: val },
                  }));
                }}
              >
                {TAP_ACTIONS.map((act) => (
                  <option key={act} value={act}>
                    {t(`settings.tapAction.${act}`)}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </section>
    </div>
  );
}
