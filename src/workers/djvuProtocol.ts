import type { TocItem } from '@/types/book';

export interface DjvuPageInfo {
  width: number;
  height: number;
  dpi: number;
}

export interface DjvuTextZone {
  t: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DjvuText {
  plain: string;
  zones: DjvuTextZone[];
}

export interface DjvuBitmap {
  width: number;
  height: number;
  pixels: ArrayBuffer;
}

export type DjvuAction =
  | { type: 'open'; blob: Blob }
  | { type: 'outline'; blob: Blob; numPages: number }
  | { type: 'page'; index: number }
  | { type: 'render'; index: number; info: DjvuPageInfo; width: number; height: number }
  | { type: 'text'; index: number };

export type DjvuRequest = { id: number } & (DjvuAction | { type: 'cancel'; requestId: number });

export interface DjvuOutlineResult {
  status: 'present' | 'absent' | 'malformed';
  toc: TocItem[];
}

export type DjvuWorkerData =
  | number
  | DjvuPageInfo
  | DjvuBitmap
  | DjvuText
  | DjvuOutlineResult
  | undefined;

export type DjvuResponse = { id: number } & ({ result: DjvuWorkerData } | { error: string });
