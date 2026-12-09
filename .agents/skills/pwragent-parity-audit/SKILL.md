---
name: pwragent-parity-audit
description: >-
  Audit PwrAgent for silent boundary field drops, prefix-based protocol-scheme
  asymmetry, and dual-path parity drift (Local vs. Federated, Live vs. Hydrated
  readThread, and cross-surface projections), and convert each finding into
  compile-time exhaustive contracts and differential parity tests. Use when
  adding or changing Federation hops, IPC request/event contracts, protocol URL
  schemes, live vs. replay transcript items, or auditing a subsystem for parity.
---

# PwrAgent Parity & Boundary Contract Audit

Audit boundaries where two code paths must agree or where an object crosses a trust/wire boundary. Replace manual allowlists and prefix checks with compile-time exhaustive policies and cheap differential tests so future changes cannot silently drop fields or drift across surfaces.

Read the [property, model and oracle testing policy](../../../docs/property-model-oracle-testing.md) for CI budgets and follow [local CPU checkout](../../../docs/local-cpu-checkout.md) before running tests or builds.

## Where drift hides

| Drift family | What to inspect | Failure mode |
| --- | --- | --- |
| **Wire / trust-boundary reconstructions** | Federation encoders/decoders, RPC forwarders, request dedup keys, search/compact allowlists, and `as <Contract>` casts. | Optional fields added to a shared contract compile silently without being copied, forwarded, or keyed (e.g., `usagePricingAt` / `rendererImageParts` drops, `readReason` dropped by `readThreadForPeer`, `countsAsActivity` omitted from dedup keys). |
| **Protocol / URL scheme dispatch** | Scattered `.startsWith("pwragent-image://...")`, `file://`, `data:`, or custom-scheme checks across main, Federation, and renderer. | One surface handles `file/` and silently falls through to a broken or CORS-blocked path on `federation/` (e.g., `loadImageBlob`, `TranscriptImage` alpha probing, `readTranscriptImageForRenderer`). |
| **Live stream vs. hydrated `readThread`** | Main-process live event gates (`backend-registry.ts`), live materializers (`transcript-images.ts`), and renderer live projections (`useThreadSessionState.ts`, `live-transcript-activity.ts`) vs. replay normalizers (`codex-app-server/client.ts`, `packages/shared/`). | An item renders only after reload or loses cache URLs / dimensions / metadata during the live turn (e.g., Codex `imageGeneration` or image-only `agentMessage`). |
| **Local vs. Federated & cross-surface parity** | Direct Sequenced, Direct Unsequenced, and Gateway-Relayed Federation delivery; Desktop vs. Outpost; Main thread view vs. Star Map / Messaging / Remote Window. | A feature works locally or on one surface but degrades silently on another (e.g., `<ThreadMarkdown>` falling back to `.thread-markdown__image-literal`). |

## Audit and conversion procedure

### 1. Inventory the boundary with bounded searches

Start with `rg -l` or `rg --count-matches` (excluding `__tests__`) to locate:
- Manual object literals rebuilding a shared contract type or casting `as <Contract>`.
- Request-forwarding wrappers and in-flight deduplication keys listing individual fields of a request type.
- Repeated `.startsWith("<scheme>://")` or regex checks on protocol URLs across main and renderer.
- Live-event switch/if allowlists that duplicate replay item handling.

Inspect only the matched files and line ranges. Classify every field of each target contract by trust boundary before changing code:
- **Forward / rewrite:** owner-authored data that must survive wire hops (with any transport URL rewrite).
- **Local-only:** owner-private state that must be stripped on egress and ignored on hostile ingress (security / leak boundary).
- **Viewer-attached / derived:** stamped by the receiver from authenticated peer identity (e.g., `federationTarget`) or computed locally in the viewer (e.g., `rendererActivityEntry`).

### 2. Enforce exhaustiveness at compile time

- **Policy table driving the mapper:** Define `const <CONTRACT>_POLICY = { ... } as const satisfies Record<keyof T, Policy>` and derive **both** the TypeScript return type and the runtime key list directly from that table—never keep a second hand-written field list beside the policy table. See `AGENT_EVENT_FEDERATION_POLICY` and `pickFederatedAgentEventFields` in [federation-event-stream.ts](../../../apps/desktop/src/main/federation/federation-event-stream.ts) for the canonical pattern.
- **Route both egress and ingress through the policy:** Egress strips non-federated fields by policy; ingress accepts only policy-allowed fields and always stamps authenticated receiver identity.
- **Discriminated-union scheme parsing:** When both main and renderer branch on a protocol URL scheme, place one canonical parser in `@pwragent/shared` returning a discriminated union and dispatch with `switch (parsed.kind)` + `assertNever`. Keep intentional exclusions (such as blocking remote SVG scripts or skipping remote images on rewind) explicit in their `case` arm.

### 3. Lock in schema-complete and differential tests

Reuse the shared desktop-main test helpers instead of reinventing comparators:

- **Schema-complete property tests** ([helpers/schema-arbitrary.ts](../../../apps/desktop/src/main/__tests__/helpers/schema-arbitrary.ts)): Use `SchemaArbitrary<T>` (`Record<keyof Required<T>, fc.Arbitrary<NonNullable<T[K]>>>`) and `schemaCompleteRecord` so adding any new optional field to `T` fails `pnpm typecheck` on the test generator until populated. Always verify both directions: allowed fields survive every hop, and `local_only` / `viewer_attached` fields never leak on egress or survive spoofed ingress. Add `@ts-expect-error` negative proofs for a hypothetical extra field on both the policy table and `SchemaArbitrary<T>`. See [boundary-contracts.property.test.ts](../../../apps/desktop/src/main/__tests__/boundary-contracts.property.test.ts).
- **Differential parity tests** ([helpers/differential-parity.ts](../../../apps/desktop/src/main/__tests__/helpers/differential-parity.ts)): Use `compareParityRecords` (generalized from `owner-conformance`'s `diffShapes`) and `describeParityBaselineChange` along the relevant axis:
  - **Local vs. Federated:** Wire real in-memory `DesktopFederationRuntime` instances across `direct-sequenced`, `direct-unsequenced`, and `gateway-sequenced` (no SQLite, no sockets) into the real consumer (e.g., jsdom `<ThreadMarkdown>`), asserting 0 shape and semantic-value diffs after validating expected transport URL differences.
  - **Live vs. Hydrated:** Run real live materialization/projection and real hydrated `readThread` replay on the same fixture items and assert 0 diffs.
  - See [differential-parity.test.ts](../../../apps/desktop/src/main/__tests__/differential-parity.test.ts) and [owner-conformance.test.ts](../../../apps/desktop/src/main/__tests__/owner-conformance.test.ts).

### 4. Prove bug-catching power and respect CI budgets

- Confirm every new parity or contract check **fails** on pre-fix code (or against a targeted simulated drop/regression when locking in an already-fixed surface) with an actionable diff naming the missing field or divergent DOM/value invariant.
- Keep `fc.assert` strictly over pure in-memory codecs and parsers (<= 100 runs, < 200 ms per file). Use `it.each` / named examples—never `fc.assert`—around jsdom `render()`, `StateDb`, or filesystem fixtures so `pnpm lint:property-budget` passes without baseline exemptions.
- Never weaken `.dependency-cruiser.cjs`; place shared parsers/contracts in `@pwragent/shared` when both main and renderer need them.

## Verification

Run the focused checks matching the files you touched:

- Targeted Vitest suites (`--maxWorkers=4`)
- `GOMAXPROCS=4 pnpm typecheck`
- `OXLINT_THREADS=4 pnpm lint:oxlint` and `OXLINT_THREADS=2 GOMAXPROCS=2 pnpm lint:oxlint:typed` (when editing production code)
- `pnpm lint:property-budget`
- `pnpm lint:boundaries`
- `pnpm check:main-bytecode` (when editing reachable main-process modules)

## Ongoing guardrails for new changes

Waves 1–5 locked in the core Federation wire contracts, custom protocol URL parsing, federated image ingress, and Codex/Claude/ACP live-vs-hydrated tool image parity. Apply this skill whenever adding or changing:
1. Any new Codex, Claude, or ACP live `item/started` / `item/completed` item type or replay normalizer — route image/media URLs through `@pwragent/shared/transcript-image-sources` (`normalizeSafeToolImageUrl`, `buildValidatedBase64ImageDataUrl`, `readLiveToolImageParts`) and add an Axis 2 `compareParityRecords` test.
2. Any newly added Federation RPC handler, durable request payload, or summary allowlist — enforce compile-time `satisfies Record<keyof T, Policy>` tables (see `federation-turn-ingress.ts`, `durable-turn-request-service.ts`, `navigation-search-result.ts`, and `federation-collection-reads.ts`).
3. Cross-surface projections (Main thread view vs. Star Map / Messaging / Remote Window) for newly added `NavigationThreadSummary`, `AppServerThreadEntry`, or `AppServerThreadActivityDetail` fields.
4. Any new custom protocol URL scheme or peer-supplied media/resource ingress path — verify WHATWG scheme/control-char normalization and peer-scoping parity across live (`item.content`, `item.contentItems`, `item.content_items`, `item.images`), hydrated, and queued-turn paths.
