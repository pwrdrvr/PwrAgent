---
name: loc-accounting
description: Count and compare repository lines of code with loccount, using Git-tracked files and product, test, documentation, generated, and vendored breakdowns. Use for LOC reports and historical comparisons.
---

# Repository LOC accounting

Produce a reproducible, read-only snapshot of the requested repository. Use
Eric S. Raymond's [loccount](https://gitlab.com/esr/loccount) source-line
count (SLOC) as the default; use another metric when the user requests it.
LOC and test-to-product ratios measure size, not feature completeness, test
coverage, quality, or engineering effort.

## Pin and select the input

- Record the full commit and short `HEAD`, repository path, tool versions, and
  whether a requested remote tip was actually verified. A local `origin/main`
  is only the last fetched tip. Do not fetch, switch branches, or modify a
  checkout without authorization.
- Use tracked paths from the requested commit. Prefer a clean checkout whose
  index matches that commit; do not silently include untracked or dirty files.
  A temporary `git archive` snapshot can isolate content, but archive
  attributes, symlinks and submodules can change what gets counted. Record the
  method and any missing paths. Do not use another thread's worktree.
- Exclude lockfiles (including nested `pnpm-lock.yaml`, `package-lock.json`,
  `yarn.lock`, `bun.lock*`, `Cargo.lock`, `Gemfile.lock`, `Pipfile.lock`,
  `poetry.lock`, `uv.lock`, `composer.lock`, and `go.sum`) and generated
  `THIRD_PARTY_LICENSES`. Report exclusions. Check for other lockfile formats.
  Account for gitlinks explicitly: distinguish tracked vendored trees from
  submodules, and say whether submodule contents were included or unavailable.
- By default report the total tracked selection and classify documentation and
  third-party or generated material separately. When the user asks to exclude
  them, state that scope and still identify substantial excluded material.
  Adapt to the repository: for example, `.repos/` in a t3code snapshot held
  vendored reference trees, but do not assume another checkout has the same
  layout. Inspect `Vendor/` and other third-party paths outside that directory.

## Count and classify

Use `loccount` from PATH (on the operator's Mac it may be at
`~/.local/bin/loccount`) and record its version. If it is unavailable, report
the blocker rather than silently switching tools. Do not install or update it
without the appropriate authorization.

Count the selected tracked paths in one invocation with `loccount -k -i
--no-duplicates -- <paths>`. The `--` prevents paths beginning with `-` from
being parsed as options. The explicit paths and `-k` avoid repeated Git
lookups; `--no-duplicates` is comparable to the earlier reports' duplicate
policy. Loccount's own default counts all copies. Check the operating system's
argument limit first: do not split the list into invocations and sum them,
because that loses global duplicate handling. If the list is too large, use
directory mode on an isolated tracked-file snapshot with the same exclusions,
and report its differences. Check for filenames that the chosen output format
cannot represent unambiguously.

In loccount 2.29, `-i` emits per-file text records with path, language, SLOC,
and LLOC separated by colons; parse from the right and validate paths and
numbers against the selection. Even with `-j`, `-i` emits text, not JSON.
Derive the total, languages, and exclusive categories from the same per-file
run so duplicate selection cannot silently change the subtotals. Capture and
summarize scanner errors and warnings, including successful exits, and report
unknown or skipped files. Loccount can skip hidden paths, README files,
symlinks, and generated files. Do not describe an incomplete count as exact.
Loccount does not report comment or blank totals. Its LLOC support is
language-specific; never present a partial LLOC sum as the whole project's
logical-line count.

Classify paths against the repository's actual layout, inspecting large and
ambiguous entries. Make the buckets mutually exclusive and report precedence
where paths overlap:

- Product source: split the desktop main, renderer (including CSS), preload,
  shared/native code, and each workspace package as applicable. Keep test and
  non-product support files out. Report substantial data such as translation
  JSON separately if it materially affects the product subtotal.
- Unit tests and test support (`*.test.*`, `*.spec.*`, `__tests__/`,
  `test-support/`, and repository-specific test kits and testing packages),
  with E2E/integration tests separately. Explain whether fixtures are included.
- Design artboards, scripts and CI, Markdown/docs, and other substantial
  fixtures, generated code or vendor files. Documentation inside test or
  design paths requires an explicit precedence, especially when excluded.

Report files and SLOC per language, category counts and paths, and the
test/product ratio using the stated test and product buckets. Identify large
generated or vendored files included or skipped by loccount; count SQL
migration versions when meaningful, distinguishing an initial schema from
subsequent migrations. Explain changes in methodology before comparing with a
past result. Preserve snapshot-specific results as dated evidence, not as
current repository facts.

## Optional cloc comparison

Use `cloc` only when the user explicitly requests it, such as to compare with
an earlier cloc baseline. Keep the tools' counts labeled separately and do not
assume their inputs or classifications match. `cloc` can be slow or time out;
capture diagnostics even when it exits successfully and report omissions.

For a requested comparison, use the same pinned tracked selection and one
`cloc --list-file=<list> --by-file --csv --csv-delimiter=<delimiter>
--report-file=<report>` run. Choose a delimiter absent from the paths and
language names. `cloc` may emit unquoted filenames; split data rows on the
literal delimiter, validate fields and reconcile to SUM. List files are
line-delimited, so detect filenames with newlines. Keep default duplicate
handling to compare with earlier Pwr suite cloc reports. Do not combine its
comment counts or per-file categories with loccount totals.

## Comparisons and reporting

Lead with a compact snapshot: repo and commit, total, product/test/E2E split,
ratio, and change from a comparable earlier snapshot. Follow with the requested
language and bucket tables, explicit exclusions and material limitations.
PwrGit, PwrSnap, PwrRoute, t3code and OpenClaw may be useful comparison points
when relevant to the user's question, but use verified commits and matching
scope, and do not infer completeness or coverage from LOC. If asked to judge
completeness, compare actual capabilities separately and cite the evidence for
each project. Never treat a historical number or prior layout as current
without checking.
