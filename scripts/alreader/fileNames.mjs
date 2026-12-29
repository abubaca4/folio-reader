const SUPPORTED_BOOK_EXTENSIONS = ['.fb2.zip', '.fb2', '.epub', '.zip'];
const STUB_BOOK_EXTENSIONS = ['.txt', '.docx', '.log', '.rtf', '.mobi', '.doc'];

/**
 * Normalize a filename using AlReader's sync/ filename sanitization rule:
 * lowercases text and replaces every character outside Unicode letters/digits, `.`, and `_` with `_`.
 */
export function sanitizeAlReaderName(name) {
  let out = '';
  for (const ch of name.toLowerCase()) {
    if (/[\p{L}\p{N}._]/u.test(ch)) {
      out += ch;
    } else {
      out += '_';
    }
  }
  return out;
}

export function collapseUnderscores(name) {
  return name.replace(/_+/g, '_');
}

export function isSupportedBookFile(name) {
  const low = name.toLowerCase();
  return SUPPORTED_BOOK_EXTENSIONS.some((ext) => low.endsWith(ext));
}

export function isIndexableFile(name) {
  const low = name.toLowerCase();
  return isSupportedBookFile(low) || STUB_BOOK_EXTENSIONS.some((ext) => low.endsWith(ext));
}

export function inferFormatExt(fileName) {
  const low = fileName.toLowerCase();
  if (low.endsWith('.fb2.zip') || low.endsWith('.fb2')) return 'fb2';
  if (low.endsWith('.epub')) return 'epub';
  const m = /\.([a-z0-9]{1,8})$/i.exec(low);
  return m?.[1]?.toLowerCase() || 'file';
}

export function formatStubTitle(fileName) {
  const withoutExt = fileName.replace(/\.[a-z0-9]{1,8}$/i, '');
  return withoutExt.replace(/_+/g, ' ').trim() || fileName;
}

export function stripArchiveExtensionForFb2(name) {
  const low = name.toLowerCase();
  if (low.endsWith('.fb2.zip')) return name.slice(0, -4);
  if (low.endsWith('_fb2.zip')) return `${name.slice(0, -8)}.fb2`;
  return null;
}
