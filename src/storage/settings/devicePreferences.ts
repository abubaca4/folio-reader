import {
  DEFAULT_BODY_FONT,
  DEFAULT_HEADING_FONT,
  DEFAULT_STATUS_FONT,
  DEFAULT_TYPOGRAPHY,
  FONT_SIZE_LIMITS,
  MOBILE_HEADING_DEFAULT_PX,
} from '@/styles/themePresets';
import type {
  CacheLimitPreset,
  DesktopMaxWidthMode,
  DeviceLocalSettings,
  ReaderSettings,
  TypographySettings,
} from '@/types/reader';

export const DEFAULT_DEVICE_SETTINGS: DeviceLocalSettings = {
  askDocumentLayout: false,
  loadMarkdownImages: false,
  brokenImages: 'show',
  mobileBodySizePx: DEFAULT_BODY_FONT.sizePx,
  desktopBodySizePx: DEFAULT_BODY_FONT.sizePx,
  mobileHeadingSizePx: MOBILE_HEADING_DEFAULT_PX,
  desktopHeadingSizePx: DEFAULT_HEADING_FONT.sizePx,
  mobileStatusSizePx: DEFAULT_STATUS_FONT.sizePx,
  desktopStatusSizePx: DEFAULT_STATUS_FONT.sizePx,
  desktopMaxWidthMode: 'auto',
  desktopMaxWidthPx: DEFAULT_TYPOGRAPHY.maxWidthPx,
  cacheLimitPreset: 'auto',
  marginHorizontalPx: DEFAULT_TYPOGRAPHY.marginHorizontalPx,
  marginVerticalPx: DEFAULT_TYPOGRAPHY.marginVerticalPx,
  wakeLock: DEFAULT_TYPOGRAPHY.wakeLock,
  enableTapZones: true,
  enableSwipe: true,
  enablePinchZoom: true,
  extendedReadingArea: false,
};

function sanitizeDesktopWidthMode(val: unknown): DesktopMaxWidthMode {
  return val === 'custom' || val === 'auto' ? val : DEFAULT_DEVICE_SETTINGS.desktopMaxWidthMode;
}

function sanitizeDeviceWidth(
  raw: Partial<DeviceLocalSettings> | undefined,
  legacyTypo: Partial<TypographySettings> | undefined
) {
  const rawMaxWidthPx =
    typeof raw?.desktopMaxWidthPx === 'number' && Number.isFinite(raw.desktopMaxWidthPx)
      ? raw.desktopMaxWidthPx
      : typeof legacyTypo?.maxWidthPx === 'number' && Number.isFinite(legacyTypo.maxWidthPx)
        ? legacyTypo.maxWidthPx
        : DEFAULT_DEVICE_SETTINGS.desktopMaxWidthPx;

  const mode: DesktopMaxWidthMode =
    raw?.desktopMaxWidthMode !== undefined
      ? sanitizeDesktopWidthMode(raw.desktopMaxWidthMode)
      : typeof legacyTypo?.maxWidthPx === 'number' &&
          legacyTypo.maxWidthPx !== 720 &&
          legacyTypo.maxWidthPx !== 760
        ? 'custom'
        : DEFAULT_DEVICE_SETTINGS.desktopMaxWidthMode;

  return {
    desktopMaxWidthMode: mode,
    desktopMaxWidthPx: Math.max(400, Math.min(8192, Math.round(rawMaxWidthPx))),
  };
}

function sanitizeCacheLimitPreset(val: unknown): CacheLimitPreset {
  if (val === 'auto' || val === '500mb' || val === '1gb' || val === '2gb') {
    return val;
  }
  return DEFAULT_DEVICE_SETTINGS.cacheLimitPreset;
}

function sanitizeFontSize(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.round(value)))
    : fallback;
}

function storedBoolean(value: unknown, legacyValue: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  return typeof legacyValue === 'boolean' ? legacyValue : fallback;
}

function sanitizeDeviceFontSizes(raw: Partial<DeviceLocalSettings> | undefined) {
  return {
    mobileBodySizePx: sanitizeFontSize(
      raw?.mobileBodySizePx,
      DEFAULT_BODY_FONT.sizePx,
      FONT_SIZE_LIMITS.body.min,
      FONT_SIZE_LIMITS.body.mobileMax
    ),
    desktopBodySizePx: sanitizeFontSize(
      raw?.desktopBodySizePx,
      DEFAULT_BODY_FONT.sizePx,
      FONT_SIZE_LIMITS.body.min,
      FONT_SIZE_LIMITS.body.desktopMax
    ),
    mobileHeadingSizePx: sanitizeFontSize(
      raw?.mobileHeadingSizePx,
      MOBILE_HEADING_DEFAULT_PX,
      FONT_SIZE_LIMITS.heading.min,
      FONT_SIZE_LIMITS.heading.mobileMax
    ),
    desktopHeadingSizePx: sanitizeFontSize(
      raw?.desktopHeadingSizePx,
      DEFAULT_HEADING_FONT.sizePx,
      FONT_SIZE_LIMITS.heading.min,
      FONT_SIZE_LIMITS.heading.desktopMax
    ),
    mobileStatusSizePx: sanitizeFontSize(
      raw?.mobileStatusSizePx,
      DEFAULT_STATUS_FONT.sizePx,
      FONT_SIZE_LIMITS.status.min,
      FONT_SIZE_LIMITS.status.mobileMax
    ),
    desktopStatusSizePx: sanitizeFontSize(
      raw?.desktopStatusSizePx,
      DEFAULT_STATUS_FONT.sizePx,
      FONT_SIZE_LIMITS.status.min,
      FONT_SIZE_LIMITS.status.desktopMax
    ),
  };
}

export function sanitizeDeviceSettings(
  raw: Partial<DeviceLocalSettings> | undefined,
  legacyCombined?: Partial<ReaderSettings>
): DeviceLocalSettings {
  const device = raw ?? {};
  const legacy = legacyCombined ?? {};
  const legacyTypo: Partial<TypographySettings> = legacy.typography ?? {};

  return {
    askDocumentLayout: device.askDocumentLayout === true,
    loadMarkdownImages: device.loadMarkdownImages === true,
    brokenImages: device.brokenImages === 'skip' ? 'skip' : DEFAULT_DEVICE_SETTINGS.brokenImages,
    ...sanitizeDeviceFontSizes(raw),
    ...sanitizeDeviceWidth(raw, legacyTypo),
    cacheLimitPreset: sanitizeCacheLimitPreset(device.cacheLimitPreset),
    marginHorizontalPx: sanitizeFontSize(
      device.marginHorizontalPx,
      sanitizeFontSize(
        legacyTypo.marginHorizontalPx,
        DEFAULT_DEVICE_SETTINGS.marginHorizontalPx,
        4,
        72
      ),
      4,
      72
    ),
    marginVerticalPx: sanitizeFontSize(
      device.marginVerticalPx,
      sanitizeFontSize(
        legacyTypo.marginVerticalPx,
        DEFAULT_DEVICE_SETTINGS.marginVerticalPx,
        0,
        48
      ),
      0,
      48
    ),
    wakeLock: storedBoolean(device.wakeLock, legacyTypo.wakeLock, DEFAULT_DEVICE_SETTINGS.wakeLock),
    enableTapZones: storedBoolean(
      device.enableTapZones,
      legacy.enableTapZones,
      DEFAULT_DEVICE_SETTINGS.enableTapZones
    ),
    enableSwipe: storedBoolean(
      device.enableSwipe,
      legacy.enableSwipe,
      DEFAULT_DEVICE_SETTINGS.enableSwipe
    ),
    enablePinchZoom: storedBoolean(
      device.enablePinchZoom,
      legacy.enablePinchZoom,
      DEFAULT_DEVICE_SETTINGS.enablePinchZoom
    ),
    extendedReadingArea: storedBoolean(
      device.extendedReadingArea,
      legacy.extendedReadingArea,
      DEFAULT_DEVICE_SETTINGS.extendedReadingArea
    ),
  };
}

export function migrateDeviceSettings(
  raw: Partial<DeviceLocalSettings> | undefined,
  legacy: Partial<ReaderSettings> | undefined
): { device: DeviceLocalSettings; migratedSizes: boolean } {
  const typography: Partial<TypographySettings> = legacy?.typography ?? {};
  const device = raw ?? {};
  const previousBody = typography.body?.sizePx ?? legacy?.fontSize;
  const previousHeading = typography.heading?.sizePx;
  const previousStatus = typography.statusAndNotes?.sizePx;

  return {
    device: sanitizeDeviceSettings(
      {
        ...raw,
        mobileBodySizePx: device.mobileBodySizePx ?? previousBody,
        desktopBodySizePx: device.desktopBodySizePx ?? previousBody,
        desktopHeadingSizePx: device.desktopHeadingSizePx ?? previousHeading,
        mobileStatusSizePx: device.mobileStatusSizePx ?? previousStatus,
        desktopStatusSizePx: device.desktopStatusSizePx ?? previousStatus,
      },
      raw ? undefined : legacy
    ),
    migratedSizes: [previousBody, previousHeading, previousStatus].some(
      (size) => size !== undefined
    ),
  };
}
