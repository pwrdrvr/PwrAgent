# Native federation Tier 2 owner evidence

This maps the 86 native queries and 165 native commands to the evidence that a production owner does what each one says. It was made on 2026-12-24 against `f130a3c729`, which contains the Tier 2 merge `b1ea9c82f1` (#5780). It is an audit. It does not change a release gate, authorize a wire freeze or replace the RFC §11.5 checks in [the protocol RFC](rfc/pwragent-federation-protocol-v3.md). Commands and measurements are in [the Tier 2 verification record](pwf3-tier2-verification.md).

## Evidence classes

| Class | What it shows | What it cannot show |
|---|---|---|
| **Recorder** | Every operation crosses the wire and reaches its named port. `pwf3-tier2-dispatch.test.ts` covers all 251, direct and routed, with duplicate IDs, receipts, disconnect and revocation. | Anything past the port. Its ports are fakes. |
| **Bound port** | The production binding maps the request and reply. The service behind it is a `vi.fn`. | Whether the real service accepts that call or keeps the result. |
| **Real owner** | The production binding and the real service, with its SQLite store, file or FIFO. | Live providers, Electron and real peers. |
| **Owner process** | The whole owner service in its own process, over real sockets, up to three hops away. `pwf3-four-node.oracle.test.ts`. | It checks that ordinary use works, and turn receipts after a restart. It does not run on Windows. |
| **Synthetic session** | A current build that offers the profiles of a published release. | How the published binary behaves. |
| **Released codec** | v1.6.32 and v1.6.33 source encode and decode 79 reads, 159 dispatches and 159 receipts, both ways. | Owner effects. It also excludes the operations added later. |

The recorder and released codec apply to every row below, apart from the later additions. The table gives the strongest further evidence.

## Map

| Family | Queries / commands | Real owner or owner process | Bound port only |
|---|---:|---|---|
| Turns | 1 / 7 | Start, steer, queue, interrupt, durable receipts across a restart | Restart, recover, control |
| Queue | 1 / 5 | **Cancel** | Edit, release, reorder, pause over the wire. Their guards are tested against the FIFO below the wire. |
| Threads | 3 / 26 | Create, rename, archive, parent, seen, rewind undo, origin records | Restore, pin, order, mount, settle, snooze, lock and the other controls |
| Schedules | 0 / 3 | Create, update, cancel, **compact create** | Run |
| Dependencies | 0 / 1 | Create, list | Cancel, hold, dismiss, notices |
| To-dos and reviews | 4 / 13 | List, raise a plan, dismiss, defer, **decline** | Other `todo.change` actions. See the gaps below for the compact commands. |
| Notifications | 3 / 4 | **Dismiss** | Other `notifications.change` actions. See the gaps below for the compact commands. |
| Checkouts | 3 / 5 | Request, status and release through `authorityAction` | Extend, delegate. See the gaps below for the compact commands. |
| Git and forge | 11 / 20 | Forge reads, pull request list | Every write: merge, commit and push, worktrees, handoff, clone |
| Files and blobs | 3 / 2 | Push, reads and interrupted transfers | Record |
| Directories | 3 / 9 | Roots, browse, register, attach | Remove, archive, settle, pins, detach |
| Agent memory and agents | 1 / 3 | Compare-and-swap write | Stop, dismiss failed |
| Services (TCP) | 2 / 8 | Discover, declare, lease, renew, release, remove, stop server, stream | None. The owner refuses open and close. |
| Terminals (PTY) | 3 / 6 | Open, input, resize, snapshot, close | Rename |
| Research | 9 / 7 | None | `research.records`, `research.apply` |
| Factory | 5 / 5 | None | All |
| Messaging and handoff | 5 / 6 | None | All |
| MCP, model, runtime, execution, environment, approval, launchpad | 7 / 17 | None | All |
| Admin and Outpost | 9 / 11 | Shutdown and cancel | Everything else |
| Usage, tools, output, search, navigation, owner watch, attention, operator, review, rewind | 13 / 7 | Search, navigation, stored tool accounting | Review starts, operator replies, attention release |

**Bold** entries are new in `pwf3-tier2-owner-effects.test.ts`.

A text search finds 35 operations with only the recorder before this audit. It finds no current desktop code that sends them, but any full peer can:

- Queries: `directory.launchpad`, `messaging.binding`, `admin.peers`, `todo.environment`, `todo.autoFix`, `operator.state`, `factory.state`, `checkout.state`, `checkout.status` and `research.snapshot`, `changes`, `events`, `search`, `readItem`, `harnessStatus`, `harnessCheck`.
- Commands: `pty.detach`, `operator.reply`, `todo.resolve`, `batch`, `check`, `project`, `access`, `plan`, `disarm`, `deploy`, `notifications.seen`, `dismiss`, `manage` and `research.work`, `prepare`, `withdraw`, `update`, `harnessStart`, `harnessReconcile`. The owner refuses `todo.deploy` and four of the research commands before admission.

The new authority tests now run some of the compact to-do, notification and checkout commands against real services.

## Dimensions

`pwf3-tier2-owner-effects.test.ts` runs one command from each of seven families through the production bindings: to-do, review, schedule, dependency, notification, queue and checkout. Each result is read from the service that owns the state.

| RFC §11.5 case | Checked against the owner's state |
|---|---|
| Direct and routed | Both, for every case below except the message limit |
| Duplicate IDs | Concurrent, repeated and changed payloads leave one effect |
| Revoked | A grant that ends between the durable claim and the effect leaves no effect |
| Reconnect and stale reply | Recovery is a lookup on the replacement session. The late reply changes nothing. |
| Uncertain receipt | The effect commits and its completion receipt does not. The command never reports completion, never repeats and becomes `uncertain` after five minutes. |
| Oversized input | For schedule, dependency, queue and checkout, one character over the field limit is refused at the owner's session, before dispatch. The other three share a 262,144-character limit that no message can carry. A command over the 256 KiB message limit fails unsent and is not called uncertain. |
| Mixed version | Published CONNECT 1 and 3 offers, from either side. To-do, review, dependency, notification and checkout refuse without a receipt or a change. Schedule and queue complete. |

Four temporary changes to the owner confirmed that these tests fail when the rule is removed: no duplicate guard, no payload comparison, no authorization before the effect and a wrong notification binding. The duplicate and payload guards each exist twice, so removing one copy alone changes nothing.

## Known gaps in the owner

`pwf3-tier2-command-authority.test.ts` states each rule and marks it as an expected failure. A fix turns the test red until it becomes an ordinary test.

1. **The origin fence misses nine commands.** `originFencedTags` in `pwf3-desktop-engine.ts` lists 13 names that no command has. A viewer whose hop lacks the operate grant but has manage is refused `thread.rename` on another origin's thread. It is not refused `schedule.upsert`, `schedule.cancel`, `schedule.run`, `execution.set`, `execution.queue`, `execution.cancel`, `runtime.option`, `thread.jobMonitor` or `dependency.write`. The test creates a real schedule and a real wait on such a thread. A peer with both grants is unfenced by design, so this needs a hop that separates them.
2. **Compact to-do commands ignore their target.** `todo.write`, `todo.resolve`, `todo.check` and `todo.access` change a card on another thread and accept a stale revision. The phone path checks both.
3. **`todo.write` completes a card it was asked to keep open**, and ignores its title. `todo.review` accepts a stale revision.
4. **Compact checkout commands cannot work.** The production authority rejects their shape, so `checkout.request` and `checkout.release` end as `uncertain` with no effect. The desktop sends `authorityAction`, which works.
5. **`notifications.dismiss` ignores its thread**, and `notifications.manage` reports completion for an enable that does nothing.

Whether the fence should also cover `thread.reaction`, `thread.pin`, `files.record` and `factory.continuation` is undecided. All four are admitted today.

## Still unproven

- Real effects for everything in the "Bound port only" column. Git writes matter most, because they change repositories.
- The RFC §11.5 failure cases for anything outside the seven families above, turns, rename and file transfer. The owner processes check ordinary use only.
- A published binary on either end. The synthetic sessions and the source codec do not replace one.
- An owner process that dies between an effect and its receipt. These tests fail the commit in a live process.
- Revocation while a provider call is already running.
- Fence results for `thread.seen`, `thread.settle` and `thread.snooze`, whose sample inputs are refused earlier as unsupported.
- Live providers, a physical phone, real hosts and latency.
