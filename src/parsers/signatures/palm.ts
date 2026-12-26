import { byteView, hasBytes, readRange } from './bytes';

const palmFormats = new Map([
  ['TEXtREAd', 'PalmDOC'],
  ['PNRdPPrs', 'Palm eReader (PDB)'],
  ['DataPlkr', 'Plucker (PDB)'],
  ['SDocSilX', 'iSilo (PDB)'],
  ['zTXTGPlm', 'zText (PDB)'],
]);

const mobiFamily = 'Mobipocket / Kindle (MOBI / AZW / PRC)';

function palmRecordRange(header: Uint8Array, size: number) {
  const view = byteView(header);
  const records = view.getUint16(76);
  const start = view.getUint32(78);
  if (!records || (view.getUint16(32) & 1) !== 0 || start < 78 + 8 * records || start + 16 > size)
    return undefined;

  if (records > 1 && header.length < 90) return undefined;
  const end = records > 1 ? view.getUint32(86) : size;
  if (end < start + 16 || end > size) return undefined;
  return { start, end };
}

async function detectMobi(blob: Blob, start: number, end: number) {
  const record = await readRange(blob, start, Math.min(40, end - start));
  if (!hasBytes(record, 'MOBI', 16) || record.length < 40) return mobiFamily;
  const mobi = byteView(record);
  const mobiHeaderSize = mobi.getUint32(20);
  if (mobiHeaderSize < 24 || start + 16 + mobiHeaderSize > end) return mobiFamily;
  if (mobi.getUint32(36) === 8) return 'Kindle Format 8 (KF8 / AZW3)';
  if (end < blob.size && hasBytes(await readRange(blob, end, 4), '%MOP'))
    return 'Kindle Print Replica (AZW4)';
  return mobiFamily;
}

export async function detectPalm(blob: Blob, header: Uint8Array) {
  if (header.length < 86) return undefined;
  const identifier = String.fromCharCode(...header.subarray(60, 68));
  const isMobi = identifier === 'BOOKMOBI';
  const format = palmFormats.get(identifier);
  if (!isMobi && !format) return undefined;
  const range = palmRecordRange(header, blob.size);
  if (!range) return undefined;
  return isMobi ? detectMobi(blob, range.start, range.end) : format;
}
