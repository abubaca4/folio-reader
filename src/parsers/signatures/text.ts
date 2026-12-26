import { createXmlDecoder } from '../xml/encoding';

function skipMarkupPreamble(text: string) {
  let rest = text.startsWith('<?xml') ? skipThrough(text, '?>') : text;
  while (rest.startsWith('<!--')) rest = skipThrough(rest, '-->');
  return rest;
}

function skipThrough(text: string, marker: string) {
  const end = text.indexOf(marker);
  return end < 0 ? '' : text.slice(end + marker.length).trimStart();
}

function isMhtml(text: string) {
  const separator = /\r?\n\r?\n/.exec(text);
  if (!separator) return false;
  const headers = text.slice(0, separator.index).replace(/\r?\n[\t ]+/g, ' ');
  const lines = headers.split(/\r?\n/);
  return (
    lines.every((line) => /^[\w-]+:/.test(line)) &&
    /^MIME-Version:[\t ]*1\.0[\t ]*$/im.test(headers) &&
    /^Content-Type:[\t ]*multipart\/related\b[^\r\n]*;[\t ]*boundary[\t ]*=[\t ]*\S/im.test(headers)
  );
}

export function detectTextDocument(header: Uint8Array) {
  const source = createXmlDecoder(header).decode(header);
  const text = source.trimStart();
  if (/^%!PS-Adobe-[\d.]+\s+EPSF-[\d.]+/.test(text)) return 'Encapsulated PostScript (EPS)';
  if (/^%!PS-Adobe-[\d.]+/.test(text)) return 'PostScript (PS)';
  if (isMhtml(source)) return 'MHTML';
  const markup = skipMarkupPreamble(text);
  if (/^(?:<!doctype\s+html\b[^>]*>|<html(?:\s[^>]*)?>)/i.test(markup)) return 'HTML / XHTML';
  return undefined;
}
