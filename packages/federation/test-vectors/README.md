# PWF3 application compatibility checks

Run from the repository root with the repository Node version and CPU budget.

```sh
pnpm test --maxWorkers=4 pwf3-compatibility.test.ts pwf3-registry.test.ts packages/federation/src/pwf3/__tests__ pwf3-runtime-policy.test.ts pwf3-desktop-history-adapter.test.ts
swift packages/federation/test-vectors/verify-pwf3-application.swift
```

## Published baseline

[The shared test](../../shared/src/contracts/__tests__/pwf3-compatibility.test.ts) starts with the 433 static registry entries from v1.6.32 (`5d400acd05283ebeddad0c1b556abbfcfba997f3`). That tag and this integration branch's starting point have the same application registry. There are 79 domain reads, 159 dispatches, 159 lookups and 36 other entries. These counts measure wire variants. They say nothing about which operations an owner serves.

The baseline is the JSON result of applying [fingerprints](../../shared/src/contracts/__tests__/pwf3-fingerprints.ts) to the **tag's** exported `pwf3Operations`. To reproduce it, extract the tag's `packages/shared/src` with `git archive` into an ignored scratch directory and import that registry alongside the test helper. The helper imports only types from the working registry. Tests need no Git history. Each SHA-256 digest covers the family, variant, static gates, errors, request, response and stream descriptors including field names, integer keys, optionality, tagged cases and bounds.

The portable comparison removes just the listed optional suffixes without renumbering fields. A second comparison pins the full signatures of the affected entries. Two additional digests cover the v4 history response and its nested desktop entry. For an intentional extension, inspect the affected descriptors against the tag, pin its negotiated shape separately and add a mixed-version case. Keep the historical file intact. This check detects drift during development and does not establish a wire freeze.

The [v1.6.33 Connect signatures](../../shared/src/contracts/__tests__/pwf3-connect-v1.6.33.json) come from the same procedure on v1.6.33. They extend the thread list and collection subscription with Connect scopes and add a dashboard subscription. The test overlays those three signatures on v1.6.32 and checks all 434 resulting entries. Session tests use the published offers in both directions with current implementations. They exercise negotiation and admission, without launching historical binaries.

CONNECT v6 changes no descriptor, so the fingerprints stay the same. Only the phone and its verified ingress offer it. Either older side selects v5 or lower and keeps the published whole-list reset when a computer leaves. [The computers oracle](../../../apps/desktop/src/main/__tests__/connect-computers.oracle.test.ts) runs the current phone client at v7 and at v5 against the gateway.

CONNECT v7 adds the optional `version` suffix to the dashboard subscription. The routed operations keep their descriptors. A phone, gateway or owner on v6 or lower never sends or receives it, and [the threads oracle](../../../apps/desktop/src/main/__tests__/connect-threads.oracle.test.ts) checks that no action reaches such an owner.

CONNECT v8 adds the `connect.link` family: `open`, `pull`, `push` and `close`. Its four signatures are pinned with the extensions, and the test keeps them apart from the published entries. Only a phone and its verified ingress offer v8, so no desktop link carries it. [The link tests](../../../apps/desktop/src/main/__tests__/connect-links.test.ts) run the current phone client over a real session, and against a v7 gateway.

CONNECT v9 adds the `connect.image` family (`check` and `put`), the optional `connectImages` field of `turn.start` and the optional `images` field of `thread.history`. The two suffixes are removed for the historical comparison, and all four signatures are pinned with the extensions. Links between computers offer v9, because the owner of a thread can be behind the gateway. [The image tests](../../../scripts/connect-ios-images.test.mjs) run the phone page against that topology, an owner on v7 and a gateway on v8.

CONNECT v10 adds no operation. It adds the optional `launch` field to the PROJECT_DIRS roots scope, and lets a phone use six `thread.create` input fields that exist since v1.6.32. The compatibility test removes that field and finds the published signatures.

CONNECT v11 adds the `connect.inbox` family, and an optional `inbox` field to the dashboard coverage and to the metadata of the `connect-owner` page. The vectors predate all of them.

CONNECT v12 adds no operation. It adds the optional `joinRunning` field (key 25, previously named `connectSteer`) to `turn.start` and the optional `working` field to `thread.history`. Both suffixes are removed for the historical comparison. [The steering test](../../../apps/desktop/src/main/__tests__/connect-steer.property.test.ts) runs the phone's request through the owner's inbox and queue, and [the page tests](../../../scripts/connect-ios.test.mjs) check that neither field reaches a computer on v11. Desktop peers that negotiate core bit 13 also use key 25 with the same digest. The client and owner check the native grants independently. The [turn binding oracle](../../../apps/desktop/src/main/__tests__/connect-turn-binding.oracle.test.ts) pins the original CONNECT bytes.

CONNECT v13 adds the `get` variant of `connect.image` and the optional `pictures` field of `thread.history`. The compatibility test removes that field and finds the published signatures.

CONNECT v14 adds no operation. It adds the optional `activity` and `steps` fields to `thread.history`, which the same test removes. [The activity test](../../../apps/desktop/src/main/__tests__/connect-activity.property.test.ts) interleaves reads, pushed text and a provider whose history lags.
CONNECT v15 adds the `connect.voice` family: `status`, `start`, `pull`, `push` and `end`. Its five signatures are pinned with the extensions. No desktop link carries them.

CONNECT v16 adds no operation. It adds the optional `reopen` field to `todo.resolve`, which the compatibility test removes. [The reopen test](../../../apps/desktop/src/main/__tests__/connect-reopen.property.test.ts) runs it against the owner's to-do service, on the gateway and behind it, and against v15 on either.

CONNECT v20 selects separate read-only THREAD_TODOS feeds by ID. Both `connect-factory` and `connect-dreaming` require NAVIGATION v5 and mask 3. Only the latter adds scoped scan and adoption data. The [gateway test](../../../apps/desktop/src/main/__tests__/connect-dreaming.oracle.test.ts) covers local and routed reads, v18 and v19 peers and replay of a reviewed repair. The ordinary to-do feed and commands retain their previous shapes.

CONNECT v18 adds no operation. It adds the optional `stages` field to the `command.receipt` lookup for `thread.create` and to its receipt, which the compatibility test removes there and where `events.subscribe` and `queue.lookup` nest them. [The page test](../../../scripts/connect-ios-images.test.mjs) runs it on the gateway and behind it, and against v17 behind it.

CONNECT v26 adds the read-only `connect-factory-board` selector. The paired phone, gateway and selected owner must support it. The owner checks verified phone ingress, NAVIGATION v5 and mask 3. Neither the project summary nor a workflow reference substitutes for Inbox consent or authorizes an action.

CONNECT v28 adds the `file` variant of `connect.image`, which reads a file that an assistant's reply links. The owner looks for the link in its own copy of the thread's replies before it opens anything.

## Executable examples

The [application JSON](../../shared/src/contracts/pwf3-golden-vectors.json) holds 39 valid and 13 invalid or denied examples. Vitest checks the production TypeScript encoder, the shared schema codec, the desktop history projection and two Python producers. The application Python script constructs integer maps and expected errors from fixed inputs, including dispatch hash inputs, independently of JSON field order and the live registry. Swift decodes the same bytes, maps the expected names to explicit positions and checks the negative rules against their positive controls. Run Swift separately on a Swift host. The iOS application uses a TypeScript client behind a Swift shell. The standalone reader does not exercise that app.

The examples cover selected requests, responses and events, including composite anchors, zero and maximum totals, durable files, history, directory metadata and rejection of a bad last event. The static digest cannot inspect callback bodies, negotiated projections selected at runtime or owner policy. Registry admission tests exercise every variant in TypeScript. Independent examples cover a subset of those operations. These checks alone do not prove all RFC §10 scenarios, mobile interoperability or live multi-hop behavior.
