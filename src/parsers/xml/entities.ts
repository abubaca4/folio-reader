const NAMED_ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', '\u00a0'],
]);

// oxlint-disable-next-line no-control-regex -- Remove controls forbidden in XML 1.0.
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/g;

export function stripInvalidXmlControlChars(value: string): string {
  return value.replace(CONTROL_CHARS_RE, '');
}

function decodeNumericEntity(code: number, original: string): string {
  if (code <= 0 || code > 0x10ffff) return original;
  if (code < 0x20 && code !== 9 && code !== 10 && code !== 13) return '';
  return String.fromCodePoint(code);
}

export function decodeEntities(raw: string): string {
  return stripInvalidXmlControlChars(raw).replace(
    /&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g,
    (entity: string, body: string) => {
      if (body.startsWith('#x'))
        return decodeNumericEntity(Number.parseInt(body.slice(2), 16), entity);
      if (body.startsWith('#'))
        return decodeNumericEntity(Number.parseInt(body.slice(1), 10), entity);
      return NAMED_ENTITIES.get(body.toLowerCase()) ?? entity;
    }
  );
}
