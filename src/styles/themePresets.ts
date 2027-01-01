import type {
  CustomThemePreset,
  DeviceLocalSettings,
  FontStyleSettings,
  ReaderSettings,
  ThemeMode,
  ThemePresetId,
  ThemeProfile,
  TypographySettings,
} from '@/types/reader';

export const MAX_THEME_PRESETS = 32;
export const MAX_PRESET_NAME = 48;

export function resolveNamedThemeProfile(
  profile: ThemeProfile,
  presets: CustomThemePreset[],
  fallback: ThemeProfile
): ThemeProfile {
  if (profile.presetId !== 'custom' || !profile.customPresetName) return profile;
  const key = profile.customPresetName.toLowerCase();
  const selected = presets.find((preset) => preset.name.toLowerCase() === key);
  return selected ? { ...selected.profile, customPresetName: selected.name } : fallback;
}

export interface FontFamilyOption {
  id: string;
  labelKey: 'font.systemSans' | 'font.georgia' | 'font.palatino' | 'font.monospace';
  cssValue: string;
}

export const BUILTIN_FONT_OPTIONS: FontFamilyOption[] = [
  {
    id: 'georgia',
    labelKey: 'font.georgia',
    cssValue: "Georgia, 'Times New Roman', serif",
  },
  {
    id: 'system-sans',
    labelKey: 'font.systemSans',
    cssValue: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  },
  {
    id: 'palatino',
    labelKey: 'font.palatino',
    cssValue: "'Palatino Linotype', 'Book Antiqua', Palatino, serif",
  },
  {
    id: 'monospace',
    labelKey: 'font.monospace',
    cssValue: "'Courier New', Courier, monospace",
  },
];

export const THEME_PRESETS: Record<ThemePresetId, ThemeProfile> = {
  day: {
    presetId: 'day',
    appBgColor: '#faf8f5',
    bgColor: '#ffffff',
    surfaceElevated: '#f3efe8',
    borderColor: '#e2dcd0',
    textColor: '#1c1917',
    mutedColor: '#6b635a',
    linkColor: '#2563eb',
    statusBgColor: '#ffffff',
    statusTextColor: '#6b635a',
    backgroundOpacity: 0.25,
  },
  sepia: {
    presetId: 'sepia',
    appBgColor: '#efe7d6',
    bgColor: '#f6eedb',
    surfaceElevated: '#e8dec6',
    borderColor: '#d4c6a8',
    textColor: '#3f2e18',
    mutedColor: '#756046',
    linkColor: '#9a3412',
    statusBgColor: '#efe7d6',
    statusTextColor: '#5b462b',
    backgroundOpacity: 0.25,
  },
  night: {
    presetId: 'night',
    appBgColor: '#121214',
    bgColor: '#1b1b1f',
    surfaceElevated: '#26262c',
    borderColor: '#32323a',
    textColor: '#e7e5e4',
    mutedColor: '#a1a1aa',
    linkColor: '#60a5fa',
    statusBgColor: '#1b1b1f',
    statusTextColor: '#a1a1aa',
    backgroundOpacity: 0.2,
  },
  amoled: {
    presetId: 'amoled',
    appBgColor: '#000000',
    bgColor: '#000000',
    surfaceElevated: '#0f0f12',
    borderColor: '#222228',
    textColor: '#e4e4e7',
    mutedColor: '#9ca3af',
    linkColor: '#60a5fa',
    statusBgColor: '#000000',
    statusTextColor: '#9ca3af',
    backgroundOpacity: 0.2,
  },
};

export const DEFAULT_BODY_FONT: FontStyleSettings = {
  fontFamily: BUILTIN_FONT_OPTIONS[0]!.cssValue,
  sizePx: 18,
  bold: false,
  italic: false,
  letterSpacingEm: 0,
  lineHeight: 1.3,
};

export const MOBILE_HEADING_DEFAULT_PX = 22;
export const DESKTOP_READER_MIN_WIDTH_PX = 768;
export const FONT_SIZE_LIMITS = {
  body: { min: 12, mobileMax: 36, desktopMax: 56 },
  heading: { min: 14, mobileMax: 40, desktopMax: 64 },
  status: { min: 10, mobileMax: 26, desktopMax: 32 },
} as const;

export function getReaderViewportWidth(): number {
  return typeof window === 'undefined' ? DESKTOP_READER_MIN_WIDTH_PX : window.innerWidth;
}

export function resolveReaderFontSizes(
  settings: DeviceLocalSettings,
  viewportWidth = getReaderViewportWidth()
) {
  const mobile = viewportWidth < DESKTOP_READER_MIN_WIDTH_PX;
  const resolve = <K extends keyof DeviceLocalSettings>(key: K, min: number, max: number) => ({
    key,
    min,
    max,
    size: Math.max(min, Math.min(max, Number(settings[key]))),
  });
  const body = resolve(
    mobile ? 'mobileBodySizePx' : 'desktopBodySizePx',
    FONT_SIZE_LIMITS.body.min,
    mobile
      ? Math.min(FONT_SIZE_LIMITS.body.mobileMax, Math.max(24, Math.floor(viewportWidth / 11)))
      : FONT_SIZE_LIMITS.body.desktopMax
  );
  const heading = resolve(
    mobile ? 'mobileHeadingSizePx' : 'desktopHeadingSizePx',
    FONT_SIZE_LIMITS.heading.min,
    mobile
      ? Math.min(FONT_SIZE_LIMITS.heading.mobileMax, Math.floor(body.size * 1.3))
      : FONT_SIZE_LIMITS.heading.desktopMax
  );
  const status = resolve(
    mobile ? 'mobileStatusSizePx' : 'desktopStatusSizePx',
    FONT_SIZE_LIMITS.status.min,
    mobile
      ? Math.min(FONT_SIZE_LIMITS.status.mobileMax, Math.max(18, Math.floor(viewportWidth / 14)))
      : FONT_SIZE_LIMITS.status.desktopMax
  );
  return { body, heading, status };
}

export function applyReaderFontSizeTokens(
  settings: DeviceLocalSettings,
  viewportWidth = getReaderViewportWidth()
): void {
  if (typeof document === 'undefined') return;
  const sizes = resolveReaderFontSizes(settings, viewportWidth);
  const style = document.documentElement.style;
  style.setProperty('--reader-font-size', `${sizes.body.size}px`);
  style.setProperty('--reader-heading-size', `${sizes.heading.size}px`);
  style.setProperty('--reader-status-size', `${sizes.status.size}px`);
}

export const DEFAULT_HEADING_FONT: FontStyleSettings = {
  fontFamily: BUILTIN_FONT_OPTIONS[1]!.cssValue,
  sizePx: 23,
  bold: true,
  italic: false,
  letterSpacingEm: 0,
  lineHeight: 1.3,
};

export const DEFAULT_STATUS_FONT: FontStyleSettings = {
  fontFamily: BUILTIN_FONT_OPTIONS[1]!.cssValue,
  sizePx: 12,
  bold: false,
  italic: false,
  letterSpacingEm: 0,
  lineHeight: 1.35,
};

export const DEFAULT_TYPOGRAPHY: TypographySettings = {
  body: { ...DEFAULT_BODY_FONT },
  heading: { ...DEFAULT_HEADING_FONT },
  statusAndNotes: { ...DEFAULT_STATUS_FONT },
  marginHorizontalPx: 12,
  marginVerticalPx: 12,
  paragraphIndentEm: 1.0,
  paragraphSpacing: 0.2,
  textAlign: 'justify',
  hyphenation: false,
  maxWidthPx: 760,
  wakeLock: false,
};

export function resolveEffectiveThemeMode(mode: ThemeMode): 'light' | 'dark' {
  if (mode === 'auto') {
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches
    ) {
      return 'dark';
    }
    return 'light';
  }
  return mode;
}

function hexToRgba(hex: string, alpha: number): string | null {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function applyReaderVisualTokens(
  settings: ReaderSettings,
  resolvedTheme: 'light' | 'dark',
  backgroundBlobUrl?: string | null,
  viewportWidth = getReaderViewportWidth()
): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme;

  const profile = resolvedTheme === 'dark' ? settings.darkProfile : settings.lightProfile;
  const typo = settings.typography;
  const s = root.style;

  s.setProperty('--color-bg', profile.appBgColor);
  s.setProperty('--color-surface', profile.bgColor);
  s.setProperty('--color-surface-elevated', profile.surfaceElevated);
  s.setProperty('--color-border', profile.borderColor);
  s.setProperty('--color-text', profile.textColor);
  s.setProperty('--color-text-muted', profile.mutedColor);
  s.setProperty('--color-link', profile.linkColor);
  s.setProperty('--color-status-bg', profile.statusBgColor);
  s.setProperty('--color-status-text', profile.statusTextColor);

  if (backgroundBlobUrl) {
    const scrimAlpha = Math.max(0.25, Math.min(0.95, 1 - profile.backgroundOpacity));
    const scrimColor = hexToRgba(profile.bgColor, scrimAlpha) ?? profile.bgColor;
    s.setProperty(
      '--reader-bg-image',
      `linear-gradient(${scrimColor}, ${scrimColor}), url("${backgroundBlobUrl}")`
    );
  } else {
    s.setProperty('--reader-bg-image', 'none');
  }

  applyReaderFontSizeTokens(settings, viewportWidth);
  s.setProperty('--font-body', typo.body.fontFamily);
  s.setProperty('--reader-body-weight', typo.body.bold ? '700' : '400');
  s.setProperty('--reader-body-style', typo.body.italic ? 'italic' : 'normal');
  s.setProperty('--reader-body-spacing', `${typo.body.letterSpacingEm}em`);
  s.setProperty('--reader-line-height', String(typo.body.lineHeight));

  s.setProperty('--font-heading', typo.heading.fontFamily);

  s.setProperty('--reader-heading-weight', typo.heading.bold ? '700' : '400');
  s.setProperty('--reader-heading-style', typo.heading.italic ? 'italic' : 'normal');
  s.setProperty('--reader-heading-spacing', `${typo.heading.letterSpacingEm}em`);
  s.setProperty('--reader-heading-line-height', String(typo.heading.lineHeight));

  s.setProperty('--font-status', typo.statusAndNotes.fontFamily);

  s.setProperty('--reader-status-weight', typo.statusAndNotes.bold ? '700' : '400');
  s.setProperty('--reader-status-style', typo.statusAndNotes.italic ? 'italic' : 'normal');
  s.setProperty('--reader-status-spacing', `${typo.statusAndNotes.letterSpacingEm}em`);
  s.setProperty('--reader-status-line-height', String(typo.statusAndNotes.lineHeight));

  s.setProperty('--reader-margin-x', `${typo.marginHorizontalPx}px`);
  s.setProperty('--reader-margin-y', `${typo.marginVerticalPx}px`);
  s.setProperty('--reader-indent', `${typo.paragraphIndentEm}em`);
  s.setProperty('--reader-paragraph-spacing', `${typo.paragraphSpacing.toFixed(2)}em`);
  s.setProperty('--reader-text-align', typo.textAlign);
  s.setProperty('--reader-hyphens', typo.hyphenation ? 'auto' : 'none');
  const columnWidthCss =
    settings.desktopMaxWidthMode === 'custom'
      ? `${settings.desktopMaxWidthPx}px`
      : 'min(760px, 65vw)';
  s.setProperty('--reader-column-width', columnWidthCss);
  s.setProperty('--reader-max-width', columnWidthCss);
  s.setProperty('--reader-safe-top', 'env(safe-area-inset-top, 0px)');
  s.setProperty('--reader-safe-bottom', 'env(safe-area-inset-bottom, 0px)');
  s.setProperty('--reader-safe-left', 'env(safe-area-inset-left, 0px)');
  s.setProperty('--reader-safe-right', 'env(safe-area-inset-right, 0px)');
  root.dataset.extendedReadingArea = settings.extendedReadingArea ? 'true' : 'false';
}
