// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findAttributions } from '../telemetry/rollouts.mjs';
import { summarizeUsage } from '../telemetry/usage.mjs';

const cwd = resolve('synthetic-workspace');
const time = Date.parse('2026-01-01T10:00:00Z');
const commit = { hash: '123abcd'.padEnd(40, '1'), subject: 'verified change', time };
const newer = { hash: '789abcd'.padEnd(40, '0'), subject: 'newer change', time: time + 1000 };
const root = 'root-turn';

function event(type, payload, timestamp = time) {
  return { type, payload, timestamp: new Date(timestamp).toISOString() };
}

function session(id, source) {
  return event('session_meta', { id, cwd, source });
}

function context(turn_id, root_turn_id = root, directory = cwd) {
  return event('turn_context', { turn_id, root_turn_id, cwd: directory });
}

function usage(thread_id, turn_id, response_id, overrides = {}) {
  return event('token_usage_record', {
    thread_id,
    turn_id,
    response_id,
    root_turn_id: root,
    model: 'gpt-test',
    usage: {
      input_tokens: 100,
      cached_input_tokens: 75,
      output_tokens: 12,
      reasoning_output_tokens: 3,
    },
    ...overrides,
  });
}

function summary(candidate = commit) {
  return `[main ${candidate.hash.slice(0, 7)}] ${candidate.subject}\n 2 files changed`;
}

function shell(output, { exit = 0, timestamp = time, call = 'shell', name = 'exec' } = {}) {
  return [
    event('response_item', { type: 'custom_tool_call', call_id: call, name }),
    event(
      'response_item',
      {
        type: 'custom_tool_call_output',
        call_id: call,
        output: [
          { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
          { type: 'input_text', text: JSON.stringify({ exit_code: exit, output }) },
        ],
      },
      timestamp
    ),
  ];
}

describe('local Codex usage attribution', () => {
  let directory;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'folio-telemetry-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function rollout(name, ...events) {
    const file = join(directory, `rollout-${name}.jsonl`);
    await writeFile(file, events.map((value) => JSON.stringify(value)).join('\n'));
    return file;
  }

  function attributions(files, selected) {
    return Array.fromAsync(findAttributions({ files, cwd, history: [newer, commit], selected }));
  }

  it('attributes the newest reachable success with evidence and resolves explicit commits', async () => {
    const file = await rollout(
      'lead',
      session('lead'),
      context('lead-pass'),
      ...shell(summary()),
      context('next', 'separate-root'),
      ...shell(summary(newer), { timestamp: newer.time })
    );
    expect(await attributions([file])).toEqual([
      { hash: newer.hash, root: 'separate-root', ambiguous: false },
      { hash: commit.hash, root, ambiguous: false },
    ]);
    expect(await attributions([file], commit.hash)).toEqual([
      { hash: commit.hash, root, ambiguous: false },
    ]);
  });

  it('excludes mere mentions, unpaired outputs, failed commands and mismatched date or workspace', async () => {
    const original = shell(summary(), { call: 'unpaired' });
    const failedScript = shell(summary(), { call: 'failed-script' });
    failedScript[1].payload.output = 'Script failed\n' + failedScript[1].payload.output[1].text;
    const file = await rollout(
      'false-positive',
      session('lead'),
      context('lead-pass'),
      event('response_item', { type: 'message', content: [{ text: summary() }] }),
      original[1],
      ...failedScript,
      ...shell(`git show ${commit.hash}\n${summary(newer)}`, { exit: 1 }),
      ...shell(`git show ${commit.hash}`),
      ...shell(summary(), { timestamp: time + 10 * 60 * 1000 }),
      ...shell(summary(), { name: 'other_tool' }),
      ...shell(summary({ ...commit, subject: 'different change' })),
      context('elsewhere', root, resolve('another-workspace')),
      ...shell(summary())
    );
    expect(await attributions([file])).toEqual([]);
  });

  it.each(['text blocks', 'newline JSON'])(
    'finds successful commands among multiple %s',
    async (shape) => {
      const [request, result] = shell(summary());
      const [header, success] = result.payload.output;
      const failed = {
        type: 'input_text',
        text: JSON.stringify({ exit_code: 1, output: summary(newer) }),
      };
      const blocks = [header, failed, success];
      result.payload.output =
        shape === 'newline JSON' ? blocks.map((part) => part.text).join('\r\n') : blocks;
      const file = await rollout('batch', session('lead'), context('lead-pass'), request, result);
      expect(await attributions([file])).toEqual([{ hash: commit.hash, root, ambiguous: false }]);
    }
  );

  it('reports candidates as ambiguous when evidence points to multiple turns or one shared turn', async () => {
    const first = await rollout(
      'first',
      session('first'),
      context('turn-one'),
      ...shell(summary()),
      ...shell(summary(newer))
    );
    const second = await rollout(
      'second',
      session('second'),
      context('turn-two', 'other-root'),
      ...shell(summary(newer))
    );
    expect(await attributions([first, second])).toEqual([
      { hash: newer.hash, root, ambiguous: true },
      { hash: commit.hash, root, ambiguous: true },
    ]);
  });

  it('includes reused and nested agents in the root turn, with independent auto-review totals', async () => {
    const lead = await rollout(
      'lead',
      session('lead'),
      context('lead-turn'),
      usage('lead', 'lead-turn', 'lead-response')
    );
    const workerUsage = usage('worker', 'first-pass', 'worker-response');
    const worker = await rollout(
      'worker',
      session('worker', { subagent: { thread_spawn: { agent_role: 'worker' } } }),
      context('first-pass'),
      workerUsage,
      workerUsage,
      context('other-pass', 'other-root'),
      usage('worker', 'other-pass', 'unrelated', { root_turn_id: 'other-root' }),
      context('second-pass'),
      usage('worker', 'second-pass', 'second-response'),
      context('wrong-cwd', root, resolve('another-workspace')),
      usage('worker', 'wrong-cwd', 'excluded-response')
    );
    const nested = await rollout(
      'nested',
      session('nested', { subagent: { thread_spawn: { agent_role: 'reviewer', depth: 2 } } }),
      context('nested-turn'),
      usage('nested', 'nested-turn', 'nested-response', { model: 'gpt-review' })
    );
    const auto = await rollout(
      'auto',
      session('auto', { subagent: { other: 'guardian' } }),
      context('auto-turn'),
      usage('auto', 'auto-turn', 'auto-response', { model: 'codex-auto-review' })
    );
    const report = await summarizeUsage({ files: [lead, worker, nested, auto], cwd, root });
    expect(report.total).toEqual({
      calls: 5,
      input: 500,
      cached: 375,
      uncached: 125,
      output: 60,
      reasoning: 15,
    });
    expect(report.groups.map(({ role, model, calls }) => [role, model, calls])).toEqual([
      ['auto-review', 'codex-auto-review', 1],
      ['lead', 'gpt-test', 1],
      ['reviewer', 'gpt-review', 1],
      ['worker', 'gpt-test', 2],
    ]);
  });

  it('ignores malformed counts and marks conflicting duplicate responses', async () => {
    const file = await rollout(
      'invalid',
      session('lead'),
      context('lead-turn'),
      usage('lead', 'lead-turn', 'duplicate'),
      usage('lead', 'lead-turn', 'duplicate', { model: 'another-model' }),
      usage('lead', 'lead-turn', 'invalid', { usage: { input_tokens: 100 } }),
      usage('lead', 'lead-turn', ''),
      usage('unrelated', 'lead-turn', 'thread-mismatch')
    );
    const { conflict, skipped, total } = await summarizeUsage({ files: [file], cwd, root });
    expect({ conflict, skipped, calls: total.calls }).toEqual({
      conflict: true,
      skipped: 2,
      calls: 1,
    });
  });
});
