# Verification and architecture checks

## Repository verification

Run `npm run verify` for the online registry audit, lint, formatting,
architecture, typecheck, watchdog tests and a production build with the
startup bundle budget. The audit runs first and stops verification on
advisory findings or registry errors. The checks run sequentially and
print one status line each. Tests include pass and fail counts when
available. Any failed check yields a nonzero exit code and displays
diagnostics and the log location. Build warnings, including budget
warnings, fail verification.

Select one or more checks with `npm run verify -- quality tests`. The
available names are `lint`, `format`, `quality`, `typecheck`, `tests`,
`build`, and `audit`. Use `npm run verify -- --analyze` to replace the
normal build with the bundle analysis build in the full run. Select
`build` with `npm run verify -- build` or
`npm run verify -- build --analyze` to run the audit and the chosen build.
Other targeted checks can run offline after installing dependencies
unless `audit` is selected explicitly.

`npm run build` and `npm run build:analyze` run the same audit before
bundling. The audit fails if npm is configured for offline mode. If
the registry is unreachable or npm is offline, use `npm run bundle`
or `npm run bundle:analyze` after installing dependencies. Both commands
still check the startup bundle budget. Run the audited build or full
verification once npm can reach the registry.

For a focused test run, use `npm --silent test -- <file>` through the same
watchdog. The `--silent` option suppresses npm's script banner. The watchdog
prints one status line with the test count when available, reports empty
runs and adds diagnostics on failure. Full output and the Vitest JSON
report are saved under ignored `test-results/tests-*` directories. Use
`npm test -- --reporter=verbose` for live output under the watchdog,
`npm run test:raw` for direct Vitest output, or `npm run test:watch` for
interactive reruns.

The watchdog defaults to 45 seconds. The GitHub Pages workflow sets
`TEST_TIMEOUT_MS=180000` for its `Run tests` step to give the full suite
three minutes on the hosted runner. A watchdog timeout exits with code 124.

Full logs and the Vitest JSON report are saved under an ignored
`test-results/verify-*` directory for each run. Use targeted checks while
editing and run `npm run --silent verify` once for the final candidate.
After a fix, rerun the affected checks. Use `npm run --silent verify -- --analyze`
for a final run that includes bundle analysis. Summarize statuses and any
actionable findings, with local log paths for further diagnosis.

## Focused workloads and commit checks

Run `npm run perf` for the focused synthetic reading and sync workloads.
For changes that affect reader or sync performance, run `npm run perf:compare`
locally after the normal checks, with no overlapping checks. The
[performance guide](performance.md) describes the advisory timing comparison,
operation counts and production startup budget. For local Codex usage by commit, run
`npm run telemetry`. See the [usage guide](telemetry.md) for attribution and
coverage. Record the [documentation decision](documentation.md) for each
applicable commit and pass its check before committing.

## Browser checks

After verification builds the app, start `npm run preview -- --host 127.0.0.1 --port 4173 --strictPort`.
Use Firefox by default and Edge when requested or when checking Chromium.
Run grouped assertions for both locales at 390 × 844 and 1280 × 800.
The following function can be passed directly to the Playwright MCP code
tool. Extend it with assertions for the changed behavior.

```js
async (page) => {
  const browser = page.context().browser();
  const failures = [];
  for (const locale of ['en', 'ru']) {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
      const label = `${locale} ${viewport.width}×${viewport.height}`;
      const context = await browser.newContext({ locale, viewport });
      try {
        const tab = await context.newPage();
        const fail = (message) => failures.push(`${label} ${message}`);
        tab.on('pageerror', (error) => fail(error.message));
        tab.on('console', (message) => {
          if (message.type() === 'error') fail(message.text());
        });
        tab.on('requestfailed', (request) => fail(`${request.failure().errorText} ${request.url()}`));
        tab.on('response', (response) => {
          if (response.status() >= 400) fail(`${response.status()} ${response.url()}`);
        });
        await tab.goto('http://127.0.0.1:4173');
        await tab.getByTestId('library-view').waitFor();
        const actual = await tab.evaluate(() => ({
          lang: document.documentElement.lang,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        }));
        if (actual.lang !== locale) fail(`document language is ${actual.lang}`);
        if (actual.overflow) fail('horizontal overflow');
      } catch (error) {
        failures.push(`${label} ${error.message}`);
      } finally {
        await context.close();
      }
    }
  }
  if (failures.length) throw Error([...new Set(failures)].join('\n'));
  return 'PASS library in both locales at both viewport sizes';
}
```

For PWA changes, serve the production build at an HTTPS subpath or a secure
loopback subpath. Wait for the service worker to control the page, then
reload with networking disabled and exercise the affected offline flow.
Keep detailed diagnostics and screenshots under `test-results/` and return
compact results. Capture screenshots when verifying visual behavior or
diagnosing a failure. Close browser sessions and stop the preview server,
then verify cleanup of the processes you started.

## Architecture gate

Run `npm run quality` from the repository root. It analyzes the working tree
without editing it. A passing run can still have known debt. The [Pages
workflow](../.github/workflows/deploy-pages.yml) enforces the same gate.

| Command | Purpose |
| --- | --- |
| `npm run quality:report` | Show every finding, including previous debt and advisory matches. |
| `npm run quality:structure` | Review size, folders, nesting and parameters (Q1). |
| `npm run quality:complexity` | Review complexity and project statistics (Q2). |
| `npm run quality:duplicates` | Compare clone locations and matching functions (Q3). |
| `npm run quality:dependencies` | Inspect dependencies, cycles and unused items (Q4). |
| `npm run quality -- --strict` | Fail on all mandatory findings, including known ones. |
| `npm run --silent quality:report -- --json` | Print a versioned JSON report to stdout. |
| `npm run quality:prune` | After verified improvements, reduce or delete outdated allowances. |

Focused commands filter the full analysis and apply the gate to the selected
group. Use the complete gate before committing. Exit 0 means the selected
gate passed, 1 means violations and 2 means the check could not complete.
Do not commit generated reports. Use the ignored `test-results/` directory
for local comparisons.

## Policy

[Configuration](../scripts/quality/config.mjs) defines the limits. The scan
covers JS/TS source and tests under `src/` and `scripts/`, plus the Vite
and Vitest configs. CSS participates in file and folder limits. Keep local
books, generated artifacts and personal data outside the source tree.

| Rule | Threshold and interpretation |
| --- | --- |
| Q101 | 500 code lines, 1000 in tests, 700 in CSS. Exclude blank and comment-only lines. |
| Q102 | 15 direct source files including tests and CSS. Group by responsibility. |
| Q103 | 100 lines per function, 150 in test files. Test suite containers are exempt. |
| Q104 / Q105 | 6 parameters, 4 levels of block nesting. |
| Q106 / Q107 | Review folders over 5 levels or 15 subdirectories and generic or numbered names. Advisory. |
| Q201 / Q202 | Oxlint classic cyclomatic complexity at most 15 per function. Non-test mean at most 6, including scripts. |
| Q301 | jscpd exact token blocks from 8 lines and 70 tokens, ignoring comments. |
| Q302 | TypeScript syntax tree comparison of function bodies from 8 lines and 70 tokens. Normalizes simple local bindings and parameters, retaining literals, operators and property access names. |
| Q303 | jscpd AST similarity from 90% with at least 70 nodes. Advisory. |
| Q401 / Q402 | No runtime cycle edges or imports from lower layers to components or App. Shared types and utilities must also avoid storage, sync, parsers and workers. |
| Q403 / Q404 | Knip reports unused files, exports, types, dependencies and undeclared packages. Verify dynamic and worker entry points before deleting anything. |

The [metrics adapter](../scripts/quality/metrics.mjs) runs a separate Oxlint
pass so the existing lint gate stays strict. The dependency graph includes
dynamic imports and excludes test modules. See [boundary rules](../scripts/quality/dependencies.mjs)
and [Knip entry points](../scripts/quality/knip.json). A cycle can produce
several edge findings. Clone checks compare application/tooling code and
tests separately. One pair can be reported by multiple detectors. Structural
similarity cannot prove equivalence. Check scope, side effects, cancellation
and error behavior before sharing an implementation.

TypeScript 7 runs both project typechecks and supplies the compiler API for
the dependency graph, function locations, normalized clone checks and parser
version checks. The quality scan batches source files in one native compiler
session and releases each source after collecting locations and fingerprints.
Keep the AST analysis compatible with the existing baseline when updating
TypeScript.

## Reading and reducing debt

The [baseline](../quality-baseline.json) stores only existing mandatory
violations and their measured values. IDs use the rule, relative file and
subject. Repeated findings receive an ordinal and clones include the other
file and a fingerprint. Moving lines alone usually preserves IDs. Renaming,
moving code or changing clone boundaries may produce new IDs. Reduce the
moved code below the limit or remove the duplication before committing.

- `new` and `worse` block the gate. Fix the code and rerun the checks.
- `known` records an existing finding within its allowance.
- `review` is advisory and never receives an allowance.
- `stale` requires `npm run quality:prune`. Review the baseline diff and
  commit the reductions with the fix. Pruning refuses regressions.
- `raised` means an allowance was added or increased against Git. Restore
  the previous allowance and resolve the code issue.

Local comparison uses HEAD. CI uses the PR base commit or previous push SHA.
Manual runs and newly created branches use HEAD. Set `QUALITY_BASE` to a
full Git commit SHA to reproduce a comparison. Missing commits are errors.
Only a base predating both the check and baseline permits initial adoption.
Do not regenerate the baseline or relax checks to make a change pass.

JSON version 1 includes `group`, `limits`, `stats`, `summary`, rule `counts`,
`findings`, baseline `changes` and `failed`. Each finding includes `id`,
`rule`, `file`, `line`, `subject`, `value`, `limit`, `allowance`, `status` and
`action`. Clones and edges include `related` locations. Tool failures return
`version`, `failed` and `error`. Compare IDs across reports, not line numbers.

## Parser output compatibility

Each quality command also checks the [parser counters](../src/parsers/core/versions.json)
before scanning or pruning. It uses the same Git base as the debt check.
The [checker](../scripts/quality/parserVersions.mjs) reads the BookFormat union
and graph from each revision and runs the current resolver on both. Removing
a counter or format, lowering any counter, or reducing a total by changing
dependencies fails the command even if other counters rise. A base from before
the graph must provide its legacy numeric PARSER_VERSION. Missing data and
invalid references fail closed. No baseline allowance can bypass this check.
For format changes, run `npm test -- src/parsers/tests` for the discovery,
lifecycle and version suites, then verify the final candidate. Include
`-- --analyze` in the verification run when changing lazy chunks.
See the [version rules](books.md#parser-output-versions) and the
[format checklist](books.md#adding-a-format).

## Reader integration tests

Before dispatching a synthetic window scroll, wait for the real listener to
register and for the chrome measurements the assertion depends on. Preact
commits the chapter viewport and measures chrome in layout effects, then
registers the scroll listener in a passive effect. The mobile chrome tests
observe window listener registration with a call-through spy and check the
offset immediately after each event.

## Requests for staged work

Give the agent one stage, its outcome, constraints, useful locations and a
stopping point. Replace the examples with the relevant rule and plan IDs.

1. **Tighten control.** “Measure the impact of reducing Q201 from 15 to 12.
   Show newly affected functions and propose regression fixtures. Keep the
   active threshold and baseline unchanged until the new violations are fixed.”
2. **Triage.** “Generate the JSON report. Review Q301–Q303 in the reader.
   Group overlapping reports, inspect both callers, identify false positives
   and rank fixes by risk and benefit. Do not change files.”
3. **Plan.** “Record the goal and verification checklist in PROGRESS.md.
   For complex reader changes, include card IDs, outcomes, constraints,
   prerequisites and measurable acceptance. Have one reviewer check the
   complex plan for completeness and consistency and resolve findings.”
4. **Execute.** “Give the worker the next eligible card and a short handoff.
   Reuse the worker for sequential cards. Verify affected reading modes and
   prune proven reductions. Review the full diff, verify the final candidate
   once and record the result. Resolve the documentation decision and clear
   PROGRESS.md when the plan is complete.”
5. **Enforce.** “Once the preview shows no new blockers, enable the agreed
   threshold, test both sides of the limit, update this guide and verify CI
   commands without increasing any allowance.”
