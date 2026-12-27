# Shipping phone graph companion

PWR-1047 adds a shipping-client result beside
`pwf3-graph-acceptance-gate.test.ts`. That broad contract suite remains unchanged.
These are separate results; a desktop contract client does not establish what
the phone can request.

## Boundary and oracle

The companion runs `relay/viewer.ts`, the iOS `gatewaySession` list controller,
`phoneOptions` with verified Connect ingress, `Session`, `ConnectReads`,
`ConnectRelay`, `ConnectBridge`, and the owners' `bindApplication` adapters.
The gateway and each owner are paired using real ephemeral identities. Their
traffic crosses serialized encrypted sessions in one Node process. The phone
must authenticate as a `client`, with its device identity and a 7 or 3 grant;
replacing it with a desktop peer fails the fixture assertions. Unverified
ingress cannot route to an owner.

The outer Access decision is supplied by the fixture. Provider inventory,
transcripts, turn effects and the receipt table are controlled in-memory
ports. The owner oracle is a separate ordered set of accepted request texts;
after each operation it is compared with the effect log. The receipt table is
not the durable production database. Each generated invocation, including a
shrink, resets the oracle, effect log and receipt table after the previous
case's pending relay work drains. The preview probe uses the real
`ConnectLinks` handler with a controlled `open` port. It proves request decoding,
phone-grant enforcement and handoff only. It bypasses
`DesktopFederationRuntime.openPhoneLink`/`forwardLink`, so it does **not** prove
owner forwarding permission, named-port validation or a usable localhost
preview. Those production paths are covered separately by `connect-links.test.ts`;
combining them with this graph remains a gap. No Agent CLI, live account, native app, physical
phone, Cloudflare path, or owner-process crash is exercised.

`connect-phone.ts` supplies the existing production viewer fixture. Its new
optional transport hook schedules actual records; existing callers retain
their microtask transport. `phone-graph.ts` is separate from PWR-1044's creation
and to-do fixtures in PR #5913. The base is `73017a8456`. PWR-1048 was in
progress without a published PR when the registry and CONNECT version calls
were checked; this companion uses the current registry to validate its probes.

## Cases

- The paired gateway lists itself and two delegated owners through the iOS
  list controller. The phone selects one owner's transcript. The other owner
  produces marked, unrelated invalidations without a content subscription.
- A delegated reply acts on the controlled owner while its serialized answer
  is withheld. The test first waits for the selected thread's own subscription
  ACK, then correlates the serialized held record with the incoming dispatch's
  stream ID and recovered receipt bytes. Both the owner link and phone transport are replaced. The same
  phone identity recovers the receipt and retries the request with one effect.
  Old records are delivered and duplicated after the new transcript is read.
  The replacement view and connection remain current. Narrowing the phone's
  grant rejects another reply.
- An owner losing eligibility while its provider read waits cannot deliver
  that read. Cleanup begins with an acknowledged live relay subscription and
  an additional blocked provider read (one pending call). Disconnect must
  reject that read and clear socket listeners and all gateway/relay bindings
  before the provider is released.
- The generated oracle test schedules wire delivery, provider reads, owner
  admission and answer completion. Concurrent same-ID replies, replay, read,
  and grant changes run against the independent effect oracle. Both concurrent
  dispatch outcomes settle and are checked before advancing the model. This
  generated model covers ordering, not deadline expiration; it uses no fake
  timers or generated time jumps. Only fixed dashboard/scaling examples advance
  their debounce timers. Records within a live encrypted stream retain their order;
  different asynchronous completions can reorder. Old-stream records are
  dropped/replayed in the named recovery case.

The transport switch here replaces direct sessions for the same identities.
Redundant multi-gateway routes remain a separately named result in the broad
contract graph suite. Saved-view implementation is unchanged; existing
`connect-computers.oracle` and `connect-dashboard-resume.dst` tests run alongside
the new cases.

## Capability matrix

One test validates each request against the current registry before probing
the production viewer. It asserts that unsupported delegated calls send zero
bytes. Only the viewer promise's rejection is captured; scheduler timeouts fail
the test. The fixture does not manufacture unsupported responses. Preview
handoff and reply requests with a read-only pairing instead receive an actual
`ERR_SCOPE_DENIED` from the wire. Update this table and that test together as
phone capabilities land; do not add desktop identity or broader grants.

| Operation | Observed phone path | UI inventory, not UI execution |
| --- | --- | --- |
| Generic file download | Delegated `resource.prepare` rejected before send | No generic file browser; message images are a separate capability |
| Git status | Delegated `domain.read` rejected before send | No Git status screen |
| Git squash merge | Delegated command rejected before send | A merge to-do action is a different operation |
| PTY open | Delegated command rejected before send | No terminal screen |
| Localhost preview gateway handoff only | `connect.link` decodes and reaches a controlled port; read-only pairing denied. Owner forwarding policy is **not tested here** | `LinkPage` exists; no usable-preview claim |
| Generic TCP open | Delegated command rejected before send | No arbitrary TCP UI |

## Failure evidence

The listener test failed on the original viewer: message, error and close
listeners remained attached (`[0, 1, 1, 1]`, expected four zeroes). The scoped
fix names the message listener and removes all socket listeners during stop.

Deleting only the production viewer's owner-route eligibility check made the
capability test fail on the file case: it received a wire `ReadError` where the
route should have been refused locally. Restoring the exact source restored
the passing result. This mutant changes a real guard, not a test adapter.

Three further precise mutants establish that the strengthened checks are not
vacuous; each fails its targeted test and is restored byte-for-byte afterward:

- Removing `feed.log.rotate()` in `ConnectDelegation.invalidate` fails the
  scaling probe waiting for the selected change callback.
- Removing `ConnectRelay.closed`'s `servers.delete(phone)` fails cleanup with
  one remaining relay, despite zero pending calls.
- Leaving an unsupported viewer request unresolved fails the route matrix
  with a scheduler timeout, rather than passing as a local refusal.

## Measured work

The local sweep ran 500 oracle cases. Two pinned sequences cover concurrent
denials before grant restoration and an accepted send/replay/read; the remaining
cases are generated. CI defaults to three cases
and one 2-owner/2-burst scaling fixture. `PWR_PHONE_SCALING=1` expands the
scaling probe to the seven rows below. Each burst updates the selected owner
and every unrelated owner's backend state, advances the owner's 300 ms debounce,
requires the selected-thread change callback, then reads the selected transcript.
The measurements start after the initial dashboard and transcript reads and
the selected subscription's matching ACK. Every reread waits for its new ACK;
teardown drains before recording totals. Frame bytes come from Session's
transport observer; record bytes come from the actual phone transport.

| Owners | Bursts | Cold dashboard RPC bytes | Update RPC / event bytes | Phone record bytes, both directions | Selected provider reads |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 2 | 662 | 168 / 140 | 1,448 | 2 |
| 4 | 2 | 940 | 168 / 140 | 1,448 | 2 |
| 8 | 2 | 1,496 | 168 / 140 | 1,448 | 2 |
| 2 | 4 | 662 | 336 / 280 | 2,896 | 4 |
| 2 | 8 | 662 | 672 / 560 | 5,792 | 8 |
| 4 | 4 | 940 | 336 / 280 | 2,896 | 4 |
| 8 | 8 | 1,496 | 672 / 560 | 5,792 | 8 |

Every probe has zero unrelated transcript reads, zero marked unrelated content
at the phone, zero phone owner advertisements and zero realtime/bulk lane
bytes. These bounds do not establish latency or throughput on a device.
Physical-device evidence remains in PWR-913.

## Verification commands

The default targeted run passed 164 tests across nine files: the three new
phone graph files, the full graph contract gate, `connect-v5-create-and-todos`,
`connect-computers.oracle`, `connect-dashboard-resume.dst`,
`connect-threads.oracle`, and `connect-links`.

Local exploration uses `MBT_RUNS=500 PWR_PHONE_SCALING=1` with the three phone
graph files through `pnpm exec vitest run --config vitest.workspace.mts`.
Required checks passed: `pnpm lint:property-budget`, `pnpm lint:oxlint`,
`pnpm lint:oxlint:typed`, `pnpm typecheck` (including iOS), and
`pnpm lint:boundaries`. CPU checkouts and explicit four-worker/thread budgets
bounded these runs.
