# Local Codex usage by commit

Run `npm run telemetry` from the Folio Reader checkout to report
the newest commit reachable from HEAD with attributable local usage. Pass a Git
commit, ref or abbreviation to select it explicitly.

```sh
npm run telemetry -- 7a5070b
```

The command reads built-in Codex rollout JSONL in `sessions` and
`archived_sessions` under `CODEX_HOME` or `~/.codex`. It matches a successful
shell tool's Git commit summary by hash and subject within five minutes of the
Git committer timestamp. The shell call must come from a turn in this checkout.
The report groups all matching root-turn records from the checkout, including
reused workers and nested agents, through the end of the recorded turn. One
turn associated with several commits or several turns associated with the same
commit produces an ambiguity error.

Each unique `response_id` counts as one model call. The table shows input,
cached input, uncached input, output and the reasoning subset of output.
Auto-review has its own role row and contributes to the total. The report uses
per-response usage fields, skips unusable records, and stops on conflicting
records for the same response. Older or incomplete rollouts can have missing
usage. A commit made outside a recorded Codex shell call may have no match.

The tool output table counts the recorded text results and their Unicode
characters by role and turn model. It includes text wrappers and notices as
recorded, including incremental waits associated with their originating call.
It counts each paired result once per session and call ID. Non-text blocks
and unpaired results are skipped. Missing role or model labels appear as
`unknown`.

The character columns cover reading and search, diffs, and checks such as
tests, verification and builds. Commands are categorized from recognizable
command literals in shell and script arguments. A single result spanning
multiple categories goes under `Mixed` because its text cannot be divided
reliably. Dynamic commands and other tool results go under `Other` when their
category cannot be inferred. The counts measure the text present in the
rollouts, which may contain truncation.

The command prints aggregate counts and commit identifiers. It reads local
files and Git history without creating persistent reports or collecting new
records. The measurements describe recorded usage for the attributed turn,
with no price or phase estimates.
