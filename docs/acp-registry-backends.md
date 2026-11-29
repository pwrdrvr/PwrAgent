# ACP Registry Backends

PwrAgent can consume allowlisted Agent Client Protocol (ACP) coding agents as
desktop backends. ACP is a client protocol for external coding-agent processes;
it is not raw model-provider access and it does not move PwrAgent's own Agent
Core behind ACP.

## What ACP Adds

- Registry discovery for ACP-compatible coding agents.
- Per-agent backend identities such as `acp:gemini`, alongside `codex` and
  `grok`.
- Profile-state install records that preserve distribution source, allowlist
  rule, verification state, auth state, and launch descriptor.
- ACP session metadata in the same navigation/thread model used by built-in
  backends.
- Client-owned mediation for ACP permission requests and prompt cancellation.

## Allowlist Policy

PwrAgent does not expose the public ACP registry wholesale. A registry entry is
installable only when a PwrAgent allowlist rule permits its registry id,
version, distribution kind, and package/archive source. GPL-family licenses are
blocked unless a future rule explicitly allows a specific entry.

The current launch allowlist lives in
`apps/desktop/src/main/acp/acp-agent-allowlist.ts`.

## Distribution Support

Supported launch forms:

- `npx` package descriptors.
- `uvx` package descriptors.
- Platform binary archives.

Package descriptors are stored as argument arrays and launched without shell
string interpolation. Binary installs use a staging directory before promotion.
Checksum/signature metadata is verified when present. If a binary source lacks
integrity metadata, it is installable only when the allowlist rule explicitly
permits that exact unverified source, and Settings surfaces that state.

## Trust Boundary

PwrAgent advertises workspace-contained ACP client filesystem (`fs/read_text_file`,
`fs/write_text_file`) and bounded client terminal (`terminal/*`) capabilities
for active threads (and disables them during scratch capability discovery),
alongside `session/request_permission`, `elicitation/create` (`form` and `url`),
and optional loopback MCP-over-ACP tunneling (`mcp/{connect,message,disconnect}`).
Client FS and terminal requests enforce canonical `realpathSync.native` workspace
containment, byte/path bounds, and operator approval outside Full Access.
Default Access and Full Access affect those mediated flows, but they do not turn
an external ACP process into a PwrAgent-sandboxed process. PwrAgent cannot
mediate filesystem, terminal, network, or subprocess behavior that an external
agent performs internally. Treat installed ACP agents as third-party local
executables with their own credential and operating-system access.

## Runtime State

ACP registry cache, installed-agent records, and ACP session metadata live in
the active PwrAgent profile sqlite database under `~/.pwragent/profiles/<name>/`.
Installed agents continue to be listed from profile state when the registry is
temporarily unavailable.

Runtime discovery follows these rules:

- Runtime capability discovery uses a hidden scratch session and never creates
  a user-visible PwrAgent thread.
- Persist discovered runtime capabilities separately from curated ACP product
  capabilities.
- User-facing controls prefer ACP `configOptions` and use `modes` only as a
  compatibility fallback.
- ACP runtime options remain separate from PwrAgent `ThreadExecutionMode`.
- Discovery failures preserve runnable records, while successful snapshots
  refresh after forty-eight hours, version changes, or forced requests.

ACP session metadata does not include full transcript history. Providers that
support `session/load` remain the source of truth for restored ACP transcripts.
If PwrAgent later needs to persist fallback history for an ACP provider that
cannot restore its own sessions, use append-only JSONL rollout files rather
than sqlite; see [thread-history-persistence.md](thread-history-persistence.md).

## Rollout Notes

Ship with a narrow allowlist. Add new agents only after agent-specific smoke
testing covers install, launch, session creation, prompt turn, cancellation,
permission requests, rejection of unsupported reverse requests, auth/setup
status, and registry-unavailable startup.
