export const TEXT_ENCODING_LABELS = [
  'utf-8',
  'utf-16le',
  'utf-16be',
  'windows-1251',
  'koi8-r',
  'koi8-u',
  'ibm866',
  'shift_jis',
  'euc-jp',
  'iso-2022-jp',
  'gb18030',
  'gbk',
  'big5',
  'euc-kr',
  'windows-1256',
  'windows-874',
  'windows-1250',
  'windows-1252',
  'windows-1253',
  'windows-1254',
  'windows-1255',
  'windows-1257',
  'windows-1258',
  'macintosh',
  'x-mac-cyrillic',
  'iso-8859-8-i',
  'iso-8859-2',
  'iso-8859-3',
  'iso-8859-4',
  'iso-8859-5',
  'iso-8859-6',
  'iso-8859-7',
  'iso-8859-8',
  'iso-8859-10',
  'iso-8859-13',
  'iso-8859-14',
  'iso-8859-15',
  'iso-8859-16',
] as const;

export type TextEncodingLabel = (typeof TEXT_ENCODING_LABELS)[number];

export function isSupportedTextEncoding(label: TextEncodingLabel): boolean {
  try {
    return new TextDecoder(label).encoding === label;
  } catch {
    return false;
  }
}
