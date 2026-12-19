export const XML_PROLOG_BYTES = 512;

function detectUtf16Encoding(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  if (bytes[0] === 0x3c && bytes[1] === 0 && bytes[3] === 0) return 'utf-16le';
  if (bytes[0] === 0 && bytes[1] === 0x3c && bytes[2] === 0) return 'utf-16be';
}

function hasUtf8Bom(bytes: Uint8Array): boolean {
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

export function detectXmlEncoding(bytes: Uint8Array): string {
  const utf16 = detectUtf16Encoding(bytes);
  if (utf16) return utf16;
  const start = hasUtf8Bom(bytes) ? 3 : 0;
  const prefix = new TextDecoder('latin1').decode(bytes.subarray(start, XML_PROLOG_BYTES));
  const declaration = /^\s*<\?xml\s+([^?>]*)/i.exec(prefix)?.[1];
  const label = /(?:^|\s)encoding\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(declaration ?? '');
  return (label?.[1] ?? label?.[2])?.trim().toLowerCase() || 'utf-8';
}

export function createXmlDecoder(bytes: Uint8Array): TextDecoder {
  try {
    return new TextDecoder(hasUtf8Bom(bytes) ? 'utf-8' : detectXmlEncoding(bytes));
  } catch {
    return new TextDecoder();
  }
}
