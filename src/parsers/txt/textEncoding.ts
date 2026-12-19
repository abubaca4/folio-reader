import { detectLegacyEncoding } from './legacyEncodingScoring.ts';

export const TEXT_ENCODING_SAMPLE_BYTES = 64 * 1024;

function decodeSample(encoding: string, sample: Uint8Array): string | undefined {
  try {
    // A full prefix can end inside a multibyte character or shift sequence.
    return new TextDecoder(encoding, { fatal: true }).decode(sample, {
      stream: sample.length === TEXT_ENCODING_SAMPLE_BYTES,
    });
  } catch {
    return undefined;
  }
}

function countUtf16BytePatterns(bytes: Uint8Array, pairs: number) {
  let evenZeros = 0;
  let oddZeros = 0;
  let evenLow = 0;
  let oddLow = 0;
  for (let i = 0; i < pairs * 2; i += 2) {
    const even = bytes[i]!;
    const odd = bytes[i + 1]!;
    if (even === 0) evenZeros++;
    if (odd === 0) oddZeros++;
    if (even <= 8) evenLow++;
    if (odd <= 8) oddLow++;
  }
  return { evenZeros, oddZeros, evenLow, oddLow };
}

function detectBomlessUtf16(bytes: Uint8Array): string | undefined {
  const pairs = Math.floor(bytes.length / 2);
  if (pairs < 2) return undefined;
  const { evenZeros, oddZeros, evenLow, oddLow } = countUtf16BytePatterns(bytes, pairs);
  // The high byte is zero for ASCII and stays low for several other scripts,
  // including Cyrillic and Arabic. In 8-bit text such bytes are mostly absent.
  if (oddZeros / pairs >= 0.3 && evenZeros / pairs <= 0.05) return 'utf-16le';
  if (evenZeros / pairs >= 0.3 && oddZeros / pairs <= 0.05) return 'utf-16be';
  if (pairs >= 8) {
    if (oddLow / pairs >= 0.5 && evenLow / pairs <= 0.1) return 'utf-16le';
    if (evenLow / pairs >= 0.5 && oddLow / pairs <= 0.1) return 'utf-16be';
  }
  return undefined;
}

export function detectTextEncoding(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';

  const sample = bytes.subarray(0, TEXT_ENCODING_SAMPLE_BYTES);
  const utf16 = detectBomlessUtf16(sample);
  if (utf16 && decodeSample(utf16, sample) !== undefined) return utf16;
  if (sample.includes(0x1b)) {
    const text = decodeSample('iso-2022-jp', sample);
    if (text && /[\u3041-\u3096\u30a1-\u30fa\u4e00-\u9fff]/u.test(text)) return 'iso-2022-jp';
  }
  if (decodeSample('utf-8', sample) !== undefined) return 'utf-8';
  return detectLegacyEncoding((encoding) => decodeSample(encoding, sample));
}
