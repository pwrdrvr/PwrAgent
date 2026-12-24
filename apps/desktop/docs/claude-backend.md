# Claude Backend Guidance

Moved from [apps/desktop/src/main/claude/AGENTS.md](../src/main/claude/AGENTS.md),
which keeps a summary and says when to read this document. Relative links
were updated for this location.

## CLI environment

`claudeEnvironment()` in [claude-executable.ts](../src/main/claude/claude-executable.ts) builds
the environment for every Claude Code launch: turns, the slash-command probe,
model discovery, and title helpers. It drops application credentials, since
the CLI owns sign-in, and opts in to CLI behavior that PwrAgent renders:

| Variable | Why |
|---|---|
| `CLAUDE_CODE_REPORT_FINDINGS=1` | `/code-review` reports typed findings ([thread-reviews.md](../../../docs/thread-reviews.md#claude-code-reviews)). |
| `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` | `session_state_changed` `idle` ends a turn's work. |
| `CLAUDE_CODE_ARTIFACT=1` | Turns on artifacts (see below). |
| `CLAUDE_CODE_ARTIFACT_AUTO_OPEN=0` | A publish does not open the browser. |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` | A gateway's `GET /v1/models` reaches the model picker (see below). |
| `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1` | Every Bash call starts in the thread's directory (see below). |
| `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` | On turns that select a standard (200k) model or inherit `Standard` as the Default context window. Never set during model discovery. |

`CLAUDE_CODE_REPORT_FINDINGS` and `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`
are always set, because PwrAgent depends on the output they turn on. Each of
the others is set only when the operator's environment has not set it, so an
operator's `0` wins.

It also drops an inherited `CLAUDE_CODE_CHILD_SESSION`, which a PwrAgent started
from a Claude Code terminal has. Together with the `PWRAGENT_AGENT_CLI` that turns
set, that variable tells a Claude command from an MCP server on Windows
([Discovered servers](../../../docs/design/federation-services.md#discovered-servers)).

Without `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR`, a `cd` inside the working
directories carries into later Bash calls, and the model is never told where
the shell is. Once it has moved, it guards every later command with an
absolute `cd <thread directory>; …`, spending tokens on a move that changes
nothing. (Command row labels skip leading `cd` steps for every backend, so
the row still names the command.) With the variable set, Claude Code's Bash tool
description says "Every call starts in the start folder: a `cd` does not
carry over", and the shell does start there.

Turns also pass `--thinking-display summarized` (`extraArgs`). Claude Opus
4.7 and later default thinking display to `omitted`, so thinking blocks
arrive with no text and the transcript could only show an empty
"Thinking…". Summaries bill the same as omitted thinking. The flag sets only
the display; Claude Code still decides whether and how much to think. Only
Claude Code 2.1.321 and later get the flag (`supportsClaudeThinkingDisplay`):
an older CLI rejects it as an unknown option and would fail every turn.

## Settings environment rows and custom models

Settings → AI Providers → Claude → **Environment and models** sets
`[[models.claude.env]]` and `[[models.claude.custom_models]]` in
`config.toml`; every ACP agent pane sets the same arrays under
`[acp_agents.<id>]`. The contract and validation live in
[provider-env-overlays.ts](../../../packages/shared/src/provider-env-overlays.ts),
resolution in
[provider-env-overlay-resolver.ts](../src/main/settings/provider-env-overlay-resolver.ts).

- A row is a plain `value` or a vault `api_key_id`. A credential-named
  variable (`…_API_KEY`, `…_TOKEN`, `…SECRET…`) or a value that looks like a
  key is refused as a plain value, on save and when a hand-written row is
  read, so `config.toml` and the settings snapshot never hold a secret.
- Loader, shell and PwrAgent variables (`PATH`, `NODE_OPTIONS`, `LD_*`,
  `DYLD_*`, `PWRAGENT_*`), `CLAUDE_CONFIG_DIR` and the flags in the table
  above cannot be overlaid.
- A vault key needs the opt-in **Agent environment** feature. A key pinned
  to an endpoint is used only when the rows name a base URL on that origin.
- Rows are applied after `claudeEnvironment()`, so they may set
  `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY`, which it drops from the
  inherited environment. With a vault value present, the launch also sets
  `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, which removes credentials from the
  Bash commands, hooks and stdio MCP servers Claude Code starts, on every
  platform. The scrub recognizes a credential by its name and keeps GitHub
  tokens (`GITHUB_TOKEN`, `GH_TOKEN`, `GH_ENTERPRISE_TOKEN`,
  `GITHUB_ENTERPRISE_TOKEN`) and names that don't look like one
  (`ROUTER_BEARER`), so a Claude vault row must use a name it removes
  (`providerEnvSecretNameProblem`): a credential word such as `…_TOKEN`,
  `…_API_KEY`, `…SECRET…` or `…PASSWORD…`, or `ANTHROPIC_CUSTOM_HEADERS`.
  Save refuses any other name. A row written by hand under one is refused by
  the resolver, so a turn will not start and helpers get no rows. The
  captured table is in the shared property test. On macOS and Linux the
  turn's `CLAUDE_ENV_FILE` also unsets every vault row before the operator's
  own env file and the thread's environment run, in case a Claude Code
  version keeps one; a turn refuses to start when that file cannot be staged.
- A turn refuses to start when a row's vault key cannot be used. Every other
  launch applies all rows or none: helper launches (discovery, titles, the
  slash-command probe), ACP capability probes, and the agent checks Settings
  runs itself (model refresh, Antigravity sign-in, plan and billing checks).
  Antigravity's sign-in and plan check still leave out alternate credentials
  such as `GEMINI_API_KEY`, so they report the Google sign-in's own plan.
- The rows' revision (row text plus each key's rotation stamp, no value)
  is part of the session config: an idle session relaunches with a new
  environment before its next turn, and a session holding background work
  keeps the old one until it relaunches. ACP folds the revision into the
  pooled process identity, so the next idle lookup replaces the process.
  An ACP agent's cached capabilities record the revision they were probed
  with (`providerEnvRevision`); a refresh under another revision probes
  again, and Settings neither joins nor reuses a refresh that started under
  other rows.
- Values reach only the child's environment, never an ACP launch descriptor
  (stored with the agent record). Stderr tails and turn errors pass through
  `redactProviderEnvSecrets` before they are logged or shown.
- Rows that send Claude Code to another endpoint (`ANTHROPIC_BASE_URL`,
  `CLAUDE_CODE_USE_BEDROCK`, `…_VERTEX`, `…_FOUNDRY`) make routed Claude turn
  keys fail, as a turn key always goes to `api.anthropic.com`.
- Custom model IDs are appended to the backend catalog
  (`mergeProviderCustomModels`), so they reach the model picker, admission
  and routing-rule validation unchanged.

## LLM gateway sign-in

Claude Code 2.1.330 and later sign in to an LLM gateway themselves (Claude
Desktop calls this a gateway with "Interactive sign-in"). PwrAgent drives that
sign-in from Settings → AI Providers → Claude
([claude-gateway.ts](../src/main/claude/claude-gateway.ts)). It never handles
the gateway token.

- Claude Code reads a developer-named gateway for sign-in only from its user
  settings (`$CLAUDE_CONFIG_DIR/settings.json`, default
  `~/.claude/settings.json`): `"forceLoginMethod": "gateway"` with
  `"forceLoginGatewayUrl"`. PwrAgent writes those two keys and keeps every
  other key. This changes Claude Code in a terminal too, which the Settings
  pane says.
- The sign-in runs `claude auth login --gateway-json`. Claude Code writes one
  JSON line per step (`url_input`, `connecting`, `trust_prompt`, `polling`,
  `confirm_account`, `saving`, `done`, `error`) and acts on a
  `{"state","shown","accept":true}` line only when both match the question it
  is showing. Closing stdin cancels. In this mode it does not open the
  browser, so PwrAgent opens the `polling` step's page.
- PwrAgent answers `url_input` itself when `shown` is the URL the operator
  asked for. The trust and account questions always go to the operator.
- Claude Code refuses this sign-in when `CLAUDECODE` or
  `CLAUDE_CODE_CHILD_SESSION` is set, so the sign-in drops both.
- The gateway side is an OAuth device flow on the gateway's own origin:
  `/.well-known/oauth-authorization-server`, `/oauth/device_authorization`,
  `/oauth/token`. After sign-in, every session sends `Authorization: Bearer`
  to the gateway, and `claude auth status` reports `apiProvider: "gateway"`
  (`authMethod: "gateway"` here). The launch environment does not change.
- A finished sign-in, an account sign-in and a sign-out each re-read the
  model catalog at once; the old sign-in's catalog is dropped first.
- `claude auth logout` removes every Claude Code login. Stopping the gateway
  runs it only while the gateway is the active sign-in.
- Other providers (API key, Bedrock, Vertex AI, Foundry, OIDC, helper
  scripts) are recognised as `external` and are not configured by this
  sign-in. Set them up with the Environment and models rows above.

## Gateway models and the 1M context window

Claude Code 2.1.330 asks a gateway for its models (`GET <gateway>/v1/models
?limit=1000`, with its own gateway token) only when
`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` is set; a gateway can also push
it through `/managed/settings`. Without it Claude Code logs `[Bootstrap]
Skipped gateway /v1/models` and offers a short built-in list for third-party
providers (its `gateway` alias targets: Opus 4.7, Sonnet 4.6). PwrAgent
never calls the gateway itself.

- `supportedModels()` answers from the list Claude Code stored last time.
  Its start-up fetch lands a moment after initialize, so model discovery
  ([claude-models.ts](../src/main/claude/claude-models.ts)) passes
  `debugFile` (a private temporary folder, removed afterwards), waits for
  the `[Bootstrap]` line that settles the fetch (`Cache updated`,
  `Cache unchanged`, `… failed`, `Skipped …`), and calls `reinitialize()`
  when the stored list changed, or when an interactive gateway confirmed
  its cache was unchanged. A CLI that logs no bootstrap line within
  2.5 s is not waited on.
- The interactive gateway bootstrap omits recognized non-Fable IDs. For an
  automatic lineup, PwrAgent checks the missing public Opus, Sonnet and Haiku
  releases named by the bundled Messages SDK. Releases the bundled Claude
  Code serves before that SDK names them, such as `claude-opus-5-6` and
  `claude-sonnet-5-6`, are listed in `NEWER_GATEWAY_RELEASES` and checked
  first. An entry stops compiling once the SDK names it. In the discovery
  session, `setModel(id)` asks Claude Code to select an exact wire ID.
  Claude Code 2.1.330 validates the switch with a gateway Messages request
  capped at one output token. After an accepted switch,
  `reinitialize().models` supplies the selected row and its effort levels.
  Older releases use the same check.
  If a release alias fails, discovery tries the dated ID from the Messages
  SDK when available. The picker retains the exact ID that worked. Validation
  gets up to 45 seconds within the overall discovery deadline and returns
  the SDK catalog plus all releases confirmed by then.
  The gateway may bill these checks. Startup, sign-in and an explicit model
  refresh run discovery. Changing Default context window re-projects the
  already-verified catalog locally without re-probing. Startup publishes the
  thread inventory independently of gateway validation. The initial SDK lineup
  is available while checks run, then the picker receives the verified choices.
  Ordinary turns reuse a catalog verified for the current sign-in and can retry
  a failed settings refresh.
- The automatic gateway picker leads with the newest reported Opus, Fable,
  Sonnet and Haiku versions. Older versions and other routes stay selectable
  under Other Models. Curated lineups keep Claude Code's labels, placement
  and order. To detect a higher-priority managed lineup, the promptless
  discovery session temporarily relabels one existing row. The app preserves
  the original labels and only checks missing releases for an automatic lineup.
- The main log records Claude Code's `[Bootstrap]` and `[gatewayDiscovery]`
  lines. For an interactive gateway sign-in, `gatewayCustomOptionCount` is
  Claude Code's count after filtering. The SDK does not expose the size of
  the raw gateway response. The validation log lists the initial SDK count,
  missing candidates, attempted checks and confirmed IDs. The catalog log
  shows the resulting catalog and picker row
  counts, resolved model ids, and how many duplicate default or context rows
  PwrAgent folded. `gatewayPresentation` records whether the picker grouped
  the catalog or kept SDK order. `otherModelCount` includes rows still
  available under Other Models.
- If a gateway has no primary Opus 5.5 or later, find **Claude gateway
  primary Opus diagnostic** at Info in Help → Logs. It records the active
  SDK provider, the reason for the lineup, the configured gateway URL, the
  model-list route reported by the CLI, and the expected model-switch route.
  The bootstrap log omits the origin contacted by the saved sign-in.
  The following lines give IDs, display names and alias resolutions from
  `supportedModels` and the fresh initialization, final picker placement,
  and each attempted switch's result or CLI error. A switch can be rejected
  locally before the CLI makes an HTTP request.
- Model discovery always runs without `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` so
  every 1M-capable model is discovered regardless of Settings → Claude →
  Default context window. For every 1M-capable model (both opt-in `[1m]`
  models like Opus 4.6 / Sonnet 4.6 and native-1M models like Opus 4.7+,
  Fable 5+, and Sonnet 5+), PwrAgent exposes paired standard (`X[200k]`,
  200k) and 1M (`X[1m]`, `… 1M`) catalog entries; gateway catalogs kept in
  SDK order get the same ids for every SDK `X` / `X[1m]` pair. In the desktop
  picker, each pair renders on one line with inline `200k` and `1M` choices.
  The model name picks the lit chip: the thread's own window on the chosen
  row, otherwise the entry marked `defaultContextVariant` (200k when neither
  is marked), always as an explicit id. A chip picks its own window.
  Messaging and agent tools see both entries as distinct models. On a turn,
  `X[1m]` runs with 1M enabled (sending `X` on the wire for native-1M models
  unless the SDK advertised `X[1m]`), `X[200k]` sends `X` with
  `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` (200k), and a bare `X`, `default`, or an
  unspecified model inherits the Default context window setting. `[200k]` is
  PwrAgent's suffix and never reaches Claude Code. A bare `X` is how every
  thread saved before the paired entries existed names its model, so those
  threads keep the window they ran; the picker shows a bare `X` on the pair
  entry marked `defaultContextVariant`. Switching a live thread between 200k
  and 1M relaunches the session with `--resume` so the new environment takes
  effect.
- A model discovery serves the sign-in it started under. A sign-in change
  starts a new discovery epoch and never reuses or publishes an older answer.
  Changing Default context window re-projects the already-verified catalog
  locally via `applyClaudeDefaultContextWindow` without re-probing
  ([model test](../src/main/__tests__/claude-model-catalog-ordering.property.test.ts)).

## Session reads

The Agent SDK's `getSessionMessages` and `getSessionInfo` read sessions under
the calling process's `CLAUDE_CONFIG_DIR` (default `~/.claude`). They ignore
the environment that turns launch Claude with, and the SDK has no option to
change that. When the operator's shell selects another account and PwrAgent
does not, the two directories differ.

- Compare them with `claudeSessionReadsSee` before an SDK session read.
- When they differ, read through `openClaudeSessionReader`
  ([claude-session-reader.ts](../src/main/claude/claude-session-reader.ts)). It runs the reads
  in a Node child process started with Claude's launch environment. Close it
  when done.
- Never set `process.env.CLAUDE_CONFIG_DIR` in the main process, even
  briefly: it races other SDK calls and every child inherits it.
- Only the SDK reads Claude's session files. PwrAgent does not parse them.
- The registry passes the worker's path in. A shared chunk's `__dirname` is
  its own folder, not `out/main`.
- After an Agent SDK or Electron upgrade, build, then run
  `pnpm --filter @pwragent/desktop probe:claude-session-reader`.

## Turn ends that cannot be saved

A full disk can stop PwrAgent from saving how a turn ended.

- Only the session's live turn can be running. `readThread` settles any other
  turn or row that saved history still shows as `in_progress`.
- When a turn's end cannot be saved, pass it to `ClaudeSessionStore.holdUnsaved`.
  Reads include it, and the thread's next write saves it first.
- Save a row whose turn has ended with `appendAfterTurn`, which holds it when
  the write fails. No turn is left to report the failure.
- Write a thread's history only through `ClaudeSessionStore`. Its writes take
  turns, because a full disk can cut one off mid-line.
- Always emit the terminal event. `TurnEventObservers` runs every observer at a
  turn's end, even after one throws, because nothing sends that event again.

## Slash commands and skills

`supportedCommands()` lists Claude Code's own commands, custom commands,
plugin commands, and skills together, and marks only the first with
`builtin`. [claude-skills.ts](../src/main/claude/claude-skills.ts) splits them:
the composer offers skills under `$` and every other command under `/`.

- A command is a skill when `getContextUsage({ detail: "summary" })` lists it
  with a `SKILL.md` path. Summary detail answers locally; the default `full`
  detail makes token-count requests. The listing names skills only when the
  session loads the Skill tool, so the folder probe loads that one tool.
- That listing leaves out skills marked `disable-model-invocation`. For those,
  PwrAgent checks `<CLAUDE_CONFIG_DIR>/skills/<name>/SKILL.md`, then
  `<cwd>/.claude/skills/<name>/SKILL.md`. A skill found in neither stays
  under `/`, where it still runs.
- A built-in row that shares a skill's name keeps the name under `/`, because
  `/name` runs the built-in.

Claude does not act on `$name` or the composer's `[$name](path)` link, so
`claudeSkillPrompt` rewrites each mention of a listed skill to `/name` before
sending. Before Claude has listed the folder's skills, a link to a `SKILL.md`
counts as one. Markdown code is sent as typed, and so is a link to a skill
Claude does not list, which `/name` could not start. The transcript keeps
what the operator typed. Observed with Claude Code
2.1.305:

| Prompt | Result |
| --- | --- |
| Starts with `/name` (or its last text block does) | Claude starts the skill directly. The rest of the text becomes its arguments, including other `/skill` mentions. |
| `/name` elsewhere | The model starts the skill with its Skill tool. The tool accepts a user-only skill because the user's text names it. |
| A skill started directly, plus another `/name` | The Skill tool refuses the user-only one. |
| `$name` or `[$name](path)` | Nothing starts; the Skill tool refuses a user-only skill. |

So a prompt whose only skill opens it keeps `/name` first. When a prompt names
more than one skill, a text block that opens with one gets a leading space,
so each skill goes through the Skill tool. Recheck this table after a Claude
Code upgrade that changes slash-command handling.

## Artifacts

Claude Code's `Artifact`, `ArtifactComments` and `ArtifactData` tools publish
pages to claude.ai and read them back. `/design` and `/slides` create Design
and Slides artifacts with them. They replace standalone Claude Design, which
closes on 2026-12-14. Claude Code turns artifacts off in SDK hosts unless
`CLAUDE_CODE_ARTIFACT` is truthy
([availability](https://code.claude.com/docs/en/artifacts#availability)), so
PwrAgent sets it.

- Both artifact variables are set only when the operator's environment has
  not set them. `CLAUDE_CODE_ARTIFACT=0` in the operator's shell turns
  artifacts off.
- The CLI also honors `CLAUDE_CODE_DISABLE_ARTIFACT=1`, `"enableArtifact":
  false` in Claude settings, and a `permissions.deny` rule for `Artifact`.
  Do not reimplement those checks here.
- Publishing needs a claude.ai subscription sign-in. An API key, a gateway
  token, Bedrock, Vertex and Foundry cannot publish, and
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` blocks artifacts.
- The CLI would open the browser on each first publish. A background thread
  must not, so the transcript row links to the page instead
  (`claudeArtifactResult` in [claude-tool-activity.ts](../src/main/claude/claude-tool-activity.ts)).
  The link opens through the normal external-link path. Do not embed
  claude.ai in a webview: the page needs the operator's claude.ai session.
- Most artifact results are written for the model: a quickstart's or a
  publish's instructions run to tens of thousands of characters, and a read
  returns raw HTML. A successful row keeps its result text only for a listing,
  comments, data or a saved file's location, or when the result does not
  confirm what the row says: a publish or read with no readable page, or a
  delete that did not delete (`claudeArtifactShowsOutput`). A failed call
  keeps its output.
- Artifact permission requests carry Claude Code's own question in
  `decisionReason`, and CLI-only `__artifact…` fields in their input.
  The approval card shows the question, and the fields go back to the CLI
  unchanged ([claude-permissions.ts](../src/main/claude/claude-permissions.ts)). A request
  without a question shows its input instead. Only artifact tools lose their
  `__` fields on the card; another tool's are arguments it sends.
- A Full Access thread runs Claude Code in `bypassPermissions`, which it
  treats as unattended. An artifact action that needs a person's yes, such
  as a delete, a public share or an access change, is refused there without
  reaching `canUseTool` ("No one can answer in this session"). Default and
  Auto threads show the approval card. This is the CLI's rule; do not route
  around it.

## Files returned by tools

With Claude Code 2.1.332 and Agent SDK 0.3.331, a foreground MCP call
returned one `tool_result` block with the originating `tool_use_id`. Its
`user` envelope also carried `tool_use_result.resourceLinks`, with the
original URI, name and MIME type. The ordinary text output still included
the CLI's rendered description of the link.

The SDK declares `resource_links` on a completed `system/task_notification`
for a background MCP task. PwrAgent joins it to the earlier call and turn
by tool-use ID. The local stdio probe negotiated ordinary tool calls and
rejected the task handle. Background file delivery is covered by modeled
SDK events, including a completion after the original turn was saved.

In Default, Plan and Auto sessions, the init tool catalog omitted
`Projects` and `ToolSearch select:Projects` returned no matches. These
captures did not produce a project write. The SDK's `ProjectsOutput` type
allows a `project_write` result to carry `present_to_user`. A successful
write that returns that flag as `true`, a document UUID and a path appears
as a named document. An input hint or a routine save alone produces no file.

The turn and Details lists use the producing server and URI to identify a
resource. HTTPS links without credentials open in the browser. Other resource
URIs, including server-local file paths, can be copied. A project document
uses its returned UUID and path and has no inferred browser URL.
