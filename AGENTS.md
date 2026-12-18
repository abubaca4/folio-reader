# Folio Reader

Keep this file short, in English and limited to repository-wide rules.
Check its relative links and keep it below 32,768 bytes on disk.

## Before editing

- Check `git status --short`, `git log -n 5 --oneline` and the relevant
  [progress](PROGRESS.md). Reconcile the plan with the request and actual
  diff. Preserve unrelated work. Undo only your own changes.
- Read the relevant [guides](README.md#project-documentation), source and
  tests before changing behavior. Update the owning guide in the same change.
- Use the workflow below for requested plans, multi-step changes and
  coordinated work. Handle other small tasks directly.

## Planning workflow

1. The lead saves the goal and cards under **Active Work Plan** in
   `PROGRESS.md` before implementation. Preserve prior work and handoffs.
2. Each card has one outcome, ID, file scope, prerequisite IDs, state and
   testable acceptance criteria. Keep dependencies acyclic. Mark parallel
   groups explicitly. Never modify another active card's inputs or outputs.
3. Have two independent read-only subagents review every plan and material
   revision, one for completeness and one for consistency. Start each without
   inherited history. Provide only the request, constraints and plan location.
   Record and resolve findings before implementation. If subagents are
   unavailable, flag the review as outstanding. A self-check cannot close it.
4. Move `pending → active` only after all prerequisites are `done`. Use at
   most two concurrent subagents with configured defaults. When delegating,
   use explorers for investigation and workers for implementation.
5. Move `active → done` only after verifying acceptance. Return failed cards
   to `pending`. For `blocked` cards record the cause and remedy, then return
   to `pending` when cleared. Reopen dependents affected by changed inputs.
6. The lead records each transition, evidence, remaining work and next
   action on disk. On resume, verify progress against the tree and pick
   eligible cards.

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
- Run `npm run quality` for code and follow the [quality guide](docs/quality.md).
  Never increase the baseline to pass a check.
- For code, run `npm run typecheck`, `npm test` and `npm run build`. Run tests
  only through the watchdog (`npm test -- <file>` for targeted runs). Check
  the bundle budget and run `npm run build:analyze` for chunk changes.
  Add regression tests for fixes. Prefer observable conditions over sleeps.
- For UI changes, check both locales at 390 × 844 and 1280 × 800, console
  errors and failed assets. Default to Playwright Firefox. Use Edge on
  request or for Chromium checks. Close sessions and verify cleanup of
  only the processes you started. For PWA changes, test the production
  build under a subpath and reload offline after service worker activation.
- Commit verified milestones with Conventional Commits. Exclude unrelated
  edits, secrets, local books and generated output. For shipped changes
  only, update the package and lockfile root versions together. Bump minor
  and reset patch for features, patch for fixes, polish or performance.
  Reserve major bumps for breaking changes after 1.0.
