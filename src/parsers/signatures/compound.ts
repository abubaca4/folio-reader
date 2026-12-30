import {
  END_OF_CHAIN,
  invalidCompoundFile,
  readCompoundSectorSize,
  readDirectory,
} from '../legacyWord/doc/compoundFile';
import { probeWord6Fib, WORD6_TEXT_HEADER_BYTES } from '../legacyWord/doc/word6/word6Header';
import { byteView, readRange } from './bytes';
import { detectEarlyWord } from './word';

const MAX_SECTOR_READS = 256;

/** Resolve only the sectors needed for the root directory and the first Word bytes. */
class CompoundProbe {
  private readonly sectorSize: number;
  private readonly wordsPerSector: number;
  private readonly sectorCapacity: number;
  private readonly cache = new Map<number, Uint8Array>();
  private readonly difat: number[] = [];

  constructor(
    private readonly blob: Blob,
    private readonly header: DataView
  ) {
    this.sectorSize = readCompoundSectorSize(header);
    this.wordsPerSector = this.sectorSize / 4;
    this.sectorCapacity = Math.floor(blob.size / this.sectorSize) - 1;
    if (header.getUint32(56, true) !== 4096) invalidCompoundFile();
  }

  private async sector(id: number) {
    if (id >= this.sectorCapacity) invalidCompoundFile();
    const cached = this.cache.get(id);
    if (cached) return cached;
    if (this.cache.size === MAX_SECTOR_READS) invalidCompoundFile();
    const bytes = await readRange(this.blob, (id + 1) * this.sectorSize, this.sectorSize);
    this.cache.set(id, bytes);
    return bytes;
  }

  private async fatSectorId(index: number) {
    if (index >= this.header.getUint32(44, true)) invalidCompoundFile();
    if (index < 109) return this.header.getUint32(76 + 4 * index, true);

    const entries = this.wordsPerSector - 1;
    const block = Math.floor((index - 109) / entries);
    if (block >= Math.min(MAX_SECTOR_READS, this.header.getUint32(72, true))) invalidCompoundFile();
    this.difat[0] ??= this.header.getUint32(68, true);
    while (this.difat.length <= block) {
      const sector = byteView(await this.sector(this.difat.at(-1)!));
      const next = sector.getUint32(this.sectorSize - 4, true);
      if (this.difat.includes(next)) invalidCompoundFile();
      this.difat.push(next);
    }
    const sector = byteView(await this.sector(this.difat[block]!));
    return sector.getUint32(4 * ((index - 109) % entries), true);
  }

  private async next(id: number) {
    const fatId = await this.fatSectorId(Math.floor(id / this.wordsPerSector));
    const sector = byteView(await this.sector(fatId));
    return sector.getUint32(4 * (id % this.wordsPerSector), true);
  }

  async directory() {
    const seen = new Set<number>();
    let id = this.header.getUint32(48, true);
    while (id !== END_OF_CHAIN) {
      if (seen.has(id)) invalidCompoundFile();
      await this.sector(id);
      seen.add(id);
      id = await this.next(id);
    }
    const directory = new Uint8Array(seen.size * this.sectorSize);
    let offset = 0;
    for (const sector of seen) {
      directory.set(this.cache.get(sector)!, offset);
      offset += this.sectorSize;
    }
    return readDirectory(directory, this.header.getUint16(26, true));
  }

  async wordHeader(start: number, size: number, root: { start: number; size: number }) {
    if (size < 32 || size > this.blob.size) return undefined;
    const length = Math.min(size, WORD6_TEXT_HEADER_BYTES);
    if (size >= 4096) return (await this.sector(start)).subarray(0, length);

    const miniOffset = start * 64;
    if (miniOffset + 64 > root.size || root.size > this.blob.size) invalidCompoundFile();
    const steps = Math.floor(miniOffset / this.sectorSize);
    if (steps >= MAX_SECTOR_READS) invalidCompoundFile();
    const seen = new Set<number>();
    let id = root.start;
    for (let step = 0; step < steps; step++) {
      if (seen.has(id) || id >= this.sectorCapacity) invalidCompoundFile();
      seen.add(id);
      id = await this.next(id);
    }
    if (seen.has(id)) invalidCompoundFile();
    const offset = miniOffset % this.sectorSize;
    return (await this.sector(id)).subarray(offset, offset + length);
  }
}

const compoundFormats = new Map([
  ['workbook', 'Microsoft Excel (XLS)'],
  ['book', 'Microsoft Excel (XLS)'],
  ['powerpoint document', 'Microsoft PowerPoint (PPT)'],
  ['starwriterdocument', 'StarWriter (SDW)'],
  ['starcalcdocument', 'StarCalc (SDC)'],
  ['starimpressdocument', 'StarImpress (SDD)'],
]);

export async function detectCompound(blob: Blob, header: Uint8Array, allowWord6: boolean) {
  if (header.length < 512) return undefined;
  const probe = new CompoundProbe(blob, byteView(header));
  const { root, entries } = await probe.directory();
  const word = entries.get('worddocument');
  if (word) {
    const wordHeader = await probe.wordHeader(word.start, word.size, root);
    if (!wordHeader) return undefined;
    const word6 = allowWord6 ? probeWord6Fib(wordHeader, word.size) : undefined;
    return word6 && !('error' in word6) ? undefined : detectEarlyWord(wordHeader);
  }
  for (const [stream, format] of compoundFormats) {
    if (entries.has(stream)) return format;
  }
  if (entries.has('encryptioninfo') && entries.has('encryptedpackage'))
    return 'Encrypted Microsoft Office package';
  return undefined;
}
