# Measuring PWF3 history reads

Use the same sequence of explicit reads before and after a history change.
The probe exercises the desktop remote backend, authorizing owner, history
projection and encrypted sessions in one process. A synthetic provider supplies
the rows. No installed device or account is involved.

Reserve [local CPU capacity](local-cpu-checkout.md), then run the probe from
the repository root.

```sh
PWRAGENT_MEASURE_HISTORY=1 pnpm exec vitest run --config vitest.workspace.mts \
  --maxWorkers=4 --silent=false --reporter=verbose pwf3-history-wire-measurement.test.ts
```

## Reading the results

Each append adds one new 16 KiB assistant message to the same running turn
and triggers a read. The independent source list must match every returned
entry in order. The reports at 16, 32 and 64 are cumulative. The unchanged
reopen starts a fresh measurement. The settled run uses a separate graph.

* `newBytes` is the known input. The probe calculates `repeatedBytes` only
  for this append-only workload. Production telemetry never retains text,
  content hashes or inventories to estimate uniqueness.
* `viewerPayload` and `gatewayPayload` measure decoded Lane 2 success payloads
  received at each hop. `viewerRecords` and `ownerRecords` measure all
  return-direction writes at the encrypted transport after setup. On a
  direct link the probe reports that link once. Compare the repeated and
  variable ASCII runs to see how compression affects these counts.
* `lastReadMs` measures the last backend call through reconstruction. It does
  not measure screen paint, mobile radio delay or how often a UI refreshes.

## Diagnosing a running host

Compare two snapshots of `get_federation_telemetry` with counters included.
`pwf3Counters.history` totals are process-wide, with zero counts omitted.
Use an isolated workload if you need attribution. Older hosts omit this group.

| Observation | Meaning |
| --- | --- |
| `viewer.latest`, `viewer.earlier`, `viewer.joined` | Desktop reads requested and callers that joined an existing read |
| `viewer.warm`, `viewer.cold` | Presence of a latest-page entry on the current viewer session at read start. A hit still requires owner validation. |
| `viewer.install`, `viewer.reset` | First accepted snapshot for a native thread subscription and subsequent reinstalls on that subscription, even when the cursor stays the same |
| `viewer.legacyReset` | A previously established compatibility stream changed epoch. First and duplicate acknowledgements do not count. |
| `viewer.retry`, `viewer.reconnect` | Snapshot retry and retry on a re-resolved route |
| `viewer.disconnect`, `viewer.deadline` | Desktop read attempts returning 770 or 260 |
| `provider.calls`, `provider.rows` | Owner snapshot calls and rows in the accepted provider pages, before filtering, including lookbehind |
| `capture.live`, `capture.cached`, `capture.busy` | Live owner builds, satisfied index lookups and concurrent capture budget refusals |
| `head.*`, `earlier.*`, `gap.*` | Owner projection counts for latest, earlier and interior pages. `textBytes` counts UTF-8 content and `entryBytes` counts encoded entry metadata. These count selections before transport admission. |
| `tooLarge.*` | Local 1026 guard at provider, raw row reservation, entry header or record, turn index, page selection, response encoding, gap assembly, viewer accumulation or media |

The two endpoints can have different evidence. A viewer can see a 1026
reply before it receives a page. Check the owner counters to distinguish raw
capture from indexing. A cached owner projection can avoid a provider read
while still sending a full page. The counters create no durable writes.
