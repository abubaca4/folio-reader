/// <reference lib="webworker" />
import { renderMermaidSvg } from './mermaidSvg';

self.onmessage = async ({ data }: MessageEvent<string>) => {
  self.postMessage(await renderMermaidSvg(data));
};
