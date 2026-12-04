const ISO_LANGUAGE_ALIASES: Record<string, string> = {
  ru: 'ru',
  rus: 'ru',
  russian: 'ru',
  'ru-ru': 'ru',
  en: 'en',
  eng: 'en',
  english: 'en',
  'en-us': 'en',
  'en-gb': 'en',
  uk: 'uk',
  ukr: 'uk',
  ukrainian: 'uk',
  be: 'be',
  bel: 'be',
  belarusian: 'be',
  de: 'de',
  deu: 'de',
  ger: 'de',
  german: 'de',
  fr: 'fr',
  fra: 'fr',
  fre: 'fr',
  french: 'fr',
  es: 'es',
  spa: 'es',
  spanish: 'es',
  it: 'it',
  ita: 'it',
  italian: 'it',
  ja: 'ja',
  jpn: 'ja',
  japanese: 'ja',
  zh: 'zh',
  zho: 'zh',
  chi: 'zh',
  chinese: 'zh',
  pl: 'pl',
  pol: 'pl',
  polish: 'pl',
};

/**
 * Normalizes book metadata language tags (e.g. `rus`, `ru-RU`, `Russian`, `en-US`)
 * to clean ISO-639-1 codes (`ru`, `en`, ...) so CSS `hyphens: auto` dictionaries engage properly.
 */
export function normalizeBookLanguage(raw?: string, fallback = 'ru'): string {
  const cleaned = raw?.trim().toLowerCase().replace(/_/g, '-');
  if (!cleaned) return fallback;

  const exactAlias = ISO_LANGUAGE_ALIASES[cleaned];
  if (exactAlias) return exactAlias;

  const primary = cleaned.split('-')[0] ?? '';
  if (ISO_LANGUAGE_ALIASES[primary]) {
    return ISO_LANGUAGE_ALIASES[primary]!;
  }
  if (/^[a-z]{2}$/.test(primary)) {
    return primary;
  }
  return fallback;
}
