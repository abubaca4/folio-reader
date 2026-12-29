import init, { metafileToSvg } from '../../../vendor/metafile-rs/metafile_wasm.js';
import { alignPlaceableViewBox, normalizeEmfTextExtents } from './metafileCoordinates';
import {
  MAX_DIMENSION,
  MAX_METAFILE_BYTES,
  MAX_METAFILE_RECORDS,
  MAX_PIXELS,
  MAX_SVG_BYTES,
} from './metafileLimits';
import { validatedSvg } from './validateSvg';

const options = {
  limits: {
    maxInputBytes: MAX_METAFILE_BYTES,
    maxSvgBytes: MAX_SVG_BYTES,
    maxDimension: MAX_DIMENSION,
    maxPixels: MAX_PIXELS,
    maxRecords: MAX_METAFILE_RECORDS,
    maxObjects: 2048,
    maxPointsPerRecord: 32_768,
    maxObjectBytes: MAX_METAFILE_BYTES,
    maxCommentBytes: MAX_METAFILE_BYTES,
    maxStringChars: 65_536,
    maxRegionNodes: 2048,
    maxContainerDepth: 32,
    maxDcDepth: 32,
  },
};

let ready: ReturnType<typeof init> | undefined;

export async function renderMetafileSvg(blob: Blob): Promise<Blob | undefined> {
  if (blob.size > MAX_METAFILE_BYTES) return;
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    if (blob.type === 'image/emf') normalizeEmfTextExtents(view);
    await (ready ??= init());
    const result = metafileToSvg(bytes, options) as {
      svg: string;
      metadata: { format: string };
    };
    const format = result.metadata.format === 'emfplus' ? 'emf' : result.metadata.format;
    if (blob.type !== `image/${format}`) return;
    return validatedSvg(format === 'wmf' ? alignPlaceableViewBox(view, result.svg) : result.svg);
  } catch {
    return undefined;
  }
}
