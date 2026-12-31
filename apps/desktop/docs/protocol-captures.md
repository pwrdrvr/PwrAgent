# Capturing Agent Protocol Traffic

Moved from [apps/desktop/AGENTS.md](../AGENTS.md), which keeps a summary and
says when to read this document. Relative links were updated for this location.

## Capturing ACP Protocol Transcripts

For Antigravity, use a new disposable conversation for protocol experiments.
To inspect an operator's active parent or worker, use the owning instance's
existing replay and logs. A separate `agy acp` process can resume a conversation
on `session/load` even when the client sends no prompt. During a December 31,
2026 investigation, those loads overlapped two canceled tool steps in the original
executor. The logs establish the overlap but cannot establish causation.

`scripts/capture-acp-transcript.mjs` drives a real ACP agent over stdio the
way `AcpAgentClient` does — same `initialize` params, `session/new`, one
`session/prompt` — and writes every JSON-RPC frame in both directions to
stdout:

```bash
node apps/desktop/scripts/capture-acp-transcript.mjs \
  --cmd ~/.kimi-code/bin/kimi --args acp \
  --cwd /tmp/acp-scratch \
  --prompt "tell me your favorite breakfast cereal" > capture.json
```

Flags: `--cmd` (required), `--args` (comma-separated), `--cwd`, `--prompt`,
`--quiet-ms` (drain window after the prompt resolves), `--timeout-ms`,
`--allow-tools`. Exit code is 0 only on a completed capture. For helper
sessions: `--session-meta <json>` (the `_meta` of `session/new`, such as a
Grok agent profile), `--config model=<id>,reasoning_effort=<level>`
(`session/set_config_option` writes before the prompt), `--mode <id>,<id>`
(`session/set_mode` writes after those; a refusal is recorded, not fatal),
`--deny-cancelled`
(answer permission requests `cancelled`, as a `deny-all` session does),
`--after session/close,_x.ai/session/delete` (methods called with
`{ sessionId }` after the answer), and `--list-sessions` (`session/list` for
the cwd, last). `--image <png or jpeg>` adds an ACP image block to the first
prompt, after the text block given by `--image-note <text>` when present.

Grok 1.0.44 findings those flags established, which a helper must respect:
`tools: []` in an agent profile means the default toolset; the MCP meta-tools
`search_tool` and `use_tool` survive an allowlist and reach the operator's own
Grok MCP servers; read-only tools run without a permission request in every
mode; and a closed session stays listed until `_x.ai/session/delete`. See
`src/main/acp/minimal-helper-session.ts`.

An open ACP session keeps its MCP servers running until `session/close`.
On Grok 1.0.45-pwragent.2, `session/new` started a session's stdio MCP
server, `session/close` stopped it, and `session/load` started it again.
`AcpAgentClient.closeIdleSessions` therefore closes a session after 10
minutes without a request, update or permission request, and every session
request reloads a closed session first. A helper session created with an
agent profile in `_meta` or with no MCP servers stays open, because
`session/load` cannot recreate either.

Reach for this whenever a question about an agent's wire behavior would
otherwise be answered by reading its source or guessing. **The committed
`__tests__/fixtures/acp-transcripts/*-build.json` fixtures cannot answer
turn-end questions** — they are normalizer-parity captures containing no
completed turn, so grepping them for usage, stop reasons, or totals returns a
confident wrong answer. That mistake is why
`kimi-code-0-31-cereal.json` exists: a full captured turn establishing that
Kimi Code 0.31.1 puts no token usage on the ACP wire.

Two things to know before running it:

- **Permission requests are denied by default.** Pass `--allow-tools` only
  when tool traffic is the point, and point `--cwd` somewhere disposable when
  you do — the harness answers on your behalf and the agent acts for real.
- **Output is raw protocol.** The operator home directory and the capture cwd
  are rewritten, but an agent can echo anything it read into a transcript.
  Read a capture before committing it as a fixture.

### OpenCode image blocks for a text-only model

The December 15, 2026 macOS captures ran OpenCode 1.19.6 (`opencode acp`)
with an isolated home and `OPENCODE_CONFIG` naming one
`@ai-sdk/openai-compatible` provider on a loopback stub that recorded each
`/chat/completions` body. The prompt was PwrAgent's shape for a local
image: the question, a `[Local image: PwrSnap-pwragent-high.png]` text
block, and a PNG image block. `initialize` advertised
`promptCapabilities.image: true` in every run.

| Model `modalities.input` | What reached the model after the two text blocks |
| --- | --- |
| `["text"]` | The text `ERROR: Cannot read "image" (this model does not support image input). Inform the user.` |
| No `modalities` | The same error text |
| `["text", "image"]` | The image as an `image_url` data URL |

OpenCode forwarded PwrAgent's own text block in all three runs, and its
title request carried the same content. The agent's prompt capabilities say
nothing about the session's model, so PwrAgent reads the model's
`modalities` from the config it stages for OpenCode (`supportsImage` on the
provider model). Its model options carry that as `supportsImage`, so the
composer refuses an image for a text-only model, as it does for an agent
advertising `prompt.image: false`. An image that still arrives (a steer,
another surface, or a turn sent before the config resolved) gets the text
block `[Image attached: <name>. This model cannot view images; ask the
operator to describe it.]`. An agent advertising `prompt.image: false`
gets that line and no image block; the transcript keeps the image from the
recorded prompt. A text-only local model that saw only `[Local image: <name>]`
spent two minutes of a turn running `find /` for the file. Transcript replay
parses both forms. Raw captures, the stub and the runner are in the ignored
`apps/desktop/.local/protocol-captures/opencode-text-only-image/`.

### Client-owned terminal references across a cold load

Oh My Pi 19.4.0 ran a Bash tool through a disposable ACP client and a
deterministic loopback model endpoint. With `clientCapabilities.terminal`
enabled, the live tool update referenced the ID returned by `terminal/create`.
The agent used `terminal/wait_for_exit`, `terminal/output`, and
`terminal/release`. A fresh agent process loaded the session and replayed the
same tool-call ID with inline stdout. The replay omitted the terminal reference
and per-update timestamps. The raw capture is in the ignored
`apps/desktop/.local/protocol-captures/client-terminal-replay/`.

The cold-open regression model also exercises timestamped replays where the
provider returns a terminal reference without stdout. PwrAgent supplies the
bounded client snapshot to the original command row when the row lacks output.

### ACP Job Monitor catalog refresh

The November 22, 2026 macOS 27.2.1 probes connected real ACP binaries to
PwrAgent's `AgentToolMcpServer` over loopback HTTP. A proxy recorded the ACP
requests and MCP `tools/list` replies and `tools/call` requests. The MCP
tools were contrived and started no Job Monitors. Grok used a deterministic
local model endpoint that selected tools through Grok's search and call
interface. Antigravity used its normal inference path with
`acp --process-per-session`.

| Build | List and use after close/load | Work on a second session |
| --- | --- | --- |
| Antigravity 1.5.14 | Both new lists arrived before the corresponding prompt. The agent used the remaining tool while creation was off and the restored tool after turning it back on. | A held MCP call completed after both parent reloads. |
| Grok 1.0.45-pwragent.2 | Same result, through Grok's tool search. | A held MCP call completed after both parent reloads. |
| Grok 1.0.77 | Same result, through Grok's tool search. | A held MCP call completed after both parent reloads. |
| Kimi 2.1.0 | Advertised HTTP, close, and load. The isolated profile required authentication at `session/new`. | Unverified. |
| Qwen 0.26.1 | Advertised HTTP and load. Its initialize response omitted close. | Unverified. |

For each successful sequence, the server first advertised
`create_monitor_delegation` and the agent called it. The driver then changed
the list, closed and loaded the same ACP session ID, and waited for the load
response before sending the next prompt. The same session passed a marker from
the first prompt to the remaining tool without receiving the marker again.
The driver restored creation through a second close/load and observed a
second creation-tool call. The held MCP call stayed on a separate session
throughout, as PwrAgent Job Monitors do.

Repeat probes for all three builds used a fresh HTTP URL scope and signed
MCP session for every reload. The scoped `tools/list` returned the expected
catalog in both directions before the next prompt. The sibling MCP call still
completed after both reloads.

Separate probes started a 12-second background command on the parent itself.
Closing that session before the command finished interrupted it on all three
builds. Grok reported a running `background_tasks` snapshot and Antigravity
reported an in-progress `run_command` tool call. With the session kept open,
Antigravity reported completion and wrote the expected marker before reload.
PwrAgent requires the live native work to finish before attempting the
catalog refresh. The same guard protects idle close.

Raw captures belong under the ignored
`apps/desktop/.local/protocol-captures/job-monitor-refresh/`. Keep only
contrived or sanitized evidence in version control.

### Antigravity mode across session reload

The November 23, 2026 probes used Antigravity 1.5.15 with
`acp --process-per-session` and a disposable directory. The driver selected
Auto with `session/set_config_option` (`configId: "mode", value: "auto"`),
then selected Gemini 4 Neon and high reasoning. All three replies reported
Auto in the mode config option. After `session/close`, `session/load`
reported Default in both `modes.currentModeId` and the mode config option.

| Mode at prompt dispatch | Result for `rg -l antigravity marker.txt` |
| --- | --- |
| Default after reload | Antigravity sent `session/request_permission`. |
| Auto restored after reload | Antigravity completed the command without an approval request. |

The restore reply carried `configOptions` but omitted the legacy `modes`
object. PwrAgent uses the confirmed config value for both mode fields before
publishing the loaded state. Antigravity still decides whether to send a
permission request for a particular tool call.

Raw captures are under the ignored
`apps/desktop/.local/protocol-captures/antigravity-auto/`.

### Antigravity Full Access across processes

The November 23, 2026 macOS probe used Antigravity 1.5.15 and two live
`agy acp --process-per-session` processes sharing one disposable app data
directory. Only the Full Access process received
`--dangerously-skip-permissions`. Each row used a separate prompt and
verified the tool's effect in the workspace or at a loopback MCP server.

| Tool | Default process, request cancelled by the client | Full Access process |
| --- | --- | --- |
| Native file edit | 1 permission request, file absent | 0 requests, file written |
| Shell command | 1 permission request, file absent | 0 requests, file written |
| MCP marker tool | 1 permission request, no call | 0 requests, marker received |

The driver waited for `session/close` before sending `session/load` for the
same ID to the other process. Full Access replayed both original user and
assistant turns. Default then replayed all five turns and all three tool
calls after the return trip. Both ACP front processes stayed up.

PwrAgent exposes one unified Access mode selector for Antigravity: Default
Access, its non-default native modes (Accept Edits, Auto, Plan) on the Default
process, and Full Access on the `--dangerously-skip-permissions` process.
Moving to Full Access resets the native mode to Default so a Full Access thread
is never silently left in Plan, and moving from Full Access to a native mode
closes the Full Access session, loads on the Default process, and confirms the
selected native mode atomically.

Raw captures are under the ignored
`apps/desktop/.local/protocol-captures/antigravity-full-access/`.

### Antigravity sessions in one plain process

The November 30, 2026 macOS probes used Antigravity 1.5.19 as plain
`agy acp`, without `--process-per-session`, with a disposable
`--app_data_dir` (agy resolves it under `~/.gemini` and rejects an absolute
path) and a loopback HTTP MCP server with one URL per session. The
`initialize` reply omitted `agentCapabilities.mcpCapabilities.http`.

| Check | Result |
| --- | --- |
| `session/new` naming an HTTP MCP server | agy sent `initialize`, `notifications/initialized` and `tools/list` to it. No worker process started. |
| Model calls the tool | Each session called its own server's tool and replied with that server's marker. |
| Two sessions prompted at once | Both turns completed. The held 6 s tool calls overlapped by 5.4 s, and no update carried the other session's marker. |
| `session/close`, then `session/load` with a new URL in the same process | Load answered in 5 ms. The next tool call used the new URL. |
| `session/close`, then `session/load` in a second, Full Access process | The tool call used that process's URL with no permission request. The first process sent no further updates for the session. |
| Ending stdin | Both processes exited within 10 ms and left no children. |

Earlier probes of Antigravity 1.5.20 loaded a second, different session into
a running process. It took 906–925 ms with `--process-per-session`, because
each new worker first fetched account and model data, and 231–269 ms in plain
mode.

agy keeps one MCP client per distinct server URL and headers for the life
of the process. A reload with the same URL and headers reused the client's
MCP session. `session/close` does not drop the session's MCP client. Each
prompt on any session sent two `notifications/roots/list_changed` to every
retained client, including those of closed sessions. After one 404 reply
agy dropped that client and sent it nothing more.

The probe and raw captures are under the ignored
`apps/desktop/.local/protocol-captures/antigravity-plain-process/`.

### Antigravity workspace isolation and process count

[#4214](https://github.com/pwrdrvr/PwrAgent/pull/4214) introduced
`--process-per-session` for client-configured HTTP MCP, the requirement
described in [Google's ACP guide](https://antigravity.google/docs/ide/extensions/acp#flags).
[#4689](https://github.com/pwrdrvr/PwrAgent/pull/4689) moved the front's launch
cwd to a private temp directory after a dev-app thread picked up the checkout's
rules and skills. It explicitly selected the existing worker mode in the new
workspace-isolation benchmark. The PR has no inline review threads.
[#4871](https://github.com/pwrdrvr/PwrAgent/pull/4871) exposed sibling workspace
markers when that benchmark ran in plain mode.

A direct Antigravity 1.5.19 macOS capture used a disposable home, a relative
`--app_data_dir`, and the native ACP Gemini-key authentication method with a
fixture key. `--cloud_code_endpoint` and `GOOGLE_GEMINI_BASE_URL` pointed to a
loopback endpoint that recorded request bodies and returned a synthetic OK.
No request used the operator's Google account. A and B were fresh sibling
temp directories outside any Git worktree. Each had its own `AGENTS.md` and
a skill with a distinct description in both `.agents` and `.claude`. The
inside-repository control launched from a third disposable Git repository
with its own markers. Marker checks used the primary conversation request
and excluded native title generation.

| Front setup | A before opening B | A and B after opening B | A after closing B |
| --- | --- | --- | --- |
| Plain, neutral launch cwd | A | A+B in both | A+B |
| Plain, launch cwd in disposable Git repository | A+launch | A+B+launch in both | A+B+launch |
| Plain, `--add-dir` naming that repository | A+added | A+B+added in both | A+B+added |
| Plain, `--include-default-customizations=false` | A | A+B in both | A+B |
| Plain, alternate `--cli_dir_name` or `--gemini-dir` | A | A+B in both | A+B |
| Plain, `includeDefaultCustomizations: false` in both the request and `_meta` | A | A+B in both | A+B |
| `--process-per-session`, neutral launch cwd | A | A only in A, B only in B | A |

Plain mode carried A's markers into B even when A closed before B opened.
Two sessions with the same primary cwd also shared B's markers when only one
session included B in `additionalDirectories`. A destination load followed
by a fresh destination session in the same process included both roots.
These results are consistent with a process-wide set of roots that survives
`session/close`. They reproduce without PwrAgent or a Git repository around
either session workspace.

For three open sessions (two in A, one in B) with one access mode and one
environment, the same loopback setup measured the following. Running-front
numbers cover nine `session/load` calls after close. Cold numbers cover three
process launches through completion of the first `session/load`.

| Layout | Live agy processes | Load on running front | Cold start + load | Workspace markers |
| --- | ---: | ---: | ---: | --- |
| Shared worker-mode front | 5 (front plus four `--worker` children in this run) | 90–102 ms | 229–235 ms | Isolated |
| Shared plain process | 1 | 1 ms | 87–91 ms | Mixed |
| One plain process per workspace | 2 | 1 ms | 86–87 ms | Isolated for fixed, single-root sessions |

Separate plain processes used the same disposable home and app data. A
workspace-scoped pool would also need to account for attached roots and
route workspace handoffs to the destination scope. It still collides on MCP names
within a workspace. Two sessions with the same cwd and MCP server name
`pwragent`, the same URL, and different fixture Authorization headers called
only their own servers. The second session's model declaration and permission
request used `mcp_pwragent_<8 hex digits>_sentinel_tool`. Worker mode reported
`mcp_pwragent_sentinel_tool` for both. PwrAgent uses the reported names to
identify its dispatch tools for approval and per-tool grants.

The follow-up tested 1.5.16, 1.5.19, and 1.5.20. Both the sibling-root leak
and the same-name MCP rename reproduced. With a distinct explicit name per
HTTP registration, each same-workspace session called only its own server.
In a Full Access control a scripted call to the peer's undeclared tool never
reached its server.

Plain `session/load` can advertise an old registration alongside its
replacement. Returning 404 from the retired endpoint removed the old
declaration on the first subsequent prompt. Across 4, 8 and 12 rotations,
agy made three requests to retired endpoints on the rotation prompt and two
on a later settled prompt. The active peer made zero, and a fresh front
loading the same app data made two. Worker mode made zero throughout.
The repeatable work is linear in live registrations and bounded in this
retired-registration sweep. Each `session/load` sends a single registration.

On the same macOS loopback fixture with 1.5.20, the worker front loaded
three sessions with five live agy processes. Its nine warm loads took
88–93 ms, and three cold starts through load took 238–253 ms. The scoped
layout used two agy processes, took 1 ms per warm load, and took 88–123 ms
per cold start through load. The unscoped process took 1 ms warm and
86–89 ms cold and mixed both workspaces' markers.

PwrAgent uses workspace-scoped plain processes for numeric Antigravity
releases strictly newer than 1.5.20 when the managed HTTP gateway is
available. The installed version and the resolved executable's `--version`
must each clear that cutoff. They can differ after a managed update. The
transport rechecks file identity at spawn before removing the worker flag.
An unknown or older version, a changed executable, additional roots, a
pending handoff or an unconfirmed primary directory keeps worker mode.
Archive restore uses a worker before the session rejoins its workspace.
Plain processes are keyed by primary directory, access mode and setup
environment. A leased process only accepts its one workspace.
The dialect selects HTTP MCP even when plain agy omits the capability.
PwrAgent binds an explicit alias to each live HTTP registration. The
permission handler resolves the reported name against that session's
registration before granting approval. The loopback MCP endpoint returns
404 for a retired registration.

The December 18, 2026 macOS arm64 loopback probe used the signed 1.6.0
executable from build `1.6.0-6289397793030144`. Four threads shared three
plain processes (two threads in orchard, one in garden, one scratch).
Live process samples showed three plain PIDs and no worker children before
and after the forced restart, with new PIDs on reload. The first request,
reload and post-compaction requests carried only the expected rules,
skills, persona and MCP registration. Adding garden to one orchard thread
sent it through a worker with both roots and left its peer isolated.
Handoff showed only garden rules and restore returned the peer to orchard.
During these transfers the sample peaked at nine processes, including
worker fronts and children. The 1.5.16 worker control reached five (one
front and four children). Neither probe left processes running.

1.6.0 lists lazy tools under the session alias in `<mcp_servers>` and
declares a native `call_mcp_tool`. The probe invoked `tool_search` and
received the `read_tool_guide` result. The ACP permission request reported
`kind: "execute"` with matching `args` and `rawInput` containing `ServerName`,
`ToolName` and `Arguments`. PwrAgent maps these fields to its existing MCP
permission checks and rejects a peer alias or conflicting inputs.

A cold 1.6.0 reload replayed the original `tool_search` as a completed
`tool_call` before the `session/load` reply. Both argument fields still
named the old alias even though the load supplied a fresh alias. There
was no replay flag on that frame. PwrAgent uses the historical alias for
display only. Live permissions still require the current registration,
and the native lazy dispatcher never receives an allow-always grant.
The wire check compares each model catalog with the alias sent for that
protocol session on creation or reload, including after compaction.

CI pins 1.6.0 for the scoped wire check and retains the 1.5.16 worker
benchmark. The process-pool model also varies setup variables
and access, checks the process budget after each action, and exercises
idle release. Raw frames, model bodies, the probe, and timing samples are
under the ignored
`apps/desktop/.local/protocol-captures/antigravity-workspace-isolation/`.

### Antigravity primary workspace on reload

The November 24, 2026 macOS probe used Antigravity 1.5.16 with
`acp --process-per-session` and two disposable directories. After one
message in the source, `session/load` accepted the destination `cwd` and
replayed the same session history. A bare `pwd -P` returned the source,
including after `session/close` and a front-process restart, in both
Default and Full Access. `session/resume` also kept the source.
`session/list` reported the source as the primary `cwd` even with a
destination filter. Removing the source directory still allowed
`session/load` to replay history. Relative commands then failed because
the original directory was gone. The runtime returned method not found
for `session/fork`. ACP treated `/fork` as a regular message, and
`agy --print` rejected it as interactive-only.

In both access modes, a fresh `session/new` at the destination ran bare
`pwd -P` there. The same prompt recalled a marker from the source
conversation supplied as an embedded ACP resource. On destination
reload, Antigravity replayed the resource separately from the user text.

PwrAgent retains the old transcript in its ACP rollout, binds the same
thread to the destination provider session, and sends recent source
messages as context on the first destination turn. The provider keeps
the original conversation, including its native tool state, in its
source session.

Raw captures are under the ignored
`apps/desktop/.local/protocol-captures/antigravity-workspace.*/`.

### Antigravity MCP permission requests in Default

Antigravity 1.5.15 ran in native Default with `agy acp --process-per-session`
and two disposable loopback MCP servers. `session/request_permission`
reported `toolCall.kind: "other"` for both `mcp_pwragent_list_ci_runs` and
`mcp_Case-Probe_list_probe`. The second name preserved the server's case
and hyphen. The offered kinds were `allow_once` and `reject_once`, with
option IDs `allow` and `deny`. Calling `list_probe` again after selecting
`allow` produced a fresh request with the same choices. None of the three
requests offered `allow_always`.

Raw captures are under the ignored `apps/desktop/.local/protocol-captures/`
in a directory named `antigravity-default-mcp.*`.

### Antigravity ask_question elicitation

Antigravity 1.5.16 ran with `agy acp --process-per-session`. When
`initialize` omits `clientCapabilities.elicitation`, its `ask_question` tool
leaves the tool call pending, streams the questions as plain
`agent_message_chunk` text with `[1]`-style options, and ends the turn
unanswered. With `elicitation: { form: {} }` advertised (November 25, 2026
capture), the same tool sends `elicitation/create` with a string JSON-RPC id
such as `jetski-acp-front:2`, the session's `sessionId` and the tool's
`toolCallId`, `mode: "form"`, and `message: "The agent has 2 questions."`.
Each question `qN` is a string property with `oneOf` `{ const, title }`
options for single select, or an `array` property with `items.anyOf` for
multi select. The `const` values are 1-based option numbers. Each question
also gets an optional free-text `qN_other` string property, and no property
is `required`. Answering `{ "action": "accept", "content": { ... } }`
completes the tool call, and the agent continues the same turn with the
chosen titles and any `qN_other` text.

PwrAgent asks such a form on the questionnaire card, one question per
choice field, with each `qN_other` (or OMP's `qN__other`) folded into its
question as Other. `acp-user-input.ts` maps the card's labels back to the
`const` values. A form with any other field type goes to the MCP
elicitation card instead. A November 25, 2026 run of PwrAgent's own
`AcpAgentClient` and stdio transport against the same binary sent
`{ q1_other: "Teal", q2: ["1", "2"] }`, and Antigravity replied
"Color: Teal; Fruits: Apple, Pear."

Raw capture and probe:
`apps/desktop/.local/protocol-captures/antigravity-ask-question/`; the
client run is in `live-client-probe/`.

### Antigravity schedule waits

Antigravity 1.5.19 (`agy acp --process-per-session`, December 28, 2026) keeps
the prompt open while a `schedule` call is pending, and sends no frame that
says it is now only waiting. Each model step ends with a `usage_update`. In
two turns, one with overlapping 15 s and 45 s timers and one that read a file
while its timer ran, every wait followed an `agent_message_chunk` and then
that step's `usage_update`. A step of thoughts alone was followed at once by a
tool call, and no thought came after a timer fired. `AntigravitySchedules`
therefore reads words, or a new timer, followed by `usage_update` as waiting
while no other tool runs. A thought or another tool call ends the wait.

Raw captures: `apps/desktop/.local/protocol-captures/antigravity-schedules/`.

### Grok ask_user_question

Grok Build `1.0.45-pwragent.2` (`grok agent stdio`) asks the operator with
its own agent-to-client request, `_x.ai/ask_user_question`, whether or not
the client advertises elicitation. It sends a numeric JSON-RPC id (`0` for
the first), `sessionId`, `toolCallId`, `mode`, and
`questions: [{ question, options: [{ label, description }], multiSelect }]`,
with `multiSelect` `true`, `false`, or `null` and no per-question id. The
answer is `{ "outcome": "accepted", "answers": { "<question text>": [labels] } }`,
or `{ "outcome": "cancelled" }`. Free text is an `"Other"` label plus
`annotations: { "<question text>": { "notes": "..." } }`. Grok then
completes the tool call with
`"Pick a color"="Other" user notes: Teal, "Pick fruits"="Apple, Other" user notes: Kiwi`.
Before PwrAgent handled the method, its ACP client threw
`Unsupported ACP request`, which the transport returns as JSON-RPC error
`-32603`.

Raw captures and probe:
`apps/desktop/.local/protocol-captures/grok-ask-user-question/`.

### Antigravity managed MCP context

The November 24, 2026 probes used Antigravity 1.5.16
(`agy acp --process-per-session`) and a disposable Orchard connection. The
ACP session received only PwrAgent's HTTP MCP server. The owner broker used an
MCP SDK client connected to a loopback fixture with 101 tool definitions.
Full Access used a separate process with `--dangerously-skip-permissions`.
The Default driver answered `allow_once` only for the named PwrAgent calls in
the probe. The upstream invocation approval handler used a fixture answer.

| Mode | Gateway tool calls | Upstream context requests with the route disabled | Upstream context requests with the route enabled | ACP permission requests with the route enabled |
| --- | ---: | ---: | ---: | ---: |
| Default | 1 | 0 | 11 | 12 |
| Full Access | 1 | 0 | 11 | 0 |

The 11 requests include skill indexing during search, two resource-list
pages, a resource-template listing, a resource read, a skill listing,
manifest and directory reads, a separate read of `SKILL.md`, and prompt list
and get. The model reported the resource, skill, prompt and tool markers in
both modes. The Default permission request for the deferred call included
`rawInput.toolName: "read_mcp_context"` and the nested arguments, the fields
PwrAgent uses to evaluate the target tool. Raw captures are under the ignored
`apps/desktop/.local/protocol-captures/managed-context/`.

### Antigravity mode the session does not list

The November 23, 2026 macOS capture of Antigravity 1.5.15
(`acp --process-per-session`, disposable cwd) listed `default`,
`accept-edits`, `auto` and `plan` in `session/new`, both as `modes` and as
the `mode` config option.

| Request | Reply |
| --- | --- |
| `session/set_mode` `yolo` | JSON-RPC error `-32602`, `Unknown mode: yolo` |
| `session/set_mode` `nonexistent` | JSON-RPC error `-32602`, `Unknown mode: nonexistent` |
| `session/set_config_option` `mode` = `yolo` | JSON-RPC error `-32602`, `Unknown mode: yolo` |
| `session/set_mode` `auto`, after the refusals | `{}`, then `current_mode_update` to `auto` |

A refusal leaves the session usable; the prompt after it completed. A cached
mode menu comes from another session, and some sessions have no native Auto,
so a session start writes a mode only when the new session's own reply lists
it. Otherwise it falls back to the highest listed mode at or below the
requested access level, or keeps the session's mode (`acpSessionStartMode`).

Raw captures are under the ignored
`apps/desktop/.local/protocol-captures/antigravity-unoffered-mode/`.

### Antigravity read-only git inspection by mode

The November 24, 2026 macOS captures of Antigravity (`agy acp --process-per-session`) against a disposable two-commit Git repository checked `available_commands_update` and `git log` / `git diff` permission requests across native modes (with `--dangerously-skip-permissions` omitted). `available_commands_update` listed no built-in `/review` or `/code-review` command.

| Mode (`session/set_config_option` `mode`) | Read-only `git log` + `git diff` |
| --- | --- |
| `default` | Sent `session/request_permission` (`kind: "execute"`, `run_command`). |
| `plan` | Sent `session/request_permission` (`kind: "execute"`, `run_command`). |
| `auto` | Completed both commands with 0 permission requests. |

Every managed review, whether the operator or an agent requested it, selects
native `auto` on the normal process and falls back through
`acpSessionStartMode` if a session does not list it. A review declines every
permission request, so in `default` or `plan` it could not run Git at all.
`auto` with every request declined matches a Codex review, which pins its
approval policy to never inside the sandbox. A reviewer whose session falls
back below `auto` is told that shell commands are unavailable. An
agent-requested review gets Full Access only when the calling agent held
confirmed Full Access when it called `start_review`.
The hidden session's applied mode stays local to that session.

Raw captures are under the ignored
`apps/desktop/.local/protocol-captures/antigravity-review-probe/`.

### Antigravity sandbox and Git config includes

The November 30, 2026 macOS probes of Antigravity 1.5.20 ran read-only commands
inside the Auto-mode terminal sandbox on a host whose `~/.gitconfig` uses
`includeIf` entries.

| Command in the sandbox | Result |
| --- | --- |
| `cat ~/.gitconfig`, read the global excludes file | Exit 0 |
| `cat` an included `~/.gitconfig-<name>`, `ls ~/.config/git`, `ls ~` | `Operation not permitted` |
| `git log`, `git diff` | Exit 128: `fatal: unable to access '~/.gitconfig-<name>': Operation not permitted` |
| `GIT_CONFIG_GLOBAL=/dev/null git log`, `git diff`, `git status` in a worktree whose common Git directory is outside the workspace | Exit 0, no permission request |

Git 2.56 opens an `includeIf "hasconfig:remote.*.url:…"` include in every
repository, even when no remote matches, and a `gitdir:` include in every
repository under its folder. An unreadable include is fatal. In a live managed
review the model then set `BypassSandbox: true`, and each bypass arrived as a
`session/request_permission`. Managed reviews now decline those requests, tell
the Antigravity reviewer to retry with `GIT_CONFIG_GLOBAL=/dev/null`, and raise
a to-do card naming the unreadable file. Antigravity's worker log
(`~/.gemini/antigravity-cli/log/acp-worker-*.log`) records the applied mode and
each bypass.

### Antigravity ACP turn steering

The November 23–24, 2026 macOS captures of Antigravity CLI `1.5.15` (`agy acp --process-per-session`) verified how Antigravity steers an active turn over ACP:

- `initialize` does not advertise a custom steering extension or capability flag; Antigravity `1.5.0+` steers natively through a concurrent `session/prompt` request on the active session (older `1.4.x` releases queue concurrent prompts instead, so PwrAgent gates Antigravity steering on `>= 1.5.0`).
- Sending a second `session/prompt` while the first prompt is actively streaming immediately settles the first `session/prompt` with `{ "stopReason": "end_turn" }` (observed in 2–5 ms) and transfers ownership of the running turn to the second `session/prompt`.
- When steering arrives before any model call in the first prompt has completed, the detached `session/prompt` omits `usage`. Once at least one model call has completed (for example after a tool round), the detached `session/prompt` includes the pre-steer segment's `usage` (November 24, 2026 capture under ignored `apps/desktop/.local/protocol-captures/antigravity-steering-tool-round/`: detached first prompt returned `{ "stopReason": "end_turn", "usage": { "inputTokens": 16937, "outputTokens": 208, "cachedReadTokens": 12614, "cachedWriteTokens": 0, "thoughtTokens": 116, "totalTokens": 29759 } }` 2 ms after the concurrent prompt, and the replacement prompt returned only the post-steer segment's usage `{ "inputTokens": 2443, "outputTokens": 41, "cachedReadTokens": 12831, "cachedWriteTokens": 0, "thoughtTokens": 38, "totalTokens": 15315 }`). Natural completion can also return `end_turn` with usage. PwrAgent confirms the handoff once the replacement produces live turn output or returns successfully, then sums usage across the prompt segments.
- Subsequent `session/update` chunks stream under the same turn until the second `session/prompt` resolves with `{ "stopReason": "end_turn", "usage": ... }`. A third overlapping `session/prompt` repeats the handoff by settling the second prompt immediately; `session/cancel` settles the latest in-flight prompt with `{ "stopReason": "cancelled", "usage": ... }`.
- Antigravity does not emit a live `user_message_chunk` for the steered prompt during the active turn, but `session/load` replays both prompts as `user_message_chunk` notifications separated by the assistant output.
- Sending a concurrent `session/prompt` while the active prompt is blocked on `session/request_permission` immediately rejects the second request with JSON-RPC `-32603` (`the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`) while leaving the first prompt running.

### Antigravity steered and idle `/compact`

The November 25, 2026 macOS captures of Antigravity CLI `1.5.16` (`agy acp --process-per-session`, `gemini-4-neon` / `high`, disposable workspace) probed both idle `/compact` and concurrent mid-turn steered `/compact` (mid-stream and mid-tool-round on `usage_update`) against ~81k-token seeded sessions:

- `available_commands_update` advertises `compact` (`"Compact the conversation now (summarize history to free up the context window)."`).
- Sending a concurrent `session/prompt` with `[{ "type": "text", "text": "/compact" }]` during a running turn detaches the original `session/prompt` in ~10–11 ms with `{ "stopReason": "end_turn" }` (carrying pre-steer `usage` once a model call has finished) and transfers the active turn to the `/compact` prompt.
- After the in-flight step finishes, Antigravity executes `/compact` silently as a real command (not chat text): zero `agent_message_chunk` or `agent_thought_chunk` output is emitted for the compaction itself. In a tool-only turn with no prior assistant text, the entire turn finishes with empty assistant text, so `AcpAgentClient.steerAntigravitySession` marks `activeTurn.isCompactCommand = true` upon steer adoption (preventing `missingPromptResponseError` and clearing `deliveredAgentInstructionsDigest` on completion).
- Antigravity emits no dedicated compaction notification (`auto_compact_completed`, `thread/compacted`, `contextCompaction` item, or `_meta` marker) and no new turn. Right before `session/prompt` settles, it emits `usage_update` reporting the compaction summarization model call's own usage, which is higher than the pre-compaction context fill, followed by silence across a 16-second drain:
  - Idle `/compact`: `80,888` before → `82,714` at `/compact` end → 16 s silence → `20,551` on the next turn.
  - Mid-stream steered `/compact`: `80,875` before → `82,501` at stream finish → `84,441` at `/compact` end → 16 s silence → `20,655` on the next turn.
  - Mid-tool-round steered `/compact`: `81,312` at steer → `97,465` after the in-flight second read → `104,920` at `/compact` end → 16 s silence → `21,436` on the continuation turn.
- The original multi-step turn ends right after `/compact` (`{ "stopReason": "end_turn" }`) without running remaining steps (`part3.txt` and the final summary), so PwrAgent's continuation prompt is required and resumes the interrupted work while eliciting the lowered post-compaction `usage_update`.
- `ThreadAutoCompactionMonitor` and `stepAutoCompaction` therefore treat `acp:antigravity` as a deferred-fill provider (`reportsFillOnNextTurn: true`): a cleanly completed steered `/compact` immediately sends the continuation prompt and enters `verifying` (instead of waiting 15 s and retrying a redundant idle `/compact`), and an idle `/compact` stays in `verifying` across idle time until the next turn reports a fill below trigger (`armed`) or still at/above trigger (`held` with `no-shrink`).

Raw captures are under the ignored `apps/desktop/.local/protocol-captures/antigravity-steer-compact/`.

The November 26 follow-up used Antigravity CLI `1.5.18` in a disposable
session. The last normal request reported 9,943 tokens. Idle `/compact`
reported 11,282 tokens and ended silently. The next model call reported
10,559 tokens. Separate sessions tested load and `/context`.

| ACP request | Result |
| --- | --- |
| `session/resume` on the open session | Session metadata, with no context count or `usage_update` |
| Reapply the selected model with `session/set_config_option` | Config options, with no context count or `usage_update` |
| `session/close` followed by `session/resume` | Session metadata, with no context count or `usage_update` |
| `session/load`, both on the open session and after `session/close` | The cached compaction-call count, 38,996 tokens. The next model call reported 13,331. |
| `/context` | The command list omitted `context`. The prompt went to the model and incurred usage. |

The load probe also advertised `clientCapabilities.session.compaction`.
Antigravity sent no `compaction_update` or `compaction_summary_chunk`.

PwrAgent uses the next model call's fill report. The context indicator
shows usage as pending between the compaction turn and that report. Raw
captures are under the ignored
`apps/desktop/.local/protocol-captures/antigravity-post-compact/`.

### Antigravity compaction accounting and transfer readiness

On November 26, 2026, packaged PwrAgent v1.5.2 sent `/compact` at 22:25:11
UTC with 470,149 observed tokens against a 409,600-token trigger. The
reported native summary boundary separated a 478,856-token context estimate
from 42,926 on the continuation's first ordinary generation. The PwrAgent
ledger for that interval contained three main turn rows, zero populated
peak, final, or window values, and zero compaction markers.

Fresh ACP captures on Antigravity CLI `1.5.18` used
`agy acp --process-per-session`, a disposable workspace and app-data directory,
and 2,200 contrived gardening records. The idle and steered probes were
bounded at 95 and 120 seconds respectively, with a 1.5-second drain around
compaction and permission requests denied.

| Capture | Ordinary fill before compaction | Summary call | First ordinary fill afterward |
| --- | ---: | ---: | ---: |
| Idle `/compact` | 35,264 | 36,606 | 13,236 |
| Steered `/compact` | 37,205 | 38,745 | 13,383 |

The steered capture began from 35,273 tokens. The detached original request
returned `end_turn` without usage. The replacement request returned 75,950
billed tokens, the sum of the 37,205-token in-flight generation and the
38,745-token summary request. The last distinct fill report during a
successful compact request represents the summary call. Prior distinct
reports during a steered request still belong to ordinary generations.
The raw traces are under the ignored
`apps/desktop/.local/protocol-captures/antigravity-compaction-accounting/`.

The ACP adapter distinguishes summary and cached session reports from
ordinary `thread/contextWindow/updated` observations. The owner folds ordinary
peak, final, and window values into each turn's existing ledger write. The
first ordinary fill after a completed compact request settles the candidate.
For idle compaction, the latest prior ordinary fill must match the compact
turn's model and billing provider before it becomes the baseline. A smaller
ordinary fill with the same model and billing provider records one boundary
at settlement. If the prompt settles without billing, its fill retires the
candidate without a boundary because the model and billing provider cannot
be verified.
Cached session replays cannot settle a candidate, and a fresh owner can
settle a candidate saved before restart.
Billing uses the original prompt result. The
[SQLite write budgets](sqlite-write-volume.md#antigravity-compaction-accounting)
cover the idle, steered, and restarted paths.

On a separate v1.5.2 session at 22:29:01 UTC, the owner's transfer guard
refused three idle starts because Antigravity had active work. The interval
from the first start to the last refusal was 372 ms. The guard runs before
sending a transfer request over ACP. The monitor oracle reproduces repeated
inputs at that guard and checks that 100 re-emitted fills cause zero further
start attempts. ACP tests check that readiness resolves after all native
commands finish or when the worker disconnects. The monitor reevaluates
the latest fill once, and a retry after disconnect can replace the stale owner.

### Antigravity sub-agent steps

The November 26, 2026 capture of Antigravity 1.5.18 (`agy acp --process-per-session`,
`--allow-tools`, a disposable directory) asked the parent to start one worker
with `invoke_subagent`. The launch `tool_call` and its `completed` update
named no child conversation: no `rawOutput`, no content. The worker's own tool
calls then arrived on the parent session as `tool_call` updates whose
`toolCallId` is `<child conversation id>:<call id>`, titled with the command
(`ls -la`, `pwd`) and `kind: "execute"`. The parent turn ended `end_turn` while
the worker was still working.

PwrAgent's sub-agent activity line ties a child conversation to its launch
only while exactly one running launch is untied, since nothing on the wire
links them; with several untied launches it shows no line. Grok's
`subagent_progress` carries only counts (`tool_call_count`, `tokens_used`,
`duration_ms`), so Grok workers have no activity line. Raw capture (ignored):
`apps/desktop/.local/protocol-captures/antigravity-subagent-activity/capture.json`.

### Antigravity sub-agent transcripts

On December 31, 2026, Antigravity 1.6.5 replayed a worker through
`session/load` in a separate `agy acp --process-per-session` process with
no MCP servers. The parent and worker were still active during the first
read and continued working afterwards. The worker replay included assistant
messages and tool calls but no initial user prompt. A later reload returned
more entries. The workspace's `session/list` included only the parent.
The parent replay had the original `invoke_subagent` call ID and role but
no child ID on that call. An assistant message named the role in a
`conversation://` link. A disposable Sample Reader run omitted even that
link and did not relay any child calls. Availability varies by run.

PwrAgent resolves a launch against the owner's card. A unique relayed
worker ID can be saved with settlement. A matching assistant link alone
requires confirmation in the local transcript window and cannot be used
by peers. Refresh reads another snapshot without starting a prompt.

### Antigravity sub-agent token usage

The November 29, 2026 capture of Antigravity CLI `1.5.19` (`agy acp --process-per-session`,
`--allow-tools`, disposable directory with an 800-line contrived file) asked
the parent to invoke a `research` sub-agent (`Model: "flash"`, `Role: "Fact Reader"`)
and return the file's code after the sub-agent replied in the same turn:

- `invoke_subagent`'s `tool_call` and `tool_call_update` (`status: "completed"`)
  carried no `rawOutput`, `content`, `conversationId`, `usage`, or `_meta`.
- While the worker ran, `agy acp` relayed only the worker's own tool calls on
  the parent session (`toolCallId: "<childUuid>:<callId>"`) with no token usage,
  model ID, or `_meta`.
- The three `usage_update` notifications emitted during the turn (`16,620`,
  `16,944`, `17,116`) summed to `50,680`, which matched `session/prompt`'s
  `result.usage` identically (`inputTokens: 12987`, `cachedReadTokens: 37226`,
  `cachedWriteTokens: 0`, `outputTokens: 467`, `thoughtTokens: 308`,
  `totalTokens: 50680`). All sub-agent model calls were omitted upstream.
- Follow-up ACP probes on the same build showed `session/list` omits the child
  conversation ID, `session/load` on the child replays 4 transcript updates
  with 0 `usage_update` notifications and no `usage` result (reporting only the
  session default model), and `session/load` on the parent replays only parent
  context fill.

Because Antigravity ACP does not report sub-agent usage on the wire and PwrAgent
never reads private harness files on disk, PwrAgent surfaces read-time
`omittedSubAgentCount` provenance on Antigravity `ThreadPricingSummary` rows
whenever recorded `acp-native:` sub-agents have no corresponding usage line,
marking thread totals as partial (`+` and a `Partial` warning note in the
Pricing panel, thread family card, and `evaluation.pricing`). Raw capture
(ignored): `apps/desktop/.local/protocol-captures/antigravity-subagent-usage/capture-flash.json`.

### ACP authentication refusals (Grok, Kimi Code, Qwen Code, Gemini CLI)

The November 28, 2026 macOS captures ran each CLI in an isolated empty `HOME`
and disposable `cwd` with no provider API keys in the environment:

| Agent | Build | CLI sign-in | `session/new` refusal over ACP |
| --- | --- | --- | --- |
| Grok | `1.0.92` | `grok login` (`--oauth` or `--device-auth`) | JSON-RPC `-32000`, `Authentication required`, `data: "no auth method id provided"` |
| Kimi Code | `2.1.0` | `kimi login` (device-code flow; also advertised in `initialize.authMethods[0]._meta["terminal-auth"]`) | JSON-RPC `-32000`, `Authentication required` |
| Qwen Code | `0.26.1` | Interactive TUI only (`qwen`, then `/auth`; `qwen auth` prints `qwen auth has been removed`) | JSON-RPC `-32000`, `Authentication required: Use Qwen Code CLI to authenticate first.` with `data.authMethods` |
| Gemini CLI | `0.70.0` | Interactive TUI only (`gemini`, then `/auth`; no `login`/`auth` subcommand) | JSON-RPC `-32000`, `Gemini API key is missing or not configured.` when unconfigured (also `RequestError.authRequired()` → `-32000`, `Authentication required.`) |

PwrAgent's Settings Setup checklist offers a copyable terminal login command
only for CLIs with a standalone login command (Grok and Kimi Code), and shows
TUI `/auth` instructions without a command box for CLIs that sign in only
inside their interactive TUI (Gemini CLI and Qwen Code). Gemini CLI's separate
consumer-account refusal (`This client is no longer supported for Gemini Code
Assist for individuals.`) keeps its existing `Action required` message. Raw
captures (ignored): `apps/desktop/.local/protocol-captures/acp-auth-refusals/`.

## Capturing Codex Account Protocol

`scripts/capture-codex-usage-protocol.ts` records a complete Codex App Server
probe without reading Codex-owned storage. It reads account, rate-limit, and
account-wide usage state; runs one isolated ephemeral structured turn with
profile tools, hooks, apps, skills, and MCP servers disabled; and reads the
same state again:

```bash
pnpm --filter @pwragent/desktop capture:codex-usage -- \
  --codex-home /path/to/codex-profile \
  --capture-root .local/protocol-captures
```

Use this when an account type appears to expose incomplete quota or usage
information. The JSONL output contains every protocol frame and can include
account identity, local paths, prompts, and model output. Keep captures under
`.local/`, which is gitignored; never commit a raw account capture.

### Ordinary Codex audio turns (December 7, 2026)

These probes used stdio `model/list`, `thread/start`, and `turn/start` with
a quarter-second mono PCM WAV, supplied as both `audio.url` (data URL) and
`localAudio.path`. All eight installed versions accepted both input shapes.
The live catalogs on this machine advertised only text and image.

| Installed app-server | Visible models from the account probe |
| --- | --- |
| 0.147.0-alpha.6.5 | GPT-5.6 Sol, Terra, Luna and Daybreak Blue Latest |
| 0.162.1, 0.163.0-pwragent.1 | The preceding four plus GPT-6 Astra, Sol, Luna and GPT-6.1 Terra, Sol |
| 0.169.0, 0.171.0-pwragent.5, 0.173.0, 0.174.0-alpha.17, 0.174.0 | The preceding nine plus GPT-6.2 Sol and Astra |

On all eight binaries, a loopback Responses capture with text/image models
received the app-server's audio-omitted text. With a fixture model explicitly
advertising audio, the same capture received the WAV bytes as `input_audio`
for both input forms. The 0.174.0 local-file probe forwarded WAV, MP3, M4A,
WebM and Ogg. AAC, AIFF, FLAC and `.opus` paths produced an unsupported-format
text marker. PwrAgent sends those as generic file references.

On 0.174.0, an ephemeral catalog override also tested
actual delivery to every listed account model with a spoken three-word clip.
All eleven returned HTTP 400 `audio_input_unavailable` for both input forms.
Catalogs and account availability can change independently of the binary.

A subsequent 0.174.0 `thread/read` with turns included preserved the URL,
local path, or opaque `fileId` from each original user input. The app-server
exposed no byte resolver for that file ID. PwrAgent keeps it on an audio
attachment and displays its playback availability. The neutral WAV used
by the owner and viewer regression is in
[`clip.wav`](../src/main/__tests__/fixtures/audio/clip.wav).

### Codex thread start and navigation

The 2026-11-22 capture of Codex CLI 0.169.0 used an isolated empty Codex
home and a disposable cwd. It initialized stdio with `experimentalApi`,
sent 12 non-ephemeral `thread/start` requests with `threadSource: "user"`,
and sent a navigation-shaped `thread/list` on receipt of each matching
`thread/started` notification. The list requested `useStateDbOnly: true`,
`sortKey: "updated_at"`, and `sourceKinds: ["cli", "vscode"]`. There was no
first turn, matching the interval before PwrAgent can report that a start
has landed.

In all 12 trials the start response arrived before the notification. The
list triggered by the notification and a second list after the response
omitted all 12 new IDs. `thread/loaded/list` found each new ID, confirming
that Codex had created the thread. The result is specific to the captured
build and request path.

Raw capture (ignored): `apps/desktop/.local/protocol-captures/thread-start-order/wire-state-db.jsonl`.
The first trial's frames 4–13 show the start request, response, notification,
and the two list reads followed by the loaded-thread read.

The follow-up fork capture seeded a source with one contrived user item via
`thread/inject_items` and sent 12 `thread/fork` requests. Each fork response
preceded its `thread/started`. The navigation-shaped `thread/list` sent on
notification included every new fork ID. Since the owner can still be pairing
the provisional row with that ID when the notification arrives, it holds
provider `thread/started` delivery and delays publishing freshly read active
Codex lists until the reported fork publishes `landed`. The raw fork capture is
`apps/desktop/.local/protocol-captures/thread-start-order/wire-fork.jsonl`.
Frames 10–15 show the first fork request, response, notification, and the
list request and response that contains its new ID.

### Codex native worker steps

The November 26, 2026 capture of Codex CLI 0.169.0 started a non-ephemeral
thread (an ephemeral parent cannot spawn: the worker's start fails with "no
rollout found") and asked it to spawn one worker. The parent reported the
spawn as a `subAgentActivity` item. Codex then delivered the worker's own
`turn/started`, `item/started`, `item/completed`, `thread/tokenUsage/updated`
and `turn/completed` on the same connection under the worker's thread id.
A worker `commandExecution` wraps the command in the shell
(`/bin/zsh -lc 'ls -la'`); its `commandActions` carry the command the worker
wrote and classify it (`listFiles`, `read` with the file `name`, `unknown`).
The worker went `idle` with its `turn/completed`.

PwrAgent's sub-agent activity line uses the worker's latest started step and
clears it when the worker's turn ends or it goes idle. Raw capture (ignored):
`apps/desktop/.local/protocol-captures/codex-subagent-activity/frames.jsonl`.

### Codex worker approval across parent unload (December 15, 2026)

Three captures of Codex CLI 0.177.4 used the `untrusted` approval policy and
a `read-only` sandbox, and asked a non-ephemeral parent to spawn one worker
that runs `touch`. The worker's `item/commandExecution/requestApproval`
arrived on the same connection under the worker's thread id, with the worker
`active` and flagged `waitingOnApproval`. The driver then sent
`thread/unsubscribe` for the parent.

- **Parent still waiting on the worker:** nothing unloaded. After the answer,
  the worker finished, and the parent's turn completed.
- **Parent idle, worker answered within 60 s:** Codex unloaded the parent 60 s
  after the unsubscribe (`notLoaded`, then `thread/closed`). By then the
  worker had already finished.
- **Parent idle, approval held for 100 s:** the parent unloaded at 60 s while
  the worker still waited. The worker stayed `waitingOnApproval` and took the
  answer 40 s later. It then ran the command and completed its turn.

Codex sent `serverRequest/resolved` for the worker's request right after the
answer. The parent unloading did not cancel or resolve the worker's request.

PwrAgent therefore withdraws a request it moved to the parent thread only
when the worker's turn ends or the worker unloads, never when the parent
unloads. Raw captures and the driver are in the ignored
`.local/pwr286-capture/` directory (`frames*.jsonl`,
`capture-parent-unload.mjs`).

### Compaction and history

The December 2, 2026 macOS captures asked whether compaction changes the
history a client reads back. The Codex captures used Codex CLI 0.173.0, an
isolated Codex home and a disposable cwd. The first ran three turns, sent
`thread/compact/start`, ran one more turn, then resumed the thread in a fresh
process. The second ran one long tool-heavy turn until Codex compacted on its
own, then resumed in a fresh process. A `thread/read` and `thread/turns/list`
followed each step.

- Every read after compaction began with the earlier read's turns and items,
  with the same ids in the same order. This held for the manual and the
  automatic compaction, and after the fresh-process resume.
- Compaction added one `contextCompaction` item (in its own turn when manual,
  inside the running turn when automatic). The renderer shows it as the
  "Compacted context" row, with id `context-compaction-<raw id>`.
- Neither capture contained a `thread/compacted` notification. The live
  `contextCompaction` item's `item/started` and `item/completed` were the only
  signal.

The Grok capture used Grok CLI 1.0.98 (ACP protocol version 1). It ran three
prompts, sent `/compact` as a prompt, ran one more prompt, then loaded the
session in a fresh process. Grok reported the compaction only as
`_x.ai/session_notification` with `auto_compact_completed`; it sent no
standard compaction update, so PwrAgent emitted no `thread/compacted`. The
`session/load` replay still carried all five user prompts in order. Kimi Code
refused the capture account with 403. No captured CLI negotiated ACP v2, so
`compaction_update`, the one ACP source of `thread/compacted`, has only been
exercised by fakes; its normalizer appends a row and drops no entries.

Compaction therefore limits what reaches the model without rewriting the
thread, and `useThreadSessionState` resets the transcript only for
`thread/rewound`. Raw captures (ignored):
`apps/desktop/.local/protocol-captures/codex-compaction-history/` (manual
compaction at the top level, automatic under `auto/`) and
`apps/desktop/.local/protocol-captures/acp-compaction-history/grok/frames.jsonl`.

### Codex 0.174.0 answer display

On December 7, 2026, a stock 0.174.0 App Server used an isolated profile
and a loopback Responses fixture. The responses carried harmless paper-color
markers. An experimental stdio client recorded the notifications and then
requested `thread/read` with turns.

| Fixture | Live observation | Readback |
| --- | --- | --- |
| Ordinary final answer | Start, text delta, completed item with null moderation | Original answer |
| Targeted show, hide or block before text | `turn/moderationMetadata`, then a start and raw delta without a display decision | Both item completion and history carried the matching display and original body |
| Targeted hide between delta and completion | Raw delta first, then metadata and a completed item with hide | Hide persisted |
| Completion without an output-item-added event | Codex synthesized a start containing the entire body and null moderation | The completed item and readback carried hide |
| Phase supplied only at completion | Unphased start and delta, followed by a final item with hide | Hide persisted |
| Targeted metadata after item completion | Completed item had null moderation | Readback had null moderation |
| Read while a delta was in flight | The active turn contained only the user item | The subsequent completed read carried hide |

The fixture targeted the answer with `final_answer_moderation.item_id` inside
the Responses moderation metadata. An untargeted `display` in that envelope
did not attach a decision. Codex relayed the envelope, including extra
classifier fields, through `turn/moderationMetadata`. The targeted public
decision appeared on `item/completed.params.item.moderation` and the
corresponding `turn/completed` and history items. Enabling
`experimentalRawEvents` also emitted `rawResponseItem/completed` with raw message content.
`rawResponse/completed` carried a response ID and usage fields. Both diagnostic
events stay off the public notification bus.

PwrAgent releases 0.174 answer text at item completion. A raw start, an
unphased delta and the opaque turn envelope cannot authorize its display.
Each completed commentary or partial answer is still delivered at its own
item boundary. Older servers retain their streaming behavior.

An inline `review/start` against the same loopback fixture emitted both exit
item notifications with the summary before completing a generated assistant
item. The terminal snapshot contained the assistant item alone. History
contained the exit and assistant copies in the outer review turn. In this
capture Codex assigned the generated item a new ID and null moderation even
though metadata had targeted the original model item. PwrAgent uses the
display decision attached to a completed answer. It holds the live exit copy
until the root turn settles so an attached decision also governs its summary.
The split-root tests additionally model a decision on the child answer.

Raw captures
and the loopback driver are in the ignored `.local/moderation/` directory.

## Claude sub-agent permission ids (December 15, 2026)

A Claude Code 2.1.332 session driven through Agent SDK 0.3.332, with no
setting sources, asked an Agent-tool sub-agent (`general-purpose`) to run
`touch`. The sub-agent's Bash call reached `canUseTool` with `agentID`
`a3ff5a782a78f5cf3`. That is the same id as `task_id` in the
`system/task_started` message for the sub-agent's `local_agent` task. The
task's `tool_use_id` is the parent's Agent call, not the Bash call.
`ClaudeTaskTracker.describeSubAgent` relies on this equality to name the
sub-agent on its approval card. The driver
(`.local/pwr286-capture/claude-agentid.mjs`) and its output are ignored.

