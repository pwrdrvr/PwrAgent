# Native federation Tier 2 owner evidence

This maps the 86 native queries and 165 native commands to the evidence that a production owner does what each one says. It was made on 2026-12-24 against `f130a3c729`, which contains the Tier 2 merge `b1ea9c82f1` (#5780). `messaging.unbind` (#5735) came later and is not counted. It records what the audit found and the owner fixes made with it. It does not change a release gate, authorize a wire freeze or replace the RFC §11.5 checks in [the protocol RFC](rfc/pwragent-federation-protocol-v3.md). Commands and measurements are in [the Tier 2 verification record](pwf3-tier2-verification.md).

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
| To-dos and reviews | 4 / 13 | List, raise a plan, dismiss, defer, **decline**. `todo.project` | Other `todo.change` actions. `todo.plan` |
| Notifications | 3 / 4 | **Dismiss** | Other `notifications.change` actions |
| Checkouts | 3 / 5 | Request, status and release through `authorityAction` | Extend, delegate |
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

Before this audit, a text search found 35 operations with only the recorder. It found no current desktop code that sends them, but any full peer can:

- Queries: `directory.launchpad`, `messaging.binding`, `admin.peers`, `todo.environment`, `todo.autoFix`, `operator.state`, `factory.state`, `checkout.state`, `checkout.status` and `research.snapshot`, `changes`, `events`, `search`, `readItem`, `harnessStatus`, `harnessCheck`.
- Commands: `pty.detach`, `operator.reply`, `todo.resolve`, `batch`, `check`, `project`, `access`, `plan`, `disarm`, `deploy`, `notifications.seen`, `dismiss`, `manage` and `research.work`, `prepare`, `withdraw`, `update`, `harnessStart`, `harnessReconcile`. The owner refuses `todo.deploy` and all six of the research commands before admission.

The authority tests now run `todo.autoFix`, `operator.reply`, the compact to-do commands except `plan` and `deploy`, and the compact notification commands against real services.

## Dimensions

`pwf3-tier2-owner-effects.test.ts` runs one command from each of seven families through the production bindings: to-do, review, schedule, dependency, notification, queue and checkout. Each result is read from the service that owns the state.

| RFC §11.5 case | Checked against the owner's state |
|---|---|
| Direct and routed | Both, for every case below except the message limit |
| Duplicate IDs | Concurrent, repeated and changed payloads leave one effect |
| Revoked | A grant that ends between the durable claim and the effect leaves no effect. The caller gets a failed receipt or "outcome unknown", never a refusal. |
| Reconnect and stale reply | Recovery is a lookup on the replacement session. The late reply changes nothing. |
| Uncertain receipt | The effect commits and its completion receipt does not. The command never reports completion, never repeats and becomes `uncertain` after five minutes. |
| Oversized input | For schedule, dependency, queue and checkout, one character over the field limit is refused at the owner's session, before dispatch. The other three share a 262,144-character limit that no message can carry. A command over the 256 KiB message limit fails unsent and is not called uncertain. |
| Mixed version | Published CONNECT 1 and 3 offers, from either side. To-do, review, dependency, notification and checkout refuse without a receipt or a change. Schedule and queue complete. |

Four temporary changes to the owner confirmed that these tests fail when the rule is removed: no duplicate guard, no payload comparison, no authorization before the effect and a wrong notification binding. The duplicate and payload guards each exist twice, so removing one copy alone changes nothing.

## Gaps found and fixed

`pwf3-tier2-command-authority.test.ts` states each rule and reads the result from the owner's services. Every rule failed on the owner before its fix.

| Gap | Rule now |
|---|---|
| The origin fence listed 13 command names that do not exist, so nine commands ran on another origin's thread with the manage grant alone. #5810 corrected those names separately. The list still left out `thread.pin`, `thread.reaction`, `thread.settle`, `thread.snooze`, `thread.seen` and `thread.jobMonitor`. | The list is typed by the registry, so an unknown name does not compile. The test sends every thread command and allows only the two exceptions below. |
| `todo.change` and the compact to-do commands had no fence. `todo.change` names a card by ID. | A card or review counts as the thread it is on. |
| Compact to-do commands changed a card on any thread, at any revision. | The thread and the revision must match, or the receipt says failed and nothing changes. `todo.batch` checks every item first. If the owner then settles only some, the receipt says uncertain. |
| `todo.write` completed a card it was asked to keep open, and dropped its title. | It applies open, done and dismissed. It refuses another status or a changed title, because the owner cannot rename a card. |
| `todo.action` could start a thread without a reviewed prompt. `todo.access` accepted any peer name. | `todo.action` must name the card's own action, and `start_thread` needs the reviewed form. `todo.access` accepts only the caller. |
| Compact checkout commands ended as uncertain, because the authority needs a versioned operation. | They are refused as unsupported before a receipt exists. `authorityAction` is unchanged. |
| `notifications.dismiss` ignored its thread, and `notifications.manage` reported an enable that did nothing. | Both need a notice on that thread. An enable fails. |
| A delegated caller keeps every grant, so nothing else refused it. It could rewind another origin's thread, answer its questions and change its notices. | The fence covers `thread.rewind`, `thread.undoRewind`, `operator.reply` and the three compact notification commands. The test runs the same sweep for both kinds of fenced caller. |
| A fenced caller could archive, settle, reorder or mark seen every thread in a project, each of which it was refused for one thread. | `directory.archive`, `directory.settle`, `directory.seen` and `thread.reorderPins` need an unfenced caller. |
| `todo.project` changed a card that was edited while the owner read its projects. Any compact write could change a card or review that another instance sharing the profile edited just after the check. | The service compares the revision again under its write lock. One changed card refuses all of `todo.batch`. A reviewed start and a phone's to-do actions pass their revision on too. |
| Two edits in one millisecond, or a clock that stepped back, gave a card or review the same revision twice. A stale command then completed. | Each change moves the revision forward, whatever the clock says. |
| `notifications.manage` ended as uncertain for a notice that had already failed. | Only a scheduled or held notice can be cancelled. Any other fails. |
| The compact `research.withdraw` and `research.harnessReconcile` always ended as uncertain, because nothing on the desktop finds the thread of a run. | They are refused as unsupported before a receipt exists. `research.apply` is unchanged. |
| `todo.change` read the review list for each ID in a batch. The list stops at 500, so a fenced caller could not change its own older review. | The fence and `todo.review` look a review up by its ID. |
| `operator.reply` ignored its request ID. `notifications.seen` saved a mark that no window reads. | Both need an item open on that thread. The mark uses the key the owner's windows read. |

The fence applies to a peer without both full thread access and the operate grant, and to a delegated caller. Any other peer is unfenced by design and sees no change from it.

A reviewed `todo.action` start and its receipt lookup are outside the fence. The owner grants them to each peer by name, and that grant needs neither the operate grant nor the card's origin. A delegated caller has no such exception.

The fence covers `thread.seen`, `thread.settle`, `thread.snooze`, `thread.pin` and `thread.reaction`, because each is saved on the owner's thread like `thread.order` and `thread.collapse`. The desktop already handles a refused `thread.seen` by leaving the thread unread.

Two thread commands stay outside it:

- `files.record` adds to the owner's recent files and does not change the thread.
- `factory.continuation` does nothing in its compact form. The form that acts also needs the operate grant and has its own origin check.

## Settled since the map

`todo.plan` and `todo.environment` were unproven when this map was made. `pwf3-tier2-todo-plan-environment.test.ts` and `pwf3-todo-owner.dst.property.test.ts` now run both against the real to-do service. [RFC §11.5](rfc/pwragent-federation-protocol-v3.md) states what their fields mean.

| Gap | Rule now |
|---|---|
| `todo.plan` ignored its item and revision, so a stale plan replaced a newer card. | They must name the open plan card, compared under the write lock. With none open, it creates a card. |
| `todo.environment` looked its thread ID up as a card ID, so every real thread failed. | It answers for the thread. A card ID still gets that card's answer. |

## Still unproven

- Real effects for everything in the "Bound port only" column. Git writes matter most, because they change repositories.
- The RFC §11.5 failure cases for anything outside the seven families above, turns, rename and file transfer. The owner processes check ordinary use only.
- A published binary on either end. The synthetic sessions and the source codec do not replace one.
- An owner process that dies between an effect and its receipt. These tests fail the commit in a live process.
- Revocation while a provider call is already running.
- Live providers, a physical phone, real hosts and latency.
