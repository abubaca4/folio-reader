# AGENTS.md — Cloud-Synced Offline-First PWA E-Book Reader

## Agent orchestration and token efficiency

- Act primarily as a planner and supervisor for
  complex tasks.
- Handle small and straightforward tasks directly.
- Delegate codebase exploration to the explorer agent.
- Delegate implementation to the worker agent.
- Delegate extensive code reviews to the reviewer agent.
- Use the configured subagent models and reasoning levels.
- Do not override subagent models with Astra unless
  explicitly requested by the user.
- Use no more than two concurrent subagents.
- Do not delegate tasks that are cheaper to perform directly.
- Avoid duplicate investigations.
- Provide subagents only with relevant context.
- Review subagent results before accepting them.
- Close subagents when their tasks are complete.
- Prefer concise tool outputs and summaries.
- Escalate reasoning effort only when necessary.

## Browser automation

- Use playwright-firefox as the default browser.
- Use playwright-edge only when explicitly requested
  or when testing Chromium compatibility.
- Do not test both browsers unless necessary.
- Avoid redundant browser snapshots and screenshots.
- Prefer targeted DOM queries over full page extraction.
- Do not spawn subagents for simple browser operations.
- Close browser sessions when testing is complete. `browser_close`
  alone may leave the MCP-launched browser process running (observed
  with Playwright Firefox): verify no `ms-playwright-mcp` browser
  processes remain and terminate that tree if needed.

## Scope and workflow

Folio Reader is an offline-first FB2 and EPUB reader built with Preact, strict
TypeScript, Vite and Workbox. Keep the web app usable on its own.

- Before editing, check `git status --short`, `git log -n 5 --oneline` and the
  relevant entries in [PROGRESS.md](PROGRESS.md). Reconcile unfinished work with
  the diff. Follow the current request and preserve unrelated changes.
- For multi-file work, record the goal and a short file checklist in the active
  plan before editing. Mark steps as you go. Keep the existing progress sections
  and record checks, blockers and the next step needed to resume. If a change
  fails, undo only your own edits. Never reset the entire working tree.
- Read the relevant guides below when changing a subsystem. Check current
  behavior in source and tests before editing its contract.

## Where to read and write documentation

| Topic | Home |
| --- | --- |
| Setup, user instructions, provider registration, CORS, deployment | [README.md](README.md) |
| Ingestion, archives, parser upgrades, cache ownership, anchors, stress checks | [docs/books.md](docs/books.md) |
| Providers, catalog, book identity, sync files, conflicts, downloads and replacement | [docs/cloud-sync.md](docs/cloud-sync.md) |
| Reading modes, input, navigation, library UI, accessibility, themes and settings | [docs/reader.md](docs/reader.md) |
| AlReader migration formats and mapping | [docs/alreader-format.md](docs/alreader-format.md) and [the importer](scripts/import-alreader.mjs) |
| Proposed providers, formats and native builds | [docs/ROADMAP.md](docs/ROADMAP.md) |
| Active work, verification results, known issues and handoff | [PROGRESS.md](PROGRESS.md) |

### Maintaining this file

- Add a rule here only if it changes how agents work across the repository or
  protects a durable constraint that is easy to break across subsystems.
  Keep it short, actionable and verifiable. Replace superseded rules.
- Update the relevant guide in the same change as the behavior it documents.
  For a new subsystem, create a focused `docs/<topic>.md` if needed and link it
  above. Keep each detailed contract in one place.
- Keep exact types, defaults and constants in source, edge cases in tests and
  local implementation rationale beside the code. Link to them. Leave release
  history, logs, screenshots, task plans and speculative features out of this file.
- Keep `AGENTS.md` **below 32,768 bytes** on disk, including line endings.
  Check after editing with `(Get-Item -LiteralPath AGENTS.md).Length` in
  PowerShell or `node -p "require('node:fs').statSync('AGENTS.md').size"`.
  Move details out before approaching the limit. Check relative links.

## Constraints for shipped code

- **Static hosting.** One `dist/` must work at any HTTPS subpath without a
  backend, proxy or rewrite rules. Keep Vite `base: './'`, hash routes,
  relative assets, icons and workers, and manifest `start_url` and `scope` set
  to `./`. Derive OAuth redirects with `new URL('./', window.location.href).href`.
  Never ship client secrets.
- **Offline and portable.** Keep the PWA installable on Android. Precache the
  entire shell including lazy chunks. Support desktop and mobile Firefox and
  Chromium. Provide fallbacks for optional APIs. Keep filesystem, compute
  and cloud access behind
  [platform adapters](src/platform/types.ts) and [providers](src/storage/providers.ts).
- **Performance.** Target 60 fps on Cortex-A53/A73 devices with 2–3 GB RAM.
  Bound DOM size and memory during reading. Lazy-load secondary views,
  providers and parsers. Keep heavy parsing, archive extraction, indexing and
  compression off the UI thread. Stream raw books to OPFS and store derived
  data in IndexedDB. Support complete 8+ MB text FB2 and 275+ MB illustrated EPUB.
- **Source identity.** For managed clouds use the provider's stable user ID.
  For self-hosted sources use the server address and login. Follow the
  [account matching rules](docs/cloud-sync.md#source-identity) for history and caches.
- **Data safety.** Support multiple book sources and at most one active sync
  backend. Preserve offline edits, structural positions, bookmarks and deletion
  records through upgrades, failed imports and backend changes. Cache eviction
  preserves history. Removing history never deletes the remote book. Keep
  credentials and device-local preferences out of sync.
- **UI.** Use CSS custom properties for themes and layout. Put user-facing text
  in [English](src/i18n/en.ts) and [Russian](src/i18n/ru.ts) together. Preserve
  keyboard, touch and safe-area behavior.

## Verification and checkpoints

- Add a minimal Vitest regression for every bug fix. Run `npm test` or
  `npm test -- <test-file>` through the repository watchdog. Never invoke
  Vitest directly. Wait for observable conditions with `vi.waitFor`. Reserve
  fixed delays for tests where elapsed time or deliberate ordering matters.
- For affected UI, check console errors and failed assets, mobile (390 × 844)
  and desktop (1280 × 800) layouts, and both locales. Check pagination overflow,
  footnote priority and navigation when relevant. For PWA changes, verify a
  production build at a subpath and reload offline after service worker activation.
  Keep `__DEV_TEST_BOOKS__` fixtures and the picker out of production.
- Run `npm run typecheck`, relevant tests and `npm run build` before each
  checkpoint. Check the startup bundle report (300 kB raw, 100 kB gzip).
  Use `npm run build:analyze` for chunk changes. Keep local books,
  secrets, generated builds and reports out of Git.
- Commit each verified milestone using Conventional Commits. For shipped
  changes update `package.json` and the root version fields in
  `package-lock.json` in the same commit. Bump minor and reset patch for
  features. Bump patch for fixes, UI polish and performance changes.
  Keep major at zero until 1.0, then bump it for breaking changes. Skip version
  bumps for docs, tests, tooling and CI changes with no shipped behavior change.
