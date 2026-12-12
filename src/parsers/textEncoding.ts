import { detectAll } from 'jschardet';

export const TEXT_ENCODING_SAMPLE_BYTES = 64 * 1024;

const DETECTOR_LABELS: Readonly<Record<string, string>> = {
  ascii: 'utf-8',
  'utf-8-sig': 'utf-8',
  'utf-16-be': 'utf-16be',
  'utf-16-le': 'utf-16le',
  cp932: 'shift_jis',
  gb2312: 'gb18030',
  gbk: 'gb18030',
};

function detectUtf16ByZeroBytes(bytes: Uint8Array): string | undefined {
  const pairs = Math.floor(bytes.length / 2);
  if (pairs < 2) return undefined;
  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < pairs * 2; i += 2) {
    if (bytes[i] === 0) evenZeros++;
    if (bytes[i + 1] === 0) oddZeros++;
  }
  // In UTF-16 with substantial ASCII text, the high byte is usually zero.
  if (oddZeros / pairs >= 0.3 && evenZeros / pairs <= 0.05) return 'utf-16le';
  if (evenZeros / pairs >= 0.3 && oddZeros / pairs <= 0.05) return 'utf-16be';
  return undefined;
}

export function detectTextEncoding(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';

  const sample = bytes.subarray(0, TEXT_ENCODING_SAMPLE_BYTES);
  if (sample.includes(0)) {
    const utf16 = detectUtf16ByZeroBytes(sample);
    if (utf16) return utf16;
  } else if (!sample.includes(0x1b)) {
    try {
      // A full prefix may end in the middle of a valid multibyte character.
      new TextDecoder('utf-8', { fatal: true }).decode(sample, {
        stream: sample.length === TEXT_ENCODING_SAMPLE_BYTES,
      });
      return 'utf-8';
    } catch {
      // Try statistical detection for legacy encodings.
    }
  }

  for (const result of detectAll(sample)) {
    const label = result.encoding?.toLowerCase();
    if (!label) continue;
    try {
      const encoding = new TextDecoder(DETECTOR_LABELS[label] ?? label).encoding;
      if (encoding !== 'replacement') return encoding;
    } catch {
      // The detector includes legacy encodings which browsers cannot decode.
    }
  }
  return 'utf-8';
}
