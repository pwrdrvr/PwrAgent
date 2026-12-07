# Codex single-turn history on first open

On Codex CLI 0.174.0, deferring successful command output approximately halved local first-open time for the 4 MiB case. The extra list request added 879 response bytes on the 64-byte control, where median latency differed by 0.02 ms. The desktop viewer opts in on bounded initial transcript reads. The owner probes up to two turn headers. When the requested page contains one completed turn, it lists that turn's items with `deferOutput: { commandExecution: true }`. A multi-turn page takes one additional metadata request and then uses the bulk pager.

## Measurements

Medians of 12 paired first opens on the same Apple Silicon host, December 7, 2026. Each cell gives the baseline and then the implementation. The baseline was built from commit `36ef3407a`.

| Successful command output | Provider response bytes | Local display JSON bytes | Local first open (ms) | Remote display first open (ms) |
|---|---:|---:|---:|---:|
| 64 B | 4,090 → 4,969 | 2,803 → 3,209 | 4.66 → 4.68 | 3.87 → 3.97 |
| 1 MiB | 1,125,939 → 80,345 | 1,122,912 → 75,600 | 8.47 → 7.18 | 10.95 → 6.19 |
| 2 MiB | 2,182,947 → 90,953 | 2,178,064 → 83,024 | 11.30 → 7.04 | 17.53 → 6.99 |
| 4 MiB | 4,296,963 → 112,169 | 4,288,368 → 97,872 | 17.09 → 8.69 | 29.70 → 8.37 |

| 4 MiB stage | Local baseline → deferred | Remote display baseline → deferred |
|---|---:|---:|
| Owner response decoding, normalization and display projection | 4.12 → 1.26 ms | 18.20 → 1.21 ms |
| Display payload | 4,288,368 → 97,872 B | 20,562 → 25,045 B |
| Structured clone | 0.59 → 0.10 ms | 0.08 → 0.08 ms |
| Renderer row projection | 0.060 → 0.047 ms | 0.061 → 0.046 ms |
| Projected rows | 3 → 3 | 3 → 3 |

A five-turn control with 64 KiB per turn measured the cost of discovering that the bulk path was needed. The probe added 809 wire bytes and moved median local first open from 7.42 to 7.64 ms (12.84 to 14.32 ms in the first run). Both arms delivered 331,964 display bytes and five rows.

The existing remote display already strips large command bodies after normalization and hashing. Native omission saves that owner work. The remote viewer receives slightly more metadata for expansion and retains failure diagnostics.

## Method

A deterministic loopback Responses provider drove a real App Server in an isolated Codex home. Each measured thread had one settled turn with distinct successful commands, a command that printed a diagnostic and exited 3, a genuinely silent command, a plain-text MCP result and a final answer. The large cases had 16, 32 and 64 commands with 64 KiB of saved output apiece and one 64 KiB MCP result. All reads used App Server RPCs.

Each arm used a fresh, initialized App Server and an uncached owner/viewer read, with warm filesystem cache. After one warm-up pair, the order alternated each pair. The harness called the production Codex client history pager over stdio, projected the transcript display in the owner, structured-cloned the result, and called the production renderer row projection. It used an initial limit of five. Provider bytes include response envelopes for metadata and pagination. Owner time includes response JSON decoding and time outside the RPCs. Independently calculated stage medians do not sum to the total.

The first-open timings in the table end at projected rows. They exclude CLI initialization, unrelated registry and SQLite work, network transit and Electron paint. The remote arm exercises the remote display policy on the same host. Timings are observational. The regression tests assert response size, request count, state and content.

## Browser first open

A separate headless Chromium run mounted the real desktop `TranscriptList` from the renderer layout fixture. It fetched the 4 MiB case through a loopback HTTP bridge to the initialized owner. Each sample started with an unmounted transcript, forced layout after the React commit, and verified that the mounted DOM contained the final answer. The bridge uses JSON and differs from Electron IPC. The 12 paired samples alternated order after warm-up.

| Median latency | Baseline | Deferred |
|---|---:|---:|
| React mount and layout, after receipt | 2.70 ms | 2.65 ms |
| Fetch start through mount and layout | 37.35 ms | 12.70 ms |
| Fetch start through two animation-frame callbacks after mount | 66.50 ms | 33.35 ms |

An earlier set of 12 pairs measured 42.40 → 14.95 ms through mount and layout and 2.80 ms for the mount itself in both arms. Most of the visible gain came before the React mount. The animation-frame measure includes frame scheduling and is not an Electron compositor trace.

## Expansion and compatibility

The cached replay carries the omission flag and activity reference. Codex retains the saved output. Expansion resolves self-contained groups of up to 100 command/MCP items with `thread/items/read`. Larger or heterogeneous groups use the complete single-turn pager. Sustained hover or focus leaves native command output deferred. A failed or incomplete detail read offers a retry. A genuinely empty command keeps its empty state.

In the exploratory 4 MiB trial, enabling both native deferral flags further reduced provider traffic from 112,169 to 46,669 bytes by removing the successful 64 KiB MCP result. MCP output stays inline at the protocol boundary because PwrAgent also extracts images and browser metadata from text-wrapped MCP results. Failed commands retain their exit code. A collapsed remote display can send the last 1,024 UTF-8 bytes of a diagnostic, including the truncation marker, and expansion restores the saved output. Older CLIs use the existing pager, including the legacy turn-item method fallback. Searches and unbounded data reads continue to request complete history.

A local seeded model exercised 200 histories and 487 activity groups across item-page boundaries, repeated command labels, read/search/list actions, mixed failures, empty outputs and groups over 100 items. All 730 omitted command outputs and 270 failure diagnostics matched their source items after expansion.

## Verification after rebase

A fresh run against main at `3a63dd13c` repeated the 4 MiB comparison on CLI 0.174.0 with 12 alternating pairs after warm-up. Local provider traffic fell from 4,296,963 to 112,169 bytes. Median owner work fell from 5.01 to 2.00 ms locally and from 20.30 to 1.54 ms with the remote display policy. Local first open through row projection fell from 22.91 to 12.98 ms. The separate Chromium run measured 41.75 to 13.85 ms through mount and layout, with 2.80 ms spent mounting and laying out the rows in both arms.

The expansion probe opened groups of 101 commands concurrently in the same turn, with commentary separating the groups and 100 items per page. Every output was checked against its source command. The owner now shares the page walk and activity lookup index until that read settles. Reopening after settlement reads fresh pages.

| Groups opened together | Item-page requests before | Item-page requests after |
|---:|---:|---:|
| 2 | 6 | 3 |
| 4 | 20 | 5 |
| 8 | 72 | 9 |

A second probe repeated a cursor before the final command arrived. Both waiting expansions previously reported success with a partial group. Both now report a read error, and a retry after the cursor recovers returns all three outputs.
