// A4 at 96 CSS pixels per inch, with three-quarter-inch margins.
const width = 794;
const height = 1123;
export const sheetMargin = 72;
export const sheetTextWidth = width - 2 * sheetMargin;
export const sheetTextHeight = height - 2 * sheetMargin;

export type SheetFit = 'page' | 'width';

export function measureSheetFit(availableWidth: number, availableHeight: number, fit: SheetFit) {
  const widthScale = Math.max(1, availableWidth) / width;
  return fit === 'width' ? widthScale : Math.min(widthScale, Math.max(1, availableHeight) / height);
}
