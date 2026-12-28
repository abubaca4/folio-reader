import { clampToScreenSize } from '@/reader/scrollChrome';
import {
  measureSheetFit,
  type SheetFit,
  type SheetGeometry,
} from '../documentLayout/sheetGeometry';

export function measureColumnStage(
  stage: HTMLElement,
  paper: SheetGeometry | null,
  fit: SheetFit,
  zoom: number
) {
  const rect = stage.getBoundingClientRect();
  const style = getComputedStyle(stage);
  const padX =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
  const padY =
    (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  const fallbackW = Number.isFinite(rect.width) ? rect.width : 640;
  const fallbackH = Number.isFinite(rect.height) ? rect.height : 520;
  const [rawW, rawH] = clampToScreenSize(fallbackW, fallbackH);
  const pageWidth = paper?.pageWidth ?? Math.max(240, Math.floor(rawW - padX));
  const pageHeight = paper?.pageHeight ?? Math.max(180, Math.floor(rawH - padY));
  const scale = paper
    ? measureSheetFit(paper, (stage.clientWidth || rawW) - padX, rawH - padY, fit) * zoom
    : 1;
  return { pageWidth, pageHeight, scale, measured: true };
}
