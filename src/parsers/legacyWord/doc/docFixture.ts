import iconv from 'iconv-lite';

export function syntheticDoc({
  formatted = false,
  formattedHeading = '\x13outer\x13inner\x14hidden result\x15\x14Title\x15',
  truncatedTable = false,
  pictureMarker = '\x01',
  picture = defaultPicture(),
} = {}): Blob {
  const sectorSize = 512;
  const file = new ArrayBuffer(13 * sectorSize);
  const binary = new Uint8Array(file);
  const view = new DataView(file);
  const u16 = (index: number, value: number) => view.setUint16(index, value, true);
  const u32 = (index: number, value: number) => view.setUint32(index, value, true);
  const sector = (id: number) => (id + 1) * sectorSize;
  const end = 0xfffffffe;
  const free = 0xffffffff;

  binary.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  u16(26, 3);
  u16(28, 0xfffe);
  u16(30, 9);
  u16(32, 6);
  u32(44, 1);
  u32(56, 4096);
  u32(60, 2);
  u32(64, 1);
  u32(68, end);
  binary.fill(255, 76, 512);
  u32(76, 1);

  const directory = (
    index: number,
    name: string,
    type: number,
    start: number,
    size: number,
    { right = free, child = free } = {}
  ) => {
    const offset = sector(0) + index * 128;
    for (let unit = 0; unit < name.length; unit++) u16(offset + unit * 2, name.charCodeAt(unit));
    u16(offset + 64, (name.length + 1) * 2);
    binary[offset + 66] = type;
    u32(offset + 68, free);
    u32(offset + 72, right);
    u32(offset + 76, child);
    u32(offset + 116, start);
    u32(offset + 120, size);
  };
  const pictureSectors = formatted ? Math.ceil(picture.length / 64) : 0;
  directory(0, 'Root Entry', 5, 3, (pictureSectors + 1) * 64, { child: 1 });
  directory(1, 'WordDocument', 2, 4, 4096, { right: 2 });
  directory(2, '0Table', 2, 0, formatted ? 57 : 33, { right: formatted ? 3 : free });
  binary.fill(255, sector(1), sector(3));
  const chains = [end, 0xfffffffd, end, end, 5, 6, 7, 8, 9, 10, 11, end];
  for (const [index, next] of chains.entries()) u32(sector(1) + index * 4, next);
  u32(sector(2), end);

  const doc = sector(4);
  const table = sector(3);
  const { compressed, body } = wordStories(formatted, formattedHeading, pictureMarker);
  const unicode = body + 'Excluded header\r';
  binary[table] = 2;
  u32(table + 1, 28);
  u32(table + 9, compressed.length);
  u32(table + 13, compressed.length + unicode.length);
  u32(table + 19, 0x40000000 | (512 * 2));
  u32(table + 27, 640);
  u16(doc, 0xa5ec);
  u16(doc + 2, 0xc1);
  u16(doc + 34, 4);
  u32(doc + 48, compressed.length + body.length);
  u16(doc + 52, 34);
  u32(doc + 54 + 33 * 8 + 4, 33);
  binary.set(new TextEncoder().encode(compressed), doc + 512);
  for (let unit = 0; unit < unicode.length; unit++)
    u16(doc + 640 + unit * 2, unicode.charCodeAt(unit));
  if (truncatedTable) u32(sector(0) + 2 * 128 + 120, 65);
  if (formatted) {
    directory(3, 'Data', 2, 1, picture.length);
    writePictureChain(view, sector(2), pictureSectors);
    writeFormatting(view, doc, table, compressed.length, body.length);
    binary.set(picture, table + 64);
  }
  return new Blob([file]);
}

function wordStories(formatted: boolean, heading: string, marker: string) {
  const main = 'Кириллица <&>\r';
  return formatted
    ? { compressed: heading + '\r\x13continued', body: 'hidden\x14\x15' + marker + main }
    : { compressed: 'Title\r', body: main };
}

function writePictureChain(view: DataView, table: number, sectors: number) {
  for (let index = 1; index < sectors; index++) view.setUint32(table + index * 4, index + 1, true);
  view.setUint32(table + sectors * 4, 0xfffffffe, true);
}

function writeFormatting(
  view: DataView,
  doc: number,
  table: number,
  compressedLength: number,
  bodyLength: number
): void {
  const bytes = new Uint8Array(view.buffer);
  const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
  for (const [record, tableOffset, page] of [
    [12, 33, 2],
    [13, 45, 3],
  ] as const) {
    u32(doc + 54 + record * 8, tableOffset);
    u32(doc + 58 + record * 8, 12);
    u32(table + tableOffset + 8, page);
  }
  const character = doc + 2 * 512;
  u32(character, 512);
  u32(character + 4, 640);
  u32(character + 8, 640 + bodyLength * 2);
  bytes[character + 12] = 16;
  bytes[character + 13] = 24;
  bytes.set([3, 0x35, 0x08, 1], character + 32); // sprmCFBold
  bytes.set([6, 0x03, 0x6a, 0, 0, 0, 0], character + 48); // sprmCPicLocation
  bytes[character + 511] = 2;

  const paragraph = doc + 3 * 512;
  u32(paragraph, 512);
  u32(paragraph + 4, 512 + compressedLength);
  bytes[paragraph + 8] = 16;
  bytes.set([2, 1, 0, 0], paragraph + 32); // Paragraph style 1 (Heading 1).
  bytes[paragraph + 511] = 1;
}

function defaultPicture(): Uint8Array<ArrayBuffer> {
  const picture = new Uint8Array(101);
  const view = new DataView(picture.buffer);
  view.setUint32(0, picture.length, true);
  view.setUint16(4, 68, true);
  view.setUint16(70, 0xf01e, true);
  view.setUint32(72, 25, true);
  picture.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 93);
  return picture;
}

export function syntheticFlatWord({
  version = 2,
  main = 'Café\r\n',
  footnotes = '',
  changeHeader = (_fib: DataView) => {},
} = {}): Blob {
  const textStart = 384;
  const story = iconv.encode(main + footnotes, 'windows-1252');
  const bytes = new Uint8Array(textStart + story.length);
  const fib = new DataView(bytes.buffer);
  fib.setUint16(0, version === 1 ? 0xa59b : 0xa5db, true);
  fib.setUint16(2, version === 1 ? 0x21 : 0x2d, true);
  fib.setUint16(6, 0x0409, true);
  fib.setUint32(24, textStart, true);
  fib.setUint32(28, bytes.length, true);
  fib.setUint32(52, main.length, true);
  fib.setUint32(56, footnotes.length, true);
  changeHeader(fib);
  bytes.set(story, textStart);
  return new Blob([bytes]);
}

export async function syntheticWord6({
  main = 'Книга\r',
  footnotes = '',
  version = 0x65,
  lid = 0x0419,
  flags = 0,
  changeHeader = (_fib: DataView) => {},
} = {}): Promise<Blob> {
  const sectorSize = 512;
  const firstWordSector = 4;
  const wordStream = (firstWordSector + 1) * sectorSize;
  const textStart = 768;
  const story = iconv.encode(main + footnotes, lid === 0x0419 ? 'windows-1251' : 'windows-1252');
  const wordSectors = Math.max(8, Math.ceil((textStart + story.length) / sectorSize));
  const bytes = new Uint8Array(wordStream + wordSectors * sectorSize);
  const template = new Uint8Array(await syntheticDoc().arrayBuffer());
  bytes.set(template.subarray(0, wordStream));

  const view = new DataView(bytes.buffer);
  const entry = sectorSize + 128;
  view.setUint32(entry + 72, 0xffffffff, true); // WordDocument is the only reachable stream.
  view.setUint32(entry + 120, wordSectors * sectorSize, true);
  const lastSector = firstWordSector + wordSectors - 1;
  for (let sector = firstWordSector; sector <= lastSector; sector++) {
    view.setUint32(
      2 * sectorSize + sector * 4,
      sector === lastSector ? 0xfffffffe : sector + 1,
      true
    );
  }

  const fib = new DataView(bytes.buffer, wordStream, textStart);
  fib.setUint16(0, 0xa5dc, true);
  fib.setUint16(2, version, true);
  fib.setUint16(6, lid, true);
  fib.setUint16(10, flags, true);
  fib.setUint32(24, textStart, true);
  fib.setUint32(28, textStart + story.length, true);
  fib.setUint32(32, wordSectors * sectorSize, true);
  fib.setUint32(52, main.length, true);
  fib.setUint32(56, footnotes.length, true);
  changeHeader(fib);
  bytes.set(story, wordStream + textStart);
  return new Blob([bytes]);
}

export async function syntheticFastSavedWord6({
  first = 'Start\r\x13hidden',
  second = ' instruction\x14Café\x15\rEnd',
  changeHeader = (_fib: DataView) => {},
  changeClx = (_clx: DataView) => {},
} = {}): Promise<Blob> {
  const blob = await syntheticWord6({ main: 'Stale content', flags: 0x0074, lid: 0x0409 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const doc = bytes.subarray(5 * 512);
  const fib = new DataView(doc.buffer, doc.byteOffset, doc.length);
  const footnote = '\rExcluded footnote';
  doc.set(iconv.encode(first, 'windows-1252'), 1100);
  doc.set(iconv.encode(second + footnote, 'windows-1252'), 800);
  fib.setUint32(28, 790, true); // fcMac predates both saved pieces.
  fib.setUint32(52, first.length + second.length, true);
  fib.setUint32(56, footnote.length, true);
  fib.setUint32(352, 2048, true);
  fib.setUint32(356, 38, true);
  const clx = new DataView(doc.buffer, doc.byteOffset + 2048, 38);
  doc.set([1, 2, 0, 0, 0, 2], 2048); // Skip one two-byte Prc before the Pcdt.
  clx.setUint32(6, 28, true);
  clx.setUint32(14, first.length, true);
  clx.setUint32(18, first.length + second.length + footnote.length, true);
  clx.setUint32(24, 1100, true);
  clx.setUint32(32, 800, true);
  changeHeader(fib);
  changeClx(clx);
  return new Blob([bytes]);
}
