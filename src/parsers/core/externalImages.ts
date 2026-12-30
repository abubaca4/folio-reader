import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';

// oxlint-disable-next-line eslint/no-control-regex
const INVALID_URL_CHARACTER = /[\s\\\u0000-\u001f\u007f]/;

export function normalizeExternalImageUrl(value?: string): string | undefined {
  // Reject ambiguous URL spellings before the URL parser can normalize them.
  if (!value || !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value) || INVALID_URL_CHARACTER.test(value))
    return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    return;
  }
}

export function isExternalImageReference(value: string) {
  return /^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/i.test(value.trimStart());
}

/** The optional attributes are already serialized by the format parser. */
export function externalImageMarkup(value: string | undefined, alt: string, attributes = '') {
  const url = normalizeExternalImageUrl(value);
  if (url)
    return `<span data-external-image="${escapeAttr(url)}"${attributes}>${escapeHtml(alt)}</span>`;
}
