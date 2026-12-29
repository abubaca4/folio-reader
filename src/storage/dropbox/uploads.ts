import type { DropboxApi } from './api';
import { buildApiError, DropboxApiError, throwLoggedError } from './apiErrors';
import type { DropboxProviderOptions } from './auth';

const DEFAULT_SIMPLE_UPLOAD_LIMIT_BYTES = 140 * 1024 * 1024;
const DEFAULT_SESSION_CHUNK_BYTES = 8 * 1024 * 1024;

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

function uploadCommit(path: string) {
  return { path, mode: 'overwrite', autorename: false, mute: false };
}

export class DropboxUploads {
  private readonly threshold: number;
  private readonly chunkSize: number;

  constructor(
    private readonly api: DropboxApi,
    options: DropboxProviderOptions
  ) {
    this.threshold = options.uploadSessionThresholdBytes ?? DEFAULT_SIMPLE_UPLOAD_LIMIT_BYTES;
    this.chunkSize = Math.max(1, options.uploadChunkSizeBytes ?? DEFAULT_SESSION_CHUNK_BYTES);
  }

  async upload(
    path: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const total = file.size;
    onProgress?.(0, total);

    if (total <= this.threshold) {
      const body = new Uint8Array(await file.arrayBuffer());
      checkAbort(signal);
      const response = await this.api.postContent('/files/upload', uploadCommit(path), {
        body,
        signal,
      });
      if (!response.ok) {
        const err = await buildApiError(response, `Dropbox uploadFile failed for ${path}`);
        throwLoggedError(err, 'uploadFile');
      }
      onProgress?.(total, total);
      return;
    }

    let offset = 0;
    let sessionId = '';
    while (offset < total) {
      checkAbort(signal);
      const end = Math.min(total, offset + this.chunkSize);
      const body = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      checkAbort(signal);

      if (offset === 0) {
        sessionId = await this.startSession(body, signal);
        offset = end;
        onProgress?.(offset, total);
        if (offset === total) {
          await this.finishSession(path, sessionId, offset, new Uint8Array(0), signal);
        }
        continue;
      }

      if (end < total) {
        await this.sendSessionChunk(
          'append_v2',
          { cursor: { session_id: sessionId, offset }, close: false },
          body,
          signal
        );
      } else {
        await this.finishSession(path, sessionId, offset, body, signal);
      }
      offset = end;
      onProgress?.(offset, total);
    }
  }

  private async sendSessionChunk(
    action: 'start' | 'append_v2' | 'finish',
    arg: Record<string, unknown>,
    body: Uint8Array<ArrayBuffer>,
    signal?: AbortSignal
  ): Promise<Response> {
    const response = await this.api.postContent(`/files/upload_session/${action}`, arg, {
      body,
      signal,
    });
    if (!response.ok) {
      const err = await buildApiError(response, `Dropbox upload_session/${action} failed`);
      throwLoggedError(err, `upload_session/${action}`);
    }
    return response;
  }

  private async startSession(body: Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<string> {
    const response = await this.sendSessionChunk('start', { close: false }, body, signal);
    const json = (await response.json()) as { session_id?: string };
    if (!json.session_id) {
      throw new DropboxApiError(
        'Missing Dropbox upload session_id',
        500,
        undefined,
        'SERVER_ERROR'
      );
    }
    return json.session_id;
  }

  private async finishSession(
    path: string,
    sessionId: string,
    offset: number,
    body: Uint8Array<ArrayBuffer>,
    signal?: AbortSignal
  ): Promise<void> {
    await this.sendSessionChunk(
      'finish',
      { cursor: { session_id: sessionId, offset }, commit: uploadCommit(path) },
      body,
      signal
    );
  }
}
