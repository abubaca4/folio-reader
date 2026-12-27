import { isFixedPageFormat, type BookMetadata, type ChapterRecord } from '@/types/book';
import type { ReadingMode } from '@/types/reader';
import { loadBookChapter, prefetchAdjacentChapters } from '../chapterLoader';
import { composeDocxSheet, docxSheetRange, type DocxSheetFlow } from './docxSheetFlow';

export interface LoadedReaderChapters {
  book: BookMetadata;
  start: number;
  end: number;
  chapters: (ChapterRecord | undefined)[];
  flow?: DocxSheetFlow;
}

interface ChapterSelection {
  book: BookMetadata | null;
  mode: ReadingMode;
  chapterIndex: number;
  targetIndex: number;
  sheet: boolean;
  opening: boolean;
  loaded: LoadedReaderChapters | null;
}

export function selectReaderChapter({
  book,
  mode,
  chapterIndex,
  targetIndex,
  sheet,
  opening,
  loaded,
}: ChapterSelection) {
  const index = sheet ? targetIndex : chapterIndex;
  const [start, end] = docxSheetRange(book, index, sheet);
  const needsChapter =
    book !== null && !isFixedPageFormat(book.format) && mode !== 'continuous-scroll';
  const ready = !opening && loaded?.book === book && loaded.start === start && loaded.end === end;
  const flow = ready ? loaded.flow : undefined;
  const chapter = ready ? (flow?.chapter ?? loaded.chapters[index - start]) : undefined;
  return {
    start,
    end,
    chapter,
    flow,
    loading: needsChapter && !opening && !ready,
    followLocation: flow !== undefined || mode === 'continuous-scroll',
  };
}

interface LoadOptions {
  signal: AbortSignal;
  repairChapter: (book: BookMetadata, index: number) => void;
  setLoaded: (loaded: LoadedReaderChapters) => void;
  setError: (message: string | null) => void;
}

export async function loadReaderChapters(
  book: BookMetadata,
  start: number,
  end: number,
  { signal, repairChapter, setLoaded, setError }: LoadOptions
) {
  setError(null);
  try {
    const chapters = await Promise.all(
      Array.from({ length: end - start }, (_, i) => loadBookChapter(book, start + i))
    );
    if (signal.aborted) return;
    const readable = chapters.filter((chapter) => chapter !== undefined);
    const flow =
      readable.length > 1 && readable.length === chapters.length
        ? composeDocxSheet(readable)
        : undefined;
    const missing = chapters.indexOf(undefined);
    if (missing >= 0) repairChapter(book, start + missing);
    setLoaded({ book, start, end, flow, chapters });
    prefetchAdjacentChapters(book, start);
  } catch (error) {
    if (signal.aborted) return;
    setLoaded({ book, start, end, chapters: [] });
    setError(error instanceof Error ? error.message : String(error));
  }
}
