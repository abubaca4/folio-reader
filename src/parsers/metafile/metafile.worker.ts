/// <reference lib="webworker" />
import { renderMetafileSvg } from './metafileSvg';

self.onmessage = async ({ data }: MessageEvent<Blob>) => {
  self.postMessage(await renderMetafileSvg(data));
};
