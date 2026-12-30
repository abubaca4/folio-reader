import { AbstractBookParser, type ParseJob } from '../core/abstractBookParser';
import { Fb3Body } from './body';
import { Fb3Output } from './output';
import { readFb3Image, readFb3Package, withFb3Entries } from './package';
import { readFb3Xml } from './xml';

const MAX_BODY_BYTES = 256 * 1024 * 1024;

export class Fb3Parser extends AbstractBookParser {
  readonly format = 'fb3' as const;

  protected async parseBook(job: ParseJob) {
    const { blob, fileName } = job.context;
    job.report('reading', 0);
    return withFb3Entries(
      blob,
      async (entries) => {
        const { body, metadata, cover, image } = await readFb3Package(
          entries,
          fileName,
          job.signal
        );
        const output = new Fb3Output(job, image);
        const document = new Fb3Body(output, metadata.title);
        let lastPercent = -1;
        await readFb3Xml(body, document.parser, {
          maxBytes: MAX_BODY_BYTES,
          signal: job.signal,
          async onChunk(bytesRead) {
            // Saxes emits synchronously. Drain completed records before feeding another chunk.
            document.checkChunk(bytesRead);
            await output.drain();
            const percent = Math.floor((bytesRead * 90) / Math.max(body.uncompressedSize, 1));
            if (percent !== lastPercent) {
              lastPercent = percent;
              job.report('parsing', percent);
            }
          },
        });
        document.finish();
        await output.drain();
        await output.resolveLinks();
        job.report('saving', 95);
        const coverBlob = cover && (await readFb3Image(cover, job.signal));
        const coverAssetId = coverBlob ? 'fb3-cover' : undefined;
        if (coverBlob && coverAssetId) {
          await job.writer.asset({
            assetId: coverAssetId,
            mimeType: coverBlob.type,
            blob: coverBlob,
          });
        }
        const { chapterIds, chapterWeights, totalChars } = output;
        return {
          ...metadata,
          coverAssetId,
          chapterCount: chapterIds.length,
          chapterIds,
          chapterWeights,
          totalChars,
          toc: document.toc,
        };
      },
      job.signal
    );
  }
}
