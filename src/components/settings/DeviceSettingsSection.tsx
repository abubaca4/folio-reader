import type { Ref } from 'preact';
import { useState } from 'preact/hooks';
import { t, type TranslationKey } from '@/i18n';
import { isTauri } from '@/platform/env';
import { clampColumnWidthPx } from '@/reader/scrollChrome';
import { createWakeLockController } from '@/reader/wakeLock';
import type { StorageBreakdown } from '@/storage';
import type { CacheLimitPreset, DeviceLocalSettings } from '@/types/reader';
import { ServiceDataFields } from './ServiceDataFields';
import { SettingsRange } from './SettingsEditor';
import type { SettingsGroup } from './SettingsMenu';
import type { DeviceSettingsUpdater } from './useSettingsDraft';

interface DeviceFieldsProps {
  deviceSettings: DeviceLocalSettings;
  updateDeviceSettings: DeviceSettingsUpdater;
}

export function DeviceSettingsSection({
  group,
  mobile,
  viewportWidth,
  deviceSettings,
  updateDeviceSettings,
  storageBreakdown,
  refreshCustomAssets,
}: DeviceFieldsProps & {
  group: SettingsGroup | null;
  mobile: boolean;
  viewportWidth: number;
  storageBreakdown: StorageBreakdown;
  refreshCustomAssets: () => Promise<void>;
}) {
  const [showResetServiceConfirm, setShowResetServiceConfirm] = useState(false);
  const [showPruneHistoryConfirm, setShowPruneHistoryConfirm] = useState(false);
  const [pruneHistoryMsg, setPruneHistoryMsg] = useState<string | null>(null);
  if (
    group !== 'desktopWidth' &&
    group !== 'margins' &&
    group !== 'controls' &&
    group !== 'service'
  )
    return null;

  return (
    <section class="card" data-testid="device-settings-section">
      <div class="settings-section-grid">
        {group === 'desktopWidth' && (
          <DesktopWidthField {...{ mobile, viewportWidth, deviceSettings, updateDeviceSettings }} />
        )}
        {group === 'margins' && (
          <MarginFields {...{ mobile, deviceSettings, updateDeviceSettings }} />
        )}
      </div>
      {group === 'controls' && (
        <DeviceControlsFields {...{ deviceSettings, updateDeviceSettings }} />
      )}
      {group === 'service' && (
        <ServiceDataFields
          {...{
            storageBreakdown,
            refreshCustomAssets,
            showResetServiceConfirm,
            setShowResetServiceConfirm,
            showPruneHistoryConfirm,
            setShowPruneHistoryConfirm,
            pruneHistoryMsg,
            setPruneHistoryMsg,
          }}
        />
      )}
    </section>
  );
}

function DesktopWidthField({
  mobile: isMobileSettings,
  viewportWidth,
  deviceSettings,
  updateDeviceSettings,
}: DeviceFieldsProps & {
  mobile: boolean;
  viewportWidth: number;
}) {
  const widthSliderMax = Math.max(480, viewportWidth);
  return (
    <div class="settings-field">
      <div class="settings-inline-controls" style={{ justifyContent: 'space-between' }}>
        <span id={'settings-desktop-width-label'}>
          {deviceSettings.desktopMaxWidthMode === 'auto'
            ? `${t('settings.desktopWidthMode')}: ${t('settings.desktopWidthAuto')}`
            : t('settings.maxWidthPx', {
                value: clampColumnWidthPx(deviceSettings.desktopMaxWidthPx, widthSliderMax),
              })}
        </span>
        <label class="checkbox-row">
          <input
            type="checkbox"
            data-testid="desktop-width-auto-checkbox"
            checked={deviceSettings.desktopMaxWidthMode === 'auto'}
            onChange={(e) => {
              const isAuto = (e.target as HTMLInputElement).checked;
              updateDeviceSettings((prev) => ({
                ...prev,
                desktopMaxWidthMode: isAuto ? 'auto' : 'custom',
                desktopMaxWidthPx: isAuto
                  ? prev.desktopMaxWidthPx
                  : clampColumnWidthPx(prev.desktopMaxWidthPx, widthSliderMax),
              }));
            }}
          />
          <span>{t('settings.desktopWidthAutoLabel')}</span>
        </label>
      </div>
      <SettingsRange
        mobile={isMobileSettings}
        labelId={'settings-desktop-width-label'}
        min={400}
        max={widthSliderMax}
        step={10}
        disabled={deviceSettings.desktopMaxWidthMode === 'auto'}
        data-testid="typography-max-width"
        value={clampColumnWidthPx(deviceSettings.desktopMaxWidthPx, widthSliderMax)}
        onValue={(nextValue) =>
          updateDeviceSettings((prev) => ({
            ...prev,
            desktopMaxWidthMode: 'custom',
            desktopMaxWidthPx: clampColumnWidthPx(nextValue, widthSliderMax),
          }))
        }
      />
    </div>
  );
}

export function CacheLimitField({
  deviceSettings,
  updateDeviceSettings,
  selectRef,
}: DeviceFieldsProps & { selectRef: Ref<HTMLSelectElement> }) {
  return (
    <label class="settings-field">
      <span>{t('settings.cacheQuotaLimit')}</span>
      <select
        ref={selectRef}
        class="select-control"
        data-testid="device-cache-limit"
        value={deviceSettings.cacheLimitPreset}
        onChange={(e) =>
          updateDeviceSettings((prev) => ({
            ...prev,
            cacheLimitPreset: (e.target as HTMLSelectElement).value as CacheLimitPreset,
          }))
        }
      >
        <option value="auto">{t('settings.cacheQuotaAuto')}</option>
        <option value="500mb">{t('settings.cacheQuota500mb')}</option>
        <option value="1gb">{t('settings.cacheQuota1gb')}</option>
        <option value="2gb">{t('settings.cacheQuota2gb')}</option>
      </select>
    </label>
  );
}

function MarginFields({
  mobile: isMobileSettings,
  deviceSettings,
  updateDeviceSettings,
}: DeviceFieldsProps & { mobile: boolean }) {
  return (
    <>
      <div class="settings-field">
        <span id={'settings-margin-horizontal-label'}>
          {t('settings.marginHorizontal', { value: deviceSettings.marginHorizontalPx })}
        </span>
        <SettingsRange
          mobile={isMobileSettings}
          labelId={'settings-margin-horizontal-label'}
          min={4}
          max={64}
          step={2}
          value={deviceSettings.marginHorizontalPx}
          onValue={(nextValue) =>
            updateDeviceSettings((prev) => ({
              ...prev,
              marginHorizontalPx: nextValue,
            }))
          }
        />
      </div>

      <div class="settings-field">
        <span id={'settings-margin-vertical-label'}>
          {t('settings.marginVertical', { value: deviceSettings.marginVerticalPx })}
        </span>
        <SettingsRange
          mobile={isMobileSettings}
          labelId={'settings-margin-vertical-label'}
          min={0}
          max={48}
          step={2}
          data-testid="typography-margin-vertical"
          value={deviceSettings.marginVerticalPx}
          onValue={(nextValue) =>
            updateDeviceSettings((prev) => ({
              ...prev,
              marginVerticalPx: nextValue,
            }))
          }
        />
      </div>
    </>
  );
}

const INTERACTION_TOGGLES = [
  { field: 'enableTapZones', label: 'settings.enableTapZones' },
  { field: 'enableSwipe', label: 'settings.enableSwipe' },
  {
    field: 'extendedReadingArea',
    label: 'settings.extendedReadingArea',
    testId: 'device-extended-reading-area',
  },
] as const;

type DeviceControl = (typeof INTERACTION_TOGGLES)[number]['field'] | 'wakeLock' | 'enablePinchZoom';

function DeviceControlsFields({ deviceSettings, updateDeviceSettings }: DeviceFieldsProps) {
  const wakeSupported = createWakeLockController().isSupported();
  const toggle = (field: DeviceControl, label: TranslationKey, testId?: string) => (
    <label key={field} class="checkbox-row">
      <input
        type="checkbox"
        data-testid={testId}
        checked={deviceSettings[field]}
        onChange={(e) => {
          const checked = e.currentTarget.checked;
          updateDeviceSettings((prev) => ({ ...prev, [field]: checked }));
        }}
      />
      <span>{t(label)}</span>
    </label>
  );
  return (
    <div class="settings-toggles" style={{ marginTop: '12px' }}>
      {toggle('wakeLock', 'settings.wakeLock', 'typography-wakelock')}
      {!wakeSupported && (
        <span class="muted" style={{ fontSize: '0.8rem' }}>
          {t('settings.wakeLockUnsupported')}
        </span>
      )}
      {INTERACTION_TOGGLES.map((control) =>
        toggle(control.field, control.label, 'testId' in control ? control.testId : undefined)
      )}
      {isTauri() && toggle('enablePinchZoom', 'settings.enablePinchZoom')}
    </div>
  );
}
