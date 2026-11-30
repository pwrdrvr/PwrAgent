# Managed Grok ACP runtime

PwrAgent no longer embeds or maintains a custom `pwrdrvr/grok-build` fork.
Instead, it runs SpaceXAI's official Grok Build CLI (`@xai-official/grok`) and
offers one-click managed installation and in-app updates (matching Antigravity's
managed runtime flow).

## Managed runtime installation and updates

PwrAgent downloads SpaceXAI's official native binary from npm
(`@xai-official/grok` and the matching platform package
`@xai-official/grok-{darwin,linux,win32}-{arm64,x64}`), verifies npm's published
SHA-512 integrity digest, extracts and decompresses the brotli-packed binary
with strict path and size bounds, runs `grok --version` to verify startup, and
writes `~/.pwragent/agents/grok/active.json` atomically (under `PWRAGENT_HOME`
when set).

- The managed install lives under `~/.pwragent/agents/grok/versions/<version>-<hash>/`
  and is shared across profiles on the same machine.
- Activation PID markers retain versions in use by live PwrAgent processes while
  pruning old unused versions.
- Managed launch descriptors set `GROK_INSTALLER=pwragent`, keeping Grok's
  external updater quiet so PwrAgent handles update notices and in-app upgrades.
- A manual path override always wins. When the active binary is a separate
  PATH or manual install, PwrAgent preserves the vendor `grok update --check --json`
  advisory pointing to `x.ai/build`.

## ACP protocol integration

Official Grok Build (`1.0.70+`, verified on `1.0.92`) natively supports:

- **Images**: advertises `promptCapabilities.image: true` and accepts standard
  ACP `{ type: "image", mimeType, data }` blocks.
- **Mid-turn steering**: `_x.ai/interject` with `{ sessionId, text, content? }`
  (`content` omitted when there are no images), returning `{ status: "queued" }`.
- **Client metadata**: PwrAgent passes `_meta: { clientType: "extension" }` on
  `initialize` so Auto-mode classifier refusals prompt the operator instead of
  silently denying.
- **Multi-slot permission modes**: PwrAgent maintains separate resident Grok
  processes per permission mode:
  - `default`: `--permission-mode default agent stdio`
  - `auto`: `--permission-mode auto agent stdio`
  - `full-access`: `agent --always-approve stdio`
  Switching a thread's execution mode closes the session on the old slot via
  `session/close` and reloads it on the target slot via `session/load` (queued
  until active turns settle).

### Shell execution and worktree PATH

PwrAgent leaves ACP client terminal support off for Grok so its native shell
tool handles execution. With terminal support advertised, Grok 1.0.92 and
1.0.96 sent the entire shell invocation in `terminal/create.command` and
omitted `args`. For example, Node tried to spawn
`/opt/homebrew/bin/bash -lc 'echo ok'` as one executable and returned
`ENOENT` even with Homebrew Bash installed. A longer command in the same field
returned `ENAMETOOLONG` on macOS. In the delegated path, Grok selected the
first Bash on `PATH` even with `SHELL=/bin/zsh`. With Homebrew removed from
`PATH`, it selected `/bin/bash`.

The same commands succeeded through Grok's native tool. Grok ran separate
login shells to capture startup state before running the non-login command shell.
It prepended the captured login `PATH` to the inherited worktree `PATH`, so a
login profile could still shadow a worktree executable. Both
`toolset.bash.login_shell_capture = false` and `GROK_LOGIN_ENV=0` disabled
function and alias replay in those builds while leaving the login `PATH`
capture active. Preserving the worktree's executable precedence requires a
Grok-side change.

## Legacy config keys

The former fork settings `[acp_agents.grok].managed_builds` and
`[acp_agents.grok].managed_build_channel` are registered in
`LEGACY_SETTINGS_RETIREMENTS` and no longer written.
