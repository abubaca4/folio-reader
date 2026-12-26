import { changes, git } from './git.mjs';

const guidance =
  'Add Docs-Impact: updated, not-required, or already-covered and a specific Docs-Reason trailer. See docs/documentation.md.';
const guides = [
  [/^src\/(reader[/.]|components\/(?:reader|library)\/)/, 'docs/reader.md'],
  [/^src\/(sync|storage)\//, 'docs/cloud-sync.md'],
  [/^src\/(parsers|workers)\//, 'docs/books.md'],
  [/^(scripts\/|\.github\/|\.githooks\/|[^/]+\.(?:json|config\.\w+)$)/, 'docs/quality.md'],
];

function isDocumentation(path) {
  return path !== 'PROGRESS.md' && /^(?:docs\/.*|[^/]+)\.md$/i.test(path);
}

function isCode(path) {
  if (/\.md$/i.test(path)) return false;
  return (
    /^(src|public|scripts|\.github|\.githooks)\//.test(path) ||
    /\.(?:[cm]?[jt]sx?|css|scss|html|sh|ps1)$/i.test(path) ||
    /^(index\.html|package(?:-lock)?\.json|quality-baseline\.json|tsconfig.*\.json|[\w.-]+\.config\.[\w]+|\.(?:gitattributes|gitignore|oxlintrc\.json|oxfmtrc\.json))$/.test(
      path
    )
  );
}

function trailers(cwd, message) {
  const lines = git(cwd, ['interpret-trailers', '--parse'], message).split('\n');
  const pairs = lines.map((line) => {
    const boundary = line.indexOf(':');
    return [line.slice(0, boundary).toLowerCase(), line.slice(boundary + 1).trim()];
  });
  return Map.groupBy(pairs, ([key]) => key);
}

function meaningful(reason) {
  const words = reason?.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length >= 3 && Array.from(words.join('')).length >= 12;
}

function guideHint(entries) {
  const paths = entries.flatMap(({ path, original }) => [path, original]).filter(isCode);
  const relevant = guides.filter(([pattern]) => paths.some((path) => pattern.test(path)));
  return ` Review ${relevant.map(([, guide]) => guide).join(', ') || 'README.md'}.`;
}

function changedEntries(cwd, commit) {
  const entries = changes(cwd, commit);
  if (commit || entries.length) return entries;
  try {
    git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  } catch (error) {
    if (error.status === 1 && !error.stderr) return entries;
    throw error;
  }
  return changes(cwd, 'HEAD');
}

export function verdict(cwd, { commit, message }) {
  const entries = changedEntries(cwd, commit);
  if (!entries.some(({ original, path }) => isCode(original) || isCode(path))) return;
  const parsed = trailers(cwd, message ?? git(cwd, ['show', '-s', '--format=%B', commit, '--']));
  const impacts = parsed.get('docs-impact') ?? [];
  const reasons = parsed.get('docs-reason') ?? [];
  const impact = impacts[0]?.[1];
  if (
    impacts.length !== 1 ||
    !['updated', 'not-required', 'already-covered'].includes(impact) ||
    reasons.length !== 1 ||
    !meaningful(reasons[0][1])
  )
    return guidance + guideHint(entries);
  if (
    impact === 'updated' &&
    !entries.some(
      ({ path, status, contentChanged }) =>
        isDocumentation(path) && ['A', 'M', 'T'].includes(status) && contentChanged
    )
  ) {
    return (
      'Docs-Impact: updated requires added or edited documentation in this commit. Stage the guide changes or revise the documentation decision.' +
      guideHint(entries)
    );
  }
}
