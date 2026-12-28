const jsString = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\x60(?:[^\x60\\]|\\.)*\x60`;
const jsStringArray = String.raw`\[\s*(?:(?:${jsString})\s*,\s*)*(?:${jsString})\s*,?\s*\]`;
const savedHelper = new RegExp(
  String.raw`\beval\(\s*load\(\s*(?:${jsString})\s*\)\s*\)\s*\(\s*(${jsString}|${jsStringArray})`,
  'gs'
);
const mappedCommands = new RegExp(
  String.raw`(${jsStringArray})\s*\.map\(\s*(?:async\s+)?\(?(\w+)\)?\s*=>\s*tools\.(?:exec_command|shell_command)\(\s*\{\s*(?:cmd\s*:\s*)?\2\b`,
  'gs'
);

function argumentsOf(call) {
  const input = call.arguments ?? call.input;
  if (typeof input !== 'string' || !input.trimStart().startsWith('{')) return undefined;
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

function commandCategory(command) {
  const start = command.trim().replace(/^&\s*/, '');
  if (!start) return undefined;
  if (/^(?:git(?:\s+-C\s+\S+)?\s+diff|diff|compare-object)\b/i.test(start)) return 'Diff';
  if (
    /^(?:(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run(?:-script)?\s+)?(?:--\S+\s+)*(?:test|tests|verify|build|lint|format|quality|typecheck|audit)(?:\b|:)|(?:npx\s+)?(?:vitest|jest|pytest|playwright)\b|node\s+\S*(?:watchdog|verify)\S*)/i.test(
      start
    )
  )
    return 'Checks';
  if (
    /^(?:rg|grep|find|findstr|fd|cat|sed|head|tail|ls|dir|gc|gci|type|get-content|get-childitem|select-string|git\s+(?:grep|ls-files|show|log|status))\b/i.test(
      start
    )
  )
    return 'Read';
  if (
    /^(?:select-object|sort-object|where-object|measure-object|tee-object|out-string|out-null)\b/i.test(
      start
    )
  ) {
    return undefined;
  }
  return 'Other';
}

function commandCategories(command) {
  // Skip quoted arguments and split ordinary shell pipelines and command lists.
  const commands = command.match(
    /(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^'";\r\n|&]|&(?!&)(?=\s+[^\s&]))+/g
  );
  return (commands ?? []).map(commandCategory).filter(Boolean);
}

function literalCommand(literal) {
  if (literal.startsWith('"')) {
    try {
      return JSON.parse(literal);
    } catch {
      // Exec arguments are JavaScript and can contain escapes outside JSON.
    }
  }
  return literal.slice(1, -1).replace(/\\([nrt'"\x60\\])/g, (_, value) => {
    return { n: '\n', r: '\r', t: '\t' }[value] ?? value;
  });
}

function scriptCategories(input, continuations) {
  if (typeof input !== 'string') return [];
  const categories = [];
  const literals =
    /(?:["']?\b(?:cmd|command)\b["']?\s*:\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\btools\.write_stdin\s*\(\s*\{\s*session_id\s*:\s*(\d+)|\btools\.(\w+)\s*\(/gs;
  for (const [, command, sessionId, tool] of input.matchAll(literals)) {
    if (command) categories.push(...commandCategories(literalCommand(command)));
    else if (sessionId) categories.push(continuations.get(`session:${sessionId}`) ?? 'Other');
    else if (!['exec_command', 'shell_command'].includes(tool)) categories.push('Other');
  }
  const stringLiterals = new RegExp(jsString, 'gs');
  for (const pattern of [savedHelper, mappedCommands]) {
    for (const [, args] of input.matchAll(pattern)) {
      for (const [command] of args.matchAll(stringLiterals)) {
        categories.push(...commandCategories(literalCommand(command)));
      }
    }
  }
  return categories;
}

function categoriesOf(call, args, continuations) {
  const command = args?.cmd ?? args?.command;
  if (typeof command === 'string') return commandCategories(command);
  if (call.name === 'exec') return scriptCategories(call.input, continuations);
  return [];
}

export function toolKind(call, continuations) {
  const args = argumentsOf(call);
  if (call.name === 'wait' && args?.cell_id != null) {
    return continuations.get(`cell:${args.cell_id}`) ?? 'Other';
  }
  if (call.name === 'write_stdin' && args?.session_id != null) {
    return continuations.get(`session:${args.session_id}`) ?? 'Other';
  }
  const categories = new Set(categoriesOf(call, args, continuations));
  if (categories.size > 1) return 'Mixed';
  return categories.values().next().value ?? 'Other';
}
