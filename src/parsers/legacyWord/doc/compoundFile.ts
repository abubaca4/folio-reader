import { wordView } from './binary';

export const END_OF_CHAIN = 0xfffffffe;
const FREE_SECTOR = 0xffffffff;
const DIRECTORY_ENTRY_BYTES = 128;
export const CFB_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export function invalidCompoundFile(): never {
  throw new Error('Invalid Word compound file');
}

function chainSectors(
  start: number,
  fat: Uint32Array,
  capacity: number,
  expectedLength?: number
): number[] {
  const sectors: number[] = [];
  const seen = new Set<number>();
  let sector = start;
  while (sector !== END_OF_CHAIN) {
    if (
      sector >= capacity ||
      sector >= fat.length ||
      seen.has(sector) ||
      sectors.length === expectedLength
    ) {
      invalidCompoundFile();
    }
    seen.add(sector);
    sectors.push(sector);
    sector = fat[sector]!;
  }
  if (expectedLength !== undefined && sectors.length !== expectedLength) invalidCompoundFile();
  return sectors;
}

interface DirectoryEntry {
  start: number;
  size: number;
}

export function readDirectory(directory: Uint8Array, version: number) {
  if (directory.length < DIRECTORY_ENTRY_BYTES || directory[66] !== 5) invalidCompoundFile();

  const directoryView = wordView(directory);
  const entryAt = (offset: number): DirectoryEntry => {
    const size =
      version === 3
        ? directoryView.getUint32(offset + 120, true)
        : Number(directoryView.getBigUint64(offset + 120, true));
    return { start: directoryView.getUint32(offset + 116, true), size };
  };
  const root = entryAt(0);
  const entries = new Map<string, DirectoryEntry>();
  const seen = new Set<number>();
  const pending = [directoryView.getUint32(76, true)];
  const utf16 = new TextDecoder('utf-16le', { ignoreBOM: true });
  while (pending.length) {
    const index = pending.pop()!;
    if (index === FREE_SECTOR) continue;
    const offset = index * DIRECTORY_ENTRY_BYTES;
    if (index === 0 || offset >= directory.length || seen.has(index)) invalidCompoundFile();
    seen.add(index);
    pending.push(
      directoryView.getUint32(offset + 68, true),
      directoryView.getUint32(offset + 72, true)
    );
    if (directory[offset + 66] !== 2) continue;
    const nameLength = directoryView.getUint16(offset + 64, true);
    if (nameLength < 2 || nameLength > 64 || nameLength % 2) invalidCompoundFile();
    const name = utf16.decode(directory.subarray(offset, offset + nameLength - 2)).toLowerCase();
    entries.set(name, entryAt(offset));
  }
  return { root, entries };
}

export function readCompoundSectorSize(header: DataView) {
  const version = header.getUint16(26, true);
  const sectorShift = header.getUint16(30, true);
  if (
    !((version === 3 && sectorShift === 9) || (version === 4 && sectorShift === 12)) ||
    header.getUint16(28, true) !== 0xfffe ||
    header.getUint16(32, true) !== 6
  )
    invalidCompoundFile();
  return 2 ** sectorShift;
}

/** Read the root streams of a Compound File Binary container (MS-CFB). */
export class WordCompoundFile {
  private readonly sectorSize: number;
  private readonly miniSectorSize: number;
  private readonly miniCutoff: number;
  private readonly sectorCount: number;
  private readonly fat: Uint32Array;
  private readonly miniFatStart: number;
  private readonly miniFatLength: number;
  private readonly miniStreamEntry: DirectoryEntry;
  private miniFat?: Uint32Array;
  private miniStream?: Uint8Array;
  private readonly entries: Map<string, DirectoryEntry>;

  constructor(private readonly file: Uint8Array) {
    if (file.length < 512 || !CFB_SIGNATURE.every((byte, index) => file[index] === byte)) {
      throw new Error('Expected a Word 97–2003 binary DOC file');
    }
    const header = wordView(file);
    const version = header.getUint16(26, true);
    this.sectorSize = readCompoundSectorSize(header);
    this.miniSectorSize = 64;
    this.miniCutoff = header.getUint32(56, true);
    this.sectorCount = Math.floor(file.length / this.sectorSize) - 1;
    this.fat = this.readFat(header);
    this.miniFatStart = header.getUint32(60, true);
    this.miniFatLength = header.getUint32(64, true) * this.sectorSize;
    const directorySize = version === 4 ? header.getUint32(40, true) * this.sectorSize : undefined;
    const directory = this.regularStream(header.getUint32(48, true), directorySize);
    const { root, entries } = readDirectory(directory, version);
    this.miniStreamEntry = root;
    this.entries = entries;
  }

  private readFat(header: DataView): Uint32Array {
    const fatCount = header.getUint32(44, true);
    const difatCount = header.getUint32(72, true);
    if (this.miniCutoff !== 4096 || !fatCount || fatCount + difatCount > this.sectorCount)
      invalidCompoundFile();
    const fatSectors = new Set<number>();
    const addFat = (sector: number) => {
      if (sector === FREE_SECTOR) return;
      if (sector >= this.sectorCount || fatSectors.has(sector) || fatSectors.size >= fatCount)
        invalidCompoundFile();
      fatSectors.add(sector);
    };
    for (let offset = 76; offset < 512; offset += 4) addFat(header.getUint32(offset, true));

    const difatSectors = new Set<number>();
    let difat = header.getUint32(68, true);
    for (let index = 0; index < difatCount; index++) {
      if (difatSectors.has(difat)) invalidCompoundFile();
      difatSectors.add(difat);
      const sector = wordView(this.sector(difat));
      for (let offset = 0; offset < this.sectorSize - 4; offset += 4)
        addFat(sector.getUint32(offset, true));
      difat = sector.getUint32(this.sectorSize - 4, true);
    }
    if (fatSectors.size !== fatCount || (difatCount && difat !== END_OF_CHAIN))
      invalidCompoundFile();

    const fat = new Uint32Array((fatCount * this.sectorSize) / 4);
    let fatIndex = 0;
    for (const sector of fatSectors) {
      const bytes = wordView(this.sector(sector));
      for (let offset = 0; offset < this.sectorSize; offset += 4)
        fat[fatIndex++] = bytes.getUint32(offset, true);
    }
    return fat;
  }

  getStream(name: string): Uint8Array | undefined {
    const entry = this.entries.get(name.toLowerCase());
    if (!entry) return undefined;
    if (!entry.size) return new Uint8Array();
    if (entry.size >= this.miniCutoff) return this.regularStream(entry.start, entry.size);
    if (!this.miniFat || !this.miniStream) {
      const rawFat = wordView(this.regularStream(this.miniFatStart, this.miniFatLength));
      this.miniFat = Uint32Array.from({ length: rawFat.byteLength / 4 }, (_, index) =>
        rawFat.getUint32(index * 4, true)
      );
      this.miniStream = this.regularStream(this.miniStreamEntry.start, this.miniStreamEntry.size);
    }
    const sectors = chainSectors(
      entry.start,
      this.miniFat,
      Math.floor(this.miniStream.length / this.miniSectorSize),
      Math.ceil(entry.size / this.miniSectorSize)
    );
    return this.readSectors(sectors, this.miniSectorSize, entry.size, (sector) => {
      const start = sector * this.miniSectorSize;
      return this.miniStream!.subarray(start, start + this.miniSectorSize);
    });
  }

  private sector(id: number): Uint8Array {
    if (id >= this.sectorCount) invalidCompoundFile();
    const start = (id + 1) * this.sectorSize;
    return this.file.subarray(start, start + this.sectorSize);
  }

  private regularStream(start: number, size?: number): Uint8Array {
    if (size !== undefined && size > this.file.length) invalidCompoundFile();
    const expected = size === undefined ? undefined : Math.ceil(size / this.sectorSize);
    const sectors = chainSectors(start, this.fat, this.sectorCount, expected);
    return this.readSectors(
      sectors,
      this.sectorSize,
      size ?? sectors.length * this.sectorSize,
      (id) => this.sector(id)
    );
  }

  private readSectors(
    sectors: number[],
    sectorSize: number,
    size: number,
    read: (sector: number) => Uint8Array
  ): Uint8Array {
    const bytes = new Uint8Array(size);
    for (const [index, sector] of sectors.entries()) {
      const offset = index * sectorSize;
      bytes.set(read(sector).subarray(0, size - offset), offset);
    }
    return bytes;
  }
}
