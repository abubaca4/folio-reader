import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const commitWindowMs = 5 * 60 * 1000;
const shellTools = new Set(['exec', 'exec_command', 'shell_command', 'write_stdin']);

export async function rolloutFiles(home) {
  const locations = await Promise.all(
    ['sessions', 'archived_sessions'].map(async (folder) => {
      try {
        return await readdir(join(home, folder), { withFileTypes: true, recursive: true });
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    })
  );
  return locations
    .flat()
    .filter((entry) => entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function* rolloutEvents(file, isRelevant) {
  const stream = createReadStream(file);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!isRelevant(line)) continue;
      const event = parseJson(line);
      if (event?.payload) yield event;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

export function samePath(actual, expected) {
  if (typeof actual !== 'string' || !actual) return false;
  const paths = [resolve(actual), resolve(expected)];
  if (process.platform === 'win32') return paths[0].toLowerCase() === paths[1].toLowerCase();
  return paths[0] === paths[1];
}

function structuredOutput(result) {
  if (Array.isArray(result)) return result.flatMap(structuredOutput);
  if (result?.status === 'fulfilled') return structuredOutput(result.value);
  if (result?.exit_code === 0 && typeof result.output === 'string') return [result.output];
  return [];
}

function successfulOutput(result) {
  if (Array.isArray(result)) return result.flatMap((part) => successfulOutput(part?.text ?? part));
  if (typeof result !== 'string') return structuredOutput(result);
  const exit =
    /^(?:Chunk ID: [^\r\n]+\r?\nWall time: [^\r\n]+\r?\n)?Process exited with code (\d+)\r?\n(?:Original token count: \d+\r?\n)?(?:Final )?Output:\r?\n/;
  const direct = exit.exec(result);
  if (direct) return direct[1] === '0' ? [result.slice(direct[0].length)] : [];
  const wrapper = /^Script completed\r?\nWall time [^\r\n]+\r?\nOutput:\r?\n/;
  const body = result.replace(wrapper, '').trim();
  if (!body.startsWith('{') && !body.startsWith('[')) return [];
  const parsed = parseJson(body);
  if (parsed !== undefined) return structuredOutput(parsed);
  return body.split(/\r?\n/).flatMap((line) => structuredOutput(parseJson(line)));
}

function commitCandidates(output, time, prefixes) {
  const commits = new Set();
  for (const match of output.matchAll(/^\[[^\]\r\n]+ ([0-9a-f]{4,64})\](?: ([^\r\n]*))?\r?$/gm)) {
    const [, prefix, subject = ''] = match;
    const possible = (prefixes.get(prefix.slice(0, 4)) ?? []).filter(({ hash }) =>
      hash.startsWith(prefix)
    );
    if (possible.length !== 1) continue;
    const [commit] = possible;
    if (Math.abs(time - commit.time) <= commitWindowMs && commit.subject === subject) {
      commits.add(commit.hash);
    }
  }
  return commits;
}

async function* shellResults(file, cwd) {
  const calls = new Map();
  let context;
  let metadata;
  const relevant = (line) =>
    /"(session_meta|turn_context|response_item)"/.test(line) &&
    /"(session_meta|turn_context|custom_tool_call|function_call|custom_tool_call_output|function_call_output)"/.test(
      line
    );
  for await (const { type, payload, timestamp } of rolloutEvents(file, relevant)) {
    if (type === 'session_meta') metadata = payload;
    if (type === 'turn_context') context = payload;
    if (type !== 'response_item') continue;
    if (
      shellTools.has(payload.name) &&
      context?.root_turn_id &&
      samePath(context.cwd ?? metadata?.cwd, cwd)
    ) {
      if (payload.call_id) calls.set(payload.call_id, context.root_turn_id);
      continue;
    }
    if (payload.type !== 'custom_tool_call_output' && payload.type !== 'function_call_output')
      continue;
    const root = calls.get(payload.call_id);
    if (!root) continue;
    calls.delete(payload.call_id);
    yield { root, time: Date.parse(timestamp), outputs: successfulOutput(payload.output) };
  }
}

async function fileAttributions(file, cwd, prefixes, rootsByCommit) {
  for await (const { root, time, outputs } of shellResults(file, cwd)) {
    for (const hash of outputs.flatMap((output) => [...commitCandidates(output, time, prefixes)])) {
      const roots = rootsByCommit.get(hash) ?? new Set();
      roots.add(root);
      rootsByCommit.set(hash, roots);
    }
  }
}

export async function* findAttributions({ files, cwd, history, selected }) {
  const prefixes = Map.groupBy(history, ({ hash }) => hash.slice(0, 4));
  const rootsByCommit = new Map();
  for (const file of files) await fileAttributions(file, cwd, prefixes, rootsByCommit);
  const candidates = selected ? [selected] : history.map(({ hash }) => hash);
  for (const hash of candidates) {
    const roots = rootsByCommit.get(hash);
    if (!roots) continue;
    const [root] = roots;
    const shared = [...rootsByCommit].some(([other, turns]) => other !== hash && turns.has(root));
    yield { hash, root, ambiguous: roots.size > 1 || shared };
  }
}
