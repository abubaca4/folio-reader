import type { CSSProperties, TargetedPointerEvent } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '@/i18n';
import { createBackgroundObjectUrl } from '@/storage/customAssets';
import {
  MAX_THEME_PRESETS,
  resolveNamedThemeProfile,
  resolveReaderFontSizes,
  THEME_PRESETS,
} from '@/styles/themePresets';
import type {
  CustomThemePreset,
  FontStyleSettings,
  ReaderSettings,
  ThemeProfile,
} from '@/types/reader';
import type { SettingsGroup } from './SettingsMenu';

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function mergeDraftValue(before: unknown, after: unknown, current: unknown): unknown {
  if (Object.is(before, after)) return current;
  if (!isObject(before) || !isObject(after)) return after;
  const currentFields = isObject(current) ? current : {};
  let result = currentFields;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const value = mergeDraftValue(before[key], after[key], currentFields[key]);
    if (!Object.is(value, currentFields[key])) {
      if (result === currentFields) result = { ...currentFields };
      result[key] = value;
    }
  }
  return result === currentFields ? current : result;
}

function presetsByName(list: CustomThemePreset[]) {
  return new Map(list.map((preset) => [preset.name.trim().toLowerCase(), preset]));
}

function mergePresetList(
  baseline: CustomThemePreset[],
  draft: CustomThemePreset[],
  latest: CustomThemePreset[]
): CustomThemePreset[] {
  if (baseline === draft) return latest;
  const before = presetsByName(baseline);
  const after = presetsByName(draft);
  const merged = presetsByName(latest);
  let changed = false;
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const start = before.get(key);
    const edit = after.get(key);
    const current = merged.get(key);
    if (mergeDraftValue(start, edit, start) === start) continue;
    if (!edit) {
      changed = merged.delete(key) || changed;
      continue;
    }
    const next = mergeDraftValue(start, edit, current ?? edit) as CustomThemePreset;
    if (next === current) continue;
    merged.set(key, next);
    changed = true;
  }
  return changed ? Array.from(merged.values()) : latest;
}

export function hasThemePresetConflict(
  baseline: ReaderSettings,
  draft: ReaderSettings,
  latest: ReaderSettings
): boolean {
  return (['lightPresets', 'darkPresets'] as const).some((key) => {
    if (baseline[key] === draft[key]) return false;
    const before = presetsByName(baseline[key]);
    const saved = presetsByName(latest[key]);
    for (const name of presetsByName(draft[key]).keys()) {
      if (!before.has(name) && saved.has(name)) return true;
    }
    return mergePresetList(baseline[key], draft[key], latest[key]).length > MAX_THEME_PRESETS;
  });
}

function sameThemeSelection(before: ThemeProfile, after: ThemeProfile): boolean {
  return before.presetId === after.presetId && before.customPresetName === after.customPresetName;
}

function mergeActiveThemeProfile(
  before: ThemeProfile,
  after: ThemeProfile,
  current: ThemeProfile
): ThemeProfile {
  if (!sameThemeSelection(before, after)) return after;
  if (after.customPresetName) return current;
  if (sameThemeSelection(before, current)) {
    return mergeDraftValue(before, after, current) as ThemeProfile;
  }
  return mergeDraftValue(before, after, before) === before ? current : after;
}

function mergeThemeDraft(
  mode: 'light' | 'dark',
  baseline: ReaderSettings,
  draft: ReaderSettings,
  latest: ReaderSettings
) {
  const profileKey = mode === 'light' ? 'lightProfile' : 'darkProfile';
  const presetsKey = mode === 'light' ? 'lightPresets' : 'darkPresets';
  const before = baseline[profileKey];
  const after = draft[profileKey];
  const current = latest[profileKey];
  const presets = mergePresetList(baseline[presetsKey], draft[presetsKey], latest[presetsKey]);
  if (before === after && presets === latest[presetsKey]) return { profile: current, presets };

  const selected = resolveNamedThemeProfile(
    mergeActiveThemeProfile(before, after, current),
    presets,
    mode === 'light' ? THEME_PRESETS.day : THEME_PRESETS.night
  );
  const profile = mergeDraftValue(current, selected, current) as ThemeProfile;
  return { profile, presets };
}

export function mergeSettingsDraft(
  baseline: ReaderSettings,
  draft: ReaderSettings,
  latest: ReaderSettings
): ReaderSettings {
  const light = mergeThemeDraft('light', baseline, draft, latest);
  const dark = mergeThemeDraft('dark', baseline, draft, latest);
  return mergeDraftValue(
    baseline,
    {
      ...draft,
      lightProfile: baseline.lightProfile,
      darkProfile: baseline.darkProfile,
      lightPresets: baseline.lightPresets,
      darkPresets: baseline.darkPresets,
    },
    light.profile === latest.lightProfile &&
      dark.profile === latest.darkProfile &&
      light.presets === latest.lightPresets &&
      dark.presets === latest.darkPresets
      ? latest
      : {
          ...latest,
          lightProfile: light.profile,
          darkProfile: dark.profile,
          lightPresets: light.presets,
          darkPresets: dark.presets,
        }
  ) as ReaderSettings;
}

interface RangeProps {
  mobile: boolean;
  labelId: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onValue: (value: number) => void;
  disabled?: boolean;
  visual?: boolean;
  'data-testid'?: string;
}

type StepperProps = Omit<RangeProps, 'mobile' | 'visual'>;

function clampNumber(value: number, min: number, max: number): number {
  return Number(Math.min(max, Math.max(min, value)).toFixed(6));
}

function snapNumber(value: number, min: number, max: number, step: number): number {
  return clampNumber(min + Math.round((value - min) / step) * step, min, max);
}

function NumberStepper({
  labelId,
  min,
  max,
  step,
  value,
  onValue,
  disabled,
  ...attrs
}: StepperProps) {
  const { t } = useI18n();
  const [text, setText] = useState(String(value));
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setText(String(value));
  }, [value]);
  const move = (by: number) => {
    const next = clampNumber(value + by, min, max);
    setText(String(next));
    onValue(next);
  };
  return (
    <span class="settings-number-stepper">
      <button
        type="button"
        class="nav-btn"
        aria-label={t('settings.mobileDecrease')}
        disabled={disabled || value <= min}
        onClick={() => move(-step)}
      >
        −
      </button>
      <input
        class="text-input"
        type="number"
        inputMode={Number.isInteger(step) ? 'numeric' : 'decimal'}
        aria-labelledby={labelId}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={text}
        {...attrs}
        onFocus={() => {
          editing.current = true;
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
        }}
        onInput={(event) => {
          const raw = event.currentTarget.value;
          setText(raw);
          const next = Number(raw);
          if (
            raw &&
            Number.isFinite(next) &&
            Math.abs(next - snapNumber(next, min, max, step)) < 0.000001
          ) {
            onValue(next);
          }
        }}
        onBlur={() => {
          editing.current = false;
          const next =
            text && Number.isFinite(Number(text))
              ? snapNumber(Number(text), min, max, step)
              : value;
          setText(String(next));
          if (next !== value) onValue(next);
        }}
      />
      <button
        type="button"
        class="nav-btn"
        aria-label={t('settings.mobileIncrease')}
        disabled={disabled || value >= max}
        onClick={() => move(step)}
      >
        +
      </button>
    </span>
  );
}

function VisualSlider({ labelId, min, max, step, value, onValue }: StepperProps) {
  const active = useRef<{
    id: number;
    x: number;
    y: number;
    initial: number;
    direction: 'pending' | 'vertical' | 'horizontal';
  } | null>(null);
  const adjustAt = (event: TargetedPointerEvent<HTMLDivElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width <= 0) return;
    const raw = min + ((event.clientX - left) / width) * (max - min);
    onValue(snapNumber(raw, min, max, step));
  };
  const cancel = (pointerId: number) => {
    const drag = active.current;
    if (!drag || drag.id !== pointerId) return;
    active.current = null;
    if (drag.direction === 'horizontal') onValue(drag.initial);
  };
  return (
    <div
      class="settings-visual-slider"
      data-testid="settings-background-slider"
      role="slider"
      tabIndex={0}
      aria-labelledby={labelId}
      aria-valuemin={Math.round(min * 100)}
      aria-valuemax={Math.round(max * 100)}
      aria-valuenow={Math.round(value * 100)}
      aria-valuetext={`${Math.round(value * 100)}%`}
      style={{ '--slider-position': `${((value - min) / (max - min)) * 100}%` }}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        active.current = {
          id: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          initial: value,
          direction: 'pending',
        };
      }}
      onPointerMove={(event) => {
        const drag = active.current;
        if (!drag || drag.id !== event.pointerId || drag.direction === 'vertical') return;
        if (drag.direction === 'pending') {
          const dx = Math.abs(event.clientX - drag.x);
          const dy = Math.abs(event.clientY - drag.y);
          if (dy >= 8 && dy >= dx) {
            drag.direction = 'vertical';
            return;
          }
          if (dx < 8 || dx < dy * 1.25) return;
          drag.direction = 'horizontal';
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }
        adjustAt(event);
      }}
      onPointerUp={(event) => {
        const drag = active.current;
        if (!drag || drag.id !== event.pointerId) return;
        active.current = null;
        if (
          drag.direction === 'horizontal' ||
          (drag.direction === 'pending' && event.pointerType === 'mouse')
        ) {
          adjustAt(event);
        }
      }}
      onPointerCancel={(event) => cancel(event.pointerId)}
      onLostPointerCapture={(event) => cancel(event.pointerId)}
      onPointerLeave={(event) => {
        if (active.current?.direction === 'pending') cancel(event.pointerId);
      }}
      onKeyDown={(event) => {
        const direction = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
        if (direction === undefined && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        onValue(
          event.key === 'Home'
            ? min
            : event.key === 'End'
              ? max
              : clampNumber(value + (direction ?? 0) * step, min, max)
        );
      }}
    />
  );
}

export function SettingsRange({ mobile, visual, onValue, labelId, ...props }: RangeProps) {
  if (!mobile) {
    return (
      <input
        type="range"
        aria-labelledby={labelId}
        {...props}
        onInput={(event) => onValue(Number(event.currentTarget.value))}
      />
    );
  }
  return (
    <>
      {visual && <VisualSlider labelId={labelId} onValue={onValue} {...props} />}
      <NumberStepper labelId={labelId} onValue={onValue} {...props} />
    </>
  );
}

function fontStyle(font: FontStyleSettings, size: number): CSSProperties {
  return {
    fontFamily: font.fontFamily,
    fontSize: `${size}px`,
    fontWeight: font.bold ? 700 : 400,
    fontStyle: font.italic ? 'italic' : 'normal',
    lineHeight: font.lineHeight,
    letterSpacing: `${font.letterSpacingEm}em`,
  };
}

function usePreviewBackground(backgroundId: string | null | undefined) {
  const [background, setBackground] = useState<string | null>(null);
  useEffect(() => {
    setBackground(null);
    if (!backgroundId) return;
    let active = true;
    let objectUrl: string | null = null;
    void createBackgroundObjectUrl(backgroundId)
      .then((url) => {
        if (!active && url) URL.revokeObjectURL(url);
        else {
          objectUrl = url;
          setBackground(url);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [backgroundId]);

  return background;
}

const PAGE_PREVIEWS = new Set<SettingsGroup>(['margins', 'paragraphs', 'alignment']);
const FONT_PREVIEWS = new Set<SettingsGroup>(['body', 'heading', 'status']);
const THEME_PREVIEWS = new Set<SettingsGroup>(['light', 'dark', 'themeMode']);

export function SettingsPreview({
  group,
  settings,
  theme,
  viewportWidth,
}: {
  group: SettingsGroup;
  settings: ReaderSettings;
  theme: ThemeProfile;
  viewportWidth: number;
}) {
  const { t } = useI18n();
  const themePreview = THEME_PREVIEWS.has(group);
  const background = usePreviewBackground(themePreview ? theme.backgroundAssetId : undefined);
  const pageLayout = PAGE_PREVIEWS.has(group);
  if (!pageLayout && !themePreview && !FONT_PREVIEWS.has(group)) return null;

  const typography = settings.typography;
  const sizes = resolveReaderFontSizes(settings, viewportWidth);
  return (
    <figure
      class="settings-live-preview"
      data-testid="settings-live-preview"
      aria-label={t('settings.mobilePreview')}
      style={{
        color: theme.textColor,
        backgroundColor: theme.bgColor,
        borderColor: theme.borderColor,
        padding: pageLayout
          ? `${Math.min(settings.marginVerticalPx, 24)}px ${Math.min(settings.marginHorizontalPx, 48)}px`
          : undefined,
      }}
    >
      {background && (
        <span
          aria-hidden="true"
          class="settings-preview-background"
          style={{
            backgroundImage: `url(${background})`,
            opacity: theme.backgroundOpacity,
          }}
        />
      )}
      {group === 'heading' ? (
        <strong style={fontStyle(typography.heading, sizes.heading.size)}>
          {t('settings.mobilePreviewHeading')}
        </strong>
      ) : group === 'status' ? (
        <span
          style={{
            ...fontStyle(typography.statusAndNotes, sizes.status.size),
            color: theme.statusTextColor,
            backgroundColor: theme.statusBgColor,
          }}
        >
          {t('settings.mobilePreviewNote')}
        </span>
      ) : (
        <div
          style={{
            ...fontStyle(typography.body, sizes.body.size),
            textAlign: typography.textAlign,
            hyphens: typography.hyphenation ? 'auto' : 'none',
          }}
        >
          <p
            style={{
              textIndent: `${typography.paragraphIndentEm}em`,
              marginBottom: pageLayout ? `${typography.paragraphSpacing}em` : 0,
            }}
          >
            {t('settings.mobilePreviewText')}
          </p>
          {pageLayout && (
            <p style={{ textIndent: `${typography.paragraphIndentEm}em` }}>
              {t('settings.mobilePreviewSecond')}
            </p>
          )}
        </div>
      )}
    </figure>
  );
}
