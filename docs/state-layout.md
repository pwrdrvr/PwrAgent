# State Layout

All PwrAgent desktop state lives under a single root directory, defaulting to `~/.pwragent/`.

## Component Storage Overview

```mermaid
graph TD
    subgraph Desktop["Desktop (Electron Main Process)"]
        direction TB
        Shell[Desktop Shell / IPC Layer]
        MsgStore[SqliteMessagingStore]
        OvlStore[SqliteOverlayStore]
        SecStore[DbBackedSafeStorageSecretStore]
        StateDB[(state.db<br/>sqlite WAL)]
        ConfigTOML[config.toml]

        Shell --> MsgStore
        Shell --> OvlStore
        Shell --> SecStore
        MsgStore --> StateDB
        OvlStore --> StateDB
        SecStore --> StateDB
        Shell --> ConfigTOML
    end

    subgraph Captures["Protocol Captures (dev-only)"]
        direction TB
        Observer[Protocol Observer]
        CaptureJSONL[capture-*.jsonl]
        CaptureIndex[index.json]

        Observer --> CaptureJSONL
        Observer --> CaptureIndex
    end

    Shell -.->|opt-in recording| Observer
```

**Desktop** uses sqlite for structured persistent state (messaging, overlay,
secrets, launchpad defaults, and thread metadata). It must not store full
thread conversation history in sqlite. Codex and installed ACP agents own
their conversation history; the desktop stores only the metadata and overlay
state needed to present and resume those threads.

See [thread-history-persistence.md](thread-history-persistence.md) for the
history storage boundary, including ACP provider restore and JSONL fallback
rules.

## Directory Structure

```
~/.pwragent/
├── profiles.toml                          # profile registry (name, display_name, last_used)
└── profiles/
    └── default/
        ├── config.toml                    # desktop settings (messaging, models, worktrees)
        └── state/
            ├── state.db                   # sqlite: all persistent state (WAL mode)
            ├── state.db-wal               # sqlite write-ahead log
            ├── state.db-shm               # sqlite shared memory
            ├── diagnostics/               # temporary performance captures
            └── protocol-captures/         # dev-only: captured protocol sessions
```

## Environment Variables

| Variable | Purpose |
|----------|---------|
| `PWRAGENT_HOME` | Override the root directory (default: `~/.pwragent/`) |
| `PWRAGENT_PROFILE` | Select a named profile (default: `default`) |

## Desktop Config TOML

Per-profile desktop settings live in `profiles/<name>/config.toml`. Settings
saved at their defaults are omitted from the file.

The General > Pasted images setting is stored as
`pasted_image_max_patches` under `[image_uploads]`. The default is `1536`; use
`0` to preserve pasted image dimensions before upload.

Startup and hourly maintenance expire completed hot-CPU sessions and completed
manual heap snapshots in this profile's `state/diagnostics/`. The default is
24 hours from completion or the last write, whichever is later. Set
`diagnostic_capture_retention_hours = 4` under `[general]` for a four-hour
window, or use `0` to disable capture expiry. Copy files elsewhere for durable
storage. Open hot-CPU sessions keep their captures available to Rearm, and
manual captures made before completion markers were added have no expiry.

## sqlite Database (`state.db`)

Single database containing all persistent state. Opened with WAL mode, `synchronous=NORMAL`, `busy_timeout=5000ms`, `auto_vacuum=INCREMENTAL`.

`auto_vacuum` is set before `journal_mode`, because SQLite honours it only
while the file has no database header yet and `journal_mode = WAL` writes one.
Databases created before that ordering was fixed sit at `auto_vacuum=NONE`,
where the `incremental_vacuum` at the end of the hourly GC pass reclaims
nothing and the file only grows. `StateDb.ensureIncrementalAutoVacuum` converts
those on the first launch after upgrading — one full `VACUUM`, once per profile
— and `PRAGMA auto_vacuum` reading `INCREMENTAL` is its own marker, so no
schema version is reserved for it.

### Tables

| Table | Contents |
|-------|----------|
| `meta` | Schema version, profile name, migration timestamp |
| `bindings` | Messaging channel-to-thread bindings |
| `pending_intents` | Queued messaging intents awaiting delivery |
| `browse_sessions` | Active messaging browse sessions |
| `callback_handles` | Messaging callback handles |
| `deliveries` | Sent message delivery records |
| `backends` | Backend scope state (known thread keys, snapshot hash) |
| `launchpad_defaults` | Sticky defaults for new thread launchpad |
| `directory_launchpads` | Per-directory launchpad drafts and settings |
| `threads` | Thread overlay state (seen timestamps, git branch, linked dirs) |
| `secrets` | `safeStorage`-encrypted secrets (bot tokens, API keys) |
| `app_runtime_instances` | Per-process identity and runtime-state records for instances using this profile |
| `messaging_runtime_lease` | Profile runtime leases, keyed independently for messaging and federation |

## Multi-Instance Access

Multiple desktop instances can share the same profile's `state.db` safely. sqlite WAL mode serializes writes automatically. No external lockfile is required for normal state access.

Messaging adapters and federation are each single-holder per profile. One
runtime lease manager records the desktop process in `app_runtime_instances`;
both capabilities ask it to acquire their independent row in
`messaging_runtime_lease`. A challenger verifies the recorded owner PID,
runtime instance ID, and start time against its fresh profile runtime marker
inside an immediate sqlite transaction. The first confirmed absence is
persisted on the runtime instance and gives the lease a one-minute reclaim
deadline; after that deadline a recycled PID cannot revive the old owner.
Rows from older builds use a bounded same-PID marker check until that marker
expires. Clean shutdown releases both rows. There is no sqlite renewal timer,
so an alive-but-hung owner is not preempted while its marker remains fresh.
These leases coordinate
local processes that share the same profile database; they are not a
cross-machine distributed lock for two different profile directories or two
external deployments using the same credentials or identity.

## Migration

On first launch after upgrade, the app migrates legacy JSON state files from their XDG locations into `state.db`:

- `~/.local/state/pwragnt/messaging-state.json` → messaging tables
- `~/.local/state/pwragnt/overlay-state.json` → overlay tables
- `~/.local/state/pwragnt/settings-secrets.json` → secrets table

Legacy files are left in place (not renamed or deleted) so older app versions can still read them during the transition.

## Dev Profile Recipe

Run a second isolated instance for testing:

```bash
PWRAGENT_HOME=~/.pwragent-dev pnpm dev
```

This creates a fully independent state directory with its own `state.db`, config, and secrets.
