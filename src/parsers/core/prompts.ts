export interface EncodingSample {
  fileName: string;
  sample: Uint8Array;
  detected: string;
  editing?: boolean;
}

export interface PdfPasswordRequest {
  fileName: string;
  incorrect?: boolean;
}

interface Prompts {
  text(sample: EncodingSample, signal?: AbortSignal): Promise<string>;
  pdf(request: PdfPasswordRequest, signal?: AbortSignal): Promise<string>;
}

let installed: Prompts | undefined;

export function installParserPrompts(prompts: Prompts) {
  installed = prompts;
}

export function parserPrompts(): Prompts {
  if (!installed) throw new DOMException('Interactive prompts unavailable', 'AbortError');
  return installed;
}
