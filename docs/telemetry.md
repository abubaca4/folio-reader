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

The command prints aggregate counts and commit identifiers. It reads local
files and Git history without creating persistent reports or collecting new
records. The measurements describe recorded usage for the attributed turn,
with no price or phase estimates.
