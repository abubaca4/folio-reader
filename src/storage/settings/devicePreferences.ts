import {
  DEFAULT_BODY_FONT,
  DEFAULT_HEADING_FONT,
  DEFAULT_STATUS_FONT,
  DEFAULT_TYPOGRAPHY,
  MOBILE_HEADING_DEFAULT_PX,
} from '@/styles/themePresets';
import type { DesktopMaxWidthMode, DeviceLocalSettings, TypographySettings } from '@/types/reader';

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

export function sanitizeDeviceWidth(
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
