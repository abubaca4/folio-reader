# Documentation decisions in code commits

Install the local Git hook from the checkout.

```sh
npm run hooks:install
```

The installer uses the repository's `core.hooksPath` setting and reports an
existing setting or hooks directory with user hooks. To integrate the check
into an existing `commit-msg` hook, invoke
`node scripts/docs-verdict.mjs --commit-msg "$1"` and propagate its exit code.

Commits that change app source, public assets, project scripts, Git hooks,
CI or build configuration need exactly one `Docs-Impact` trailer and one
`Docs-Reason` trailer. Add both at the end of the commit message, after a
blank line. Use a reason specific to the change, with at least three words
and twelve letters or digits.

| Docs-Impact | What to provide |
| --- | --- |
| `updated` | Stage an added or edited Markdown guide in `docs/` or the repository root and describe the update. |
| `already-covered` | Identify the existing documentation that covers the change. |
| `not-required` | Explain why the change leaves the documented behavior and workflows accurate. |

```text
fix: retain the queued book position on close

Docs-Impact: updated
Docs-Reason: Document the close and retry behavior in the cloud sync guide.
```

The hook checks the Git index, so edit and stage the guide before committing.
Edits to `PROGRESS.md`, deleted guides, permission-only changes and exact
renames do not satisfy `updated`. Documentation-only commits skip the check.
With an empty staged diff, the hook checks HEAD's changes because a
message-only amendment can replace its trailers. This also applies to an
explicitly empty commit. With staged changes, the hook checks the index.
For a staged amendment, the workflow checks the full replacement commit.

The [documentation workflow](../.github/workflows/documentation.yml) checks
individual commits introduced on pushes and pull requests for `main` and
`master`. The history check starts at the tracked hook's introduction and
continues on its descendants. It skips merge commits, including merge-only
changes, and checks their introduced non-merge commits. For a newly created
protected branch, the workflow uses the default branch as the base. Creation
of the default branch itself uses the hook's introduction as the boundary.
Missing Git revisions fail the check. Fetch the exact revision and retry.
Run the same check locally with `npm run docs:check -- --range <base> <head>`.
