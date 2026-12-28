import { walkTokens, type Token, type Tokens } from 'marked';
import type { ParseJob } from '../core/abstractBookParser';
import { DiagramWorkerClient } from './diagramWorkerClient';
import type { MarkdownRenderer } from './renderer';

const MAX_DIAGRAMS = 32;
const MAX_DIAGRAM_CHARS = 4096;
const MAX_DIAGRAM_LINES = 64;
const DIAGRAM_TYPE =
  /^(?:graph|flowchart|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|xychart(?:-beta)?)\b/m;

export class MarkdownDiagrams {
  private attempted = 0;
  private worker?: DiagramWorkerClient | null;

  async attach(tokens: Token[], job: ParseJob, renderer: MarkdownRenderer) {
    const diagrams: Tokens.Code[] = [];
    walkTokens(tokens, (token) => {
      if (token.type === 'code' && /^mermaid(?:\s|$)/i.test(token.lang ?? '')) {
        diagrams.push(token as Tokens.Code);
      }
    });
    for (const diagram of diagrams) {
      if (this.attempted >= MAX_DIAGRAMS) return;
      await this.attachDiagram(diagram, job, renderer);
    }
  }

  private async attachDiagram(token: Tokens.Code, job: ParseJob, renderer: MarkdownRenderer) {
    const source = token.text;
    if (
      source.length > MAX_DIAGRAM_CHARS ||
      source.split(/[\n;]/).length > MAX_DIAGRAM_LINES ||
      !DIAGRAM_TYPE.test(source)
    )
      return;
    const assetId = `md-diagram-${this.attempted++}`;
    job.throwIfAborted();
    const svg = await this.workerFor(job)?.render(source, job.signal);
    job.throwIfAborted();
    if (!svg) return;
    const mimeType = 'image/svg+xml';
    await job.writer.asset({ assetId, mimeType, blob: new Blob([svg], { type: mimeType }) });
    renderer.diagrams.set(token, assetId);
  }

  private workerFor(job: ParseJob) {
    if (this.worker === undefined) {
      const worker = DiagramWorkerClient.open();
      this.worker = worker ?? null;
      if (worker) job.defer(() => worker.close());
    }
    return this.worker;
  }
}
