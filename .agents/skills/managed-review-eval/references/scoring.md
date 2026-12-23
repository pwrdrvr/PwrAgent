# Scoring and aggregation

`pnpm eval:review:score` reads the cohort, arms and cases from the `run-meta.json` that `pnpm eval:review` wrote. Pass the candidate source checkout as `--repo` when it is not the current one. Preparation resolves absolute finding paths against the reviewer checkout recorded in each cell and reads the pinned Git diff from the source checkout. It can score archived results after the reviewer checkouts are removed. Preparation requires completed structured results for every cell. A smoke run on a development cohort is scored on the cases it ran. Blind cohorts reject a subset.

Baselines must have a verified original review range with provenance. On development cohorts, `--allow-legacy-baselines` allows exploratory scoring of historical cases and labels the results provisional. Blind scoring requires verified baseline ranges and matching merge-base and head metadata in every candidate cell; results written by the [isolated reviewer runner](isolated-runner.md) preserve both fields and score identically on the controller side after ephemeral workspaces are deleted.

```bash
run=evals/runs/dev-1-candidate
pnpm eval:review:score -- --run "$run" --judge-provider jev --allow-legacy-baselines
```

Preparation uses the same pinned merge-base-to-head range as the reviewer, writes anonymous holistic findings, and splits serialized chunks at 37 KiB. An input that exceeds the limit on its own requires a decision about what evidence to include before scoring.

## Invoke Decision batches

Use PwrAgent's built-in `decisions_invoke` tool. `--judge-provider` accepts `jev` (the default), `local`, `openai` or `default`. Keep that choice fixed across comparisons. To score without an interactive agent, add `--mode direct`, which runs the batches from the command line and then aggregates. Direct mode needs `jev`, `local` or `openai`, because `default` reads PwrAgent Settings. Coordinate provider usage with the operator before invoking batches. The selected provider receives the evidence.

1. Discover `decisions_invoke` through PwrAgent tool search. The connected owner must advertise `inputsFile`, `outputFile`, and `inlineResults`. If those fields are missing, keep the prepared files for a session connected to an updated owner.
2. Read the `pending` list that the command printed. It contains definitions and file paths. The case evidence and answers stay in files.

3. For each `pending` entry, call `decisions_invoke` with its `arguments` object. Each call uses one file-backed batch with `inlineResults: false`. Keep the input and output paths in the active thread workspace, scratch directory, or temporary directory. During blind scoring, keep the contents of those files out of the tuning context.
4. Run the command again with `--skip-prepare` to record the finished batches and aggregate. This checks the input and definition hashes, provider, and answers before creating `decision-batches-summary.json`. If batches remain, the command prints them instead of aggregating. Output filenames include both hashes, so changes to evidence or definitions get new batches.

   ```bash
   pnpm eval:review:score -- --run "$run" --judge-provider jev --skip-prepare
   ```

## Aggregate and interpret

Aggregation checks the prepared cohort and result file digests and requires a successful answer set for every expected index. Prepare batches again after changing the cohort or rerunning a cell. Missing or mismatched chunks, failed items, and unanswered judgments make the scorecard incomplete.

For blind cohorts, read only `aggregates` and `decisionScoring` from `eval-matrix-summary.json`. Compare addressed recall by baseline reviewer, declined-finding repetition, concrete-defect rate, holistic quality, candidate-ledger drop rate, and latency. Keep the cohort and judging definitions fixed across comparisons. Precision excerpts are limited to one file, so multi-file findings can lack important context.
