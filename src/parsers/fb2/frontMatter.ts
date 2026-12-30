import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { externalImageMarkup } from '../core/externalImages';
import type { Fb2Description } from './description';

export function frontMatter(description: Fb2Description) {
  const { title, authors, coverAssetId, series, seriesNumber } = description.metadata;
  const annotationHtml = description.annotationParts.join('').trim();
  const externalCover = coverAssetId ? undefined : description.externalCover;
  const coverAlt = externalCover?.alt ?? '';
  const cover = coverAssetId
    ? `<img data-asset="${escapeAttr(coverAssetId)}" alt="${escapeAttr(title)}" class="folio-book-image fb2-cover-image" />`
    : externalImageMarkup(externalCover?.url, coverAlt);
  if (!cover && !annotationHtml && !series) return;

  const blocks: string[] = [];
  let blockCount = 0;
  let charCount = title.length + coverAlt.length;

  if (cover) {
    blocks.push(`<div class="fb2-front-cover" data-block="${blockCount++}">${cover}</div>`);
  }

  const details = [
    `<h1 class="fb2-front-title" data-block="${blockCount++}">${escapeHtml(title)}</h1>`,
  ];
  if (authors.length) {
    const authorLine = authors.join(', ');
    details.push(
      `<p class="fb2-front-authors" data-block="${blockCount++}">${escapeHtml(authorLine)}</p>`
    );
    charCount += authorLine.length;
  }
  if (annotationHtml) {
    details.push(
      `<div class="fb2-front-annotation" data-block="${blockCount++}">${annotationHtml}</div>`
    );
    charCount += annotationHtml.replace(/<[^>]+>/g, '').length;
  }
  if (series) {
    const seriesLine = seriesNumber ? `${series} • ${seriesNumber}` : series;
    details.push(
      `<p class="fb2-front-series" data-block="${blockCount++}">${escapeHtml(seriesLine)}</p>`
    );
    charCount += seriesLine.length;
  }
  blocks.push(`<div class="fb2-front-details">${details.join('')}</div>`);
  return {
    chapterId: 'front-matter',
    title,
    html: blocks.join(''),
    charCount: Math.max(1, charCount),
    blockCount,
  };
}
