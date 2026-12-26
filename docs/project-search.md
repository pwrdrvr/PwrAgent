# Project Search

Project search finds code, symbols and prose in one project and cites each match by path and line range. Operators use **Files** on the Search screen. Agents use the `project_search` tool.

Read this before changing its ranking, its scope rules, or the measurement below.

## How a search runs

1. Main resolves the scope to a folder it already knows. The renderer sends a project key or a thread id, never a path. An agent may pass a directory, but only one inside its thread's folders.
2. `git ls-files` lists tracked and unignored files. A worker reads each once and counts the query's terms.
3. The worker ranks files, splits the best ones into passages, and ranks those by text (BM25). It also finds declarations whose name is exactly a symbol in the query.
4. If a local embedding model is ready, up to 128 passages are embedded and compared with the query.
5. `fuseProjectSearch` merges the lists by reciprocal rank. Exact symbol matches always come first.

The ranking is pure and lives in `packages/owner-core/src/project-search-ranking.ts`. File access lives in `apps/desktop/src/main/project-search/`.

There is no index. Nothing is written to disk or to SQLite, and vectors are discarded after each search. PWR-924 owns a persistent index and the consent for it.

## What a match contains

- the path, and first and last line of the passage
- a hash of the file as it was read, so a caller can tell when a citation is stale
- an excerpt with its own line numbers
- the reason for the match: exact symbol, text rank with the matched terms, meaning rank with the similarity
- other places that hold the same text, up to five

The response also reports how many files were scanned and whether matching by meaning ran. If it did not run, the response says why.

## Scope

- Links are not followed: a file's resolved path must equal its listed path.
- Ignored files, dependencies, bundles, lockfiles, binaries and credential files are never read.
- PwrAgent's private storage is refused.
- Only a local embedding model is used. Project text is never sent to a hosted one.
- The tool belongs to the `thread_inspection` catalog and uses the agent embedding gate. Contained Outposts do not get it by default.
- Peers are not supported. The Search screen shows only threads for a remote machine.

## Limits

| Work | Limit |
| --- | --- |
| Files listed for the scan | 30,000 |
| Bytes and time for the scan | 768 MB, 10 s |
| File size | 4 MB |
| Files read and split into passages | 240, 48 MB |
| Passages ranked by text | 60 |
| Passages compared by meaning | 128 |
| Time for matching by meaning | 10 s |
| Results | 10 by default, 30 at most |
| Searches at once | 2 |
| Whole search | 30 s |

Up to half of the 128 passages are the best text matches. The rest are spread over the files that were read, and those files were picked by the words in the query. On a large project, a passage in a file that shares no words with the query is missed. A persistent index would remove that limit.

## Measuring

```sh
node scripts/project-search-eval.mjs                       # text and symbols
node scripts/project-search-eval.mjs --llama-server PATH --model PATH   # adds hybrid
node scripts/project-search-eval.mjs --set heldOut
```

Queries and expected files are in `scripts/project-search-eval.json`. Tune against `tuning` only. Once a held-out result has shaped a change, that set is no longer held out and needs new queries.

### Results on 2026-12-25

This repository, about 10,400 eligible files and 156 MB scanned. M5 Max, BGE small. Cells count queries whose expected file was in the top results.

Tuning set, two serial passes. The host was shared, with a load average of 19 to 34, so the timings are high and p95 is noisy.

| Queries | Matching | Top 1 | Top 5 | Top 10 | MRR | p50 | p95 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Symbol (10) | text | 10 | 10 | 10 | 1.00 | 1.36 s | 2.18 s |
| Symbol (10) | hybrid | 10 | 10 | 10 | 1.00 | 1.46 s | 4.07 s |
| Code (11) | text | 7 | 8 | 10 | 0.70 | 1.29 s | 1.98 s |
| Code (11) | hybrid | 7 | 10 | 10 | 0.70 | 1.89 s | 6.82 s |
| Prose (13) | text | 4 | 9 | 10 | 0.49 | 1.08 s | 1.52 s |
| Prose (13) | hybrid | 6 | 10 | 11 | 0.57 | 1.72 s | 2.47 s |

Held-out set, run once after tuning ended:

| Queries | Matching | Top 1 | Top 5 | Top 10 | MRR |
| --- | --- | ---: | ---: | ---: | ---: |
| Code (8) | text | 4 | 6 | 6 | 0.59 |
| Code (8) | hybrid | 4 | 6 | 6 | 0.63 |
| Prose (8) | text | 0 | 3 | 5 | 0.14 |
| Prose (8) | hybrid | 0 | 4 | 5 | 0.19 |

The held-out set is small and clearly harder, above all for prose. Treat the tuning numbers as optimistic.
