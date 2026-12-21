import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configure } from '@zip.js/zip.js';
import { build } from 'esbuild';
import { sha256 } from './output.mjs';

const limit = 3;
const metrics = ['parserMs', 'ms'];

export async function prepareInputApi(directory, root) {
  const outfile = join(directory, 'archive.mjs');
  configure({ useWebWorkers: false });
  await build({
    stdin: {
      resolveDir: root,
      contents: [
        'export { formats, inferBookFormatFromFileName } from "./src/parsers/core/formats";',
        'export { inspectZipArchive, extractZipEntryBlob } from "./src/parsers/archive/zipArchive";',
      ].join('\n'),
    },
    alias: { '@': join(root, 'src') },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node26',
    packages: 'external',
  });
  return import(pathToFileURL(outfile).href);
}

function timingRank(record, confirmation) {
  for (const [priority, metric] of metrics.entries()) {
    const result = confirmation?.timings?.[metric];
    if (confirmation?.sha256 === record.sha256 && result?.confirmed) {
      return { priority, metric, confirmed: true, deltaMs: result.delta };
    }
  }
  const metric = metrics.find((key) => record.old[key] > 0 && record.new[key] > 0) ?? 'ms';
  return {
    priority: 2,
    metric,
    confirmed: false,
    deltaMs: record.new[metric] - record.old[metric],
  };
}

function succeeded(side) {
  return side?.status === 'ok' && !side.failed && !side.failedChecks?.length;
}

async function readCheckpoint(path) {
  const summary = JSON.parse(await readFile(join(dirname(path), 'summary.json'), 'utf8'));
  const [run, ...records] = (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse);
  const files = records.filter((record) => record.type === 'file');
  const confirmations = records.filter((record) => record.type === 'confirmation');
  const matchingRun = run.type === 'run' && summary.startedAt === run.startedAt;
  const matchingCoverage =
    files.length === run.total &&
    files.length === summary.completed &&
    confirmations.length === summary.confirmationFiles;
  if (!summary.complete || !matchingRun || !matchingCoverage) {
    throw new Error('Expected a complete library comparison checkpoint and companion summary');
  }
  return { run, files, confirmations: new Map(confirmations.map((item) => [item.path, item])) };
}

function summarizeSelection(byFormat) {
  const selected = [];
  const coverage = {};
  for (const [format, candidates] of byFormat) {
    candidates.sort(
      (a, b) => a.timing.priority - b.timing.priority || b.timing.deltaMs - a.timing.deltaMs
    );
    const chosen = candidates.slice(0, limit);
    selected.push(...chosen);
    coverage[format] = {
      comparable: candidates.length,
      selected: chosen.length,
      shortage: limit - chosen.length,
      observedUnchangedOrFaster: candidates.filter(({ timing }) => timing.deltaMs <= 0).length,
    };
  }
  return { selected, coverage };
}

export async function selectInputs(checkpoint, api) {
  const { run, files, confirmations } = await readCheckpoint(checkpoint);
  const byFormat = new Map(Object.keys(api.formats).map((format) => [format, []]));
  const excluded = { multiMemberArchives: 0, notComparable: 0, unknownFormat: 0 };
  for (const file of files) {
    const { path, old, new: current } = file;
    if ([old, current].some((side) => side?.members?.length > 1)) {
      excluded.multiMemberArchives++;
      continue;
    }
    if (file.disposition !== 'equal' || !succeeded(old) || !succeeded(current)) {
      excluded.notComparable++;
      continue;
    }
    const [member] = current.members;
    const format = api.inferBookFormatFromFileName(member?.path ?? '');
    if (!format || member.status !== 'ok') {
      excluded.unknownFormat++;
      continue;
    }
    const timing = timingRank(file, confirmations.get(path));
    byFormat
      .get(format)
      .push({ path, memberPath: member.path, format, sha256: file.sha256, timing });
  }
  return { ...summarizeSelection(byFormat), excluded, checkpointRun: run };
}

export async function loadInput(root, item, api) {
  const path = resolve(root, item.path);
  if (!path.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new Error('Checkpoint source escaped the books directory');
  }
  const bytes = await readFile(path);
  if (sha256(bytes) !== item.sha256) throw new Error('Source SHA-256 differs from the checkpoint');
  const blob = new Blob([bytes]);
  const fileName = basename(path);
  if (!fileName.toLowerCase().endsWith('.zip')) {
    return { blob, fileName, relativePath: item.path };
  }
  const [member, ...rest] = await api.inspectZipArchive(blob);
  if (
    !member ||
    rest.length ||
    member.format !== item.format ||
    `${item.path}::${member.decodedPath}` !== item.memberPath
  ) {
    throw new Error('Archive member differs from the checkpoint');
  }
  return {
    blob: await api.extractZipEntryBlob(blob, member.entryIndex),
    fileName: member.fileName,
    relativePath: item.memberPath,
    archiveInnerPath: member.decodedPath,
    fileSize: blob.size,
  };
}
