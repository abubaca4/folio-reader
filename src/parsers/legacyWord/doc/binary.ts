const CYRILLIC_LANGUAGES = new Set([0x02, 0x19, 0x22, 0x23, 0x2f]);

export interface WordTextRange {
  offset: number;
  length: number;
  encoding: 'windows-1251' | 'windows-1252';
}

export function wordEncoding(lid: number): WordTextRange['encoding'] {
  return CYRILLIC_LANGUAGES.has(lid & 0x03ff) ? 'windows-1251' : 'windows-1252';
}

export function wordView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function invalidDoc(): never {
  throw new Error('Invalid Word document structure');
}
