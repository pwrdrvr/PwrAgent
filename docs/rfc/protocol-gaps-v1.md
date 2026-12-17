# PwrAgent Federation & Navigation Protocol Gaps, Asymmetries & Hardening Register (v1/nav-v2 → v3)

```text
Document:       protocol-gaps-v1 (Companion to pwragent-federation-protocol-v3.md)
Status:         Historical audit (12 P0, 10 P1, 6 P2) with native cutover gates below
Cutover Plan:   Native-only PWF3 before default auto in 1.6.x, standalone removal in 1.7.0
Baseline SHA:   889676ad885f8983354c40c80fa6392537532f87 (apps/desktop v1.6.22)
Scope:          Audit of packages/shared/src/contracts/{federation,navigation}.ts,
                packages/federation/src/**, packages/owner-core/src/**,
                packages/sqlite-storage/src/**, apps/desktop/src/main/{federation,app-server}/**,
                apps/desktop/src/shared/**, and apps/desktop/src/renderer/src/**
Sibling Refs:   Dormer DRM1 (dormer/docs/rfc/protocol-gaps-v1.md, dormer-protocol-v1.md,
                             dormer/docs/security/nearby-pair-and-lock-audit.md)
                Riser QUIC  (riser/docs/PROTOCOL.md, draft-riser-ssh-over-quic-00.adoc,
                             riser/docs/QUIC_TLS_CERT_VALIDATION.md)
                t3code      (t3code/docs/internals/{04_environment-auth,05_remote,06_t3-connect,09_connection-runtime}.md,
                             t3code/packages/contracts/src/{auth,baseSchemas,orchestrationV2IdTable,rpc}.ts)
```

## Purpose

This register catalogs every structural wire-format defect, security/cryptographic gap, schema bloat failure, byte-budgeting inconsistency, error-handling anti-pattern, and scalability hazard uncovered while auditing PwrAgent's baseline Federation v1 (`FEDERATION_PROTOCOL_VERSION = 1`) and Navigation Query v2 (`NAVIGATION_QUERY_PROTOCOL_VERSION = 2`) protocols to author [`pwragent-federation-protocol-v3.md`](pwragent-federation-protocol-v3.md) (`PWF3`).

The audit was triggered by recurring production failures across multi-repository federated deployments:
- `[navigation_item_too_large]` failures on remote threads with 17+ linked repositories blowing the 252 KiB selected-detail budget due to unpaged, 5×-duplicated Git branch arrays in `workspaceDirectories`.
- Viewer-stamped `thread.federation` carrying 77 string capabilities (~2.2 KiB per stamp) silently overflowing owner-computed 252 KiB budgets on detail, queue, and page reads.
- Quadratic `O(k²)` JSON serialization loops in queue projection, project pagination, and jump search.
- Window-delta bailouts on near-budget remote pages (permanently disabling delta compression on the very largest pages that need it most).

Where our sibling PwrDrvr protocols (**Dormer DRM1**, **Riser `riser-ssh/1`**) and peer agent-workspace architecture (**`t3code` `OrchestrationV2`**) already encountered and eliminated the same classes of failure, each finding cross-references the relevant design lesson.

---

## 1.6.x status at `c39327baf` and `9e206c5bd`

The [pre-freeze review](https://linear.app/pwrdrvr/document/pwf3-pre-freeze-review-desktop-payload-adoption-gateway-compatibility-4eec203ac1ef) audited `c39327baf`. Source inspection at `9e206c5bd` confirms the separation below. The transport shipped. Desktop application adoption remains incomplete. Legacy remains the default. The operator reported graph failures on 1.6.27. The source audit did not reproduce them or measure traffic. Counts and proposed resolutions below describe the original baseline. The [normative RFC](pwragent-federation-protocol-v3.md) controls current requirements.

| Area | Evidence at review | Remaining gate |
|---|---|---|
| Transport and grants (P0-1/2/6/8/9) | Authenticated carrier, bounded mux, deterministic codec, typed errors and profile checks exist. Production offers `0xa8` and profiles 1–6 v1. Session gates both relays under 1. | §6 requires authenticated bit 8 (`0x100`), rejects incompatible 1.6.27 links, separates role, support, grant and interest, and binds PTY/TCP to 10/11. One typed registry drives validation and fixtures. |
| Desktop payloads (P0-3/4/5/10/11) | [Selected detail](../../apps/desktop/src/renderer/src/lib/useNavigationSelectedDetail.ts) requests protocol 2. Native collection IPC and direct/routed readers exist alongside [EnvelopeLink](../../apps/desktop/src/main/federation/pwf3-envelope.ts), even between upgraded desktops. | Trace selection and serialization. Prove sidebar → detail → queue direct and routed, then migrate every §8.9 disposition (183 backend names plus separate registries). |
| Collections and events (P0-10/12, P1-8) | Owner Delta can carry key 8 while the shared type and budget decoder drop it and RPC patches it. [Desktop](../../apps/desktop/src/main/app-server/pwf3-owner-projections.ts) anchors list rows by ID alone. [Connect](../../apps/desktop/src/main/federation/connect-reads.ts) emits sparse rows. | Require bounded u32 totals, composite backend/thread anchors, validated projections and scope rejection. Keep pagination snapshot-bound while allowing validated prior-revision Delta baselines. Bind every topic snapshot, including receipts, to an atomic epoch and sequence. Reject unknown variants throughout a batch. Verify TypeScript and Swift vectors. |
| Directory, streams and resources (P1-1/2/3/6) | Native deltas coexist with replacement broadcasts. Lane 4 carries raw I/O alongside old PTY controls. Thread stream items and Lane 5 still carry serialized legacy bytes. | One publication per peer, typed controls and durable receipts, raw resource bytes and explicit purpose. Preserve #5570 verification, per-hop blob-write, local manifest and steer fallback (reviewed separately at `a1e5ed522`). |
| Client and graph | Lite has a separate endpoint and method subset. Native collection relay checks the next hop. Graph operation remains unproven. | Remove Lite and all embedded capabilities and codecs. A phone initiates through a gateway without publishing or forwarding. Filter upstream, start with one transcript, cap live LRU at 2–4, resume applied cursors, watch Git selectively and detach without closing PTYs. |

**Release decision.** [RFC §11](pwragent-federation-protocol-v3.md#11-16x--170-implementation-order-of-operations--legacy-removal) requires Tier 1 instrumentation, desktop parity, schema vectors and two-gateway graph proof before freeze. Change preferred route and lose an intermediate during transcript, PTY and mutation activity. Measure bytes and subscriptions. Require bounded native forwarding, preserved identity and grants, no duplicates, explicit interruption or resync, exactly one mutation effect and zero unrelated fanout. No compatible next hop means `ERR_UPGRADE_REQUIRED`. No translation. Exercise finite streams beyond one credit window and verify incremental credit return through termination.

Tier 2 blocks default `auto` until **all** embedded legacy and Lite paths are gone and a build gate prevents reintroduction. Only the isolated standalone `/` listener may remain through 1.6.x. PWR-767 removes it and residual v1/nav-v2 machinery in 1.7.0. Tier 3 adds mobile screens and refinements on the same wire contract.

## Priority Summary (original audit)

| Tier | Count | Redesign Gate | Summary |
|---|---:|---|---|
| **P0** | 12 (12 open) | **MUST resolve in Protocol v3 (`PWF3`, PwrAgent 1.6.x)** | Single-stream JSON/WS HoL blocking & unbounded queues (P0-1); 77-string capability explosion & viewer-stamp bloat (P0-2); fragmented JSON byte budgeting across 91 sites + `O(k²)` hotspots (P0-3); unpaged `workspaceDirectories` 5× branch bloat (P0-4); `NavigationThreadSummary` 107-field mega-schema conflation (P0-5); string-matched error codes & broken English substring classifiers (P0-6); uncanonicalized `JSON.stringify` Ed25519 signing & SHA-256 revision hashing (P0-7); asymmetric Noise channel binding, unauthenticated `transport.hello`, & unpinned initiator static key (P0-8); mismatched decode ceilings, 64 MiB Brotli DoS surface, & hand-rolled Noise_IK spec gaps (P0-9); 7 divergent pagination/delta contracts & near-budget delta bailouts (P0-10); write-only dead 64 MiB `NavigationQueryPool` cache & stuck eviction (P0-11); zero cross-language wire test vectors & exhaustive codec guards (P0-12). |
| **P1** | 10 (10 open) | **SHOULD resolve before v3 cutover & 1.7.0 legacy removal** | `O(P²)`/`O(P³)` full-replacement peer directory storms (P1-1); base64-in-JSON tunneling (`remote_pty`, `service_forward_v1`, `file_push`) & hardcoded router barrier hacks (P1-2); wall-clock `deadlineAt` skew & missing wire cancellation (P1-3); missing `Sec-WebSocket-Protocol` & plaintext tunnel-mode exposure (P1-4); HTTP pairing route prefix drift & pairing hygiene gaps (P1-5); stacked ad-hoc framing magics (`PWB1` + `PWRBLOB1` + double-wrapped JSON) (P1-6); missing post-quantum KEX (`X25519MLKEM768`) & transport rekeying (P1-7); asymmetric baseline retry & duplicate-row slot-map collisions (P1-8); unsigned invite blobs & dead `error.retryable` field (P1-9); locale-dependent diagnostic hashing & unguarded pop loop (P1-10). |
| **P2** | 6 | **Defer to v3.1+ (post-1.7.0)** | Native QUIC v1 (`pwragent-fed/3`) direct UDP carrier with STUN hole-punching & connection migration; zero-knowledge SNI passthrough relay (`dormer relay` pattern); asymmetric Ed25519 delegated capability grants; browser WebTransport/WebRTC viewer parity; post-quantum composite Ed25519+ML-DSA identity keys; IANA ALPN & TLS Exporter registrations. |

---

## P0 — Structural Wire, Security & Correctness Failures (Resolve in Protocol v3)

### P0-1. Single-Stream JSON-over-WebSocket Head-of-Line Blocking, Unbounded Queues & Synchronous CPU Stalls

- **Evidence:**
  - `packages/shared/src/contracts/federation.ts:695` — Outer transports are restricted to `["ws", "wss", "ssh"]` (TCP-only); `packages/federation/src/federation-transport.ts:1093-1168, 1777-1826` multiplexes every traffic class—RPC requests/responses, backend events, peer directory pages, `remote_pty` terminal I/O, `service_forward_v1`/`v2` TCP tunnels, `turn_input_blobs`, `file_push`, `file_pull`, and `resumable_blobs`—onto **one ordered WebSocket connection** per peer (or a single client-to-gateway socket for all relayed siblings).
  - `packages/federation/src/federation-transport.ts:239-258` — `FederationSocketKeepalive` explicitly documents WebSocket FIFO HoL blocking: *"ws sends control frames in FIFO order, so our own probe is parked behind data frames — a remote-PTY output burst queues up to 1 MiB per session ahead of it, which on a slow link takes longer than the probe interval to flush."*
  - `packages/federation/src/federation-outbound-queue.ts:44-178` — `FederationOutboundQueue` is an unbounded `Set<QueueEntry>` with no high-water limit or producer backpressure, draining only when `socket.bufferedAmount === 0` (`lines 73, 150`).
  - `packages/federation/src/federation-transport.ts:1142-1165, 1810-1824, 1981-2001` — `sendEnvelopeWithBackpressure` **bypasses `FederationOutboundQueue`** and writes directly when `bufferedAmount <= 2 MiB`, allowing `service_data` or notification bursts to overtake RPC frames waiting in `FederationOutboundQueue`.
  - `packages/federation/src/federation-transport.ts:1834, 1853` and `apps/desktop/src/main/federation/federation-runtime.ts:6050-6051` — `FederationFrameReader.queue: Buffer[]` buffers inbound messages without any high-water pause, and `onEnvelope` dispatches `void this.receiveEnvelope(...)` fire-and-forget without awaiting.
  - `packages/federation/src/federation-frame-codec.ts:74, 112` and `federation-transport.ts:2174-2175` — `brotliCompressSync`, `brotliDecompressSync`, `JSON.stringify`, and `JSON.parse` run synchronously on the Node/Electron main event loop for frames up to 64 MiB.
- **Impact:** Any TCP packet loss, multi-megabyte transcript read (`backend.readThread`), file push, or PTY burst stalls interactive navigation RPCs, turn approvals, and even WebSocket liveness probes. Under sustained peer traffic, unbounded inbound/outbound queues cause uncontrolled memory growth and main-thread jank.
- **Sibling Precedent:** Both **Dormer DRM1** (`dormer-protocol-v1.md` §2.2, §4.3 — 7 lanes over QUIC streams/datagrams + 4 WebRTC SCTP channels) and **Riser `riser-ssh/1`** (`draft-riser-ssh-over-quic-00.adoc` §2.2 — Stream 0 control + independent bidirectional QUIC stream per channel) eliminate inter-class HoL blocking and rely on native QUIC per-stream `MAX_STREAM_DATA` flow control.
- **Proposed v3 Resolution:** Define a 5-lane multiplexed `PWF3` frame layer (`Control`, `InteractiveRpc`, `EventStream`, `RealtimeIo`, `BulkBlob`) with strict per-lane priority scheduling, bounded credit windows, `<= 256 KiB` chunked frames, and socket read-pause backpressure on the 1.6.x WebSocket/SSH carrier (`pwragent-fed.v3`), plus native 1:1 QUIC stream mapping (`pwragent-fed/3`) as a zero-wire-change transport carrier upgrade. Add a 20 s Control-lane heartbeat (`PING`/`PONG`, matching `t3code`'s `socketHeartbeat.ts`) so reverse proxies (Cloudflare, nginx, ALB) never drop idle connections.

---

### P0-2. Unstructured 77-String Capability Explosion, Unintersected Grants, Retired Capability Leakage & Viewer-Stamped Payload Inflation

- **Evidence:**
  - `packages/shared/src/contracts/federation.ts:19-255` — `FEDERATION_CAPABILITIES` has grown to **77 free-form string flags** (**1,843 JSON bytes** for the array alone; **~2.1–2.2 KiB** inside `thread.federation`), including **9 granular `thread_todo_*` strings** (`lines 84-126`), **5 `thread_dependency_*` strings** (`lines 185-206`), **2 `factory_federation_*` strings** (`lines 246-254`), and the **retired `"navigation_snapshot_deltas"`** (`line 22`, still checked at `apps/desktop/src/main/federation/federation-runtime.ts:8459`).
  - `packages/federation/src/federation-transport.ts:293-338` — Three overlapping versioning/negotiation systems coexist in the same JSON handshake message: `protocolVersion: 1`, `capabilities: FederationCapability[]` (77 strings), AND ad-hoc top-level flags (`peerDirectoryPaging?: boolean`, `navigationQueryProtocol?: 2`, `resourceCheckoutProtocol?: 2`).
  - `apps/desktop/src/main/federation/federation-runtime.ts:6018-6059` vs `packages/federation/src/federation-enrollment.ts:231-232, 306-308` — `FederationGatewayWebSocketServer` **never passes `supportedCapabilities`** to the transport/enrollment verifier! Consequently, `completeFederationEnrollment` and `authenticateFederationReconnect` only filter against `FEDERATION_CAPABILITIES` (the 77-string union) rather than the gateway's active `DEFAULT_CAPABILITIES` (76 strings, `federation-runtime.ts:881-962`). Retired `"navigation_snapshot_deltas"` or disabled capabilities are still granted when requested.
  - `packages/federation/src/federation-transport.ts:1234` — `auth.accepted` echoes the narrowed *client-requested* capability list rather than the gateway's own advertised capabilities (which the client only learns later via `peerDirectoryPage` at `federation-runtime.ts:7381`).
  - `apps/desktop/src/main/federation/federation-runtime.ts:4791, 4891, 5095, 5138-5141, 5162-5170` and `packages/shared/src/navigation-remote-owner.ts:102` — `viewerCapabilitiesFor()` clones the full ~76-string array onto `remoteOwner`, `remoteNavigationSelectedDetail`, `stampRemoteNavigationThreads`, and `buildPeerDirectory`. Serializing a 100-row expanded page duplicates ~2.2 KiB × 100 = **~220 KiB** of identical capability strings.
- **Impact:** Every new product feature appends another string to every peer handshake, every peer-directory broadcast (`O(P²)`), every remote detail read, and every remote navigation page—repeatedly pushing near-budget responses over 252 KiB and requiring brittle viewer-stripping workarounds (`navigationSelectedDetailBudgetBytes`, `ownerContentBytes`).
- **Sibling Precedent:** **Dormer P0-1** replaced 102 ALPNs / 75 WebSocket subprotocols with a 24-byte `HelloOffer` / 29-byte `HelloAck` carrying orthogonal `FeatureFlags: u64`, codec bitmasks, and strict `host ∩ client ∩ grant_scopes` intersection with client anti-escalation validation (`dormer-protocol-v1.md` §5.1–§5.2). **Riser** negotiates `capabilities: uint64` bitmask + bounded `extensions` in `CLIENT_HELLO`/`SERVER_HELLO` (`draft-riser-ssh-over-quic-00.adoc` §4.1). **`t3code`** (`packages/contracts/src/auth.ts`, `docs/internals/04_environment-auth.md`) enforces ~17 coarse operational scopes with narrowing-only delegation and static per-RPC scope authorization (`RpcAuthorization.ts`).
- **Proposed v3 Resolution:** Replace the 77-string array with: (1) a `core_features: u64` wire bitmask, (2) a compact `domain_profiles: Map<u16, u16>` version table (collapsing 9 `thread_todo_*` strings into one profile version integer, 5 `thread_dependency_*` into one, etc.), and (3) a separate `grant_scopes: u64` narrowing-only authorization bitmask negotiated once at handshake with strict symmetric intersection, client anti-escalation verification, and static per-RPC scope enforcement. Never serialize peer capabilities onto thread rows or detail payloads.

---

### P0-3. Fragmented Ad-Hoc JSON Byte Budgeting Across 91 Call Sites, Conflicting Ceilings & `O(k²)` Serialization Hotspots

- **Evidence:**
  - **91 production call sites across 56 files** (64 sites across 43 navigation/federation/scheduler files) manually call `Buffer.byteLength(JSON.stringify(...))` or `TextEncoder().encode(JSON.stringify(...))`, including `packages/owner-core/src/navigation-query-store.ts:204,431,468,497,512,744`, `apps/desktop/src/main/app-server/navigation-detail-service.ts:70,240,733`, `navigation-query-pool.ts:533`, `navigation-window-page-deltas.ts:66`, `federation-navigation-page-deltas.ts:85,87,140`, `remote-navigation-page-baselines.ts:65`, `federation-collection-reads.ts:205`, `federation-collection-client.ts:78,117,128`, `federation-runtime.ts:2324,4875,4926,8065`, and 14 renderer files.
  - **Conflicting page ceilings across modules:**
    - `NAVIGATION_QUERY_MAX_RESULT_BYTES = 252 KiB` (`packages/shared/src/contracts/navigation.ts:2725`).
    - `PROJECTION_PAGE_BUDGET = 248 KiB` (`packages/sqlite-storage/src/scheduled-thread-action-store.ts:72`), summing only individual `actionBytes` (`lines 573-577`) while ignoring JSON array punctuation and outer wrapper fields.
    - `FEDERATION_COLLECTION_PAGE_BYTES = 256 KiB` (`apps/desktop/src/main/federation/federation-collection-reads.ts:9`): `partitionFederationCollection` (`lines 20,24`) subtracts 4 KiB (252 KiB), whereas `projectFederationProjectPage` (`line 98`), `assertCollectionBytes` (`line 209`), and `FederationReplacementReceiver.accept` (`packages/federation/src/federation-replacement-receiver.ts:41`) allow the full **256 KiB** with **0 B** envelope reserve.
    - `NAVIGATION_REMOTE_OWNER_MAX_BYTES = 32 KiB` (`packages/shared/src/navigation-remote-owner.ts:27`): stacked *on top* of 252 KiB (= **284 KiB** total) in `navigation-query-pool.ts:537-547`, yet `navigation-window-page-deltas.ts:66-67` compares the **combined** `remoteOwner + page` bytes against **252 KiB**, and `federation-collection-client.ts:78,100` measures raw `JSON.stringify(page)` against **252 KiB**.
  - **Quadratic `O(k²)` serialization loops:**
    1. `apps/desktop/src/main/app-server/navigation-detail-service.ts:781-804` (`readQueueProjection`): clones `[...response.entries, entry]` and calls `Buffer.byteLength(JSON.stringify(candidate))` on **every single queue entry** (`k <= 100` → up to 5,050 entry serializations per page, immediately after lines `731-739` already serialized every entry to hash `queueRevision`).
    2. `apps/desktop/src/main/federation/federation-collection-reads.ts:81-106` (`projectFederationProjectPage`): clones `[...page.directories, candidate]` and calls `collectionBytes(next)` on every directory iteration (`O(k²)`).
    3. `apps/desktop/src/main/app-server/navigation-jump-search.ts:28-36, 59, 63`: `while (Buffer.byteLength(JSON.stringify({ results, notes })) > 252 KiB) results.pop()` runs `O(k²)` on every peer completion (up to 9× per search).
    4. `apps/desktop/src/main/app-server/navigation-detail-service.ts:91-95` (`fitSubAgentTask`): calls `Buffer.byteLength(JSON.stringify(character))` per Unicode character.
  - **5–7× full-page re-serialization per single remote read:** A single sidebar page is serialized in `navigation-query-store.ts` (`430, 1145, 1206`), `federation-navigation-page-deltas.ts` (`11, 85, 87, 140`), `remote-navigation-page-baselines.ts` (`65`), `federation-navigation-query.ts` (`44`), `navigation-query-pool.ts` (`533` AND `538` back-to-back!), `navigation-window-page-deltas.ts` (`65-66`), and renderer `navigation-remote-owner.ts` (`53, 131`) + `navigation-window-queries.ts` (`585-603`).
- **Impact:** Any new optional field or viewer stamp silently breaks downstream budget checks, triggers multi-RTT halving loops in `readRemoteNavigationPageWithinBudget` (`federation-navigation-query.ts:33-58`, up to `ceil(log2(100)) = 7` sequential RPC retries × 2 on delta miss), and burns CPU on repeated JSON serialization.
- **Sibling Precedent:** Both **Dormer** (`dormer-proto/src/wire.rs`) and **Riser** (`riser-wire`) enforce exact binary frame byte bounds at **one single codec boundary** in `O(n)` without application code ever measuring serialized string sizes.
- **Proposed v3 Resolution:** Enforce wire byte budgets exclusively inside a single deterministic CBOR / binary frame encoder in `packages/federation` using single-pass `O(k)` item encoding (`running_bytes += item_bytes.length`) plus per-frame string/ID interning (`t3code` `orchestrationV2IdTable.ts` pattern). Prohibit domain services and renderers from mutating wire payloads with viewer metadata or calling `Buffer.byteLength(JSON.stringify(...))` for wire budgets.

---

### P0-4. Unpaged `workspaceDirectories` Multi-Repo Git Status Explosion (5× Redundant Branch Arrays)

- **Evidence:**
  - `apps/desktop/src/main/app-server/navigation-detail-service.ts:507-509, 542-547` — Allows up to 100 `linkedDirectories` per thread and unconditionally calls `this.registry.readSelectedWorkspaceGitStatus(directory.path)` (`backend-registry.ts:8880-8882` → `gitDirectoryService.readDirectoryStatus({ path }, { selected: true })`) for every linked directory, inlining all results unpaged into `NavigationSelectedDetailResponse.workspaceDirectories` (`packages/shared/src/contracts/navigation.ts:3538`).
  - `apps/desktop/src/main/app-server/git-directory-service.ts:755-756, 1251-1310` and `packages/shared/src/contracts/navigation.ts:1977-2016` — Sets `MAX_TRACKED_BRANCHES = 100` and `MAX_TRACKED_COMMITS = 20`, and emits **five overlapping branch arrays** plus 20 commits on **every** linked repository:
    1. `branches?: string[]` (up to 100 names)
    2. `baseBranches?: string[]` (up to 100 local + remote-tracking names)
    3. `branchDetails?: NavigationGitBranchDetail[]` (up to 100 `{ name, lastCommitAt?, inUse? }`, duplicating `branches`)
    4. `baseBranchDetails?: NavigationGitBranchDetail[]` (up to 100 `{ name, lastCommitAt?, inUse? }`, duplicating `baseBranches`)
    5. `handoffBranches?: string[]` (up to 100 names, reordered copy of `branches`)
    6. `recentCommits?: NavigationGitCommitSummary[]` (up to 20 `{ sha, shortSha, committedAt?, subject }`)
  - **Measured budget math:** Every branch name is serialized **3–5× per repo**. At 100 short 15-char branches + 20 commits, one repo consumes **~19.6 KiB** (13 repos = 254.6 KiB > 252 KiB; **17 repos = 332.9 KiB**). At 100 typical 35-char feature branches + 20 commits, one repo consumes **~30.8 KiB** (**9 repos = 277 KiB**; **17 repos = 523.9 KiB**). Even half-full (~50–70 branches/repo ≈ 15 KiB/repo), 17 linked repos immediately exceed `NAVIGATION_QUERY_MAX_RESULT_BYTES` (`258,048` B) and fail at `navigation-detail-service.ts:644-652` with `[navigation_item_too_large]`.
- **Impact:** Multi-repo threads (e.g., monorepo + worktree + sibling services) become completely unopenable over Federation with a hard `[navigation_item_too_large]` error because `workspaceDirectories` has neither deduplication nor pagination.
- **Proposed v3 Resolution:**
  1. Inline only compact `WorkspaceGitSummary` records (`path`, `repo_key`, `head_branch`, `dirty_flags`, `branch_count`, `commit_count`, `git_rev`) in `ThreadDetailHeader` (≤ ~180 B/repo → 100 repos fit in ~18 KiB), or page `workspaceDirectories` via the unified Collection API when > 16 repos.
  2. Replace all 5 redundant branch arrays with a **single canonical deduplicated branch table** (`BranchEntry { name, flags: LOCAL|REMOTE|BASE|IN_USE|HANDOFF_PINNED, last_commit_at }`) served on demand through the unified Collection API (`WorkspaceBranches`, `WorkspaceCommits`) only when a user opens branch/commit pickers.

---

### P0-5. Mega-Schema Conflation (`NavigationThreadSummary` 107 Fields, `NavigationRow` 79 Fields, Overloaded Envelopes)

- **Evidence:**
  - `packages/shared/src/contracts/navigation.ts` is **4,990 lines**.
  - `NavigationThreadSummary` (`navigation.ts:136-427`, 292 lines) intersects `AppServerThreadSummary` (`packages/shared/src/contracts/normalized-app-server.ts:816-867`, **34 top-level fields**) with **73 additional fields** = **107 top-level fields** conflating 8 domains: provider runtime, workspace/Git, viewer-stamped federation metadata, sidebar/attention/hierarchy state, PRs/stacks/CI watches, sub-agents/pending wakes, turn queue/optimistic UI, and 6 audit logs (`permissionTransitionLog`, `messagingBindingTransitionLog`, `turnFailureLog`, `questionnaireActivityLog`, `rewindLog`, `launchedThreadLog`, each up to 100 items, `navigation.ts:4720-4899`).
  - `NavigationRow` (`navigation.ts:2825-2943`) was introduced to be a lean wire index row, yet already carries **79 top-level fields**, including legacy `stacks` alongside `stackMemberships`, full `linkedDirectories`, `prs`, `messagingBindings`, `prCiWatches`, `federation`, and `lock`.
  - `NavigationDirectoryRow` (`navigation.ts:2945-3043`) carries **35 top-level fields** including 11 overlapping root/thread/settled/snoozed counters (`lines 2976-3009`).
  - `NavigationSelectedDetailResponse` (`navigation.ts:3518-3540`) overloads 3 distinct response shapes (`lookup: "thread-link"`, full detail + `workspaceDirectories` + `collections` manifest, OR one `collectionPage` across 14 collection names).
  - `NavigationQueryPage` (`navigation.ts:3294-3354`) packs **29 top-level fields** mixing 3 mutually exclusive item lists (`entries`, `directories`, `modelGroups`), 2 unchanged flags, 4 proof/dependency caches, 2 local IPC delta patches, and `remoteOwner`.
- **Impact:** Despite `docs/federation-navigation-v2.md` explicitly warning against mega-object wire contracts, index rows continue accumulating detail fields and legacy duplicates, bloating every sidebar refresh, delta fingerprint, and pool retention slot.
- **Proposed v3 Resolution:** Split into 4 strict, non-overlapping, schema-validated wire types (`ThreadIndexRow` ≤ ~22 core fields, `ThreadDetailHeader`, `WorkspaceGitSummary`, and typed `CollectionItem` variants) with compile-time schema guards preventing detail/log/viewer fields from entering index rows.

---

### P0-6. String-Matched Error Codes, IPC Property Stripping & Broken English Substring Dispatch *(Analogue of Dormer P0-3)*

- **Evidence:**
  - **Untyped wire error envelope:** `FederationErrorEnvelope.error` (`packages/shared/src/contracts/federation.ts:1540-1544`) uses `code: string` (unbounded string, not an enum); `FederationRouter` (`packages/federation/src/federation-router.ts:372-385`) collapses almost every thrown domain error into `code: "handler_failed"` + English `error.message`.
  - **Bracketed prefix hack:** `NavigationQueryError` (`packages/owner-core/src/navigation-query-store.ts:50-66`) embeds `` `[${code}] ${message}` `` in `Error.message` (`navigation_busy`, `navigation_cursor_expired`, `navigation_anchor_missing`, `navigation_invalid_request`, `navigation_item_too_large`), while 5 other call sites throw raw `new Error("[navigation_cursor_expired] ...")` (`scheduled-thread-action-store.ts:553,565`, `read-scheduled-action-projection.ts:44`, `useThreadPullRequestAttachments.ts:76`) or unprefixed `Object.assign(new Error(...), { code })` (`messaging-browse-query-pool.ts:127`, `navigation-queue-projection.ts:83`).
  - **IPC `.code` stripping & scattered substring matchers:** Because Electron `ipcMain.handle` strips custom error properties across `contextBridge` and prepends `"Error invoking remote method '<channel>': Error: "`, callers rely on brittle substring/regex parsing:
    - `apps/desktop/src/shared/navigation-ipc-result.ts:9-19` checks `error.message.startsWith("handler_failed: [navigation_busy] ")`.
    - `apps/desktop/src/renderer/src/lib/navigation-query-state.ts:146-156, 269-293, 338-344` matches `[navigation_busy]`, 5 exact English continuation sentences (`lines 276-286`), `"retained-page budget"`, `"Upgrade the owning instance"`, and `"Upgrade this instance"`.
    - `apps/desktop/src/renderer/src/lib/federation-error.ts:4-18` regex-matches English disconnect strings (`"target_unavailable: Target federation peer is not connected."`, `/^Federation peer (?:“([^\r\n]+)”|(\S+)) (?:is not connected|disconnected)\.$/`).
    - `apps/desktop/src/renderer/src/features/notifications/navigation-read-error-notice.ts:84` checks `error?.includes("[navigation_busy]")`.
  - **Live classification bugs already caused by string drift:**
    1. `FederationNavigationUpgradeRequiredError` (`federation-runtime.ts:745-754`, thrown at 12 call sites) emits `"Upgrade that peer before browsing its threads."` — which **fails to match** `error.includes("Upgrade the owning instance")` (`navigation-query-state.ts:341`), silently misclassifying remote upgrade failures as generic `"read-failed"`! Five additional upgrade error strings (`federation-collection-client.ts:146,180,206`, `federation-backend-bridge.ts:1624,1638`, `navigation-detail-service.ts:649`, `shell/ipc/app-server.ts:896`, `federation-runtime.ts:7453`) similarly miss `navigationPageErrorKind`.
    2. `navigationPageErrorKind` (`navigation-query-state.ts:340`) matches `"retained-page budget"`, which **fails to match** owner/pool messages emitting `"retained-memory budget"` (`navigation-query-store.ts:434,471,755`) or `"retained budget"` (`navigation-query-pool.ts:567`, `navigation-query-store.ts:999,1047`).
    3. `navigation_item_too_large` has **no** classifier in `navigation-query-state.ts` or `navigation-ipc-result.ts` and collapses into generic `"read-failed"`.
- **Impact:** Copy edits silently break retry logic, upgrade prompts, and budget diagnostics across host, gateway, and renderer—already causing real misclassifications in production code.
- **Sibling Precedent:** **Dormer P0-3** eliminated English string matching (`message == INPUT_UNVERIFIED_MESSAGE`) in favor of a closed `#[repr(u16)] WireErrorCode` enum (`dormer-protocol-v1.md` §6.8). **Riser** uses typed RFC 4250 numeric reason codes on `DISCONNECT` and `CHANNEL_OPEN_ERR` (`draft-riser-ssh-over-quic-00.adoc` §5, §6).
- **Proposed v3 Resolution:** Define a closed `WireErrorCode: u16` registry carried in structured `WireError { code, retryable, retry_after_ms?, detail_code?, message }` frames across Federation AND returned as discriminated `{ ok: true, value } | { ok: false, error: WireError }` objects across Electron IPC (never throwing stripped `Error`s across `contextBridge`). Prohibit branching on `message` text anywhere in the codebase.

---

### P0-7. Uncanonicalized `JSON.stringify` Cryptographic Signing & SHA-256 Revision Hashing *(Analogue of Dormer P0-8)*

- **Evidence:**
  - **Ed25519 identity proofs signed over raw `JSON.stringify`:**
    1. `packages/federation/src/federation-enrollment.ts:395-404` (`buildFederationProofMessage`) — signed at `federation-transport.ts:1645`, verified at `federation-enrollment.ts:211,340`.
    2. `packages/federation/src/federation-enrollment.ts:413-419` (`buildFederationGatewayChallengeMessage`) — signed at `federation-transport.ts:966`, verified at `1610`.
    3. `packages/federation/src/federation-enrollment.ts:430-438` (`buildFederationGatewayAcceptedMessage`) — signed at `federation-transport.ts:1235`, verified at `1683`.
  - **SHA-256 revisions, query keys, and delta fingerprints hashed over raw `JSON.stringify` (11+ sites, despite `canonicalJson` already existing in `packages/shared/src/durable-turn-request.ts:43-50`):**
    1. `packages/owner-core/src/navigation-query-store.ts:430-431` (`fingerprintEntries`) & `459-524` (`fingerprintNavigationMaterialization`, iterating `Object.entries` in insertion order; `line 503` maps `undefined` array elements to `"null"`).
    2. `packages/owner-core/src/navigation-query-store.ts:683-685` — hashes **unnormalized** `params.request.query` (unsorted keys/arrays cause false cache misses).
    3. `packages/owner-core/src/navigation-query-store.ts:779-786` — hashes uncanonicalized `projectedPullRequests`.
    4. `packages/owner-core/src/navigation-query-projection.ts:844-848, 1724, 1758, 1767, 2132-2140` — `normalizeQuery` (`2079-2130`) sorts only `star-map` `filters` keys; `navigationQueryKey` hashes uncanonicalized `attentionView`, `parent`, `identities[]`, `roots[]`, `threadFilter`. Reordered keys produce a **different `queryKey`**, breaking cursor validation (`navigation-query-store.ts:618,634`).
    5. `packages/owner-core/src/navigation-attention-page.ts:179-183` — uncanonicalized tuple where `undefined` collides with `null`.
    6. `apps/desktop/src/main/app-server/navigation-detail-service.ts:52-56, 237-238, 320, 348, 434, 557, 577, 622, 698, 712, 728-743` — raw `JSON.stringify` over overlays, `workspaceDirectories`, `request.ref`, and queue entries; key-order drift breaks `knownRevision` unchanged hits and expires stateless cursors.
    7. `apps/desktop/src/main/app-server/navigation-window-page-deltas.ts:51` — hashes `page.remoteOwner` directly; because `desktop-app-server-service.ts:2628-2640` constructs `remoteOwner.directoryThreadsCollapsed`/`settledCollapsed`/`snoozedCollapsed` in `page.directories` order, **reordering directories changes map key order, mutates `scope`, and invalidates every delta baseline!**
    8. `apps/desktop/src/main/navigation-page-slots.ts:10-11` (`navigationPageFingerprints`) & `apps/desktop/src/main/federation/federation-navigation-page-deltas.ts:14-17` (`ownerPageKey`, uncanonicalized `request.anchor`).
    9. `apps/desktop/src/main/federation/federation-messaging-attachments.ts:126` (`actorKey` over nested `causalMessagingSource`) & `packages/federation/src/thread-handoff-package.ts:24` (`threadHistoryDigest`).
- **Impact:** Cross-language implementers (Rust/Go/Swift/CLI) cannot reliably reproduce Ed25519 handshake signatures or revision hashes; harmless property reordering silently breaks cursors, invalidates delta baselines, and defeats unchanged-response caching.
- **Sibling Precedent:** **Dormer P0-8** replaced `serde_json::to_vec` in CPace `AD_host`/`AD_viewer` with domain-separated big-endian length-prefixed binary transcripts (`dormer-protocol-v1.md` §3.3.1, §9.13). **Riser** signs canonical big-endian SSH wire transcripts over `session_id` (`draft-riser-ssh-over-quic-00.adoc` §4.2).
- **Proposed v3 Resolution:** Sign all cryptographic proofs over canonical, domain-separated, big-endian length-prefixed binary transcripts. Encode all structured domain objects with Deterministic CBOR (RFC 8949 §4.2) so the exact wire bytes ARE the canonical SHA-256 revision/Merkle hash input.

---

### P0-8. Asymmetric Noise Channel Binding, Unauthenticated `transport.hello`, Unpinned Initiator Noise Static Key & Unsigned Handshake Flags

- **Evidence:**
  - **Empty Noise prologue (`transport.hello` unauthenticated):** Neither gateway (`packages/federation/src/federation-transport.ts:935-938`) nor client (`lines 1570-1574`) passes a `prologue` to `NoiseIKHandshake` (`packages/federation/src/federation-noise.ts:288` defaults to `Buffer.alloc(0)`). The initial plaintext `transport.hello` (`{ transportVersion, protocolVersion, encryption }`, `lines 928-933, 1556-1568`) is completely unbound to the Noise transcript hash `h`.
  - **Responder never pins or inspects initiator Noise static key:** `federation-transport.ts:935-942` executes `handshake.readMessage1(...)`, `writeMessage2()`, and `split()` without ever calling `handshake.remoteStaticPublicKey()`. Grep confirms `remoteStaticPublicKey()` is dead code outside `federation-noise.test.ts`!
  - **Asymmetric channel binding:** `buildFederationProofMessage` (`packages/federation/src/federation-enrollment.ts:395-404`) includes `channelBinding` (Noise `h`), **but BOTH `buildFederationGatewayChallengeMessage` (`407-420`) and `buildFederationGatewayAcceptedMessage` (`422-439`) omit `channelBinding`**.
  - **Unsigned handshake negotiation flags:** `FederationSocketAuthMessage` and `FederationSocketAcceptedMessage` (`federation-transport.ts:293-338`) carry `peerDirectoryPaging`, `navigationQueryProtocol`, and `resourceCheckoutProtocol` outside the Ed25519 signature (`federation-enrollment.ts:395-439`). In plaintext tunnel mode (or across a compromised terminator), an active attacker can strip `navigationQueryProtocol: 2` or `peerDirectoryPaging: true` without breaking any signature.
- **Impact:** Violates symmetric transcript authentication: the gateway's challenge and acceptance signatures are not cryptographically bound to the Noise channel, initiator Noise keys provide no pinned authentication on the responder side, and version-negotiation flags are downgradeable outside Noise.
- **Sibling Precedent:** **Dormer P0-4** bound `FleetPeer` `Noise_IK` to a canonical length-prefixed prologue and pinned static keys symmetrically (`dormer-protocol-v1.md` §3.7). **Riser** binds `CLIENT_HELLO` + `SERVER_HELLO` + TLS exporter `E` into `session_id` before either peer signs (`draft-riser-ssh-over-quic-00.adoc` §4.2).
- **Proposed v3 Resolution:** Replace hand-rolled `Noise_IK` with a clean, crypto-agile E2E session layer that works over every TLS-terminating intermediary (`cloudflared`, Tailscale Funnel, reverse proxies, LAN, SSH `-W`) without maintaining a second static X25519 keypair:
  1. **WebSocket/Tunnel Carrier (1.6.x Primary):** 1-RTT **SIGMA-I Inner E2EE Session** (ephemeral X25519 + optional hybrid `X25519MLKEM768` + HKDF-SHA256 + **encrypted mutual Ed25519 signatures over the canonical transcript hash** covering protocol version, all offered/selected feature/profile/grant fields, and peer identities — hiding both peer IDs from intermediaries!).
  2. **QUIC Direct / Zero-Knowledge SNI Relay Carrier (v3.1+):** Native TLS 1.3 (`X25519MLKEM768`) + mutual Ed25519 signatures bound to `EXPORTER-pwragent-fed-v3` (exact Riser + Dormer `1× E2EE` pattern).

---

### P0-9. Mismatched Decode Ceilings, 64 MiB Synchronous Brotli Amplification Surface & Noise Spec Gaps

- **Evidence:**
  - **4× wire-to-decoded amplification on main thread:** `FEDERATION_MAX_FRAME_BYTES = 16 MiB` (`federation-transport.ts:153`) vs `FEDERATION_MAX_DECODED_FRAME_BYTES = 64 MiB` (`federation-frame-codec.ts:32`). While `decodeFederationFramePayload` (`lines 84-127`) checks `declaredBytes <= maxDecodedBytes` and passes `{ maxOutputLength: maxDecodedBytes }` before decompressing, any enrolled peer with `transport_brotli` can transmit a few-kilobyte Brotli payload that expands synchronously to **64 MiB** on the main event loop (`brotliDecompressSync`), followed by UTF-8 string conversion + `JSON.parse` (`federation-transport.ts:2174-2175`), causing multi-hundred-megabyte V8 heap spikes and multi-second event-loop freezes.
  - **Pre-auth `transport.hello` lacks explicit tight bound:** `establishFederationClient` (`federation-transport.ts:1556`) calls `decodeFrame(await reader.next())` without a tight `maxDecodedBytes` override (allowing up to 16 MiB before authentication).
  - **Noise spec 65,535-byte record violation:** `NoiseIKHandshake` / `CipherState` (`packages/federation/src/federation-noise.ts:172-212`) encrypts up to 16 MiB in a single AES-256-GCM record (violating Noise Protocol Framework §3's 65,535-byte max message size and defeating interoperability with standard Noise libraries such as `snow` / `noiseprotocol`).
  - **No explicit all-zero X25519 shared-secret rejection:** `dh()` (`federation-noise.ts:144-149`) delegates directly to `node:crypto`'s `diffieHellman()` without explicitly checking for an all-zero output (unlike `cpace255ScalarMultVfy` at `packages/federation/src/cpace-x25519.ts:365`).
  - **Missing Noise handshake state machine phase guards:** `NoiseIKHandshake` (`federation-noise.ts:303-355`) does not track explicit phase transitions to reject duplicate `writeMessage1`/`readMessage2` or premature `split()`.
  - **No single-boundary decode validation:** Envelope field bounds, string lengths, and domain invariants are validated ad-hoc across router, runtime, and handlers rather than fail-closed at one codec boundary.
- **Impact:** Enrolled-but-contained or compromised peers can trigger main-thread DoS stalls; Noise wire records cannot interoperate with standard Noise implementations; decode bugs recur across layers.
- **Sibling Precedent:** **Dormer P0-5 / P0-6** moved every frame bound (`MAX_CURSOR_EDGE`, `MAX_TILE_EDGE`, `validate_mic()`, per-lane `max_payload_len()`) directly into `Frame::decode` before allocation (`dormer-protocol-v1.md` §4.3). **Riser** enforces `MAX_FRAME_SIZE = 262,144` before allocation across all streams and rejects all-zero X25519 shared secrets explicitly (`draft-riser-ssh-over-quic-00.adoc` §3).
- **Proposed v3 Resolution:** Cap every single `PWF3` frame (compressed AND decompressed) at **`256 KiB`** (`64 KiB` on Control/Event/Realtime; `4 KiB` pre-auth); page typed history on Lane 2 and stream raw resource bytes on Lane 5; retire `federation-noise.ts` completely in favor of `64 KiB` max directional AES-256-GCM records (Dormer `noise.rs` record format with 128-record sliding replay window, `2^24` key-update trigger, `2^32` hard ceiling, and explicit all-zero X25519 shared-secret rejection); validate all frame/field bounds fail-closed inside a single `Pwf3Codec.decode()` boundary.

---

### P0-10. Proliferation of 7 Incompatible Pagination/Delta/Proof Contracts & Near-Budget Window Delta Bailouts

- **Evidence:**
  - **7 divergent paging & sync contracts** coexist across PwrAgent:
    1. **Navigation Query Pages** (`navigation.ts:3220-3370`, `navigation-query-store.ts:196-237`): Base64url JSON cursor `{ generation, offset, queryKey, scopeKey }`, stateful 8-generation pool (60 s TTL), `pageSize`, `anchor`, `completeBaselineRevision`, `retainedRange`, `windowPageBase`, `windowProjectProofView`.
    2. **Federation Navigation Page Deltas** (`federation-navigation-page-deltas.ts:59-141`): `ownerPageBase` → `ownerPagePatch` with **sparse** `slots: Record<number, number>` + `length`.
    3. **Local Window Page Deltas & Project Proofs** (`navigation-window-page-deltas.ts:10-73`): `windowPageBase` → `windowPagePatch` with **dense** `slots: number[]` + `directories?: true` + `ownerContentBytes`, PLUS separate `windowProjectProof: { token, remainder }`.
    4. **Selected-Detail Collections** (`navigation-detail-service.ts:151-180,391-480`): Stateless base64url JSON `{ offset, revision }` cursor; no `pageSize`, no `anchor`, no `unchanged` on `collectionPage`, no `deadlineAt`.
    5. **Queue Projection** (`navigation-detail-service.ts:717-813`): Stateless `{ offset, revision }` cursor; `knownRevision` only on page 1; no `pageSize`, no `ownerEpoch`, no deltas.
    6. **Scheduled Thread Actions** (`scheduled-thread-action-store.ts:72,540-588`): Plain colon string cursor `${sha256Hex64}:${offset}` matched by regex; 248 KiB budget; no `knownRevision`/`unchanged`; watermark via `terminalUpdatedAfter`/`observedAt`.
    7. **Federation Project Pages & Peer Directory Replacements** (`federation-collection-reads.ts:65-108`, `federation-replacement-receiver.ts:1-70`): Keyset `afterKey` (projects) vs push-chunked `FederationReplacementPage` `0..total-1` (peer directory); no revisions or `unchanged`.
  - **Near-budget window delta bailout (`apps/desktop/src/main/app-server/navigation-window-page-deltas.ts:65-67`):**
    ```ts
    if (page.remoteOwner) result.windowPagePatch!.ownerContentBytes = navigationQueryPageBudgetBytes(page);
    if ((result.remoteOwner ? Buffer.byteLength(JSON.stringify(result)) : navigationQueryPageBudgetBytes(result))
      > NAVIGATION_QUERY_MAX_RESULT_BYTES) return page;
    ```
    For remote pages, `JSON.stringify(result)` includes `remoteOwner` (2.1–32 KiB) + `windowPagePatch` (~95 B), yet compares against `252 KiB`! Any remote page whose owner content exceeds `~249.8 KiB` (or `~220 KiB` with collapse maps) **always bails out** and skips writing `this.baselines` (`lines 68-70`).
  - **Baseline starvation on near-budget local/federated pages:** `NavigationQueryStore.finishPage` (`navigation-query-store.ts:1210-1231`) greedily spends spare bytes up to 252 KiB on optional proofs, leaving < 68 bytes of headroom. Adding `{ token }` (~67 B) in `FederationNavigationPageDeltas.encode` (`federation-navigation-page-deltas.ts:85`) or `NavigationWindowPageDeltas.encodeProjectProof`/`encodeRows` (`navigation-window-page-deltas.ts:34,67`) exceeds 252 KiB, bails out, and never records a baseline.
  - **Unbounded byte size of `NavigationWindowPageDeltas.baselines` (`navigation-window-page-deltas.ts:11,68-70`):** Evicts only at 128 entries with no byte ceiling (unlike `FederationNavigationPageDeltas`'s 1 MiB `NavigationBaselineCache`).
- **Impact:** Massive cognitive and maintenance burden across 7 separate client/server state machines, while the delta optimization silently shuts off on the largest pages that need it most.
- **Sibling Precedent:** **`t3code`** (`packages/client-runtime/src/state/{shellSnapshotHttp,boundedThreadSnapshotHttp}.ts`, `docs/internals/09_connection-runtime.md`) cleanly separates bounded snapshots from monotonic replay cursors (`resumeFrom` → `Resumable` or bounded fallback), enforces replay byte/event ceilings, and commits state + cursor atomically only after updates finish.
- **Proposed v3 Resolution:** Collapse all 7 paging contracts and all 3 overlapping delta/proof mechanisms into **one** unified `CollectionRead` / `CollectionResponse` (`Unchanged`, `RangeUnchanged`, `Page`, `Delta`) primitive using opaque continuation cursors of at most 64 bytes, unified canonical CBOR revisions, epoch-bound replay cursors, per-frame ID interning tables, one delta op representation shared across Federation and local IPC, and a mandatory reserved header budget so baseline tokens never cause bailouts.

---

### P0-11. Write-Only Dead 64 MiB Page Cache & Stuck Eviction in `NavigationQueryPool`

- **Evidence:**
  - `apps/desktop/src/main/app-server/navigation-query-pool.ts:79, 557-570` — `Query.pages` (`Map<string, { page: Result; bytes: number }>`) stores every fetched page and charges `this.retainedBytes` against `MAX_RETAINED_BYTES = 64 MiB` (`lines 30, 566-570`), **yet `query.pages.get(operationKey)` is NEVER returned as a cache hit anywhere in `NavigationQueryPool`!** The sole `.get()` call (`line 564`) only reads `previous?.bytes` to adjust the byte counter before overwriting.
  - `navigation-query-pool.ts:560-570, 606-612` — For `kind === "query"`, prior `operationKey` entries are never cleared on subsequent cursor/revision reads. When `retainedBytes + bytes > 64 MiB` (`line 566`), `fetch()` calls `this.evictUnused(params.query)` (`line 565`), which **skips every query with `consumers.size > 0`** (`line 608`). Dead pages accumulated across mounted queries can therefore never be evicted, permanently tripping `NavigationQueryError("navigation_busy", "Navigation page pool exceeds its retained budget.")` (`line 567`).
  - `navigation-query-pool.ts:531-543` — For every remote query, detail, and queue fetch, `fetch()` calls `Buffer.byteLength(JSON.stringify(page))` (`line 533`) AND immediately calls `navigationQueryPageBudgetBytes(page)` / `navigationSelectedDetailBudgetBytes(page)` / `navigationQueueProjectionBudgetBytes(page)` (`lines 538-542`), double-serializing every remote response back-to-back.
  - `navigation-query-pool.ts:253-258, 283-291, 320-329, 615-638` — Linear scans over all queries on every `readOperation`, stale `this.consumerKeys` left behind when `atLimit` evicts an idle query with consumers, and thundering-herd `wake()` waking every queued waiter on any single completion.
- **Impact:** Up to 64 MiB of dead heap retention per process that provides zero cache hits while actively causing spurious `navigation_busy` failures during long browsing sessions.
- **Proposed v3 Resolution:** Separate **in-flight single-flight coalescing / concurrency admission** from **page caching**: drop dead post-settlement page retention in the pool (or implement an explicit LRU cache that actually serves hits and evicts oldest idle pages regardless of `consumers.size > 0`), replace thundering-herd `wake()` with FIFO waiter dequeuing, and eliminate double serialization via single-boundary encoded byte sizes.

---

### P0-12. Zero Cross-Language Wire Test Vectors & Missing Exhaustive Codec Guards *(Analogue of Dormer P1-11)*

- **Evidence:**
  - `packages/federation/` contains **zero** test files and **zero** checked-in wire test vectors.
  - Only 2 cryptographic primitive vector suites exist under `apps/desktop/src/main/__tests__/`:
    1. `federation-noise.test.ts:13-45` — 1 upstream `screech/titanous-noise` vector for `Noise_IK_25519_AESGCM_SHA256`.
    2. `federation-pairing.test.ts:298-415, 1623` — `draft-irtf-cfrg-cpace-21` vectors + CPace v2 MAC/ciphertext oracle.
  - There are **zero** byte-level golden vectors for `PWB1` Brotli frames (`federation-frame-codec.test.ts` is self-round-trip only), `PWRBLOB1` binary envelopes, Ed25519 `auth.challenge`/`auth`/`auth.accepted` transcripts, `FederationProtocolEnvelope` wire encodings, or `ownerPagePatch` deltas.
  - There are no compile-time exhaustive variant guards forcing every wire message type and error code to be covered by canonical vectors.
- **Impact:** Wire format drift, endianness bugs, or serialization regressions can ship undetected as long as encoder and decoder in the same TypeScript build share the same bug. Implementing a Rust/Go/Swift Outpost or mobile client against the current protocol requires reverse-engineering TypeScript internals.
- **Sibling Precedent:** **Dormer P1-11** maintains **61 canonical hex vectors** (`drm1-vectors.hex`) verified by an independent Python `struct`+`hmac` oracle, native Rust, and Browser WASM/JS, locked by compile-time exhaustive `MessageKind`/`InputEventKind` guards (`dormer-protocol-v1.md` §9). **Riser** publishes byte-verified wire examples and independent transcript oracles (`draft-riser-ssh-over-quic-00.adoc` §6.3).
- **Proposed v3 Resolution:** Check in a 100%-coverage canonical hex vector suite (`packages/federation/test-vectors/pwf3-vectors.hex`) generated/verified by an independent Python oracle covering every `FrameType`, `Lane`, `WireErrorCode`, `CollectionId`, SIGMA-I handshake transcript, CPace binary AD, Commit-Reveal SAS transcript, and TLS exporter binding, gated by TypeScript exhaustive `satisfies Record<FrameType, ...>` compile-time guards.

---

## P1 — Transport Asymmetries, Protocol Hygiene & Scalability

### P1-1. `O(P²)` / `O(P³)` Full-Replacement Peer Directory Gossip Storms

- **Evidence:**
  - `apps/desktop/src/main/federation/federation-runtime.ts:7409-7441` (`broadcastPeerDirectory`, invoked on every connect `6857`, disconnect `6891`, role change `3486`, and capability update `3512`) iterates over every connected peer, rebuilds the complete peer directory (`buildPeerDirectory`, `7369-7403`, including every peer's ~76 capability strings and `host` block), chunks it into full replacement pages (`federation-replacement-pages.ts:7-17`), and broadcasts the entire directory to every peer.
  - Even `docs/federation-collection-budgets.md:21` acknowledges: *"Total broadcast work remains O(peers²)."*
- **Impact:** A single peer flapping triggers `O(P²)` serialization and wire traffic; a gateway restart with `P` peers reconnecting simultaneously triggers `O(P³)` work across the federation.
- **Proposed v3 Resolution:** Introduce incremental `PeerDirectoryDelta` (`directory_epoch: u64`, `seq: u64`, `PeerUpsert` / `PeerRemove`) over Lane 1 (`O(P)` per join/leave, `O(P²)` worst-case on full reconnect storm, with coalesced 100 ms debounce windows), reserving paged full sync strictly for requested initial snapshots or gap recovery.

---

### P1-2. Base64-in-JSON Tunneling (`remote_pty`, `service_forward_v1`, `file_push`) & Hardcoded Router Barrier Hacks

- **Evidence:**
  - `packages/federation/src/federation-pty-service.ts:38-151` — `pty.output` notifications carry terminal bytes as **base64 strings inside JSON** (`dataBase64`, 32 KiB chunks, 33% bandwidth inflation + JSON escaping + GC churn) instead of raw binary frames.
  - `apps/desktop/src/main/federation/federation-service-forwarder.ts:257-320` + `federation-service-socket.ts:3-17` — `service_forward_v1` polls remote TCP sockets in a `while` loop with `service.exchange` base64 JSON RPCs and 10 ms idle sleeps (`line 309`).
  - `packages/federation/src/federation-file-push.ts:14-26, 168-188, 311-327` — Legacy `file_push` sends stop-and-wait 256 KiB **base64 JSON RPCs** (`file.push.chunk`).
  - `packages/federation/src/federation-router.ts:471-487` — `FederationRouter.relayEnvelope` hardcodes a domain-specific method check for `params.envelope.method === "file.push.checkpoint"` to await `this.relayBlobTails.get(key)` before forwarding the RPC barrier!
  - `apps/desktop/src/main/federation/federation-file-pull.ts:21-23, 268-287` — `file.pull.markdown` reads up to 2 MiB into RAM and returns raw UTF-8 inline in one JSON RPC.
- **Impact:** Base64 inflation wastes bandwidth and CPU on high-throughput interactive PTYs and tunnels, while protocol-layer routers accumulate fragile method-name special cases to paper over cross-envelope ordering.
- **Proposed v3 Resolution:** Move `remote_pty` and `service_forward` onto Lane 4 (`RealtimeIo`) raw binary streams (eliminating base64 and `service_forward_v1` polling) and move `file_push`, `file_pull`, and `resumable_blobs` onto Lane 5 (`BulkBlob`) ordered streams where per-stream FIN / `STREAM_BARRIER` frames provide native ordering without router method hacks.

---

### P1-3. Wall-Clock `deadlineAt` Skew Hazard & Missing Wire-Level RPC Cancellation

- **Evidence:**
  - `packages/federation/src/federation-rpc.ts:140-144, 198-209` stamps `deadlineAt = now + timeoutMs` in sender wall-clock epoch milliseconds, and `packages/federation/src/federation-router.ts:551-561` rejects incoming requests using receiver `this.now()` (`envelope.deadlineAt <= this.now()` → `"deadline_expired"`).
  - `packages/federation/src/federation-rpc.ts:39-40, 310-320, 414-416` — `AbortSignal` cancels an RPC only if it has not yet left `FederationOutboundQueue`; once written to the socket, **no cancel frame is transmitted** to the gateway or remote owner.
- **Impact:** A few seconds of NTP drift between a laptop and an Outpost or VM causes deterministic `deadline_expired` failures on every 10-second navigation read; cancelled UI queries continue burning remote owner CPU, SQLite scans, and bandwidth until completion.
- **Proposed v3 Resolution:** Replace absolute `deadlineAt` on the wire with relative `remaining_budget_ms: u32` (decremented by each hop's monotonic elapsed time), and add a first-class `RPC_CANCEL` frame on Lane 2 (and QUIC `STOP_SENDING` / `RESET_STREAM`) forwarded end-to-end across gateways.

---

### P1-4. Missing `Sec-WebSocket-Protocol` Subprotocol Negotiation & Plaintext Tunnel-Mode Exposure

- **Evidence:**
  - `packages/federation/src/federation-transport.ts:660-684, 1478-1496` — Neither `FederationGatewayWebSocketServer` nor `establishFederationClient` negotiates a `Sec-WebSocket-Protocol` subprotocol header (RFC 6455 §4.1).
  - `packages/federation/src/federation-transport.ts:412-416, 927, 1551` — When `noiseStatic` is omitted, the transport silently enters unencrypted plaintext "tunnel mode" (`channelBinding = ""`), relying solely on an unverified assumption of outer TLS.
- **Impact:** Misconfigured proxies or cross-protocol clients can upgrade WebSocket connections before failing at application framing; leaving plaintext mode in the transport API creates an accidental downgrade surface for new hosts or tests.
- **Sibling Precedent:** **Dormer P0-1 / P1-4** mandates `Sec-WebSocket-Protocol: dormer.v1` fail-closed on `/ws` and removed all unauthenticated/unencrypted transport modes.
- **Proposed v3 Resolution:** Require canonical `Sec-WebSocket-Protocol: pwragent-fed.v3` fail-closed on WebSocket upgrade (`/v3/fed/ws`) with mandatory authenticated `CORE_NATIVE` negotiation and permanently remove plaintext tunnel mode—every WebSocket/SSH connection MUST run the authenticated inner E2E SIGMA-I session (protecting traffic end-to-end across Cloudflared, Tailscale Funnel, reverse proxies, and LAN), and QUIC MUST run TLS 1.3 + exporter-bound mutual Ed25519 proofs.

---

### P1-5. HTTP Pairing Route Prefix Drift (`/pwragent-pair` vs `/pwragent-federation/pair` vs `/pair`) & Pairing Hygiene Gaps *(Analogue of Dormer P1-2 & PWR-544 Audit)*

- **Evidence:**
  - `packages/federation/src/federation-transport.ts:471-496` accepts three separate HTTP route prefixes for short-code pairing: `"/pwragent-pair"`, `"/pwragent-federation/pair"`, and `"/pair"`, each with `/start` and `/claim` subroutes.
  - Peer identity private keys and pairing stores lack unified OS credential-store protection, per-source pairing rate limiting, and Nearby Commit-Reveal SAS pairing (forcing copy-paste codes even for two Macs on the same LAN).
- **Impact:** Unnecessary route-surface duplication across reverse proxies, Cloudflare Access policies, and clients; weaker LAN pairing UX and missing DoS/authorization hardening.
- **Sibling Precedent:** **Dormer P1-2** collapsed `/pair/*`, `/api/pair/*`, and `/api/tunnel/*` onto a single versioned `/v1/pair/*` namespace (`dormer-protocol-v1.md` §3.3.2), paired **CPace PAKE** (`pair.rs:1575-1710`, canonical binary `AD_host`/`AD_viewer`) with **Nearby Commit-Reveal SAS** (`pair.rs:1-25`), and documented authorization/revocation/Keychain hardening in `dormer/docs/security/nearby-pair-and-lock-audit.md`. **`t3code`** (`docs/internals/05_remote.md:51-53`) puts pairing secrets strictly in the URL fragment (`#code=`) so secrets never reach proxy logs or hosted origins.
- **Proposed v3 Resolution:** Standardize all HTTP endpoints under a single versioned prefix: `/v3/fed/ws` (WebSocket upgrade) and `/v3/fed/pair/{info,cpace,sas}` supporting both Dormer-style **CPace PAKE** (`pwragent://pair?...#code=<secret>`) and **Nearby Commit-Reveal SAS** (binding the full canonical transcript hash into the 6-digit + 4-word SAS), backed by OS Keychain/DPAPI/Secret Service key protection, per-source + global rate limits, and immediate active-session teardown on peer revocation.

---

### P1-6. Stacked Ad-Hoc Framing Magics (`PWB1` + `PWRBLOB1` + Double-Wrapped JSON Envelope)

- **Evidence:**
  - `packages/federation/src/federation-frame-codec.ts:37-38, 91-95` wraps payloads in optional 8-byte `"PWB1" || u32_be(len)` detected solely by sniffing the first 4 bytes of plaintext (relying on JSON starting with `{` and `PWRBLOB1` starting with `P`+`W`+`R`+`B` not colliding with `PWB1`!).
  - `packages/federation/src/federation-transport.ts:176-184, 2141-2154` stacks a second ad-hoc 12-byte magic `"PWRBLOB1" || u32_be(header_len)` around a JSON envelope for `blob_chunk` and `service_data`, while regular envelopes are double-wrapped as `{ kind: "envelope", envelope: { id, kind, protocolVersion, sourceInstanceId, ... } }` (`lines 345-348`).
- **Impact:** Brittle magic-sniffing instead of a self-describing header, wasted per-envelope JSON framing bytes, and duplicate framing code paths.
- **Proposed v3 Resolution:** Replace `PWB1`, `PWRBLOB1`, and `{ kind: "envelope" }` with one universal 16-byte big-endian `PWF3` binary frame header carrying `magic`, `version`, `lane`, `flags`, `stream_id`, `frame_type`, and `payload_len`.

---

### P1-7. Missing Post-Quantum Key Exchange (`X25519MLKEM768`) & Transport Session Rekeying

- **Evidence:**
  - `packages/federation/src/federation-noise.ts:33, 151-213` and `federation-transport.ts:119, 1562` — Hardcodes classical `Noise_IK_25519_AESGCM_SHA256` with no cipher negotiation, no hybrid post-quantum KEM, and **no `CipherState.rekey()`** method—session traffic keys remain static for days/weeks on long-lived WebSockets.
- **Impact:** Vulnerable to harvest-now-decrypt-later attacks on WAN/tunnel links and lacks periodic forward-secrecy ratcheting on long-lived desktop/Outpost connections.
- **Sibling Precedent:** **Riser `riser-ssh/1`** mandates hybrid PQ `X25519MLKEM768` (`0x11ec`, RFC 10024) as the sole default TLS 1.3 KEX on QUIC with native QUIC Key Update (`draft-riser-ssh-over-quic-00.adoc` §2.1).
- **Proposed v3 Resolution:** Support hybrid PQ `X25519MLKEM768` in both the SIGMA-I inner E2EE handshake (optional KEM slot negotiated in Flight 1/2) and QUIC TLS 1.3, and mandate automatic directional `KEY_UPDATE` every `2^24` records or 1 hour (hard ceiling `2^32` records, matching Dormer `noise.rs:22`).

---

### P1-8. Asymmetric Baseline Retry & Duplicate-Row Slot-Map Collisions

- **Evidence:**
  - `apps/desktop/src/main/federation/remote-navigation-page-baselines.ts:43-57` — When `negotiated === false` and `wire.unchanged` fails `acknowledgesCompletePage`, the client throws immediately (`"Remote navigation returned an invalid owner baseline."`) instead of falling through to the fresh retry at `lines 53-57` (unlike `negotiated === true`).
  - `apps/desktop/src/main/navigation-page-slots.ts:16-22` — `const positions = new Map(previous.hashes.map((hash, position) => [hash, position]))` silently overwrites earlier positions when two rows hash identically, causing subsequent identical rows to emit `-1` (full resend).
  - `apps/desktop/src/renderer/src/lib/navigation-window-queries.ts:147-156` vs `federation-navigation-page-deltas.ts:123-133` — `expandOwnerPage` checks slot uniqueness (`used = new Set`) and bounds `0 <= slot < prior.length`, whereas `expandWindowNavigationPage` omits duplicate-slot and negative-index checks.
- **Impact:** Inconsistent recovery behavior across peers and divergent decoder validation between Federation and IPC deltas.
- **Proposed v3 Resolution:** Single shared `applyCollectionDelta()` implementation in `packages/federation` with multi-index hash buckets (`Map<Hash, number[]>`) and identical strict bounds/uniqueness validation on both Federation and local IPC paths.

---

### P1-9. Unsigned Federation Invites & Unpopulated `FederationErrorEnvelope.error.retryable`

- **Evidence:**
  - `packages/federation/src/federation-enrollment.ts:87-141` — `pwragent-federation:...` invites are unsigned base64url JSON; `line 114` notes *"An invite is attacker-authored input: it is unsigned."*
  - `packages/shared/src/contracts/federation.ts:1543` defines `error.retryable?: boolean`, yet `packages/federation/src/federation-router.ts:377-384, 540-560` **never populates `retryable`**.
- **Impact:** Pasted invites cannot detect accidental truncation/corruption or endpoint tampering prior to dialing; callers cannot distinguish transient backpressure from permanent rejections without inspecting error strings.
- **Proposed v3 Resolution:** Sign v3 invite/pairing tokens with the host's Ed25519 identity key over a canonical binary transcript (verifiable immediately offline against the embedded host public key, with one-time CPace secret strictly in the `#code=` URL fragment) and make `retryable: bool` + optional `retry_after_ms: u32` mandatory fields on every `WireError`.

---

### P1-10. Locale-Dependent Diagnostic Hashing & Unguarded `while` Loop in Jump Search

- **Evidence:**
  - `packages/federation/src/federation-envelope-diagnostics.ts:226-229` — Sorts object keys with `a.localeCompare(b)` before hashing, making diagnostic fingerprints locale-dependent rather than deterministic UTF-16/UTF-8 byte order.
  - `apps/desktop/src/main/app-server/navigation-jump-search.ts:31-35` — `while (Buffer.byteLength(JSON.stringify({ results, notes: resultNotes })) > NAVIGATION_QUERY_MAX_RESULT_BYTES) { results.pop(); ... }` has **no `results.length > 0` termination guard**! If `resultNotes` alone ever exceeds 252 KiB, `results.pop()` returns `undefined` forever in an infinite loop.
- **Impact:** Non-deterministic diagnostic digests across OS locales and a latent main-process infinite-loop DoS if search notes exceed the budget.
- **Proposed v3 Resolution:** Use deterministic CBOR byte-order sorting everywhere and replace `while (...pop())` with single-pass `O(k)` budget admission inside the shared codec.

---

## P2 — Future v3.1+ Protocol Extensions (Post-1.7.0)

1. **P2-1. Native QUIC v1 Carrier (`pwragent-fed/3`) with Same-Socket STUN Hole-Punching & Connection Migration:** Run the identical `PWF3` frame/lane protocol over direct UDP QUIC v1 + TLS 1.3 (`X25519MLKEM768`) with RFC 5705 Exporter-bound Ed25519 proofs (eliminating outer+inner double encryption on LAN and Tailscale Direct UDP), same-socket STUN hole-punching (`Dormer` `PunchSocket`), and QUIC Connection Migration (RFC 9000 §9) for laptop sleep/network roaming.
2. **P2-2. Zero-Knowledge SNI Passthrough Relay:** Support Dormer-style `SniTicket` (`dormer-protocol-v1.md` §2.8, `dormer relay` `1× E2EE`) passthrough relays so roaming clients can reach home desktops without exposing Cloudflare Access cookies or terminating E2E TLS at an intermediary.
3. **P2-3. Asymmetric Ed25519 Delegated Capability Grants:** Allow an operator's primary desktop or fleet authority to issue time-bounded, revocable, scope-limited Ed25519-signed `GrantToken`s (analogous to Dormer P2-1) for ephemeral CI/Outpost/Boat workers without mutating global peer enrollment tables.
4. **P2-4. Browser WebTransport / WebRTC Remote Viewer Profile:** Expose `PWF3` frames over WebTransport (with an explicit non-exporter trust profile matching Riser `draft-riser-ssh-over-quic-00.adoc` §7) or 4-channel WebRTC DataChannels for zero-install browser viewing.
5. **P2-5. Post-Quantum Composite Identity Signatures (`Ed25519 + ML-DSA-44/65`):** Extend `PWF3` identity key and signature blobs with algorithm tags to support post-quantum composite signatures alongside `Ed25519` (matching Riser's `ssh-mldsa44-ed25519` profile).
6. **P2-6. IANA Registrations Before Public Ecosystem Freeze:** Request Expert Review registrations for ALPN `pwragent-fed/3` and TLS Exporter label `EXPORTER-pwragent-fed-v3` (using `pwragent-fed/3-exp` + `EXPERIMENTAL-pwragent-fed-v3` per RFC 5705 §4 during pre-IANA draft deployment).
