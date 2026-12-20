import { getCloudSyncEngine } from '@/sync/currentEngine';
import { parserPrompts, type EncodingSample, type PdfPasswordRequest } from '../core/prompts';
import type { IngestRequest } from './ingestRequest';

export async function openIngestPrompts(
  request: Pick<IngestRequest, 'fileName' | 'encodingAction' | 'encodingPort' | 'pdfPasswordPort'>,
  interactive: boolean,
  signal?: AbortSignal
) {
  let promptError: unknown;
  const channels: MessageChannel[] = [];
  function connect<T>(prompt: (data: T) => Promise<string>) {
    const channel = new MessageChannel();
    channels.push(channel);
    channel.port1.onmessage = async ({ data }: MessageEvent<T>) => {
      try {
        channel.port1.postMessage(await prompt(data));
      } catch (error) {
        promptError = error;
        channel.port1.postMessage(null);
      }
    };
    return channel.port2;
  }

  if (interactive && /\.(txt|zip)$/i.test(request.fileName)) {
    // Bootstrap an empty device's index before the parser looks for a choice.
    if (!request.encodingAction) {
      await getCloudSyncEngine()
        ?.getCachedOrLoadProgressIndex()
        .catch(() => {});
    }
    request.encodingPort = connect((data: EncodingSample) => parserPrompts().text(data, signal));
  }

  if (interactive && /\.pdf$/i.test(request.fileName)) {
    request.pdfPasswordPort = connect((data: PdfPasswordRequest) =>
      parserPrompts().pdf(data, signal)
    );
  }

  return {
    // PDF parsing runs in the main thread and uses its own decoder worker.
    transfer: request.encodingPort ? [request.encodingPort] : [],
    error: () => promptError,
    close() {
      for (const { port1, port2 } of channels) {
        port1.close();
        port2.close();
      }
    },
  };
}
