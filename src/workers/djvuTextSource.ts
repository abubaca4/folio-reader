const HEADER_BYTES = 12;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;

interface IffChunk {
  offset: number;
  type: string;
  end: number;
}

async function* children(blob: Blob, form: IffChunk) {
  for (let offset = form.offset + HEADER_BYTES; offset < form.end;) {
    const chunk = await readChunk(blob, offset, form.end);
    if (!chunk) return;
    yield chunk;
    offset = chunk.end + (chunk.end % 2);
  }
}

async function read(blob: Blob, offset: number, length: number) {
  return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
}

function tag(bytes: Uint8Array, offset = 0) {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

async function readChunk(blob: Blob, offset: number, limit: number): Promise<IffChunk | undefined> {
  if (offset + 8 > limit) return;
  const bytes = await read(blob, offset, 8);
  const end = offset + 8 + new DataView(bytes.buffer).getUint32(4);
  if (end <= limit) return { offset, type: tag(bytes), end };
}

// The decoder's lazy API exposes renders but no text. The bundled DIRM has a
// plain offset table before its compressed names. Match page FORM headers in
// directory order, skipping shared dictionaries and thumbnails.
export class DjvuTextSource {
  private components?: Promise<Uint32Array>;
  private pages: IffChunk[] = [];
  private cursor = 0;

  constructor(private readonly blob: Blob) {}

  private async readComponents() {
    const head = await read(this.blob, 0, 16);
    if (tag(head) !== 'AT&T' || tag(head, 4) !== 'FORM') return new Uint32Array();
    if (tag(head, 12) === 'DJVU') return Uint32Array.of(4);
    if (tag(head, 12) !== 'DJVM') return new Uint32Array();

    const directory = await readChunk(this.blob, 16, this.blob.size);
    if (directory?.type !== 'DIRM' || directory.end < 27) return new Uint32Array();
    const header = await read(this.blob, 24, 3);
    if ((header[0]! & 0x80) === 0) return new Uint32Array();
    const count = new DataView(header.buffer).getUint16(1);
    if (27 + count * 4 > directory.end) return new Uint32Array();
    const offsets = new DataView((await read(this.blob, 27, count * 4)).buffer);
    return Uint32Array.from({ length: count }, (_, i) => offsets.getUint32(i * 4));
  }

  private async findPage(index: number) {
    const components = await (this.components ??= this.readComponents());
    while (this.pages.length <= index && this.cursor < components.length) {
      const batch = components.subarray(this.cursor, this.cursor + 16);
      const pages = await Promise.all(
        Array.from(batch, async (offset) => {
          if (offset < 4 || offset + HEADER_BYTES > this.blob.size) return;
          const header = await read(this.blob, offset, HEADER_BYTES);
          if (tag(header) !== 'FORM' || tag(header, 8) !== 'DJVU') return;
          const end = offset + 8 + new DataView(header.buffer).getUint32(4);
          if (end >= offset + HEADER_BYTES && end <= this.blob.size)
            return { offset, type: 'FORM', end };
        })
      );
      this.cursor += batch.length;
      for (const page of pages) if (page) this.pages.push(page);
    }
    return this.pages[index];
  }

  async readPage(index: number): Promise<Uint8Array | undefined> {
    const form = await this.findPage(index);
    if (!form) return;
    let info: IffChunk | undefined;
    let text: IffChunk | undefined;
    for await (const chunk of children(this.blob, form)) {
      if (chunk.type === 'INFO' && chunk.end - chunk.offset <= 32) info = chunk;
      if (chunk.type === 'TXTa' || chunk.type === 'TXTz') text = chunk;
      if (info && text) break;
    }
    if (!info || !text || text.end - text.offset > MAX_TEXT_BYTES) return;

    // Rebuild a standalone DjVu page with only INFO and the text chunk. The
    // image data and shared dictionary are unnecessary for decoding OCR zones.
    const infoLength = info.end - info.offset;
    const textLength = text.end - text.offset;
    const textOffset = 16 + infoLength + (infoLength % 2);
    const bytes = new Uint8Array(textOffset + textLength + (textLength % 2));
    bytes.set([65, 84, 38, 84, 70, 79, 82, 77]); // AT&T FORM
    new DataView(bytes.buffer).setUint32(8, bytes.length - 12);
    bytes.set([68, 74, 86, 85], 12); // DJVU
    bytes.set(await read(this.blob, info.offset, infoLength), 16);
    bytes.set(await read(this.blob, text.offset, textLength), textOffset);
    return bytes;
  }

  async swapsDimensions(index: number) {
    const form = await this.findPage(index);
    if (!form) return false;
    for await (const chunk of children(this.blob, form)) {
      if (chunk.type !== 'INFO') continue;
      if (chunk.end - chunk.offset < 18) return false;
      const [flags] = await read(this.blob, chunk.offset + 17, 1);
      const orientation = (flags ?? 0) & 7;
      return orientation === 5 || orientation === 6;
    }
    return false;
  }
}
