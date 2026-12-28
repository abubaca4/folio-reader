import { toolKind } from './toolCategories.mjs';

const requestTypes = new Set(['custom_tool_call', 'function_call']);
const resultTypes = new Set(['custom_tool_call_output', 'function_call_output']);

function emptyCounts() {
  return { results: 0, Read: 0, Diff: 0, Checks: 0, Mixed: 0, Other: 0, characters: 0 };
}

function addOutput(counts, category, characters) {
  counts.results++;
  counts[category] += characters;
  counts.characters += characters;
}

export function collectToolOutput() {
  const total = emptyCounts();
  const groups = new Map();
  const seen = new Map();
  return {
    add({ thread, role, model, category }, id, characters) {
      const calls = seen.get(thread) ?? new Set();
      if (calls.has(id)) return;
      calls.add(id);
      seen.set(thread, calls);
      const key = `${role} ${model}`;
      const group = groups.get(key) ?? { role, model, ...emptyCounts() };
      addOutput(group, category, characters);
      addOutput(total, category, characters);
      groups.set(key, group);
    },
    report() {
      const ordered = [...groups.values()].sort(
        (a, b) => a.role.localeCompare(b.role) || a.model.localeCompare(b.model)
      );
      return { total, groups: ordered };
    },
  };
}

function textParts(output) {
  if (typeof output === 'string') return [output];
  if (!Array.isArray(output)) return [];
  return output.flatMap((part) =>
    typeof part?.text === 'string' && ['input_text', 'output_text', 'text'].includes(part.type)
      ? [part.text]
      : []
  );
}

function sessionIds(value) {
  if (Array.isArray(value)) return value.flatMap(sessionIds);
  if (value?.status === 'fulfilled') return sessionIds(value.value);
  return Number.isSafeInteger(value?.session_id) ? [value.session_id] : [];
}

function continuationIds(text, name) {
  const cell = /^Script running with cell ID ([\w:-]+)\b/.exec(text);
  if (cell && ['exec', 'wait'].includes(name)) return [`cell:${cell[1]}`];
  if (!['exec', 'wait', 'exec_command', 'shell_command', 'write_stdin'].includes(name)) return [];
  const session =
    /^(?:Chunk ID: [^\r\n]+\r?\nWall time: [^\r\n]+\r?\n)?Process running with session ID (\d+)\b/.exec(
      text
    );
  if (session) return [`session:${session[1]}`];
  const body = text.replace(
    /^Script (?:completed|running with cell ID [^\r\n]+)\r?\nWall time [^\r\n]+\r?\nOutput:\r?\n/,
    ''
  );
  if (!/^\s*[[{]/.test(body)) return [];
  try {
    return sessionIds(JSON.parse(body)).map((id) => `session:${id}`);
  } catch {
    return [];
  }
}

export function trackToolCalls(collector) {
  const pending = new Map();
  const continuations = new Map();
  return {
    hasPending: () => pending.size > 0,
    reset() {
      pending.clear();
      continuations.clear();
    },
    record(item, scope) {
      const { call_id: id, name, type, output } = item;
      if (typeof id !== 'string' || !id) return;
      if (scope && requestTypes.has(type)) {
        const category = toolKind(item, continuations);
        pending.set(id, { ...scope, category, name });
        return;
      }
      if (!resultTypes.has(type)) return;
      const call = pending.get(id);
      if (!call) return;
      pending.delete(id);
      const parts = textParts(output);
      if (!parts.length) return;
      let characters = 0;
      for (const text of parts) {
        characters += text.length - (text.match(/[\u{10000}-\u{10ffff}]/gu)?.length ?? 0);
        for (const id of continuationIds(text, call.name)) continuations.set(id, call.category);
      }
      collector.add(call, id, characters);
    },
  };
}
