import type { ZipCodepage } from '@/types/book';
import { isSupportedTextEncoding, TEXT_ENCODING_LABELS } from '../core/textEncodingLabels';

const ZIP_CODEPAGE_KEY = 'folio-reader-zip-codepage-v1';
let options: readonly ZipCodepage[] | undefined;

export function getZipCodepageOptions(): readonly ZipCodepage[] {
  return (options ??= [
    'auto',
    'utf-8',
    'cp866',
    'windows-1251',
    ...TEXT_ENCODING_LABELS.filter(
      (label) =>
        label !== 'utf-8' &&
        label !== 'utf-16le' &&
        label !== 'utf-16be' &&
        label !== 'ibm866' &&
        label !== 'windows-1251'
    ).filter(isSupportedTextEncoding),
  ]);
}

export function loadSavedZipCodepage(): ZipCodepage {
  try {
    const val = window.localStorage?.getItem(ZIP_CODEPAGE_KEY);
    if (val && val !== 'auto')
      return getZipCodepageOptions().find((label) => label === val) ?? 'auto';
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
