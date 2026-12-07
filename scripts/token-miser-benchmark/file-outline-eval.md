# One-shot file outline evaluation

Claude Sonnet 5.5 used the optional outline in **0 of 3** one-shot code questions. When instructed to use it, Claude made 23 successful outline calls across six runs. Against six paired baselines, guided runs returned 17.6% fewer tool-result bytes and used 11.1% less at list prices, with 21 more tool calls and six more distinct assistant messages. Both arms met 15 of 18 criteria according to the blinded decision model.

## Cases and controls

A PwrAgent decision model screened 27 recent PwrAgent prompt/title excerpts, drawn from 26 Antigravity openings and one Claude follow-up. It classified 14 as implementation work, five as local questions, five as external and three as other. Of the five local questions, two needed other repositories or live diagnostic evidence. The remaining three had checkable answers on pinned source trees.

| Question | Source revision | What the answer had to establish |
| --- | --- | --- |
| Do file tooltips remove the thread worktree prefix? | `8fa2684e7` | Whether the prefix remains, a concrete tooltip code path, and how hover text differs from a relative label |
| Why did Token Miser log a timeout, cancellation, unknown notification and a later routing decision? | `9ef858cff` | The 10-second deadline and digest fallback, the later over-cap gate decision, and how the snapshot handles `thread/closed` |
| Can the operator disable auto-folding of the Settled section? | `812c7bff5` | Availability of an operator setting, the two-minute idle condition, and evidence from wiring or settings |

The tooltip case used the original text without its two screenshots. The timeout case retained diagnostic values and replaced thread IDs. The Settled follow-up supplied the omitted subject in one clause. These are text-only replays on historical source snapshots. The timeout snapshot already includes recognition of the notification mentioned in the older log.

Each fresh Claude Code 2.1.332 process ran `claude-sonnet-5-5` at medium effort and received the same case text. Baseline had Read, Glob, Grep and ToolSearch. Optional added the stdio MCP tool with its ordinary description. Guided also asked Claude to use the outline to select a range once it located a relevant file. A one-shot here means one operator message followed by as many model/tool turns as needed to answer.

The first baseline/optional pair ran baseline first for tooltips and Settled, optional first for timeout. Once all three optional runs had ignored the tool, all three cases received a guided run. A second pass ran guided first and baseline second on each snapshot. Cases ran concurrently. Each arm within a case had a fresh session, and the provider prompt cache was left enabled. The three optional results have a smaller denominator than the other arms.

## Measurements

| Arm | Runs | Outline calls | All tool calls | CLI `num_turns` | Assistant messages | Tool-result text bytes | Sum of session seconds | List-price USD | Judge criteria |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | 6 | 0 | 74 | 80 | 32 | 476,715 | 158.88 | 1.19483 | 15/18 |
| Optional | 3 | 0 | 31 | 34 | 17 | 215,917 | 73.13 | 0.55876 | 8/9 |
| Guided | 6 | 23 | 95 | 101 | 38 | 392,643 | 163.52 | 1.06209 | 15/18 |

| Paired case (two runs per arm) | Baseline USD | Guided USD | Change |
| --- | ---: | ---: | ---: |
| Tooltips | 0.4889 | 0.4083 | −16.5% |
| Timeout | 0.3801 | 0.3734 | −1.8% |
| Settled | 0.3259 | 0.2803 | −14.0% |

Across these traces, CLI `num_turns` equaled tool calls plus one final answer per session. Grouping streamed assistant events by `message.id` captures batching. The 23 outline calls appeared in nine assistant messages. Each guided session also made one successful ToolSearch for the exact outline tool, batched with Grep. Guided sessions used five fewer Greps (35 vs 40) and three fewer Reads (31 vs 34). These changes account for all 21 additional tool calls.

Every outline call returned symbols. None failed validation or retried the same arguments within its session. Three results offered a next page and Claude requested none. On both tooltip runs Claude requested an unfiltered outline of `ThreadMarkdown.tsx`. Replaying it at the pinned revision returned 4,062 bytes on page one, before the relevant helper. Passing `query: "tooltip"` returned only `2092-2103 function localFileLinkTooltip` in 92 bytes including the header.

The timeout repeat cost slightly more with guidance ($0.1868 vs $0.1803). Guided runs created fewer cache tokens (191,916 vs 229,237) and read more cached tokens (609,737 vs 489,835). Output was similar (23,330 vs 22,877 tokens). Prices come from the CLI's per-model usage with `costBasis: list`. Byte counts sum UTF-8 tool-result text from the CLI stream and exclude prompts, tool schemas and protocol framing. Model usage includes those costs. The optional runs demonstrate that costs vary even when the agent never calls the extra tool.

A separate PwrAgent decision batch scored each final answer on three case-specific criteria against facts checked in the pinned sources. It received the answer and a single criterion, in shuffled order, without arm labels, trajectories or costs. Scores count probabilities of at least 0.5. Screening and 45 grading decisions together cost an estimated $0.004734. The raw grades are retained above. Spot checks found false negatives on the tooltip question, including a baseline answer citing the relative label and raw hover title at the same diff-header element. Equal scores on this small sample do not establish equivalent answer quality across workloads.

## Replay another prompt

Install the workspace dependencies and use an authenticated Claude CLI. Export an immutable source snapshot outside the development checkout, without Git history, any answer keys or previous results. Keep private prompts and event streams outside Git. The original exports included `apps`, `packages`, `docs`, `scripts`, `AGENTS.md`, `ARCHITECTURE.md` and `README.md`.

```sh
python3 scripts/token-miser-benchmark/replay-file-outline.py baseline "$snapshot" < "$prompt_file" > "$private_dir/baseline.jsonl"
python3 scripts/token-miser-benchmark/replay-file-outline.py optional "$snapshot" < "$prompt_file" > "$private_dir/optional.jsonl"
python3 scripts/token-miser-benchmark/replay-file-outline.py guided "$snapshot" < "$prompt_file" > "$private_dir/guided.jsonl"
```

Check that the final `result` event reports success. Use its `modelUsage`, `num_turns` and `duration_ms` for cost and session totals, and count assistant `tool_use` blocks for actual uptake. Reverse run order on repetitions. Keep graders blind to arm and cost, and check disputed grades against source.
