# Existing-thread settings over Connect

This is a contributor reference for the mobile settings boundary. New-thread
defaults and existing-thread mutations are separate operations.

## Protocol and authority

CONNECT 29 adds `connect.settings` and phone routing for the existing
`thread.model` and `execution.set` commands when their input contains
`phoneSettings`. The command profiles remain the native owner profiles; the
additional Connect revision gates the phone path. Native desktop callers do
not acquire phone authority by adding that field.

One-shot receipt lookups carry `phoneSettings: true` at key 6. The native
client preserves it when deriving recovery identity. Unmarked desktop receipt
requests keep their published admission and never gain a phone route. Command
subscriptions retain their prior lookup schema; phone settings use one-shot
recovery instead.

The read carries the exact owner, backend and thread identity. Writes carry
the native command identity, request ID, payload hash and target. The owning
desktop validates its catalog, thread visibility, allowed access choices,
confirmation and live actor authority. The gateway independently checks the
paired phone's policy. Neither side redirects to another owner or thread.

The optional paired-device `settings` permission defaults off. It requires a
sending pairing but consumes no additional wire grant bit. A sending pairing
alone does not grant it. Read-only pairings can inspect settings. Revocation
retires the phone session so previously issued callbacks lose authority.

See [the closed schemas](../packages/shared/src/contracts/pwf3-thread-settings.ts),
[owner admission](../apps/desktop/src/main/federation/connect-operations.ts),
and [gateway checks](../apps/desktop/src/main/federation/connect-relay.ts).

## Saved, effective and queued state

Model and reasoning changes use the existing owner model service. Saved
preferences describe the next dispatch. The running model is the resolved
model submitted to that exact turn; it is unknown when this owner did not
observe that dispatch. Late provider observations cannot overwrite explicit
preferences saved during a turn or while its start is in flight.

Access changes use the existing owner execution-mode service. Its provider
policy decides whether a change can apply immediately or must wait for a safe
boundary. Codex's supported live reviewer transition does not resume the
thread or change its running sandbox. Full Access always requires an explicit
confirmation for the selected thread. Native modes without a supported owner
mutation path remain inspectable and read-only.

Model/reasoning and access have independent revisions and independent Save
actions. Conflicts require an explicit decision. This avoids presenting two
native operations as an atomic three-setting transaction. Native receipt
lookup resolves an unconfirmed request using its original identity; opening,
closing or refreshing the sheet never creates a turn or saves defaults.

## Compatibility and verification limits

Both gateway and owner must support CONNECT 29. Older peers retain their
existing functionality and the sheet explains that settings require an
update. A second gateway hop is outside this capability. Backend migration
is outside the settings command.

The tests use synthetic owners, provider clients, phone identities and
messages. Playwright Chromium and WebKit checks exercise the real mobile
bundle with synthetic computers; neither establishes native iOS or VoiceOver
behavior. Native simulator evidence requires an installed runtime compatible
with the application's deployment target.

## Model-save write budget

The synthetic encrypted owner test measures the feature after setup: one
model save, its duplicate submission and two settings reads cost 4 commits,
5 statements, 4 changed rows and 37,080 observed WAL bytes. At 100 explicit
saves/day (100/86,400 commands/second), this sample projects about 3.71 MB/day:
400 commits/day at 9,270 observed bytes/commit. WAL bytes depend on page fill;
the checked-in budget enforces deterministic commit, statement and row counts.
There is no timer or per-event persistence in this feature.

The confirmed idle access-save scenario measures 5 commits, 6 statements,
5 changed rows and 49,440 observed WAL bytes including a duplicate and two
reads. At 100 explicit access saves/day this projects about 4.94 MB/day
(500 commits/day at 9,888 observed bytes/commit). Running access changes reuse
the existing native permission-transition queue; the phone adds no timer or
stream-event writes.
