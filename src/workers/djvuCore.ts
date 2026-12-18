import init, { WasmDocument, WasmLazyDocument } from 'djvu-rs';
import wasmUrl from '../../node_modules/djvu-rs/scalar/djvu_rs_bg.wasm?url';
import type { DjvuBitmap, DjvuPageInfo, DjvuText } from './djvuProtocol';
import { DjvuTextSource } from './djvuTextSource';

const MAX_PIXELS = 6_000_000;
const MAX_SIDE = 8192;
let decoder: ReturnType<typeof init> | undefined;

export function djvuRenderDpi(info: DjvuPageInfo, width: number, height: number) {
  const scale = Math.min(
    1,
    width / info.width,
    height / info.height,
    Math.sqrt(MAX_PIXELS / (info.width * info.height)),
    MAX_SIDE / Math.max(info.width, info.height)
  );
  let dpi = Math.max(1, Math.floor(info.dpi * scale));
  // The decoder rounds each output side independently.
  const side = (length: number) => Math.max(1, Math.round((length * dpi) / info.dpi));
  while (dpi > 1 && side(info.width) * side(info.height) > MAX_PIXELS) dpi--;
  if (
    side(info.width) * side(info.height) > MAX_PIXELS ||
    Math.max(side(info.width), side(info.height)) > MAX_SIDE
  ) {
    throw new Error('DjVu page exceeds the render limit');
  }
  return dpi;
}

export class DjvuSource {
  private readonly textSource: DjvuTextSource;

  private constructor(
    private readonly document: WasmLazyDocument,
    blob: Blob
  ) {
    this.textSource = new DjvuTextSource(blob);
  }

  static async open(blob: Blob) {
    await (decoder ??= init({ module_or_path: wasmUrl }));
    const document = await WasmLazyDocument.open(
      blob.size,
      async (offset: number, length: number) =>
        new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer())
    );
    if (!document.page_count()) {
      document.free();
      throw new Error('DjVu document has no pages');
    }
    return new DjvuSource(document, blob);
  }

  get numPages() {
    return this.document.page_count();
  }

  async getPage(index: number): Promise<DjvuPageInfo> {
    const [[width, height, dpi], rotated] = await Promise.all([
      this.document.page_info(index),
      this.textSource.swapsDimensions(index).catch(() => false),
    ]);
    if (!width || !height || !dpi) throw new Error('Invalid DjVu page dimensions');
    // page_info reports the raw scan dimensions. Rendering and OCR use
    // display coordinates after INFO's orientation is applied.
    return rotated ? { width: height, height: width, dpi } : { width, height, dpi };
  }

  async render(
    index: number,
    info: DjvuPageInfo,
    width: number,
    height: number
  ): Promise<DjvuBitmap> {
    const bitmap = await this.document.render_page(index, djvuRenderDpi(info, width, height));
    try {
      const width = bitmap.width();
      const height = bitmap.height();
      if (width * height > MAX_PIXELS || Math.max(width, height) > MAX_SIDE) {
        throw new Error('DjVu page exceeds the render limit');
      }
      return { width, height, pixels: bitmap.view().slice().buffer };
    } finally {
      bitmap.free();
    }
  }

  async getText(index: number): Promise<DjvuText | undefined> {
    const bytes = await this.textSource.readPage(index);
    if (!bytes) return;
    const document = WasmDocument.from_bytes(bytes);
    try {
      const page = document.page(0);
      try {
        const plain = page.text();
        const json = page.text_zones_json(page.dpi());
        if (plain && json) return { plain, zones: JSON.parse(json) };
      } finally {
        page.free();
      }
    } finally {
      document.free();
    }
  }
}
