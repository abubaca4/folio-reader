import { rolloutEvents, samePath } from './rollouts.mjs';
import { collectToolOutput, trackToolCalls } from './toolOutput.mjs';

function total() {
  return { calls: 0, input: 0, cached: 0, uncached: 0, output: 0, reasoning: 0 };
}

function safeLabel(value) {
  return typeof value === 'string' && /^[a-z\d][a-z\d._/-]{0,99}$/i.test(value) ? value : 'unknown';
}

function roleModel(value, session) {
  const source = session.source?.subagent;
  const model = safeLabel(value);
  const guardian = source?.other === 'guardian' || model === 'codex-auto-review';
  const role = guardian
    ? 'auto-review'
    : source
      ? safeLabel(source.thread_spawn?.agent_role ?? session.agent_role)
      : 'lead';
  return { role, model };
}

function usageRecord(payload, session) {
  const { usage } = payload;
  const values = [
    usage?.input_tokens,
    usage?.cached_input_tokens,
    usage?.output_tokens,
    usage?.reasoning_output_tokens,
  ];
  if (!values.every((value) => Number.isSafeInteger(value) && value >= 0)) return undefined;
  const [input, cached, output, reasoning] = values;
  if (cached > input || reasoning > output) return undefined;
  return { ...roleModel(payload.model, session), input, cached, output, reasoning };
}

function resultScope(payload, session) {
  if (typeof session?.id !== 'string' || !session.id) return undefined;
  return { thread: session.id, ...roleModel(payload.model, session) };
}

function inCheckout(payload, session, { cwd, root }) {
  return payload.root_turn_id === root && samePath(payload.cwd ?? session?.cwd, cwd);
}

async function* fileUsage(file, scopeFilter, tools) {
  let session;
  let scope;
  const { root } = scopeFilter;
  const turns = new Set();
  const tracker = trackToolCalls(tools);
  const relevant = (line) =>
    /"(session_meta|turn_context)"/.test(line) ||
    (line.includes(root) && line.includes('"token_usage_record"')) ||
    ((scope || tracker.hasPending()) &&
      line.includes('"response_item"') &&
      /"(custom_tool_call|function_call|custom_tool_call_output|function_call_output)"/.test(line));
  for await (const { type, payload } of rolloutEvents(file, relevant)) {
    if (type === 'session_meta') {
      session = payload;
      scope = undefined;
      turns.clear();
      tracker.reset();
    }
    if (type === 'turn_context') {
      scope = undefined;
      if (inCheckout(payload, session, scopeFilter)) {
        turns.add(payload.turn_id);
        scope = resultScope(payload, session);
      }
    }
    if (type === 'response_item') tracker.record(payload, scope);
    if (type !== 'token_usage_record' || payload.root_turn_id !== root) continue;
    if (!session?.id || session.id !== payload.thread_id || !turns.has(payload.turn_id)) continue;
    yield { response: payload.response_id, record: usageRecord(payload, session) };
  }
}

function addUsage(totals, record) {
  totals.calls++;
  totals.input += record.input;
  totals.cached += record.cached;
  totals.uncached += record.input - record.cached;
  totals.output += record.output;
  totals.reasoning += record.reasoning;
}

export async function summarizeUsage({ files, cwd, root }) {
  const combined = total();
  const groups = new Map();
  const seen = new Map();
  const tools = collectToolOutput();
  let skipped = 0;
  let conflict = false;
  for (const file of files) {
    for await (const { response, record } of fileUsage(file, { cwd, root }, tools)) {
      if (!record || typeof response !== 'string' || !response) {
        skipped++;
        continue;
      }
      const signature = JSON.stringify(record);
      if (seen.has(response)) {
        conflict ||= seen.get(response) !== signature;
        continue;
      }
      seen.set(response, signature);
      const { role, model } = record;
      const key = `${role} ${model}`;
      const group = groups.get(key) ?? { role, model, ...total() };
      addUsage(group, record);
      addUsage(combined, record);
      groups.set(key, group);
    }
  }
  const ordered = [...groups.values()].sort(
    (a, b) => a.role.localeCompare(b.role) || a.model.localeCompare(b.model)
  );
  return { total: combined, groups: ordered, skipped, conflict, toolOutput: tools.report() };
}
