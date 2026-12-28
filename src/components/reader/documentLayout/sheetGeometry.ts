import type { BookMetadata } from '@/types/book';

// A4 at 96 CSS pixels per inch, with three-quarter-inch margins.
const fallback = { width: 794, height: 1123, top: 72, right: 72, bottom: 72, left: 72 };

function textArea({ width, height, top, right, bottom, left }: typeof fallback) {
  return { pageWidth: width - left - right, pageHeight: height - top - bottom };
}

export type SheetGeometry = typeof fallback & ReturnType<typeof textArea>;
const fallbackSheet = { ...fallback, ...textArea(fallback) };

export function resolveSheetGeometry(page: BookMetadata['docxPage']): SheetGeometry {
  if (!page) return fallbackSheet;
  const { width, height, top, right, bottom, left } = page;
  const valid =
    [width, height].every((value) => Number.isInteger(value) && value >= 1440 && value <= 31680) &&
    [top, right, bottom, left].every((value) => Number.isInteger(value) && value >= 0) &&
    width - left - right >= 720 &&
    height - top - bottom >= 720;
  if (!valid) return fallbackSheet;

  // There are 1440 twips and 96 CSS pixels per inch.
  const sheet = {
    width: width / 15,
    height: height / 15,
    top: top / 15,
    right: right / 15,
    bottom: bottom / 15,
    left: left / 15,
  };
  return { ...sheet, ...textArea(sheet) };
}

export type SheetFit = 'page' | 'width';

export function measureSheetFit(
  { width, height }: SheetGeometry,
  availableWidth: number,
  availableHeight: number,
  fit: SheetFit
) {
  const widthScale = Math.max(1, availableWidth) / width;
  return fit === 'width' ? widthScale : Math.min(widthScale, Math.max(1, availableHeight) / height);
}
