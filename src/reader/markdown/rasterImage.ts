const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EDGE = 4096;
const MAX_PIXELS = 2_000_000;

interface Dimensions {
  width: number;
  height: number;
}

function pngDimensions(data: DataView): Dimensions | undefined {
  if (
    data.byteLength < 33 ||
    data.getUint32(0) !== 0x89504e47 ||
    data.getUint32(4) !== 0x0d0a1a0a ||
    data.getUint32(8) !== 13 ||
    data.getUint32(12) !== 0x49484452
  )
    return;

  for (let offset = 8; offset + 12 <= data.byteLength;) {
    const length = data.getUint32(offset);
    const type = data.getUint32(offset + 4);
    offset += length + 12;
    if (offset > data.byteLength || type === 0x6163544c) return; // acTL marks APNG.
    if (type === 0x49454e44 && length === 0 && offset === data.byteLength) {
      return { width: data.getUint32(16), height: data.getUint32(20) };
    }
  }
}

function jpegDimensions(data: DataView): Dimensions | undefined {
  if (data.byteLength < 4 || data.getUint16(0) !== 0xffd8) return;
  for (let offset = 2; offset + 4 <= data.byteLength;) {
    if (data.getUint8(offset++) !== 0xff) return;
    const marker = data.getUint8(offset);
    if (marker === 0xff) continue;
    if (marker === 0xda || marker === 0xd9) return;
    const length = data.getUint16(++offset);
    if (length < 2 || offset + length > data.byteLength) return;
    if ((marker === 0xc0 || marker === 0xc1 || marker === 0xc2) && length >= 8) {
      return { width: data.getUint16(offset + 5), height: data.getUint16(offset + 3) };
    }
    offset += length;
  }
}

async function readImageBody(
  body: ReadableStream<Uint8Array>
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const reader = body.getReader();
  const bytes = new Uint8Array(MAX_FILE_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (length + value.byteLength > MAX_FILE_BYTES) return;
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function rasterType(headers: Headers) {
  const type = headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (type === 'image/png' || type === 'image/jpeg') return type;
}

export async function fetchMarkdownRaster(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
    signal,
  });
  const type = rasterType(response.headers);
  if (
    !response.ok ||
    !response.body ||
    !type ||
    Number(response.headers.get('content-length')) > MAX_FILE_BYTES
  ) {
    void response.body?.cancel().catch(() => undefined);
    return;
  }

  const bytes = await readImageBody(response.body);
  if (!bytes) return;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dimensions = type === 'image/png' ? pngDimensions(data) : jpegDimensions(data);
  if (!dimensions) return;
  const { width, height } = dimensions;
  const pixels = width * height;
  if (!pixels || width > MAX_EDGE || height > MAX_EDGE || pixels > MAX_PIXELS) return;
  return { blob: new Blob([bytes], { type }), pixels };
}
