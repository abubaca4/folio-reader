import { useEffect, useState } from 'preact/hooks';
import { type LanguagePreference, t } from '@/i18n';
import {
  CHARS_PER_PAGE_STEP,
  clampCharsPerPage,
  MAX_CHARS_PER_PAGE,
  MIN_CHARS_PER_PAGE,
} from '@/storage';
import type { ReaderSettings, ThemeMode } from '@/types/reader';
import type { SettingsGroup } from './SettingsMenu';
import type { SettingsUpdater } from './useSettingsDraft';

export function usePageCountDraft(settings: ReaderSettings, updateSettings: SettingsUpdater) {
  const [charsDraft, setCharsDraft] = useState<string>(() => String(settings.charsPerPage));

  useEffect(() => {
    setCharsDraft(String(settings.charsPerPage));
  }, [settings.charsPerPage]);

  const commitCharsDraft = (raw: string) => {
    const trimmed = raw.trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isFinite(parsed)) {
      setCharsDraft(String(settings.charsPerPage));
      return;
    }
    const clamped = clampCharsPerPage(parsed);
    setCharsDraft(String(clamped));
    updateSettings((prev) => ({ ...prev, charsPerPage: clamped }));
  };

  const stepCharsPerPage = (delta: number) => {
    const next = clampCharsPerPage(settings.charsPerPage + delta);
    setCharsDraft(String(next));
    updateSettings((prev) => ({ ...prev, charsPerPage: next }));
  };
  return { charsDraft, setCharsDraft, commitCharsDraft, stepCharsPerPage };
}

export function GeneralSettingsSection({
  group,
  language,
  onLanguageChange,
  settings,
  updateSettings,
  pageCountDraft,
}: {
  group: SettingsGroup | null;
  language: LanguagePreference;
  onLanguageChange: (language: LanguagePreference) => void;
  settings: ReaderSettings;
  updateSettings: SettingsUpdater;
  pageCountDraft: ReturnType<typeof usePageCountDraft>;
}) {
  if (
    group !== 'language' &&
    group !== 'themeMode' &&
    group !== 'pageCount' &&
    group !== 'advanced'
  )
    return null;
  return (
    <section class="card" data-testid="general-section">
      <div class="settings-section-grid">
        {group === 'language' && (
          <label class="settings-field">
            <span>{t('language.label')}</span>
            <select
              class="select-control"
              data-testid="settings-lang-select"
              value={language}
              onChange={(event) =>
                onLanguageChange(event.currentTarget.value as LanguagePreference)
              }
            >
              <option value="auto">{t('language.auto')}</option>
              <option value="en">{t('language.en')}</option>
              <option value="ru">{t('language.ru')}</option>
            </select>
          </label>
        )}
        {group === 'themeMode' && (
          <div class="settings-field">
            <span>{t('theme.label')}</span>
            <div class="settings-preset-bar">
              {(['light', 'dark', 'auto'] as ThemeMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  class={`nav-btn ${settings.themeMode === mode ? 'nav-btn-active' : ''}`}
                  data-testid={`settings-theme-${mode}`}
                  onClick={() => updateSettings((prev) => ({ ...prev, themeMode: mode }))}
                >
                  {t(`theme.${mode}`)}
                </button>
              ))}
            </div>
          </div>
        )}
        {group === 'pageCount' && (
          <PageCountField
            settings={settings}
            updateSettings={updateSettings}
            draft={pageCountDraft}
          />
        )}
      </div>
      {group === 'advanced' && (
        <label class="checkbox-row" style={{ marginTop: '10px' }}>
          <input
            type="checkbox"
            data-testid="settings-show-cloud-app-keys"
            checked={settings.showCloudAppKeys}
            onChange={(e) =>
              updateSettings((p) => ({
                ...p,
                showCloudAppKeys: (e.target as HTMLInputElement).checked,
              }))
            }
          />
          <span>{t('settings.showCloudAppKeys')}</span>
        </label>
      )}
    </section>
  );
}

function PageCountField({
  settings,
  updateSettings,
  draft: { charsDraft, setCharsDraft, commitCharsDraft, stepCharsPerPage },
}: {
  settings: ReaderSettings;
  updateSettings: SettingsUpdater;
  draft: ReturnType<typeof usePageCountDraft>;
}) {
  return (
    <div class="settings-field">
      <label for="settings-chars-per-page">
        {t('settings.charsPerPage', { value: settings.charsPerPage })}
      </label>
      <div class="spinbox-row" data-testid="settings-chars-per-page-spinbox">
        <button
          type="button"
          class="nav-btn spinbox-btn"
          data-testid="settings-chars-per-page-dec"
          aria-label="-"
          disabled={settings.charsPerPage <= MIN_CHARS_PER_PAGE}
          onClick={() => stepCharsPerPage(-CHARS_PER_PAGE_STEP)}
        >
          −
        </button>
        <input
          id="settings-chars-per-page"
          type="number"
          inputMode="numeric"
          class="text-input spinbox-input"
          min={MIN_CHARS_PER_PAGE}
          max={MAX_CHARS_PER_PAGE}
          step={CHARS_PER_PAGE_STEP}
          data-testid="settings-chars-per-page"
          value={charsDraft}
          onInput={(e) => {
            const val = (e.currentTarget as HTMLInputElement).value;
            setCharsDraft(val);
            const trimmed = val.trim();
            if (!trimmed) return;
            const n = Number(trimmed);
            if (Number.isInteger(n) && n >= MIN_CHARS_PER_PAGE && n <= MAX_CHARS_PER_PAGE) {
              updateSettings((prev) => ({ ...prev, charsPerPage: n }));
            }
          }}
          onChange={(e) => commitCharsDraft((e.currentTarget as HTMLInputElement).value)}
          onBlur={(e) => commitCharsDraft((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commitCharsDraft((e.currentTarget as HTMLInputElement).value);
            }
          }}
        />
        <button
          type="button"
          class="nav-btn spinbox-btn"
          data-testid="settings-chars-per-page-inc"
          aria-label="+"
          disabled={settings.charsPerPage >= MAX_CHARS_PER_PAGE}
          onClick={() => stepCharsPerPage(CHARS_PER_PAGE_STEP)}
        >
          +
        </button>
      </div>
    </div>
  );
}
