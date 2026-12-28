# Folio Reader

Keep this file short, in English and limited to repository-wide rules.
Check its relative links and keep it below 32,768 bytes on disk.

## Before editing

- Check `git status --short`, `git log -n 5 --oneline` and the relevant
  [progress](PROGRESS.md). Reconcile the plan with the request and actual
  diff. Preserve unrelated work. Undo only your own changes.
- Review the relevant [guides](README.md#project-documentation), source and
  tests before changing behavior. The lead can rely on the explorer's findings
  for this review.

## Planning and progress

- Before implementing a task, the lead writes the goal and a checklist with
  verification under **Active Work Plan** in `PROGRESS.md`. A short checklist
  covers simple and ordinary work. For complex work, give each card an ID,
  outcome, scope, prerequisites, state and acceptance checks. Mark independent
  work explicitly and keep prerequisites acyclic.
- Start work when its prerequisites are done. Mark it done after its checks
  pass. Record milestone transitions, evidence, blockers and the next step.
  When resuming, compare the plan with the working tree and reopen affected
  cards if their inputs or acceptance checks have changed.
- Keep only active work and its handoff in `PROGRESS.md`. After verified
  completion, set it to `No active tasks.` and use Git for completed history.

## Delegation and review

- The lead owns the plan, progress, verification and commits. Before editing,
  reserve direct lead edits for an obvious isolated replacement at a known
  site that needs no investigation. Only a typo, a matching locale string pair,
  an existing CSS literal or a small documentation correction qualifies. Keep
  it to one intention without splitting the work. Use a worker for any change to
  logic or data, a refactor, or work with release or configuration risk. Stop
  and hand off as soon as the edit grows beyond the exception.
- Assign other implementation to a `worker` with fresh context. Keep the
  handoff short and self-contained across models. Give the goal, constraints,
  useful locations, current state and remaining checks. Reuse the worker for
  sequential cards and send fixes back to the worker who made the change.
  Start fresh for a new task, a distinct subsystem or context pressure.
- Use the `explorer` role as the primary investigator of source
  and tests. Reuse it for follow-up questions within the task. Ask for concise
  findings with file paths, line numbers and risks. The lead can inspect
  targeted code when needed and use that evidence during worker review.
- Scope work by outcome, constraints and relevant hints. Coordinate overlapping
  edits when running work in parallel. Use at most two concurrent subagents for
  independent work. Use each role's configured model and effort. Ask for concise
  findings, evidence and risks. Keep full logs local and reuse prior findings
  to avoid repeating broad reads.
- For complex or risky work, give one fresh read-only `reviewer` the request,
  constraints and plan location. Review completeness and consistency and
  resolve findings before implementation. Repeat when requirements or
  architecture change materially.
- The lead reviews the whole diff once and rechecks fixes. Prioritize defects
  by severity and leave stylistic preferences to existing conventions. Use a fresh
  independent reviewer for substantial code written by the lead, data-loss
  risk, complex migrations, major authentication or sync changes, or a diff
  too large for reliable lead review. Add intermediate reviews only when
  they prevent costly rework. Report any required review that remains open.

## Development principles

- Keep the app installable and usable offline on mobile and desktop Firefox
  and Chromium. Support static hosting at any HTTPS subpath. Precache the
  shell including lazy chunks. Provide fallbacks for optional APIs.
- Respect platform and provider boundaries. Protect account isolation,
  offline edits and history across failures, upgrades and eviction. Local
  cleanup must never delete remote books. Keep credentials and device
  preferences local. Never ship secrets or development fixtures.
- Bound memory and DOM size on low-end devices. Lazy-load secondary code
  and move heavy work off the UI thread.
- Use CSS custom properties, update English and Russian together and
  preserve keyboard, touch and safe-area support.

## Verification and commits

- For documentation alone, check accuracy, links and `git diff --check`.
- During implementation, use targeted checks and run tests through the
  watchdog with `npm --silent test -- <file>`. Add regression tests for fixes and
  prefer observable conditions over sleeps.
- For code, run `npm run --silent verify` once for the final candidate. Use
  `-- --analyze` for chunk changes. After fixes, rerun affected checks and
  keep full logs local. Follow the [quality guide](docs/quality.md) and never
  increase the baseline to pass a check.
- For UI changes, check both locales at 390 × 844 and 1280 × 800, console
  errors and failed assets. Default to Playwright Firefox. Use Edge on
  request or for Chromium checks. Group assertions and use screenshots when
  visual behavior matters. Close sessions and verify cleanup of only the
  processes you started. For PWA changes, serve the production build under
  a subpath and reload offline after service worker activation.
- Before committing local changes that affect reading or sync performance,
  run [the paired comparison](docs/performance.md#local-paired-comparison)
  after normal checks, with no overlapping checks. Keep timing out of CI.
  On slowdown or load-related inconclusive timing, ask whether the PC was
  busy and request an explicit idle rerun with the printed baseline command.
  Continue other work and do not retry automatically.
- Default to one Conventional Commit per verified task. Exclude unrelated
  edits, secrets, local books and generated output. Resolve the
  [documentation decision](docs/documentation.md) and pass its check before
  committing applicable changes. Never bypass commit checks. For shipped
  changes only, update the package and lockfile root versions together. Bump
  minor and reset patch for features, patch for fixes, polish or performance.
  Reserve major bumps for breaking changes after 1.0.
