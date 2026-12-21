const archiveName = '-cherie-_dni_maroderov_46765.zip';
const chapterTitle = 'I Hate Everything About You';
const finalTitle = 'КОНЕЦ';

function checkMetadata(check, metadata, parserVersion, expectedVersion) {
  const toc = metadata.toc;
  check(metadata.chapterCount === 105, 'metadata chapter count');
  check(metadata.totalChars > 4_500_000, 'metadata character count');
  check(parserVersion === expectedVersion, 'FB2 parser version');
  check(toc.length === 105, 'TOC length');
  check(toc[0]?.chapterIndex === 0, 'TOC first index');
  check(toc[1]?.title === 'Анотация', 'TOC annotation');
  check(toc[30]?.title === chapterTitle && toc[30]?.chapterIndex === 30, 'TOC chapter 30');
  check(toc[104]?.title === finalTitle && toc[104]?.chapterIndex === 104, 'TOC final chapter');
}

function checkChapters(check, chapters) {
  check(chapters.length === 105, 'persisted chapter count');
  check(chapters[30]?.title === chapterTitle, 'chapter 30 title');
  check(chapters[30]?.html.includes('серебристой пылью'), 'chapter 30 silver dust');
  check(chapters[30]?.html.includes('...1977 год...'), 'chapter 30 text after silver dust');
  check(
    chapters[31]?.title === 'Отметины и Метки' && chapters[31]?.charCount > 1000,
    'chapter after recovery'
  );
  check(chapters[103]?.title === 'Эпилог' && chapters[103]?.charCount > 1000, 'epilogue');
  check(chapters[104]?.title === finalTitle, 'final chapter title');
  check(chapters[104]?.html.includes('fanfics.me/fic46765'), 'final chapter source link');
}

async function checkCompleteText(check, api, xmlTools, source, member) {
  const entries = await api.inspectZipArchive(source, 'auto');
  const entry = entries.find((value) => value.decodedPath === member.metadata.archiveInnerPath);
  if (!entry) throw new Error('source member missing');
  const blob = await api.extractZipEntryBlob(source, entry.entryIndex);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const xml = xmlTools.createXmlDecoder(bytes).decode(bytes);
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(xml)?.[1];
  const firstSection = body?.indexOf('<section>') ?? -1;
  if (firstSection < 0) throw new Error('first source section missing');
  // The generated front matter replaces the book title before section 1.
  const plain = (markup) =>
    xmlTools.decodeEntities(markup.replace(/<[^>]+>/g, '')).replace(/\s/g, '');
  const expected = plain(body.slice(firstSection));
  check(expected.length > 3_000_000, 'length of source main text');
  const actual = member.chapters
    .slice(1)
    .map(({ html }) => plain(html))
    .join('');
  check(actual === expected, 'complete rendered main text matches source after malformed tags');
}

export async function checkMaroderov(api, xmlTools, relativePath, source, output) {
  if (!relativePath.toLowerCase().endsWith(archiveName)) return [];
  const member = output.members.find((candidate) => candidate.metadata?.format === 'fb2');
  if (!member) return ['Maroderov FB2 member did not parse'];
  const failed = [];
  const check = (condition, label) => {
    if (!condition) failed.push(label);
  };

  const persisted = await api.getBookMetadata(member.metadata.pathHash);
  checkMetadata(check, member.metadata, persisted?.parserVersion, api.fb2Version);
  checkChapters(check, member.chapters);
  try {
    await checkCompleteText(check, api, xmlTools, source, member);
  } catch (error) {
    failed.push('Maroderov source check failed: ' + error.message);
  }
  return failed;
}
