import type { ZipCodepage } from '@/types/book';

const ZIP_CODEPAGE_KEY = 'folio-reader-zip-codepage-v1';

export function loadSavedZipCodepage(): ZipCodepage {
  try {
    const val = window.localStorage?.getItem(ZIP_CODEPAGE_KEY);
    if (val === 'auto' || val === 'utf-8' || val === 'cp866' || val === 'windows-1251') {
      return val;
    }
  } catch {
    // Ignore storage read errors.
  }
  return 'auto';
}

export function saveZipCodepage(cp: ZipCodepage): void {
  try {
    window.localStorage?.setItem(ZIP_CODEPAGE_KEY, cp);
  } catch {
    // Ignore storage write errors.
  }
}
