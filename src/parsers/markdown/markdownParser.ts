import { Parser } from 'marked';
import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';
import { decodeEntities } from '../xml/entities';
import { planMarkdown } from './chapters';
import { MarkdownDiagrams } from './diagrams';
import { MarkdownRenderer } from './renderer';

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

export class MarkdownParser extends AbstractBookParser {
  readonly format = 'md' as const;

  protected async parseBook(job: ParseJob) {
    const { blob } = job.context;
    if (blob.size > MAX_SOURCE_BYTES) throw new Error('Markdown file exceeds 2 MiB');
    const source = (await blob.text()).replace(/\0/g, '\ufffd');
    job.report('parsing', 10);
    const { outline, chapters } = planMarkdown(source);
    const renderer = new MarkdownRenderer(outline);
    const parser = new Parser({ renderer });
    const diagrams = new MarkdownDiagrams();
    const chapterIds: string[] = [];
    const chapterWeights: number[] = [];
    let totalChars = 0;
    for (const [chapterIndex, tokens] of chapters.entries()) {
      job.report('parsing', 20 + (75 * chapterIndex) / chapters.length);
      await diagrams.attach(tokens, job, renderer);
      job.throwIfAborted();
      const blocks = tokens.map((token, index) => {
        const html = parser.parse([token]);
        return `<div data-block="${index}">${html}</div>`;
      });
      const html = blocks.join('');
      const charCount = decodeEntities(html.replace(/<[^>]*>/g, '')).length;
      const first = tokens[0];
      const title = (first?.type === 'heading' && outline.headings.get(first)?.title) || '';
      const chapterId = `md-${chapterIndex}`;
      const write = job.writer.chapter({
        chapterIndex,
        chapterId,
        title,
        html,
        charCount,
        cumulativeCharOffset: totalChars,
        blockCount: blocks.length,
      });
      if (write) await write;
      chapterIds.push(chapterId);
      chapterWeights.push(Math.max(1, charCount));
      totalChars += charCount;
    }
    return {
      chapterCount: chapters.length,
      totalChars,
      chapterIds,
      chapterWeights,
      toc: outline.toc,
    };
  }
}
