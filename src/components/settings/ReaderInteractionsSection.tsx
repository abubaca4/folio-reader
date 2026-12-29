import { t } from '@/i18n';
import { DEFAULT_TAP_ZONES } from '@/storage';
import type { ReaderSettings, TapZoneAction, TapZoneKey } from '@/types/reader';
import { ReaderSettingsFields } from './ReaderSettingsFields';
import type { SettingsGroup } from './SettingsMenu';
import type { SettingsConfirmation, SettingsUpdater } from './useSettingsDraft';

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

export function ReaderInteractionsSection({
  group,
  settings,
  updateSettings,
  setPendingDestructiveChange,
}: {
  group: SettingsGroup | null;
  settings: ReaderSettings;
  updateSettings: SettingsUpdater;
  setPendingDestructiveChange: (confirmation: SettingsConfirmation) => void;
}) {
  if (group !== 'reading' && group !== 'tapZones') return null;
  return (
    <section class="card" data-testid="reader-tapzones-section">
      {group === 'reading' ? (
        <ReaderSettingsFields {...{ settings, updateSettings }} />
      ) : (
        <>
          <div class="library-header-row" style={{ marginTop: '16px' }}>
            <button
              type="button"
              class="nav-btn"
              data-testid="reset-tap-zones"
              onClick={() =>
                setPendingDestructiveChange({
                  title: t('settings.resetTapZones'),
                  message: t('settings.resetTapZonesConfirm'),
                  label: t('common.confirm'),
                  apply: () =>
                    updateSettings((p) => ({ ...p, tapZones: { ...DEFAULT_TAP_ZONES } })),
                })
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
                    updateSettings((p) => ({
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
        </>
      )}
    </section>
  );
}
