import { useI18n } from '@/i18n';
import { BUILTIN_FONT_OPTIONS } from '@/styles/themePresets';
import type { CustomAssetRecord, FontStyleSettings } from '@/types/reader';
import { SettingsRange } from './SettingsEditor';

export function FontGroupEditor({
  testIdPrefix,
  mobile,
  value,
  minSize,
  maxSize,
  customFonts,
  onChange,
  sizeLabelKey,
  onSizeChange,
}: {
  testIdPrefix: string;
  mobile: boolean;
  value: FontStyleSettings;
  minSize: number;
  maxSize: number;
  customFonts: CustomAssetRecord[];
  onChange: (next: FontStyleSettings) => void;
  sizeLabelKey: 'settings.mobileFontSizePx' | 'settings.desktopFontSizePx';
  onSizeChange: (sizePx: number) => void;
}) {
  const { t } = useI18n();

  return (
    <div class="font-style-card" data-testid={`${testIdPrefix}-font-card`}>
      <div class="settings-section-grid">
        <FontFamilyField
          testIdPrefix={testIdPrefix}
          fontFamily={value.fontFamily}
          customFonts={customFonts}
          onChange={(fontFamily) => onChange({ ...value, fontFamily })}
        />
        <div class="settings-field">
          <span id={`${testIdPrefix}-size-label`}>{t(sizeLabelKey, { value: value.sizePx })}</span>
          <SettingsRange
            mobile={mobile}
            labelId={`${testIdPrefix}-size-label`}
            min={minSize}
            max={maxSize}
            step={1}
            data-testid={`${testIdPrefix}-font-size`}
            value={value.sizePx}
            onValue={(nextValue) => onSizeChange(nextValue)}
          />
        </div>

        <div class="settings-field">
          <span id={`${testIdPrefix}-line-height-label`}>
            {t('settings.lineHeight', { value: value.lineHeight.toFixed(2) })}
          </span>
          <SettingsRange
            mobile={mobile}
            labelId={`${testIdPrefix}-line-height-label`}
            min={1.0}
            max={2.2}
            step={0.05}
            data-testid={`${testIdPrefix}-line-height`}
            value={value.lineHeight}
            onValue={(nextValue) => onChange({ ...value, lineHeight: nextValue })}
          />
        </div>

        <div class="settings-field">
          <span id={`${testIdPrefix}-letter-spacing-label`}>
            {t('settings.letterSpacing', { value: value.letterSpacingEm.toFixed(2) })}
          </span>
          <SettingsRange
            mobile={mobile}
            labelId={`${testIdPrefix}-letter-spacing-label`}
            min={-0.04}
            max={0.2}
            step={0.01}
            value={value.letterSpacingEm}
            onValue={(nextValue) =>
              onChange({
                ...value,
                letterSpacingEm: nextValue,
              })
            }
          />
        </div>
      </div>

      <div class="settings-inline-controls">
        <label class="checkbox-row">
          <input
            type="checkbox"
            checked={value.bold}
            onChange={(e) => onChange({ ...value, bold: (e.target as HTMLInputElement).checked })}
          />
          <span>{t('settings.fontBold')}</span>
        </label>
        <label class="checkbox-row">
          <input
            type="checkbox"
            checked={value.italic}
            onChange={(e) => onChange({ ...value, italic: (e.target as HTMLInputElement).checked })}
          />
          <span>{t('settings.fontItalic')}</span>
        </label>
      </div>
    </div>
  );
}

function FontFamilyField({
  testIdPrefix,
  fontFamily,
  customFonts,
  onChange,
}: {
  testIdPrefix: string;
  fontFamily: string;
  customFonts: CustomAssetRecord[];
  onChange: (fontFamily: string) => void;
}) {
  const { t } = useI18n();
  return (
    <label class="settings-field">
      <span>{t('settings.fontFamily')}</span>
      <select
        class="select-control"
        data-testid={`${testIdPrefix}-font-family`}
        value={fontFamily}
        onChange={(e) => onChange(e.currentTarget.value)}
      >
        {BUILTIN_FONT_OPTIONS.map((opt) => (
          <option key={opt.id} value={opt.cssValue}>
            {t(opt.labelKey)}
          </option>
        ))}
        {customFonts.map((cf) => (
          <option key={cf.id} value={`"${cf.name}", serif`}>
            {cf.name}
          </option>
        ))}
      </select>
    </label>
  );
}
