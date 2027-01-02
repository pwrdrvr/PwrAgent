# Changelog

## v1.6.51 - 2027-01-02
- Agent Handoffs - Match access settings when handing work to another provider, within the receiving provider's supported limits.
- Factory - Show what's blocking PR Late while a turn runs, let operators hand publication back to the working thread, and verify which local branch belongs to work that has yet to open a PR.
- Composer - Restore focus without interrupting the next action.
- Codex and ACP - Keep Git helpers matched to the Git executable selected by the shell, and refresh expired login-shell settings in the background.

## v1.6.50 - 2027-01-02
- Local Thread Access - New local threads default to Full Access for Codex, Claude, Antigravity, and Grok when you have no provider access default set. Eligible routine prompts can be approved automatically during a turn.
- iPhone - Pair over a private Tailscale network with explicit device approval. Change model and access on existing threads, and browse or type while a GPT Live call stays connected.
- iPhone History and Drafts - Pull down at the top of a transcript to load older messages. Restore unsent drafts offline.
- Factory and Reviews - Retry Verify from the thread or Factory, see what upfront UX evidence is missing, and review contributor PRs through a private, isolated review path.
- Agents - Detect Antigravity CLI on Windows and recover more Antigravity sub-agent transcripts. Grok requires CLI 1.0.70 or newer.
- Composer - Choose whether the keyboard shortcuts steer by default.

## v1.6.49 - 2027-01-01
- Factory Verify - Run verification in a repository's Codex environment. Keep setup errors, review findings, and verification failures visible while PR checks update.
- Pull Requests - Show when GitHub polling is unavailable or PR details are still loading, and resume polling sooner after a network interruption.
- File Links - Open files linked from replies on iPhone, including source links at the referenced line. Open Codex file citations directly on Desktop.
- Federation - Keep remote assistant replies intact, load older history when scrolling up, and recover when the history cursor moves.
- Antigravity - Open sub-agent transcripts and settle turns when a tool step is canceled.
- Codex - Show follow-up labels and preserve unfinished directives in completed messages.

## v1.6.48 - 2026-12-30
- iPhone and GPT Live - Browse more permitted computers through a paired gateway, choose a Mac to host a voice call, and check Factory progress from the phone or during a call.
- iPhone Code Review - Review pull and merge requests from the phone. Open a new thread immediately while its computer finishes setting it up.
- Factory - Track Dreaming repairs across projects, see which step is blocked by a budget limit, and opt into unlimited coding work on eligible subscription models.
- Desktop Updates - Find available updates in a dedicated sidebar tray.
- Usage Activity - Attribute costs to when the usage happened.
- MCP - Connect to servers using the 2026-07-28 protocol over Streamable HTTP and opt into event polling for local commands.
- Thread Replies - Read inline HTML visualizations and charts, with confirmation before opening external links.

## v1.6.47 - 2026-12-28
- Federation History - Load remote threads during active turns and keep their transcripts live. Desktop and iPhone can fetch smaller history pages and load older messages as needed.
- Thread Navigation - Sort the # picker like Cmd+K, show each thread's age, and surface scheduled check-ins on thread rows.
- Messaging - Reconnect after a platform fails to start and resume paused platforms without asking for another acknowledgement.
- Daybreak - Keep threads usable until Codex reports that access has been refused.
- GitHub and MCP - Keep merges, CI artifact downloads, and log reads working on slow networks. Reuse MCP tool catalogs across overlapping requests.

## v1.6.46 - 2026-12-28
- iPhone Connect - Reach approved computers through the PwrDrvr Connect relay, switch to native QUIC when available, and see which route is in use. Reconnect through either route after a drop.
- iPhone To-dos - Undo a dismissal and keep confirmations tied to the current card and its blocking steps.
- Antigravity - Show scheduled check-ins and keep their sessions open while they wait.
- Factory - Keep review decisions stable across CI updates and rebases.
- Federation - Recover remote thread history after route changes and keep links responsive when large replies stall.
- Diagnostics - Report partial renderer heap snapshots when a capture is interrupted.

## v1.6.45 - 2026-12-27
- iPhone Voice - Start a live voice call from the thread list or a thread through a paired computer, and see requests that need your attention during the call.
- iPhone Threads - Reopen saved threads immediately, see images, links, timestamps, and live text, and keep draft images across app restarts.
- iPhone Settings - See connection and sign-in status, check how much the app has saved, and clear saved data.
- Federation and Connect - Deliver live updates over native links and retry Connect when Cloudflare Access expires.
- Factory - Count only Factory work against the daily budget.
- Reviews - Ask for the machine name when publishing a review.

## v1.6.44 - 2026-12-26
- iPhone Inbox - Review and respond to approvals, questions, and other items that need your attention across connected computers.
- iPhone Composer - Choose a model, reasoning level, and speed in one picker with recent selections. Steer a reply into a running turn or send another reply after the owner confirms the previous one is queued.
- Desktop To-dos - See items from every connected computer in the All view. Sort by age, group by project, or filter by repository.
- Continue After - Show pending requests on the thread that made them.
- Federation History - Load large Connect histories in pages and refresh the full thread page when a remote turn finishes.

## v1.6.43 - 2026-12-26
- Factory - See why work is waiting and resume it when eligible. Continue from a setup proposal through to its first Factory PR.
- Federation - See whether each link uses native QUIC or WebSocket. Stream large file pushes and resume from the last acknowledged byte. Preserve authorized Full Access when launching agents on paired computers.
- Thread Ports - Find the selected thread's servers in its header or sidebar. Short-lived helper servers are grouped separately.
- Pull Requests and Reviews - Keep PR stack positions consistent across threads. Published GitHub review artifacts identify the reviewer and omit local checkout paths.
- Telemetry - Export OTLP through the OpenTelemetry SDK and distinguish data by host, profile, and runtime.
- Thread Cards and Archiving - Restore committed line counts and include hibernated threads in repository archive quotas.

## v1.6.42 - 2026-12-25
- Reviews - Use Daybreak access for managed reviews and keep the artifact reviewer open at the same place while other threads update.
- Factory and Setup - Keep work on reachable computers moving when a peer goes offline. Explain ownership holds and show when a setup decision was refused.
- Federation - Keep navigation updates smaller across paired computers and windows. Check that a plan update still targets the current to-do card before saving it.
- Git and Pull Requests - Push the correct branch when a tag has the same name, and settle merge-build watches when completed Actions runs leave stale checks queued.
- Boat - Check access when a Codex handoff is bound or resumed, and show authorization denials in thread MCP diagnostics.
- Minor - Update Electron and editor dependencies, and clear the Antigravity compacting indicator when the turn resumes.

## v1.6.41 - 2026-12-25
- Federation - Restore live updates for to-dos and thread dependencies on paired computers, recover subscriptions after reconnecting, and load large thread histories more reliably.
- Remote Git and Pull Requests - Restore Git writes in both directions and support the available PR merge methods on paired computers.
- Factory and Setup - Review setup proposals on paired computers, see deadlines with their time zones, and find eligible alternatives when a Factory model is unavailable.
- Threads and Search - Save and sync explicit model overrides when a turn starts. Apply search filters using the thread's actual unread, turn, and approval state.
- Messaging and iPhone - Report whether a remote reply was queued or refused and why. Keep an in-flight reply's receipt when the iPhone reconnects.
- Windows Projects - Recognize equivalent paths to the same project and reduce Git subprocesses in StackGit.

## v1.6.40 - 2026-12-24
- iPhone - Choose the model, reasoning, speed, access and project environment when starting a thread. Add photos from the system picker when starting a thread or replying.
- Factory - Configure models for Factory work and send grouped change proposals from chat for operator approval.
- Federation - Preserve the first streamed text of remote turns and improve remote thread lists and route changes. Activity counts now include native PWF3 traffic.
- Thread Search - Show when message search skipped threads or older history, and when a paired computer needs an update to support remote search.
- Messaging - Deliver replies and steers to threads on paired computers, and unbind a conversation from a remote thread.
- Desktop - Refresh the sidebar with less work when threads or pins change. Load Cloudflare certificate tooling only when issuing or renewing a client certificate.

## v1.6.39 - 2026-12-24
- iPhone - Paste images into new threads and replies. Keep the selected thread steady as Connect updates the list.
- Federation - Route remote navigation through native PWF3 and choose whether native QUIC links prefer a VPN. Relayed terminals recover output when gateway routes return out of order.
- Factory and Setup - Dismiss settled setup proposals and delegations while retaining their history. Keep Factory rows steady while scope lists load.
- Pull Requests - Clear merge to-dos when a PR closes or merges, and stop showing stale branch drift once the PR’s changes have landed.
- Desktop Reliability - Resume queued checkouts automatically and surface unexpected main-process errors in a notification.

## v1.6.38 - 2026-12-24
- Federation - Move remote Desktop operations onto the native PWF3 protocol and show how each connected computer is reached.
- Factory Routing - Route approved Factory work by time and recent measured usage when choosing among eligible coding targets.
- Factory Pull Requests - Refresh work after a PR changes outside PwrAgent or is squash-merged, and retire approvals tied to an older revision.
- PwrAgent Connect - Refresh the saved Cloudflare gateway expiry when an account audit finds that the credential was renewed externally.
- Model Effort - Keep the previewed effort when you release the slider and cancel stale drags when the picker or thread changes.

## v1.6.37 - 2026-12-23
- Federation - Try direct connections between paired computers through Dormer and PwrDrvr Connect with the new Experimental setting.
- Running Servers - List servers associated with a thread on Windows. On iPhone, see a thread’s running servers and open its localhost links through Connect.
- Remote Terminals - Preserve terminal output when reattaching and deliver the last shell output before reporting that the shell exited.
- Codex Worktrees - Keep new worktrees under PwrAgent’s configured worktree folder and protect in-use worktrees in the older Codex location from automatic cleanup.
- Setup Agent - Recover the Setup Agent and its project plan after a restart, even if the agent has yet to run a turn.
- Claude and Outpost - End a Claude turn when its history can’t be saved. Make Outpost preflight results and cancellation during startup more reliable.

## v1.6.36 - 2026-12-23
- iPhone - Open and reply to threads across connected computers, start new threads and to-dos, and check PR status through your paired gateway. The thread list stays in place when one computer changes.
- Factory - Run one Factory project across several machines. See which hosts are available and how Factory selects where to run work.
- Remote Threads - Open localhost links from another computer’s thread through a port forward. Remote terminal sessions survive viewer route changes and preserve terminal resize order.
- Federation and Connect - Improve v3 connection recovery and add opt-in QUIC for idle sessions. Renew the gateway credential that keeps iPhones connected and warn before a computer’s Cloudflare token expires.
- Desktop - Show previews for remote transcript images, keep sub-threads nested in All Machines, and make Script workbench directories and newly created tokens easier to find.
- Setup - Ask for missing information before requesting approval, and let operators approve daily spending limits and decision calls during setup.

## v1.6.35 - 2026-12-22
- Desktop Startup - Fix a launch error in v1.6.34 caused by missing Cloudflare certificate dependencies in the packaged app.
- Artifact Review - Open Antigravity thread artifacts with `/artifact` and leave inline comments before approving.
- All Machines - Browse threads across connected computers in one window, search full thread content, and filter by directory or working tree.
- Agent Roles and Factory - Configure Agent roles in Automations, delegate through the Chief of Staff, and set up Factory from chat. PR publication and merges now check that required reviews, approvals, and verification are current.
- iPhone - Create threads, work with to-do cards, and read GitHub-flavored Markdown. Thread updates arrive live, and you can reply while the transcript catches up.
- Federation - Load remote navigation and queues in batches, reuse unchanged pages, and recover transcript reads after a reconnect.
- Providers and Diagnostics - Keep Claude turns running when optional MCP servers fail, update support for Opus 5.6 and Sonnet 5.6, and configure telemetry export from Settings.

## v1.6.34 - 2026-12-22
- Artifact Review - Open Antigravity thread artifacts with `/artifact`, review them in a dedicated view, and leave inline comments before approving.
- All Machines - Browse threads across connected computers in one window. Filter by directory or working tree, search across full thread content on the owning computer, and see which computer will receive your reply.
- Agent Roles and Factory - Configure Agent roles in Automations, delegate through the Chief of Staff, and set up Factory from chat. PR publication and merge decisions now check that required reviews, approvals, and verification are current.
- iPhone - Create threads, work with to-do cards, and read GitHub-flavored Markdown. Thread updates arrive live, and you can send a reply while the transcript catches up.
- Federation - Batch remote navigation and queue reads, reuse unchanged pages, and recover transcript reads when a connection restarts.
- Providers and Diagnostics - Keep Claude turns running when optional MCP servers fail, update support for Opus 5.6 and Sonnet 5.6, and configure telemetry export from Settings.

## v1.6.33 - 2026-12-20
- AI Providers - Register third-party models and share them with Outposts from the same settings editor. Recent model choices are dimmed when their provider is unavailable.
- PwrAgent Connect - Resume the trusted iPhone dashboard from the last applied update and refresh remote summaries without reloading unchanged pages. Read Markdown in transcripts and open verified review cards from thread links.
- Desktop - Keep the sidebar and main view on the same selected thread, preserve unread state through startup, and keep PR cards steady while merge checks load. Pasted MCP configurations keep their server names.
- Agent Tools - Read the exact text of long thread messages in pages or export complete messages to the caller’s workspace. Sidebar hover and other passive reads leave ACP sessions idle.
- Workflow Reviews - Verify deployment approval gates using the thread owner’s account and recheck the workflow attempt before sharing them.
- Diagnostics - Batch renderer telemetry and add a Grafana starter dashboard for renderer activity, SQLite operations, and process health.

## v1.6.32 - 2026-12-19
- Models - Search across providers in one panel. Recent models show the reasoning effort that applies to the current setting.
- PwrAgent Connect - Reach independently paired computers through one gateway on iPhone. Recover when a saved computer is unavailable at startup, and keep connections live when switching dashboard pages.
- Federation - Route more file, terminal, snapshot, and thread operations over PWF3. Compress compatible traffic and inspect live connection telemetry. OpenTelemetry export is opt-in.
- Desktop - Restore pinned projects in their saved order as soon as the sidebar loads. Improve Factory titlebar layout on narrow windows and keep Usage responsive during reads.
- Outpost - Allow more time for npm tags to become visible before reconciling `next`. When verification needs to check later, it records when to retry and frees the runner.

## v1.6.31 - 2026-12-19
- Factory - Investigate, review, repair, and verify changes before opening a pull request. Configure this workflow per project, and require a fresh review and verification when the base branch advances.
- Automations - Author scripts in the Scripts workbench and edit workflows with typed inputs. Preview prompts, model routing, and pinned script revisions before manual runs. Open the script, prompt, or turn directly from its step receipt.
- Workflow Recovery - Preserve step outcomes across restarts and reconcile an interrupted step before deciding whether to repeat it.
- Federation - Deliver files into the receiving computer’s Downloads folder with confirmation receipts. Route more desktop actions over the native connection and improve how remote views recover after reconnecting.
- PwrAgent Connect - Show the paired computer’s Federation display name on iPhone.

## v1.6.30 - 2026-12-18
- Federation - Route remote thread reads, turns, and attachments through the native connection. Follow turn receipts and recover interrupted turns after a restart. Improve how notifications, Factory activity, and checkout updates resume after reconnecting.
- PwrAgent Connect - Fix Cloudflare browser sign-in in packaged builds and take iPhone pairing repair directly to the QR code when the gateway is ready.
- PwrAgent Tools and MCP - Add a native IPC option in Settings and support relaying PwrAgent tools to Codex over private IPC.
- Threads - Keep the composer visible while Claude checks its session. Show when an attached pull request no longer matches the current branch.
- Outpost - Stable releases now bring npm `next` up to `latest` when it falls behind, while preserving a newer prerelease on `next`.

## v1.6.29 - 2026-12-18
- PwrAgent Connect - Pair computers using an address and one-time code. Guided Cloudflare authorization helps set up or repair iPhone pairing. The iPhone app now uses the native Federation connection for thread reads and replies.
- Forge Workflows - Configure workflows per project and recover interrupted tasks. Continue After can follow explicitly attached pull requests in linked GitHub repositories.
- Embeddings - Download and enable a local embedding model on Apple Silicon from the owner computer's settings.
- Threads - See live receipts and refused tool calls, keep the last ACP reply visible through trailing tool updates, and honor the starting computer's Daybreak selection from thread cards.
- Federation - Improve remote setup progress, retire stale connections after route changes, and accept each staged turn or messaging upload once.
- Outpost - Release verification now reports when the npm `next` channel trails `latest` by semantic version precedence.

## v1.6.28 - 2026-12-18

- Federation - Browse remote thread history, search connected computers from the composer, send thread attachments, and save remote Markdown previews locally. Improve reliability when connections drop during commands or searches.
- iPhone - See watched threads and attached reviews together across paired computers, and star threads to keep them in the Watched filter.
- Agent Workflows - Configure and inspect versioned workflows in Automations. Reuse Forge workflows to handle events such as merge conflicts, with configurable prompts and verification before pushing. Expose typed script tools to the Agents you authorize.
- Outpost - Review to-dos drafted by contained Outposts, then choose the destination computer, provider, and model before dispatching them.
- Models and Composer - See available model options when starting or handing off a thread. Queue guidance through compaction for Codex, Claude, and Antigravity, and recover pending messages after restart. Early compaction now requires opting in.
- Embeddings - Configure a text embedding provider on the owner so authorized Agents and scripts can use it through the owner's settings.
- MCP and Messaging - Improve connection status and reconnect feedback. Strengthen webhook checks for Feishu and Mattermost, and bound inbound attachment downloads.

## v1.6.27 - 2026-12-17

- Federation - Move existing Cloudflare Access, mutual TLS, and SSH connections to protocol v3. Browse remote collections, use terminals, forward TCP services, and transfer files through compatible gateways.
- iPhone Pairing - Pair the PwrAgent iPhone app with a verified Cloudflare Access gateway to read threads and send replies.
- Federation Reliability - Keep thread provider identities intact across peers, recover more reliably after Desktop restarts or system clock changes, and stop transfers promptly when cancelled. Long-lived connections can renew their encryption keys in place.
- Desktop - Show “Even with main” when a thread’s branch has no drift, and remove extra window chrome from the Settings sheet.

## v1.6.26 - 2026-12-16

- Plan Review - Approve proposed plans or reply with changes from a linked messaging conversation. Decisions also update the plan card in Desktop.
- Outpost - Opt in to OpenCode ACP on Outpost, with proxy settings managed on the host.
- Pull Requests - Publish stacked GitLab merge requests. Large PR investigations preserve capacity for other GitHub checks.
- Federation - Enable protocol v3 from Experimental settings. Migrated peers stay connected across restarts, and simultaneous requests are less likely to stall a connection.
- Models and Usage - Pick a model with Daybreak enabled by clicking its badge. Usage forecasts now stay on the active plan.
- Desktop - Suggest MCP server names before sign-in, restore Launchpad auto-pin on startup, and avoid false Git LFS warnings after relaunch.

## v1.6.25 - 2026-12-16

- Plan Review - Approve a proposed plan, request changes, copy it, or save it to the workspace directly from its transcript card.
- Pull Request Artifacts - See artifact links as inline chips and browse related artifacts from a preview shelf beneath completed replies.
- Providers - Configure gateway headers for Codex and OpenCode, and opt in to shared Codex history across authentication profiles. Improve OpenCode turn handling and local references, and settle Antigravity turns after Stop.
- Federation - Connect over PWF3 and migrate trusted peers from the previous protocol.
- Threads and Factory - Keep prompt recall in the current thread, recognize provider-prefixed thread IDs as clickable chips, and let Factory coordinators list and resolve to-dos in their local descendant threads.

## v1.6.24 - 2026-12-16

- Threads and Transcripts - Jump between turns using the transcript outline rail, find new replies at the unread marker, and fork a conversation from any earlier assistant reply. Quote selected answers into your draft and use number keys to select question options.
- Automations and Dreaming - Run bounded workflows with loops from agent tools. See automation savings and draft improvements based on repeated corrections.
- Factory and Pull Requests - Dispatch agents assigned to project roles, see task lineage in Pricing, resume a thread after review and Auto-fix, and find GitHub PR artifacts and reviews in the inspector.
- Providers and Skills - Configure environment overrides and custom model IDs for Claude and ACP agents. Choose which harnesses can use each provider, select Daybreak access per Codex thread, and use Token Miser with OpenCode. Bundled skills are available across harnesses.
- Projects and Worktrees - Move or relink projects across peers, jump to projects from the Project Index, and move a branch out of a shared worktree while choosing which changes to carry over.
- Settings and Connectivity - Settings reopens where you left it. Configure a global HTTP or SOCKS proxy and bypass it for selected hosts.
- Reliability - Keep the transcript anchored as it redraws, display relative Markdown images inline, and stop thread launches from getting stuck in Starting.

## v1.6.23 - 2026-12-14

- Prompts and Automations - Create reusable prompt templates with typed inputs, and run versioned scripts directly from automations.
- Agents - Use OpenCode as an ACP provider. Set routing rules for the model, reasoning effort, and named vault key a turn uses. Antigravity restores its guidance and file outline support after reconnecting.
- Transcripts - Reopen threads at the bottom with hover read-ahead, and keep your place while replies stream or events arrive for other threads. Thread search improves ranking and result ordering across peers, and pasting into the composer restores the original skill chips.
- Git and Factory - Automatically attach the primary PR when starting a watch, detect the PR head after a branch rename, and open Factory tracker items directly from their identifiers.
- Federation - Improve navigation through Dual gateways, keep connected peers visible, and clean up stale profiles and connection state.
- Providers and Settings - Custom Codex providers default to portable tool discovery. Remove the retired Sandboxer integration and keep long brand text from scrolling the Settings navigation.

## v1.6.22 - 2026-12-14

- Outposts - Diagnose model proxy setup from Settings with targeted fixes for version, provider, and token problems. Update compatible remote Outposts from the same screen.
- Federation and Continue After - Cut duplicate requests on slow links, combine dependency wakeups, and show why a Mark Done wait is held or which prerequisite needs operator action.
- Threads - Automatically archive orphaned Claude threads when their upstream session is deleted. Keep sub-agents out of child-thread folding controls and hide the Unpinned divider in projects without pins.
- Codex and Token Miser - Improve usage accounting across requests, compaction, and reviews. Detect repeated short waits, reduce oversized tool output, and compact before context tier thresholds or sleep.
- Git and MCP - Reduce redundant pull request refreshes and MCP mounts, and stop repeating launches that are blocked on authentication.

## v1.6.21 - 2026-12-13

- Threads - Filter by Held, Waiting, or Failed state or by directory. Settle and unsettle individual threads in sub-thread groups, and open the To-dos rail when revealing waits or empty stacks.
- Forge and Sidebar - Show dedicated chips for linked issues and stacks and stop polling them as pull requests. Refresh only the affected sidebar entries after a checkout's Git state changes.
- Composer and Turn Queue - Keep the composer height and scroll position steady while editing. Queued steers no longer get held when they race with turn completion or /compact.
- Resources - Keep CPU checkout requests in line when the initial wait ends without an explicit deadline. Show live usage on the chart's current bar.
- Settings - Open AI Providers on the provider list with Refresh and Set up an agent in reach. Show local owning-app icons for MCP servers when available, and clear old Antigravity billing attestations when saving without one.
- Linux - Keep Factory and Incident Explorer controls reachable and use frameless chrome for secondary windows.
- Factory and Continue After - Prevent repeated reviews after a repair and check the checkout's commit and dirty state together before continuing after a merge.

## v1.6.20 - 2026-12-12

- Federation and Outposts - Share Codex providers with authorized peers and configure federated Outposts from Settings. Federation resource checkouts are enabled by default for new configurations, and saved checkout definitions become available without a restart.
- Codex - Use Persistent mode with GPT-6.3 Astra when the model advertises it. The model picker groups superseded releases and sorts model families by version.
- Factory - Review decisions in narrower windows, navigate Factory tabs and Autopilot modes by keyboard, and preview which warm-pool checkouts will be deleted before confirming a purge. Fleet counts focus on actionable work, and spoken Factory reviews go to the thread that owns the work.
- Continue After - Resume when a turn finishes on a federated peer. Combine CI waits on busy parent threads and deliver results even after a worker is archived.
- Desktop - Open relative image links in the lightbox, keep Outpost proxy save results visible in Settings, and expire completed diagnostic captures after 24 hours. Gemini CLI and Kimi Code load PwrAgent tool schemas on demand.

## v1.6.19 - 2026-12-12

- Thread Terminal - Dock the terminal on the right and keep the transcript readable alongside it. Empty reasoning rows stay hidden, and live thinking appears in the pending bar.
- Factory - Get guided setup for your first Local work item and run Factory on a profile with Federation turned off.
- Continue After - Resolve waits when a prerequisite thread is archived or settled, notify threads that someone is waiting for them to mark work done, and identify PRs whose status cannot be read.
- Resources - See busy CPUs on the machine chart and how a CPU checkout ended. Let short jobs use spare capacity with a bounded delay for the next queued checkout.
- Reliability - Prevent scheduled reviews from blocking turn completion, report inline Antigravity API errors, and name affected peers when Archive Settled encounters offline trays.

## v1.6.18 - 2026-12-10

- Appearance and Shortcuts - Choose installed fonts and adjust text size by surface. Configure shortcuts for thread actions.
- Factory - Connect Atlassian Rovo MCP v2 for Jira tracking and Confluence PRDs. Respect manual Jira moves and show repository policy warnings in Autopilot.
- Linux - Keep the app responsive while updates wait for the package manager lock. Preserve Debian update authorization across restarts and report when a link or path fails to open.
- Threads and Dictation - Resume Continue After waits when several PRs pass their checks and explain delays after a wait is satisfied. Keep refused dictation text available to add or discard, and report bulk archive cleanup once.
- Outpost and Transcripts - Keep model proxies available for contained Outposts. Reduce transcript work while scrolling and better reconcile Antigravity commands after reopening a thread.

## v1.6.17 - 2026-12-09

- Threads - Keep Unpinned reachable after settling the last pinned thread, and let Codex follow-ups proceed when thread listings are stale.
- Factory and Forge - Preserve focus after purging a Factory item and keep generated branch names valid. Isolate merge preflight checks, report forge cooldowns, and reduce REST requests during watches.
- Federation and Linear - Avoid duplicate Federation launch notifications and keep simultaneous Linear paste sessions from revoking each other.
- Settings and Transcript - Keep Settings selects styled consistently, improve card spacing, and align transcript chip labels with surrounding text.

## v1.6.16 - 2026-12-09

- Factory - Adopt work managed outside Factory, scope intake to Linear projects, and search beyond the first 30 projects. Reuse build caches through a bounded worktree pool and support opening pull requests through local delivery.
- Federation and Outpost - Add projects on remote instances, configure Outpost host policy, and see file-pull permissions in peer settings.
- Threads - Manage messaging bindings in the sidebar thread card and clean up archived threads in the background. Claude Bash commands start in the thread directory.
- Settings - See MCP Gateway status at a glance and expand connections as needed. Keep switches aligned at the end of settings rows.

## v1.6.15 - 2026-12-08

- Factory Setup - Follow guided setup, review dry-run results, check fleet health, and recover stalled work. Go-live confirmation targets the selected project, and receipts link to the corresponding work.
- Factory Scheduling - Place work across eligible hosts within capacity limits. Use leases to coordinate ownership and cap work in progress by state.
- Navigation - Find Settings entries in the jump palette. Open the extra pull request list beside the sidebar, and keep a dismissed reference picker closed while continuing to type.
- Reliability - Improve review Auto-fix and thread dependency coordination, tighten transcript image handling, and keep overlays and notices usable in narrow windows.

## v1.6.14 - 2026-12-08

- Settings and MCP - Search for pages, cards, and individual settings. Add MCP servers from an inline card, connect multiple accounts to the same server URL, and use GitHub Enterprise hosts with GitHub MCP.
- Federation - Pair with short codes, QR codes, or deep links. Short-code pairing uses CPace v2, and setup can verify that the peer is reachable through the selected route, including Cloudflare Access.
- Factory - Work with remote-only projects, control Semi-auto on peers, and continue linked work after multiple PRs merge. Keep PR cards scoped to opted-in repositories and explicitly linked or imported work.
- Managed Reviews - Discover available review options and configure whether to approve automatically.
- Reliability - Preserve Windows tool images in live and reopened transcripts, keep Federation summaries consistent during refreshes, and require an existing Codex home when using saved sign-in.

## v1.6.13 - 2026-12-08

- Factory - Run pre-PR threads, managed reviews, and workflow steps across Federation peers. Improve the layout of Factory controls and keep project scope consistent when reading Factory data.
- Federation - Repair Tailscale CLI setup and make pairing easier to find. Keep remote viewer updates scoped to the correct window and handle Claude and ACP tool images consistently in live and restored transcripts.
- Turn Reliability - Make durable turn requests, runtime lease handoffs, and recovery more reliable when operations overlap.
- Thread Cards - See committed line counts for the branch directly on its thread card.

## v1.6.12 - 2026-12-08

- Turn Queue and Research - Keep queued turns moving as capacity is freed, and make Research stop and resume more reliable when workers or owners disconnect.
- Factory - Keep conditional merges responsive to changes in readiness and recheck current gates before merging.
- Federation and Transcripts - Handle images consistently across live and restored threads, including images returned by Codex tools. Keep the Federation toggle responsive when offline and keep transcript PR cards in place during merge confirmation.
- Accessibility - Align the accessible names of thread options and copy controls with their visible labels, and refine Settings navigation spacing.

## v1.6.11 - 2026-12-07

- Saved Prompts - Find recently used prompts, manage them in Settings, and use fields to customize a prompt before sending. Open the prompt picker with /p.
- Factory and Director Voice - Handle voice requests in private, temporary workers while keeping approvals accessible. Restore PR readiness when a PR leaves the merge queue, and keep linked threads and tool state in sync.
- Federation - Preserve live images and file previews across machines, keep launchpad preferences with the owning machine, and make Move Work easier to use with many machines or long names.
- Transcripts and Workspaces - Load ACP activity details on demand and fetch incremental transcript updates. Reduce Git checks during directory status refreshes, preserve the worktree selected on a to-do, and keep drafts in view when changing projects.
- File Access and Token Miser - Tighten transcript and preview file access, and scope Codex Token Miser hooks to the owning app.

## v1.6.10 - 2026-12-07

- Factory - Set up project workflows from agent threads and intake work from multiple trackers or local sources. Reset delivery-loop sources to repository defaults or change the Linear team without re-enrolling.
- Thread Handoffs - Continue work on another machine from any backend, move threads in bulk, and use Hold, Minimize, or Stop Now during handoff. Start a thread from the project index.
- Composer - Save prompts for reuse from the slash picker and attach audio to supported Codex turns. Repeated Agent change errors can reopen the composer notice.
- Codex - Open MCP apps and files returned by tools, see provider-reported usage in thread pricing, and preserve transcript items across live updates and reloads. Load command output on demand when opening single-turn history.
- Workspace Tools - Open checkout details from the transcript and opt in to experimental source-file outlines for coding agents.

## v1.6.9 - 2026-12-07

- Factory - Define repository policy in .pwragent/FACTORY.md and load optional workflow files from the default branch. Triage incoming work and record structured outcomes for finished runs. New briefs support screenshots, model selection, and workspace controls.
- MCP Servers - Configure headers and custom OAuth clients for remote servers, paste back sign-in responses, and import server configurations from Antigravity and Kiro.
- Claude and Codex - See files returned by Claude tools and preview selectable options. Preserve Claude history and task outcomes, and keep Codex tool groups together while output streams.
- Grok - Track background and scheduled prompts as turns, and keep operator messages queued until the current turn finishes.
- Projects and Navigation - Open the forge repository and upstream from a project card, see the thread and PR in merge notices, and automatically fold Settled sections left out of view.
- Performance - Reopen Factory using retained snapshots and avoid repeated Git checks for broken worktree links.

## v1.6.8 - 2026-12-06

- Factory - Work with local threads and policies, configure PR workflows, and compose with skills. Find projects more easily in the scope picker and track semi-automatic work on headless owners.
- Pull Requests - Merge eligible GitLab merge requests and show merge actions only when the connected forge account has write permission. Resolve base branches more reliably in repositories with multiple remotes.
- Token Miser - Use automatic Token Miser v2 with upstream Codex on supported POSIX setups. Improve Claude command-output handling and reduce noisy search output.
- Transcript - Keep your reading position when new output arrives and keep Jump to latest above pinned rows. Show message times in the conversation without separate role labels.
- Performance and Maintenance - Reduce repeated Git launches and sidebar CPU bursts. Handle locked worktrees from Archive Settled and avoid per-thread toasts during bulk maintenance.

## v1.6.7 - 2026-12-05

- Factory - Find stale to-dos, keep queue snoozes across sessions, and work through queued decisions by voice. Start a revert PR from Factory, and filter the project picker to find active projects faster.
- Auto-fix - Limit background reads for overlays and reduce repeated checks for missing checkouts.

## v1.6.6 - 2026-12-05

- Factory Decision Queue - Start the morning with a queue that shows which PRs are ready to land, which finished drafts are ready for review, and why other PRs are held. Queue, Kanban, and Timeline agree on what's ready.
- Factory Merging - Merge an eligible PR from its drawer or squash-merge ready PRs across repositories in one review sheet. Factory checks CI, review coverage, and mergeability for the current PR commit and shows when GitHub accepts a PR into its merge queue. Policy-held and hard-to-undo changes stay out of bulk merge.
- Factory Review and Backlog - See a change summary in the Proof Strip, refresh evidence from the drawer, and dispatch the selected Linear issue from Backlog.
- Desktop - Reduce usage writes during streaming reviews and task monitors. Keep inline code and image overlays below sticky table headers and pinned columns.

## v1.6.5 - 2026-12-05

- Claude Artifacts - See artifacts at the end of a turn and find them again in Details under Changes. Keep superseded reasoning out of paginated transcript history.
- Thread Maintenance - Follow each parallel maintenance item in its own row with its current activity and elapsed time. Archive settled threads older than 1, 3, 7, or 30 days, and process bulk hibernation and archive faster.
- Usage and Pricing - Load and render Usage Activity with less work, price new requests incrementally, and group Token Miser’s OpenAI Decisions usage under Token Miser capture.
- Remote Viewers - Keep local agent runtime update notices scoped to the local app. Stabilize the sidebar when host data changes and preserve the order of Codex status updates.

## v1.6.4 - 2026-12-04

- PDFs and Files - See covers for sent PDFs in transcripts across agent backends. Open sent PDFs in the Files window, including retained PDFs on Federation peers.
- Factory - See next steps based on the PR's current state and start managed reviews when the owning backend supports them. Record OpenAI Decisions usage keep walkthrough focus and commands consistent, and refresh the board when pending review coverage resolves.
- Attention and Star Map - Filter by emoji from the Attention hover card. Lens tabs have hover cards, with emoji on Updated, Created, and Drafts.
- Transcripts - Update Find matches during streaming and preserve the active highlight as its row comes into view. Keep footnote labels stable, render images where Markdown places them, make Jump to latest reliable during an earlier scroll, and float the table toolbar above the table.
- Threads and Providers - Release waits when settling a thread so its checkout can hibernate. Improve login-shell environment handling for ACP and runtimes, and select the default context window when choosing a paired Claude model.
- Sidebar and Usage - Keep sidebar changes from being undone by stale updates, and reduce disk writes from usage collection and streamed tool output.

## v1.6.3 - 2026-12-03

- Factory - Follow pull requests in a Timeline view, see active agents across hosts, and check how long work spends in each stage. The opt-in delivery loop can now run against connected Linear and GitHub accounts.
- Transcripts - Render only the rows needed for the current view and preload expandable details. Preserve reading position, edits, selections, and search results as rows move in and out of view.
- Composer and Dictation - Focus the composer after a Command-K jump and restore a draft with the caret at the end. Wait for Bluetooth audio to settle before playing the dictation ready tone.
- Navigation and Status - Keep thread selection responsive while environment action logs load. Show the local decision model as available only when its server responds, and skip redundant Auto-fix and archive checks.

## v1.6.2 - 2026-12-03

- Factory - Review pull requests in a reorganized Decision Drawer with incremental triage. Opt in to the Linear delivery loop with failure limits and safeguards for reviewer assignments.
- Threads and Launchpad - Keep new threads visible in expanded directories and preserve the chosen directory when submitting from the launchpad.
- Composer - Keep short dictation messages readable and dismiss the no-speech notice automatically. Close the environment menu and Agent picker by clicking outside them.
- Streaming - Batch small updates before sending them to the desktop UI and Federation peers to reduce message traffic.

## v1.6.1 - 2026-12-02

- Dictation - Use on-device Apple Speech for composer dictation on supported Macs.
- Factory - Use the Director Voice co-pilot and owner-backed Factory MCP tools. Pick pinned local projects, keep the selected card's column beside its detail drawer, and keep the board steady while evidence refreshes.
- Transcripts - Preserve history across compaction for every backend. Keep live steering messages and repeated commands in place when history refreshes, and keep Claude tools in order during a running turn.
- Composer and Sidebar - Run the highlighted slash command with Enter after typing a slash. Keep settled trays out of active lenses and selected remote mounts in their directory sections. Limit Git stack reads to what the current view needs.

## v1.6.0 - 2026-12-02

- Factory - Prepare your morning pull request queue across Federation, track work in Kanban or List view, and walk through queued PR decisions and project to-dos. Open repository policy changes as PRs from Factory. Autopilot defaults to Observe. Live actions follow repository policy and approval gates.
- Turn Recovery - Retry transient errors automatically, or opt in to resume turns after a provider rate limit clears. Set provider concurrency and automation limits, and review or cancel pending retries in the thread.
- Agent Setup and Models - Install or update Codex from Get Started or Settings, including the OpenAI build. Follow guided sign-in for supported ACP providers, discover available Claude gateway models, switch supported Claude models between 200k and 1M context, and use the official Grok Build ACP runtime.
- API Keys and MCP - Save named keys by provider and choose them in Decisions, Research, and other feature settings. Paste an MCP server configuration or import it from a supported agent CLI without changing its configuration. Complete OAuth sign-in during a turn and resume the waiting tool call.
- Terminals, Git, and Forge - Run commands in the integrated terminal and see ACP terminal output inline. Switch branches or commit and push from Folders & Git, including on Federation peers. Discover additional authenticated GitHub and GitLab hosts and keep rate limits separate by host.
- Threads and Reviews - Settle or snooze threads into folded sections, archive settled threads in bulk, and undo navigation actions. Resume a supervising parent when a child reports back or its PR reaches a final outcome. Recover valid findings from malformed reviews in Desktop and Outpost. Show managed reviews that could not run as incomplete.
- Composer and Transcript - Keep workspace and access controls separate, see setup steps as threads start, and choose whether numeric references prioritize threads or PRs. Read compact approval cards, streaming Markdown thoughts, clearer code and diffs, stable image layouts, and right-to-left prose. Copy tables as Markdown or styled HTML.
- Usage and Performance - Capture noisy command output with Token Miser while keeping the exit status and exact output retrievable. See provider-cap reporting, reduce redundant sidebar and workspace lookups, and cut unnecessary SQLite writes.
- macOS Downloads - Use separate native Intel and Apple Silicon builds. The updater selects the matching build. The legacy PwrAgent.dmg link serves Intel, and the Apple Silicon download keeps its existing link.

## v1.6.0-prerelease.6 - 2026-12-01

- Factory - Prepare the morning pull request queue, walk through project to-dos, and make decisions from one workflow.
- Turn Recovery - Retry transient turn errors automatically. Opt in to resume after provider rate limits clear, and see or cancel pending retries in the thread.
- API Keys - Save named keys by provider and select them in feature settings, including Decisions and Research.
- MCP Servers - Paste a server configuration or import one from a supported agent CLI without changing its configuration. Complete OAuth sign-in during a turn and resume the waiting tool call.
- GitHub and GitLab - Discover additional authenticated hosts, route requests to the matching host, and track rate limits per host.
- Supervised Threads and Reviews - Resume parent threads when children report back or their pull requests reach a final outcome. Recover valid findings from malformed review reports in Desktop and Outpost.
- Provider Models - Explain unavailable ACP models in Desktop and messaging. Refresh Antigravity model capabilities and retry queued work when its quota pool recovers. Suppress stale Grok update notices.
- Desktop - Keep busy threads from being archived and put Run menu commands closer to their trigger. Reduce sidebar and workspace lookup work, and cut unnecessary writes to the local database.
- Runtime - Fix managed Codex setup on Windows and update dependencies with security fixes.

## v1.6.0-prerelease.5 - 2026-12-01

- Provider Automation - Set per-provider limits on concurrent turns so queued and automated work waits for capacity. Supported Antigravity automation no longer requires a billing attestation. Explicit restrictions still apply, and agent dispatch preferences are available in global Settings.
- Claude Models - Choose between 200k and 1M context windows for supported Claude models directly in the model picker.
- Composer References - Choose whether numeric `#` searches show pull requests or threads first. Keep that preference across searches and improve ranking and selection in the composer and sidebar search.
- Threads and To-dos - Reveal new sub-threads by expanding their parent trays, collect thread actions in one Undo card, and keep to-do cards readable above locked threads. Refresh the messaging To-do Navigator as soon as a thread starts.
- Sidebar Responsiveness - Scope checkout and metadata refreshes to affected rows and cancel obsolete Git reads. Use consistent Scratch naming for workspaces without a directory.

## v1.6.0-prerelease.4 - 2026-12-01

- Claude Gateway - Discover runnable models reported by the gateway, group them in the picker, and preserve curated lineups. Avoid false Claude installation warnings at startup.
- Thread Startup - Show each setup step and its elapsed time. Keep workspace and access controls clear of each other, put Run in the composer menu, and pin new threads automatically when Unpinned is empty.
- Antigravity and Grok - Reuse Antigravity processes by workspace and retain replay-backed history. Update an operator-installed Grok CLI from its update notice.
- Git and macOS Release Checks - Reduce redundant checkout work during sidebar refreshes and parallelize worktree checkout with bundled Git. Fix the macOS shell capture and signing-toolchain checks.

## v1.6.0-prerelease.3 - 2026-11-30

- Setup and First Threads - Streamline the launchpad after onboarding and keep the bootstrap profile in the same app process. Preserve pending drafts on first send, bring Claude gateway sign-in into Setup, and show models offered by the gateway.
- Thread Navigation - Undo Settle, Snooze, and Archive. Keep the active Working-for group anchored to its turn and preserve queued sends when starting a turn directly.
- Antigravity and ACP - Add consumer-plan detection and attestation for Antigravity's automated invocation restrictions. Improve session reopening, environment cleanup, and quota handling. Questionnaire answers support screenshots and Enter to send when the provider accepts attachments.
- Transcript - Preserve each image's aspect ratio, keep completed Markdown blocks steady while new text streams, and improve link detection and sticky table headers.
- Worktree and Git Actions - Coordinate checkout reservations across moves, reviews, compaction, and worker starts.
- Release Packaging - Prepare unsigned packages alongside macOS validation and remove redundant files from the signing inputs. Signing still waits for validation and approval.

## v1.6.0-prerelease.2 - 2026-11-30

- macOS Downloads - Ship separate native builds for Intel and Apple Silicon. Prepare, sign, and notarize them in parallel, with a shared update feed that selects the matching download. The legacy `PwrAgent.dmg` link now serves Intel. The Apple Silicon download keeps its existing link.
- Folders & Git - Reserve the checkout while Git actions run so another thread using the same checkout observes the reservation.
- Markdown Tables - Move the toolbar above the table and copy Markdown and styled HTML in one click.
- Runtime - Update Electron and editor dependencies.

## v1.6.0-prerelease.1 - 2026-11-30

- Factory - Track work and PRs in a live Kanban or List view. Use semi-auto walkthroughs to step through queued decisions, or configure Autopilot for a repository. Autopilot defaults to Observe, which records proposed actions for review. Live actions follow repository policy and approval gates.
- Terminal and Git - Run a command in the integrated terminal and see ACP terminal output inline. The terminal adds improved navigation and Nerd Font glyphs. Switch branches or commit and push from Details → Folders & Git, including for threads owned by a Federation peer.
- Approvals and Transcript - Pending approval cards are more compact and show each command once. Code and diffs are easier to scan, images use stable layouts, and transcript prose supports right-to-left text. Claude Code reasoning and Codex compaction appear in the transcript when the provider reports them.
- Navigation - Settle or snooze threads into folded sections and archive settled threads in bulk. Attention can filter waiting and failed work when it is present. Sidebar thread cards let you stop a running turn or open a peer terminal.
- Composer and Details - Use a more compact composer with a shield access picker and Run menu. Details brings thread context together, and source-code links can open in the in-app reader. Messaging can show and run thread to-do cards from the pinned navigator.
- Agent Setup - Install or update Codex from Get Started or Settings, including the OpenAI build. Use the guided sign-in steps for supported ACP providers, discover Claude skills from the composer, and connect through the official Grok Build ACP runtime.
- Provider Automation - Restrict automated actions by provider. Eligible agent requests that hit a restriction become to-do cards for the operator to review and run.
- Token Miser and Usage - Capture noisy foreground command output while retaining the exit status, failure details, and a way to retrieve exact output. Token Miser v2 has its own settings, and usage accounting includes automatic captures and provider-cap reporting for Codex, Antigravity, and Claude.
- Research and Resources - Use built-in Decisions in native Research runs and discover resource checkouts on Federation owners.

## v1.5.2 - 2026-11-26

- Composer and Reactions - Autocomplete and expand emoji shortcodes in the composer, render them in Markdown, and search the emoji catalog when adding a reaction. Improve Markdown table wrapping, alignment, and copying, including tables pasted without a delimiter row.
- Research - View and manage a remote thread's Research runs from a Federation viewer. The thread's owner runs the work and uses its own MathOS settings. Improve recovery and cancel stale queued coordinator reviews.
- Reviews and CI - Prevent repeated review and Auto-fix cycles, recover findings from the candidate ledger when review output is unreadable, and fix merge-build watches and Federation wake settings.
- Tool Approvals and Messaging - Show the underlying tool on MCP approval cards. Scope conversation grants to the specific verified tool, and refresh messaging permission decisions when policy changes.
- Antigravity and ACP - Show five-hour limits and pending context usage, group completed edits and progress, and preserve attached images through session setup and reloads. Quota checks no longer open a sign-in browser for unauthenticated users.
- Desktop Responsiveness - Repair stale thread-search results and reduce repeated layout, navigation, and Git work. Keep the composer actions and popovers usable when content wraps.

## v1.5.1 - 2026-11-26

- Auto-compaction - Set context thresholds per provider and model in Settings. PwrAgent compacts eligible threads at the configured threshold. Claude Code and supported ACP backends also handle manual `/compact` through their own sessions.
- Pull Requests - Add opt-in Forge Automation rules that leave matching maintainer-owned PRs alone by repository and optional label. Projects with merge restrictions can allow specific target branches. Show GitHub-managed stacks and use GitHub's stack merge flow with operator consent.
- Reviews - Suppress duplicate review offers while a review is running and show when a review is queued. Keep review headers with the owning turn, and submit managed review findings as structured results.
- Antigravity and ACP - Discover skills in the composer’s skill picker, preserve images and message order in replay, and keep replacement turns active when the previous turn finishes late. Show clearer MCP tool labels and preserve the sent prompt when steering lands during its turn.
- Decisions - Read batch inputs from JSON or JSONL files and write results to a file. Choose whether results also appear inline.
- Desktop - Keep Windows profiles opening when another instance holds the shared profile registry. Restore rich-text mentions and pasted thread links, show typed messages during voice sessions, and keep the Star Map camera in place while hiding offline instances by default.
- Performance and Diagnostics - Reduce Git reads for navigation and PR stacks, and bound Token Miser startup and archive work. Surface CPU capture limits and make captures easier to rearm. Keep more main-process log history.

## v1.5.0 - 2026-11-25

- Stacked Pull Requests - See layer order, health, and blockers from the sidebar and PR views. Add, adopt, remove, and restack local layers, with optional worktrees. Repairs, CI waits, and merge offers advance from the bottom up. After a parent merges, PwrAgent updates the immediate child before advancing the rest of the stack.
- Review and CI - Open review cards on the PR they name, review changes before merging, merge from the sidebar, and watch the resulting build. Contribution forks can disable merge offers and show drift against upstream. Keep the sidebar’s Scheduled chip visible while Auto-fix is queued, and keep an open sidebar PR card steady while rows move. Configure which GitHub Enterprise hosts Continue After can watch, and confirm GitHub deployment approvals from CI cards. Limit repeated agent-requested reviews between operator turns.
- Antigravity and ACP - Set up Antigravity on Apple Silicon with managed installation, update checks, and Google sign-in. Steer active turns, run managed reviews, see grouped edits and patches, and track token usage and quota. One access picker includes explicit Full Access, which auto-approves tools Antigravity runs. Antigravity and Grok can ask structured questions in the questionnaire card. ACP transcripts preserve Markdown, command details, and file paths more reliably.
- Agent Setup and Composer - Start from recent projects, install managed Codex during onboarding, and reuse saved Agent instructions and MCP selections. Named Codex skill profiles apply to new threads, and supported local Codex threads can set, pause, and resume goals from the composer. Use one picker for model, reasoning effort, and speed across the composer, to-do cards, Star Map, automations, task monitors, Forge rules, and Settings. Reuse recent model settings when starting a thread. Claude Code can sign in interactively through compatible LLM gateways.
- Usage Activity - Compare providers and models across connected desktops and Outposts, switch between tokens and API-equivalent cost, and see cache savings. View an account-wide daily OpenAI token trend and quota pace for Claude and Antigravity. View up to 90 days of usage with a preset or custom date range.
- Messaging - Run separately configured Telegram bots in one profile, each with its own pairing and routing. Pair by link or QR code, choose bots independently for automation triggers and destinations, and pace multipart replies around Telegram rate limits. Optional LINE rich menus and Agent update notifications are available in Settings. Authorized Slack and Telegram users can confirm install and restart on supported desktops when Access Control is enforced.
- Resources and Job Monitors - See current CPU reservations, queue position, and the last 30 minutes of demand. Smaller requests can use free capacity when they won't delay the first request in that resource's queue. Agent checkout tools remain opt-in under Experimental → Federation resources. Control new Job Monitor creation on supported threads and cancel running monitors from Waiting for.
- Decisions and Research - Set up decision providers from the Decisions tab, select a model, and inspect prompts, inputs, and answer probabilities. Configure Open Math Harness to browse and import swarms directly from the hosted MathOS Platform without waking a sleeping VM. Existing custom bridges remain available.
- Reliability and Responsiveness - Keep active threads visible through startup and navigation refreshes, preserve review findings and usage with their original turns, and handle Markdown pastes with nested code. Reduce Git and sidebar work across large sets of worktrees and stacks, recover interrupted stack provisioning, and bound Chromium trace export during CPU captures.

## v1.5.0-prerelease.5 - 2026-11-24

- Resources - Show the last 30 minutes of held and waiting units against capacity, with thread links for identified holders. Keep the chart moving and show accurate sample ages when viewing a peer's resource. Smaller requests can use free capacity when they won't delay the first request in that resource's queue. A thread must release its existing reservation before waiting for more of the same resource. Agent checkout tools are opt-in under Settings → Experimental → Federation resources.
- Antigravity and ACP - Use one access-mode picker in desktop and messaging. Carry Antigravity sessions to the destination worktree, restore selected MCP tools, and handle larger tool requests. Show readable shell command titles while preserving full invocations and line breaks in the details. Check for updates to the managed Antigravity CLI in Settings.
- Codex Setup and Models - Install PwrAgent's managed Codex build from Get Started when Codex is missing, too old, or cannot start. Group unavailable model providers in an **Other** submenu.
- Reviews and Pull Requests - Open a review card on the PR it names, including agent-raised cards. Run managed Antigravity reviews in native Auto mode. Keep stack attachments across checkout path aliases, keep sub-thread trays in thread order, and choose one eligible watcher for the post-merge build. Close the review setup cleanly after sending.
- Composer - Preserve nested inline code when pasting Markdown and accept code fences with three or more delimiters.
- Responsiveness - Reuse stack details across hovers, reduce Git discovery for stack navigation, avoid unnecessary Project Index layout work, and bound transcript refresh and usage reads. Keep Chromium trace redaction separate from main-process CPU profiling.

## v1.5.0-prerelease.4 - 2026-11-24

- Claude Code - Sign in interactively through a compatible LLM gateway from Settings → AI Providers → Claude. PwrAgent opens the gateway's device sign-in page and surfaces Claude Code's trust and account confirmations. Settings identifies gateway sessions and shows that usage is billed by the gateway.

## v1.5.0-prerelease.3 - 2026-11-24

- Antigravity - Steer active turns, see weekly quota and priced token usage, and review grouped file edits with patches. Full Access is an explicit choice that auto-approves tools Antigravity runs. Native modes are preserved across session reloads when supported, and PwrAgent records Default Access when a start falls back. PwrAgent-managed MCP and forge calls use their existing approval rules without a duplicate Antigravity prompt.
- Thread Starts - Show and choose the access mode on to-do cards. Apply the same model, effort, and ACP mode rules across the composer, to-do cards, queues, and messaging. Resolve federated worktree projects on the owning machine.
- Reviews - Keep findings and token usage with the turn that produced them. Group Codex auto-review decisions into one transcript row and clear the Thinking indicator when inline review ends. Limit agent-requested reviews between operator turns and refuse repeat reviews of the same captured diff.
- Research - Connect Open Math Harness directly to the hosted MathOS Platform from Settings → Experimental, choose a team, and browse swarms for import. Existing custom bridge configurations stay available. The hosted connection reads records and does not wake a sleeping VM.
- Telegram Automations - Choose a Telegram bot independently for the trigger and destination. Each picker shows the selected bot's own paired conversations, and edits retain its routing identity.
- Stacked Pull Requests and Resources - Show stack positions on PR chips, identify the PR blocking a held layer, and retry stack publishing when a parent's head changes. Resource waits link to Resources and explain what is ahead in the queue.
- Responsiveness and Storage - Reuse navigation and Git metadata across refreshes, cut sidebar layout and tooltip work, and retry SQLite schema repair when another process writes during startup.

## v1.5.0-prerelease.2 - 2026-11-23

- Stacked Pull Requests - Advance one layer at a time from the bottom of a stack. Repair, Auto-fix, CI waits, and review and merge offers show which lower layer is blocking progress. After a parent merges, update the immediate child before advancing farther up the stack.
- Antigravity - Enable managed reviews from the composer and to-do cards. Show MCP permission requests as tool approvals with the reported tool name.
- GitHub CI - Manage the opt-in GitHub Enterprise hosts for Continue After in Settings → Git, with optional account selection per host. Recover automatic merge build watches that were stuck after the PR merged.
- Telegram - Pace multipart replies across text and attachments. Respect Telegram's retry delay and retry a rate-limited request without replaying chunks already accepted.
- Desktop and Outpost - Keep live threads visible during startup discovery and reduce work during sidebar refreshes, PR discovery, and docked-thread scrolling. Bound Chromium trace export when a hot CPU rule triggers so the CPU profile can continue recording.

## v1.5.0-prerelease.1 - 2026-11-23

- Stacked Pull Requests - See stack order, health, and merge prerequisites in thread and PR views. Add, adopt, remove, and restack local layers, with optional separate worktrees for new layers. Layer merges wait for lower layers to merge and for the PR to target trunk.
- Reviews and CI - Review changes before merging, merge from the sidebar PR card, and watch the build for the resulting merge commit. Review GitHub deployment gates from approval cards using an explicit confirmation.
- Agent Setup and Presets - Get started from a recent project or one discovered from Claude Code. Use guided Settings flows for agent, profile, and messaging setup. Save Agent instructions and MCP selections as reusable presets, with an explicit option to offer a preset in messaging.
- Antigravity and Codex - Add Antigravity as a provider with managed Apple Silicon setup and Google sign-in. Save named Codex skill profiles for future threads and use `/goal` on supported local Codex threads to set, pause, or resume a goal from the composer.
- Messaging - Run separately configured Telegram bots for different audiences on one profile, each with its own pairing grants and routing. Pair in Telegram with an app link or QR code, and optionally install a LINE rich menu. Enable **Notify Agents** to send update notices to selected Agents' messaging bindings. Eligible Slack and Telegram accounts can confirm an install and restart on macOS and Windows when Access Control is enforced.
- To-dos and Job Monitors - Start a new thread from a message to-do and see pending launches in the sidebar. Control new monitor creation on supported threads, cancel running monitors from **Waiting for**, and see shorter monitor card titles.
- Decisions and Resources - Set up decision providers from the Decisions tab, pick a model from a list, and inspect batch prompts, item inputs, and answer probabilities. Open Resources in its own window to see CPU reservations and queue requests for a specific number of slots.
- Responsiveness - Reduce Git subprocesses for PR discovery and avoid redundant sidebar reads. Recover interrupted stack worktree setup and handle Windows path casing more consistently when grouping projects and threads.

## v1.4.16 - 2026-11-21

- Boat Sandboxes - Manage a thread's sandboxes from its MCP access panel. See cost, auto-stop time, and open port forwards, and close a forward, stop a sandbox, or confirm deletion. Settings and the thread tile show why another sandbox cannot start, including account limits and billing.
- Boat Workspace Tools - Save named snapshots with approval and start new sandboxes from them. Approve one-off requests above configured size or auto-stop limits. Forward sandbox ports to localhost, push tracked and non-ignored workspace files while excluding `.env` files, and pull changes back with a patch check that protects against overwriting conflicting local edits.
- Worktrees and To-dos - Create new worktrees directly in the chosen worktree folder, with opt-in Codex worktrees under its `codex` subfolder. Existing checkouts stay in place. Choose whether a same-project to-do starts a sub-thread or a top-level thread. In Worktree Settings, **Sweep now** and **Thread Maintenance…** have distinct labels, and active hibernation shows progress.
- Claude Code Reviews - Bare `/code-review` opens the review panel on supported Claude threads in desktop and starts a review of current changes from messaging. The messaging `/review` picker also offers Claude Code review on those threads.
- Composer and Transcript - Restore drafts containing empty code blocks, open the image selected in the transcript, and keep the selected thread's top controls above sticky headers. Retire experimental diff condensation, live transcript filtering, and the Tool calls tab. Tool Output Incidents are available from Thread info even when Pricing is off.
- Responsiveness and Troubleshooting - Refresh only sidebar pages affected by a Git status change and reduce repeated reads for pricing, automation, reviews, and startup repair. Add an opt-in Chromium trace alongside renderer CPU profiles to help diagnose layout and paint spikes.
- Messaging and Navigation - Shorten instance labels in resume pickers and render the messaging `/resume` picker once per action. Clarify context-rail icons and tooltips, show one plain tooltip at a time, and focus the Research activity list when the final page opens.

## v1.4.15 - 2026-11-21

- Boat Sandboxes - Add Boat as a built-in compute connection alongside Sandboxer, with a Launchpad tile and Settings > Plugins setup using an API key or the Boat CLI's browser sign-in. Keep the key in PwrAgent's encrypted secret store and apply normal MCP selection and approval checks. Scope sandbox tools to the calling thread's sandboxes, request private hosted ports and credential-free environments by default, and refuse requests above configured size or auto-stop limits.
- Composer Dictation - Let Enter stop dictation and insert its transcript before a subsequent Enter sends; Escape cancels dictation without sending. Send on a normal draft waits for an active transcript to be inserted, and a failed, empty, or cancelled dictation does not release that waiting send. Add an input-level meter and a short tone only once audio is flowing. Enable dictation on remote threads using the viewer's microphone and OpenAI API key, with the transcript staying in the local draft; API transcription is billed separately from Codex subscription access.
- Worktree Storage Guards - Enforce Share storage eligibility in the main process, refusing archived-thread mutations and sharing while any local thread has a turn, reserved start, or review in the same checkout. Keep estimates available, avoid unrelated PR lookups during path authorization, and detect selected-Git capabilities through another linked repository when the first worktree is missing or hibernated.
- Saved Secrets - Show Not set, Not saved yet, Saved in keychain, and environment-provided or overridden states directly below secret inputs. Make unsaved values and Save more visible, offer Replace and Remove for saved values, and stop making an empty secret look like an already stored one.
- Navigation Responsiveness - Avoid per-checkout PR Git probes during directory indexing and group planning, validate requested rows before returning attachment details, and share matching archived-provider reads between consumers. Preserve complete attachment validation in polling and Auto-fix, while reducing duplicate provider walks and removing inactive scroll-restoration code.

## v1.4.14 - 2026-11-20

- Worktree Storage Sharing - Add Share storage under Linked Projects for local worktrees when the selected Git supports its optional reflink command. Show an estimate before sharing, and offer Verify filtered files as a separate, unticked option when supported. Refuse stale requests after switching Git and disable sharing while the thread's turn is running. Actual savings depend on the filesystem and available source files; this action is not offered for remote worktrees or Git versions without the command.
- Worktree Handoffs - Preserve checkouts still used by other active threads, including their branches and staged, unstaged, and untracked edits. Recheck ownership before removal and refuse unsafe transfers from a shared checkout rather than stranding its changes. Detach secondary worktrees by checkout identity.
- Hibernation Recovery - Restore the saved HEAD when recreating a worktree after its branch was deleted, instead of checking out its parent and turning committed changes into unstaged edits. Preserve clean commits and replay actual dirty snapshots, including recovery from older records or a surviving snapshot ref.
- Locked Worktree Cleanup - Ask before unlocking and removing a worktree locked by someone else. Bind confirmation to the archived thread, checkout, and observed lock reason; keep the checkout if ownership changed. Batch cleanup by owning instance, support eligible remote owners, and show kept locks and removal progress instead of offering stranded checkouts for removal.
- Outpost To-dos and Approvals - Start operator-request and To-do services in the shared owner so connected Outposts can serve their panels and approval updates without Electron window setup. Fix Operator request service is not ready and To-dos are not available yet errors.
- Proxy-only Outposts - Add the opt-in PWRAGENT_OUTPOST_OPENAI_PROVIDER=off setting to hide built-in OpenAI models and refuse their launches and turns before provider work starts. Keep configured Codex providers available and existing OpenAI threads readable. This setting disables OpenAI-backed helpers; it does not itself create network isolation.
- Selected Thread Navigation - Keep a compact card for the open thread at the top or bottom of the sidebar when its row scrolls away; click it to reveal the thread again. Keep Directory threads dividers below their project headers and clear stale thread-link highlights.
- Search - Run full thread-content search directly from the jump palette with its typed query, including when quick search has no matches. Full search remains explicit rather than running on every keystroke. Show last activity time on search results.
- Transcript and Composer - Pin open transcript headers, fit command cards to the available pane, and keep tooltip descriptions outside editable command text. Avoid resetting composer editor options while typing, and drain in-flight terminal events before shutdown.
- Claude and Telegram Recovery - Retire Claude turns whose initialization fails and retry Claude sidecar replacement on Windows. Retry transient Telegram startup failures, cancel pending requests when startup is stopped, and redact bot tokens from transport errors; authentication failures still surface immediately.
- Responsiveness and Runtime - Bound pull-request discovery Git subprocess bursts and Project Index scroll measurements, skip unchanged tooltip work, update bundled Git to 2.56.1-dev-pwrgit.2, and use the correct manifest schema for managed Git updates.
- Minor - Reduce redundant archive-test Git setup and parallelize bytecode-budget compilation. Add planned-test selection for PR CI, tighten lifecycle test readiness, and clarify shared-profile version and Outpost storage guidance.

## v1.4.13 - 2026-11-20

- Agent Memory - Give designated Agent threads durable, owner-local memory with an editable index and notes under Thread info > Agent > Memory. Deliver the latest index to Codex, Claude, and ACP on subsequent prompts. Memory survives restarts, archiving, and workspace moves; forks and handoffs to a new thread start with empty memory. Remote access remains subject to the owning instance's grants.
- Composer Dictation - Dictate live audio with the composer's microphone, watch the transcript arrive, and append finalized text to the draft when dictation stops. Sending remains explicit. Configure an OpenAI Platform project key under Settings > AI Providers > Audio transcription; transcription uses separately billed API access, not a Codex subscription allowance.
- Research Runs (Experimental) - Open Research to Claude and ACP threads, give every run its own window, and add an optional Harness adapter and panel. Choose worker concurrency and an optional overall deadline, per-worker time limit, and total worker-time limit; change bounds while a run is active. Runs survive app restarts and offer explicit recovery for cut-off workers. Time limits are not token or spending caps, and a restart does not automatically send new model work.
- Pull Request Reviews - Filter attached PRs by state and review several separately or together, with stacked PRs ordered bottom-first and findings attributed to the affected PRs. Combined reviews use the PwrAgent Sub Agent and leave Auto-fix off. Claude threads can invoke Claude Code's /code-review from the same panel, and messaging /review supports combined targets. Remote owners need the new review capabilities.
- Worktree Folders - Choose a worktree parent folder in Settings > Worktrees, including an external drive, with an optional Use for Codex threads too switch. Existing worktrees stay where they are. Refuse creation on an unavailable drive and protect cross-volume worktrees from Git pruning while the drive is disconnected. Codex Desktop does not list worktrees outside its own worktree root.
- Project Checkouts - Group a project's checkouts and choose its default launch destination. Refresh removal state after overlapping archives, scope hibernation restores to the current workspace, show archived cleanup threads, and preserve residual folders that still need attention. Archived threads show a restore card instead of an active composer.
- Automation Controls - Add optional run timeouts and a rolling 24-hour run limit. Reaching the daily limit pauses the automation until the operator resumes it; timed-out runs are interrupted and reported. Recover work that had not started before a restart without replaying uncertain started work, and coordinate scheduling and lock-held actions across instances sharing a profile.
- Decisions - Add a Decisions tab to the thread context rail, put decision batches in their own progress strip, and list profile decisions in Settings. Enable or disable individual decision providers without removing their configuration.
- Codex and Provider Recovery - Roll the Codex App Server to a new generation after an upgrade, preserve reasoning choices during model switches, and show safety holds, reroutes, and verification requests without replacing unrelated MCP or warning rows. Resend ACP Agent instructions after compaction, recover expired Claude sign-ins, and preserve Claude context and corrected usage readings across Federation.
- Messaging Delivery - Deliver each final reply once or flag uncertain delivery rather than silently replaying it. Show confirmed queued-message steering status, preserve repeated send order until provider echo, and post concise notices for failed or interrupted automation runs.
- Navigation and Previews - Show every attached PR in the sidebar, bound sub-agent previews to the selected thread, and persist failed dismissals on the owner. Rank directory mentions before pagination, preserve monitor stops and suspended follow-ups, explain disabled scripts in HTML previews, and copy file-chip paths.
- Release Reliability - Separate accepted npm submission from delayed, resumable verification. Wait at least 30 minutes before the first post-submission registry read, respect retained cache deadlines, and keep stale visibility pending without republishing. Allow a first submission on a workflow rerun only when prior job history proves it was skipped. Reduce repeated native relay dependency inspections while preserving source and dependency identity checks.
- Minor - Add Daybreak Blue Latest usage pricing, list AI provider types consistently in Settings, reduce redundant test and startup work, and tighten local watcher, MCP call, and messaging lifecycle ownership.

## v1.4.12 - 2026-11-18

- Claude Usage - Let a precise usage probe correct stale weekly and model-specific readings even while active Claude threads stream coarse usage updates. Fix limits remaining stuck at 100% after reset credits without letting an older window overwrite a newer one.
- Shared Checkout Cleanup - Remove stale deferred cleanup requests when their archived owner is deleted, and let a surviving archived owner take over a scheduled retry. Keep fresh ownership checks and recovery snapshots so an abandoned request no longer prevents reclaiming the shared checkout.
- Scheduled Action Recovery - Re-admit actions held by a thread lock after their holding process has died, so unlocking or Send Now works after restart. Leave live owners' holds alone, and report uncertain work that may already have started as failed rather than replaying it.
- Grok Sign-in - Show Sign in required when capability discovery rejects authentication, with a copyable login command for the selected executable and a Check sign-in action. Keep recovery guidance visible until discovery succeeds.
- Deleted Worktrees - Resolve start-thread cards against their linked main checkout when the saved worktree no longer exists, restoring environment choices and rerunning setup for the fallback checkout. Existing worktrees and explicitly selected projects remain authoritative.
- macOS Dock - Restore the previously frontmost window when returning to PwrAgent through the Dock, preserve shown modal focus, and stop treating window occlusion as an intentional hide.
- Maintenance Efficiency - Batch adjacent Git layout observations into one command instead of repeatedly launching Git for the same inspection. Keep later ownership, snapshot, and removal checks fresh.
- Minor - Internal messaging workflow extractions and tighter cleanup of timed-out tests and checkout fixtures.

## v1.4.11 - 2026-11-18

- GPT-6.2 and GPT-6.1 Terra Pricing - Add API cost and Codex purchased-credit estimates for GPT-6.2 Astra, GPT-6.2 Sol, and GPT-6.1 Terra, including Standard and Fast rates. Account for cached input, cache writes, and request-scoped API long-context bands without applying the API surcharge to Codex purchased-credit estimates. Group GPT-6.2 models with their siblings in model pickers.
- Ultrafast and Historical Costs - Price supported GPT-6-family Ultrafast tiers with date-aware promotional rates and use the recorded usage timestamp for historical activity. Unsupported model/tier combinations remain unpriced, including Terra Ultrafast. Purchased-credit estimates use the paid rate card, not included subscription-allowance multipliers; displayed costs remain estimates rather than provider invoices.
- Agent Follow-ups - Let an agent schedule, list, and cancel bounded one-shot follow-ups for its own thread. Show them in Waiting For with operator cancellation and loop protection, respect lock/pause/archive gates, and preserve the originating messaging permissions. Ambiguous follow-ups interrupted under a dead owner are not automatically replayed.
- Agent Instructions - Deliver saved Agent instructions to Codex and ACP as well as Claude, including the supported resume and edit paths, without writing instruction files into the Agent's repository.
- Codex Model Providers - Isolate model, reasoning, and access defaults for OpenAI and each configured endpoint so changing one provider does not overwrite another's choices. Refresh discovery on every explicit provider-list save, even when its text is unchanged, and reject stale discovery results after a save or outage.
- Markdown Rendering - Move incremental Markdown and math rendering into General settings, with incremental rendering now enabled by default. Preserve existing choices and wait for preferences before loading optional renderers.
- Combined Deliveries - Let waiting agent, monitor, and PwrAgent messages share one compatible delivery instead of starting separate model wakeups. Preserve each message's cancellation and replacement identity, keep different approval/settings batches separate, and use canonical queue admission for messaging turns.
- Recovery and Diagnostics - Stop transcript retry loops after Codex logout, defer login-shell probes until a provider needs them, and own in-flight probes through shutdown. Capture navigation-burst diagnostics only during CPU monitoring, and clarify missing versus orphaned checkout cleanup results.
- Usage and Interface - Correct Claude usage after resets, add Copy agent command to the Actions rail, keep remote thread pages within their viewer budget, preserve Research Map filtering against visible branch content, and align workspace recovery cards with the composer.
- Packaging and Security - Reuse and parallelize Outpost native preparation, use native ESM entries while deferring messaging workflows, update Hono for security advisories, and update the terminal runtime. Includes IPC readiness and lifecycle/test-cleanup fixes.

## v1.4.10 - 2026-11-17

- Continue After CI - Resume a thread when a GitHub Actions run or GitLab pipeline reaches an approval gate, fails a job, or finishes, without using a model-powered polling monitor. Support GitHub Enterprise hosts explicitly allowed in configuration. Show waiting CI runs and their gates in Waiting For; PwrAgent never approves deployments automatically.
- Decision Batches - Show batch progress, stop a batch independently of its thread, and run long batches in the background with a completion turn. Retain completed results by batch ID for paged retrieval after a cancelled call or app restart, and return compact answers by default instead of flooding the thread with full provider responses.
- MCP Plugin Store - Browse built-in PwrSnap, PwrGit, GitHub, and Sandboxer connections alongside a Custom server option. Separate installed connections from setup suggestions, jump to the connection just added, and support multiple GitHub connections with clearer account identity.
- Merge Queues - Add pull requests to GitHub merge queues and GitLab merge trains instead of treating them as direct merges. Show queue state and position, distinguish queued from actually merged results, and adapt merge To-do and approval cards to the queue-controlled workflow without changing repository protections.
- Research (Experimental) - Rework the opt-in, default-off panel around time remaining, worker capacity, candidates awaiting review, and direct item access. Open findings and assignments from the map, review each candidate with its own reason, and withdraw pending requests. Page activity and findings and sync changed items instead of repeatedly loading the whole run.
- Group Archiving - Confirm the complete set of threads and owning machines, then archive exactly those identities even if parent relationships change. Keep newly arrived children outside the confirmed set, restore failed rows, and remove viewer pins only after the owner accepts the archive.
- Automation Recovery - Report runs interrupted by a restart or crash on their Agent thread instead of silently labelling them cancelled. Leave another live owner's runs alone; interrupted work is not automatically resumed.
- Messaging Reliability - Keep approval callbacks valid when timestamps tie, wait for scheduled queued-turn delivery to settle, and prevent a late status update from restoring a detached or rebound messaging connection.
- Navigation and Context - Preserve child lists through selection refreshes, reuse sidebar and navigation projections, and keep remote pages within their response budget. Make the context-window moon fill as usage grows rather than showing the opposite progression.
- Reviews and Approvals - Distinguish stopped Codex reviews from clean results, and show commit SHAs on tool approval cards so the exact revision is visible before approval.
- Codex GPT-6.2 Sol - Accept additional advertised input modalities without rejecting the entire model catalog, and skip individually malformed model entries while retaining valid models. Fix desktop and Outpost discovery when Sol advertises audio; this does not add audio input support.
- Outpost and Compatibility - Preserve lazy provider, SDK, PDF, and image features in portable Outpost packages, and tolerate unavailable system uptime during startup. Handle concurrent Electron install-lock removal on Windows.
- Release Reliability - Increase the publication job budget to 45 minutes, download independent platform artifacts in parallel, and upload retention copies without recompressing them. Give optional retention its own five-minute limit so it cannot exhaust the publication deadline; required asset publication and verification remain mandatory.
- Minor - Bound gateway search notices within the result budget, reduce renderer and main-process function size, and improve lifecycle ownership and test cleanup.

## v1.4.9 - 2026-11-16

- Agent Upgrades - Complete the authorized chat upgrade flow with exact-version download/retry, progress, cancellation, quiet installation/restart, and version verification after relaunch. Authorized chat upgrades no longer wait for a desktop quit-confirmation dialog. Access requires a designated PwrAgent Agent, a verified messaging actor, and privileged instance-management and lifecycle permissions; ordinary coding threads cannot restart the app. Native installer authorization remains required where applicable.
- Mark Read - Add Mark Read to Attention's multi-selection menu and enable single-thread menu and shortcut actions for connected remote owners that grant thread-navigation access. Route each read watermark to its owning instance; failed remote actions leave the thread unread.
- Remote Messaging Attachments - Let remote execution owners list and export original received files instead of only their previews. Authenticate the requesting peer and retained human request, verify transferred bytes, and preserve ordinary filesystem approval rules for the final save. Both peers must support the new attachment-transfer contract.
- Transcript Timestamps - Preserve message timestamps across replay and live events, including mid-turn steers, review results, and image-only replies. Stop duplicate live echoes from moving the displayed time forward, and leave unsupported historical times absent instead of inventing them.
- Remote Retry Notices - Clear hidden-worker retry notices as soon as message, reasoning, or plan progress resumes, even when a remote viewer subscribes only to the visible parent thread. Keep separate workers and turns from clearing each other's notices.
- Navigation Performance - Reuse unchanged thread-link and navigation projections across page requests, and coalesce Remove from My List refreshes so one removal does not trigger redundant broad reloads.
- Minor - Internal messaging routing cleanup and more reliable, lower-overhead test fixtures.

## v1.4.8 - 2026-11-16

- Research Runs (Experimental) - Coordinate distinct approaches across managed workers, collect shared findings, request revisions, and review candidates through an assignment graph, searchable items, evidence board, and activity history. Available for local Codex threads only; opt in under Settings > Experimental > Research runs with Codex Tool Discovery enabled.
- Research Controls - Assign a focused finding to a child without loading the whole board. Enforce the selected 1-8 concurrent workers and 1-120 minute deadline, with workers inheriting the coordinator's model and access. These are not token or dollar caps, and accepting a candidate is not formal verification. Disabling the experiment stops owned active runs while preserving their records.
- Formula Export - Copy inline and display equations as transparent PNG, exact LaTeX, or formatted HTML. Choose Dark, Light, or App theme text and 1x, 2x, or 4x PNG scale; remember those choices across threads and restarts.
- Portable Tool Discovery - Configure and verify Portable discovery for a model provider in Settings, then use it through the normal model picker. Require a successful discovery-and-invocation check instead of falling back to the full tool catalog. Start a new thread after changing discovery modes; connection checks may incur model charges.
- Provider Context Budgets - Apply discovered serving limits to provider execution, with an optional context cap and independent budgets for each provider. Local providers default to a 65,536-token context with earlier compaction, without changing the primary Codex runtime's budget.
- Messaging Attachments - Retain received originals alongside previews so agents can list and export the original PDF or document rather than only its rendered pages. Keep originals in a bounded local cache and export verified copies under existing filesystem permissions.
- File Previews and Links - Keep an open remote preview, scroll position, and selection through federation disconnects and reconnects. Open transcript media and file links in the system default application instead of forcing an editor.
- Navigation and Projects - Append a new destination to the newest end of navigation history, preserve viewer pins across sidebar pages, and open project hover cards beside their own lanes. List automation Agents independently of the currently loaded sidebar pages.
- Composer - Add Paste Without Formatting and start the next paragraph or list item without inherited bold, italic, strike, or inline-code formatting when using Shift+Enter.
- Quiet Restarts - Make agent-requested restarts quiet by default, flush the tool acknowledgement before shutdown, and serialize competing restart, quit, and update operations. Preserve explicit Quit Now overrides and reject late work after the shutdown checkpoint.
- Runtime Reliability - Preserve JSON string contents in tool transport frames and parent authentication for Computer Use. Link monitor retry and recovery notices to the visible parent transcript instead of an inaccessible worker ID.
- Performance and Minor - Reuse unchanged sidebar chips, remote identity indexes, and federation subscriptions; bound Token Miser accounting persistence work. Includes dependency updates and internal lifecycle cleanup.

## v1.4.7 - 2026-11-15

- Continue After Recovery - Recover ready continuations after the owner confirms a previously busy thread is idle, including when an idle notification was missed. Replace obsolete rolling waits with newer pinned turns instead of letting both fire.
- Delivery Review - Group uncertain continuation deliveries by their error and review or dismiss them together. Dismiss only the deliveries shown at confirmation, never new arrivals. Uncertain delivery is not automatically replayed, and dismissing it neither cancels a turn nor sends another continuation.
- Compaction Recovery - Add explicitly authorized Codex compaction recovery subscriptions that can steer the same active turn with recovery instructions. Keep stopped or replaced work untouched, with bounded attempts and operator review when delivery is uncertain.
- Codex Provider Setup - Publish saved providers to the picker, retry unavailable endpoints before Codex discovery, and configure provider-specific execution metadata such as context size, image input, and verified search-tool support. Keep provider catalogs isolated from the default provider.
- Cross-provider To-dos - Propose a different coding provider, model, and effort on a start-thread To-do card. Show the proposal to the operator and revalidate it against the destination catalog before launch.
- Projects and Remote Threads - Add project hover cards with the path, Show in Finder, and new-thread actions. Remove selected remote threads from My List without archiving or changing threads on their owning instances.
- Math Rendering - Render single-dollar inline math and bound malformed multi-dollar parsing so incomplete expressions cannot monopolize rendering work.
- Archive Reliability - Keep automatic archiving intact through background dependency reads and content searches, and open thread links from archived cleanup results.
- Quit and File Actions - Make Quiet the default quit choice when that action applies, and report failed Show in Finder or log-file Reveal actions instead of silently doing nothing.
- Rendering and Diagnostics - Split oversized composer and window render functions to preserve engine optimization headroom. Add Bonsai request-size diagnostics without recording request content.

## v1.4.6 - 2026-11-15

- New-thread Models - Honor profile defaults and remembered model and reasoning-effort choices when switching providers. Update the built-in Codex model defaults without letting a configured third-party provider override the OpenAI default.
- Settings Editors - Open Codex provider and messaging-route editors directly beneath the row being edited instead of above the list, keeping the form beside its context.
- Bonsai and Pricing - Recognize the Bonsai model alias and shorten local model paths in pricing displays while preserving the full model identity for requests and accounting.

## v1.4.5 - 2026-11-14

- Reusable Decisions - Let agents register, list, invoke, update, and delete reusable predicate, choice, and score decisions through OpenAI Decisions, TypeSafe Jev, or a configured local decision model. Validate inputs against a JSON Schema, retain versioned definitions, and invoke decisions individually, in batches, or without registration.
- Managed GitHub MCP - Add GitHub's MCP server from Settings using the GitHub CLI account or a stored token. Choose GitHub-hosted or an independently installed local server, select toolsets, enable read-only mode and server skills, and inspect account and connection readiness. Pull-request and Actions toolsets start off to avoid duplicating PwrAgent's built-in forge tools.
- Provider Models and Effort - Show discovered provider models in Settings with catalog refresh and supported input capabilities. Offer the reasoning-effort levels and defaults that each provider reports, and pass the selected effort through to that provider.
- Provider Response Blocks - Show content-filter blocks explicitly in thread transcripts and messaging instead of leaving an unexplained empty response.
- Usage Pricing - Preserve known costs when some usage has no available rate, and label assumed OpenRouter reference prices separately from actual provider charges.
- Worktree Cleanup - Stop replaying completed or permanently skipped cleanup outcomes at every startup, while preserving unfinished work whose metadata could not be read.
- Thread Headers - Keep short project names whole instead of truncating them prematurely.

Decision invocations use the configured provider's account and billing; OpenAI Decisions API usage is separate from the Codex subscription. Reference-price estimates are not a statement of what another provider charged.

## v1.4.4 - 2026-11-14

- Codex Model Providers - Show configured providers by name in provider pickers and discover their model catalogs across desktop, messaging, connected instances, and agent tools. Keep manually listed models available when discovery fails, show catalog status, and test endpoint compatibility from Settings.
- MCP Server Skills - Relay workflow skills published by connected MCP servers to thread agents, including skill files and directory reads. Name matching skills in gateway search results so agents can find the server's guidance even when no tool name matches. Existing tool-access and approval rules still apply.
- Sidebar Responsiveness - Limit refreshes to affected collections and rows. Draft edits, PR chip freshness, and unchanged session indicators no longer cause unrelated sidebar rows to update.
- Remote Thread Identity - Keep pinned threads and observed names tied to their owning instance, avoiding collisions between identically named thread IDs on different machines.
- Archive Discovery - Share concurrent candidate scans and pace provider and database work instead of repeating large discovery passes. Keep progress and cancellation scoped to each reader without cancelling another reader's scan.

Provider connection checks send a short model request and may be billed by the provider. A passing check does not verify a complete PwrAgent turn.

## v1.4.3 - 2026-11-14

- Thread Search - Stop pruning cached search documents when a provider returns a partial or unavailable thread list. Preserve the index for later searches, reduce database work, and yield during indexing so cancellation remains responsive.
- Navigation Responsiveness - Refresh only the directory, selection, thread summary, and PR-child queries affected by a change, instead of repeatedly refreshing unrelated views and connected-machine summaries.
- Full Access Requests - Let Voice and Star Map managers propose a higher-access thread through a To-do card for the operator to start, rather than escalating directly. Full Access cards pass through the risk confirmation, and starting a card is refused if its access changed after the operator saw it.
- Queued Message Safety - Keep messages with different execution settings or operator approval status in separate queued batches, and recheck access when replacing a message. One message cannot inherit another's higher access or approval, and replacements cannot change their approval status.
- Pull Request Links - Resolve bare PR numbers against the correct repository and owning instance in transcripts and To-do cards. Avoid linking the same number to an unrelated repository, stale project attachment, or another machine's thread.
- Claude Sub-agent Transcripts - Recognize valid Claude backend addresses when opening sub-agent transcript windows instead of rejecting them as unsupported.
- Local Thread Targets - Treat a target that explicitly names this machine as local, so thread inspection and message delivery do not require a federation route back to the same instance.
- Usage Updates - Keep live Token Miser publications ordered by the thread's usage ledger.

## v1.4.2 - 2026-11-13

- Outpost Federation - Let trusted Outposts participate as full federation members, with the same owner-side agent tools and cross-instance operations as desktop instances. Outposts remain contained by default; full membership is an explicit operator choice, separate from Full Access execution mode.
- Outpost Approvals - Review and answer Outpost approval requests from an authorized desktop viewer. Approvals now default to ask; choose never for unattended operation, where commands needing approval fail instead of waiting. Contained Auto turns require human review rather than letting their own model approve escalations.
- Federation Containment - Set "Contain this instance" and manage peer roles in Settings. Gateways can assign containment that survives reconnects and restarts, and agents refresh their available tool catalogs when containment changes. A contained member cannot lift the role its peer assigned it.
- Contained Research Outposts - Run the Outpost, model-key proxy, and restricted egress relay as one Docker Compose stack, with automatic restart after a crash or reboot. Keep real model credentials outside the research container and move repositories and dependencies in through the supplied operator scripts.
- Agent Edit Diffs - Show Grok edits and Gemini/Qwen whole-file edits as readable file diffs, with workspace-relative paths. Name Grok commands, file reads, and directory listings by the work they perform instead of generic tool labels.
- Remote Threads and Search - Open remote search results in the current window and mount newly started or handed-off threads in the viewer that requested them, rather than an unrelated window.
- To-do Projects - Use the committed workspace handoff to choose a To-do's project and working directory instead of stale provider metadata.
- Review Status - Keep completed review cards from reverting to running when stale status arrives.

Outpost upgrade: Set PWRAGENT_OUTPOST_APPROVALS=never if the Outpost must run without an operator answering approval requests. Full federation membership uses PWRAGENT_OUTPOST_FEDERATION_ROLE=full, but peers that already assigned contained must be changed by their own operator; older peers without role-declaration support retain their invite-time role. Full Access remains unsandboxed and exposes the container's files and keys. Do not grant full federation membership to an identity used by untrusted models; re-enroll it first.

## v1.4.1 - 2026-11-12

- Outpost Permissions - Let the operator enable Full Access and agent network access when starting an Outpost. Default remains read-only, Auto remains workspace-write, and network access stays off unless explicitly enabled. Agents cannot widen the owner's configured execution modes or sandbox policy.
- Outpost Containment - Protect the owner's profile, RPC credentials, and Codex credentials from sandboxed agent commands, keep the Codex home private and read-only, and reject tool-access escalation. Model-facing PwrAgent tools are now limited to discovery and retrieval of the calling thread's captured output; owner-side forge, messaging, MCP gateway, and cross-thread control tools are not available to Outpost models.
- Outpost Recovery and Remote Safety - Let a replacement container take over a dead owner, report provider refresh readiness during startup, and validate remote archive requests against the owning instance's thread membership.
- PwrSnap and PwrGit Connections - Share local relay sessions across threads instead of opening a separate session for every thread. Recover ended connections through operator reconnect, and show PwrSnap resource links in tool activity.
- Thread Maintenance - Stop finished helper threads from keeping worktrees alive. Offer explicit snapshot-all approval for checkouts whose changes exceed the usual snapshot limit, count only checkouts still on disk, and recognize archived Codex threads correctly.
- Transcript Continuity - Keep live tool rows visible until a newer history read includes them, preserve observed event order, and recover missing transcript tails. Reconcile sent messages with their owner copies by turn identity instead of matching text.
- Tool Activity and Thread Links - Keep grouped tool calls together and web searches recognizable after replay. Resolve links to this machine's threads from peer transcripts and other windows.
- Responsiveness - Load application icons and heavier SDK, image, and schema libraries only when needed instead of during startup and discovery.
- Messaging - Verify Feishu signatures on encrypted webhook callbacks and prevent failing asynchronous rejection listeners from disrupting other adapter listeners. Avoid duplicate onboarding-completed entries and repair existing duplicates.

Outpost security: Full Access is opt-in and runs without the Codex sandbox. The container becomes the only boundary, and the agent can read everything inside it, including the Outpost's own keys. Enable it only for models you trust. Node 24+ and enabled npm install scripts remain required.

## v1.4.0 - 2026-11-11

- Outpost Rebuilt - Run the desktop's owner services under plain Node without Electron or a display server. Outpost now shares the desktop registry, inbox, queue, federation handlers, and shutdown lifecycle. Run turns in separate threads concurrently and create new threads while other work is running.
- Outpost Queue Controls - Pause, reorder, edit, replace, cancel, and release queued input, and steer individual entries through the owning queue. Keep durable acceptance identities and independent holds intact through retries, handovers, and failed status publication instead of duplicating or losing accepted work.
- Outpost Startup and Containment - Detect unusable Codex sandboxes before startup, preserve profile observations and custom Codex-home mappings across owner restarts, and wait for PTY shutdown. Outpost remains Codex-only, with read-only Default mode and workspace-write Auto mode, no Full Access, and no outbound remote mutations or file transfers from contained peers.
- Faster Thread Maintenance - Process independent checkout work in parallel, avoid repeated directory reads and quadratic shared-checkout scans, and retain per-checkout progress while cleanup runs. Register existing linked worktrees for cleanup and identify the peer and thread behind cleanup notices. Measure Windows allocation natively.
- Worktree Disk Usage - Reuse verified Electron runtime data across development worktrees instead of keeping separate runtime copies for each checkout.
- Claude Sub-agent Transcripts - Name sub-agents by their task rather than repeating their agent type. Open their transcripts from sidebar rows or details, including on connected machines, and refresh running transcripts in place. Update the Claude Agent SDK to 0.3.322.
- PwrSnap and PwrGit Connections - Connect PwrSnap 1.3+ and PwrGit 0.56+ through their bundled local MCP relays instead of retired TCP/OAuth endpoints. Each application approves its own thread session, and connections recover after the application restarts without opening an OAuth browser.
- PwrSnap Images - Read transcript images through the MCP session that returned them and cache the bytes per thread so they remain visible after the session ends, including through federation. Legacy loopback media URLs are no longer fetched and may appear unavailable.
- Pull Request Controls - Add enterable sidebar PR cards, Copy URL and Detach actions, PR-list context menus, a Copy PR URL submenu, and a Mission Control overflow chip. Recover watches owned by exited runtimes and retire terminal watches before dispatch. Reset Auto-fix attempts only when Auto-fix is turned on.
- Thread Navigation - Fold and page nested sub-threads, preserve nesting indentation in Compact and Minimal layouts, resolve transcript thread links when encountered, and offer only connected machines in machine pickers.
- Messaging Reliability - Preserve rate-limit cool-offs and one provider connection across adapter restarts. Handle Mattermost and LINE HTTP 429 responses as rate limits rather than immediately repeating requests.
- Status and Responsiveness - Preserve provider transcript order through racing reads, prevent finished Codex turns from becoming active again, ignore obsolete usage-forecast deadlines, avoid unchanged metadata writes, and release unused MCP sockets during shutdown.

Outpost upgrade: Node 24+ is required, along with a C compiler, curl, tar, and enabled npm install scripts for target-native dependencies and the pinned Git runtime. Stop the old daemon before upgrading and restart it afterward. Legacy Outpost job files, command parameters, and output formats are retired; update CLI automation to the owner-based commands and queue-entry identities.

## v1.3.16 - 2026-11-08

- Thread Maintenance: Reclaim Disk Space - Find the checkouts actually used by this profile's threads, not just those in default worktree folders. See their disk usage, largest contents, owning threads, and exactly why a checkout is being kept, with links to the threads so you can resolve the blocker and scan again.
- Hibernation That Can Finish - Stop treating merely viewing a thread as checkout activity, and stop completed PR watches from holding idle checkouts indefinitely. Include eligible archived checkouts and remove the ignored-file blocker. Ignored files are not saved in recovery snapshots and are removed with a hibernated checkout.
- Build Output Cleanup - Review and remove verified Cargo build artifacts independently, even when the checkout itself must stay. Check native build locks and repository ownership before removal, preserving tracked files and unrelated user files.
- Maintenance You Can Follow - Show scan coverage, current work, elapsed time, kept reasons, and cleanup progress instead of leaving a long operation looking stuck. Minimize to a progress notice and reopen with your plan and selections intact. Disk allocation is shown separately from recovery-snapshot size and is not a promise of freed space.
- Continue After - Bring Wait Until Done into one dependency workflow. Wait for work on this machine, a connected machine, or outside PwrAgent to be explicitly marked done, optionally hold merging, and choose an agent continuation or an operator reminder with follow-up steps. Existing Wait Until Done registrations are not migrated; recreate them in Continue After.
- Merge Holds - Show holds belonging to other threads attached to the same PR, so a different thread cannot overlook work that still blocks the merge.
- Messaging - Unblock queued replies and preserve the owning thread's FIFO across messaging and desktop. Bind MCP approvals to the exact displayed proposal; stale buttons and a bare "yes" do not authorize another request.
- Projects and Navigation - Persist remote project pins on their owning machine, preserve navigation resume across metadata refreshes, retain child ordering when selected, reject deep sub-thread cycles, and show linked checkout paths.
- Archive Retention - Include PwrAgent's archived Claude threads in the configured retention policy and reduce background cleanup notifications.

## v1.3.15 - 2026-11-07

- Thread Maintenance - Keep the dialog's size steady through scans, review, and cleanup, with visible scan steps and progress. Make archiving an explicit opt-in step in Combined mode and allow a scan-specific hibernation idle-day threshold without changing Settings or the automatic sweep.
- Checkout Hibernation - Include eligible Codex-managed worktree checkouts as well as PwrAgent checkouts, while preserving externally owned checkouts. Restore hibernated checkouts at their original paths and distinguish not-yet-idle, kept, and already-hibernated results.
- Claude Tool Calls - Keep long-running PwrAgent tool calls open with streamed responses and progress notifications instead of hitting Claude's response-header timeout. Maintenance scans can report that they are still running and be read again by scan ID without starting duplicate scans.
- Plan Mode Safety - Block GitHub and GitLab writes during Codex and Claude plan turns. Keep Claude's managed MCP calls read-only in Plan mode while honoring connection policies and explicit approval rules.
- PwrSnap Connections - Repair OAuth import and authorization-rejection handling for the PwrSnap MCP connection.
- Projects and Archiving - Include descendant threads in directory counts and check sub-threads on connected machines before archiving a parent. Resolve a thread's primary PR repository from its current checkout after remote changes or workspace moves.
- Minor - Isolate ACP, scheduled-action, search, Token Miser, To-do, review, and PR-status storage behind their owning services.

## v1.3.14 - 2026-11-06

- Checkout Hibernation - Reclaim disk space from eligible idle PwrAgent worktree checkouts while keeping their threads visible. Save uncommitted changes to recovery snapshots and restore the checkout on the next send. Hibernation defaults to on after seven idle days unless explicitly disabled; ignored, rebuildable output such as node_modules may be removed. Use Restore now or Keep Checkout Awake from the thread.
- Archiving and Maintenance - Stop automatically archiving threads: archiving now requires an explicit request. Thread maintenance can review idle checkouts for hibernation, include Claude threads, and list unreferenced PwrAgent checkouts without selecting them by default. Add Clean Up Project, protect sub-thread parents, and show bounded cleanup progress and Open thread links.
- Review Auto-fix - Let a finished review queue the thread's agent to fix, defer, or decline its findings. Configure the default in Settings or change it for an individual review, including from messaging. Show whether Auto-fix is armed or running, and clear stale failures when someone takes over.
- Claude Session Recovery - Continue a thread in a new Claude session after Claude Code has deleted the old session. Seed the new session with PwrAgent's retained user and assistant conversation, not tool output, and explain the rewind boundary. Offer recovery in desktop and messaging, and support rewind with a custom CLAUDE_CONFIG_DIR.
- Project MCP Approvals - Give each project its own tool-approval policy for an MCP connection. Allow a connection's tools for the current project from an approval card or manage project rules in Settings.
- Merge Approvals - Show the proposed merge method and let the operator choose another method when approving an agent's merge request, with a project-specific remembered choice.
- Claude Commands - Display slash commands as composer chips with argument hints.
- Reviews and Pull Requests - Show reviews on mounted remote threads, keep already-viewed open reviews from becoming unread again after retention cleanup, order PR rollups newest first, keep rollups open during transcript updates, and allow detaching PRs from Minimal's PR chip and list.
- Navigation and Workspaces - Fold Recents beneath Pinned, preserve directory pins during pending writes, and keep cross-project sub-threads in their own directories.
- Message Safety - Reject sends to archived threads, queue steering messages during native Codex reviews, and prevent submitted content from returning as a startup draft.
- Minor - Improve shutdown discovery ownership, profile-scoped settings, and internal state-service boundaries.

## v1.3.13 - 2026-11-05

- Wait Until Done - Hold a thread's merge while replies, rebases, and CI repairs continue. Record prerequisite work and follow-up steps, including work on another machine, then receive a reminder when it is marked done without automatically starting a new turn.
- Thread Maintenance - Review idle threads and archived checkouts together, choose what to archive or keep, and save changes before removing checkouts. Continue archive sweeps past individual failures rather than stopping the whole sweep.
- Handoff Progress - See the steps, transferred bytes, rate, and time remaining when sending a thread to another machine. Minimize the dialog to a progress toast, or cancel before the receiver starts creating the thread.
- Remote Transfers - Transfer files and images using resumable binary transport, preserving progress across connection drops and keeping cancellation scoped to the intended transfer.
- Claude Sub-agents - Show Claude's sub-agents in the Sub-agents panel and beneath their parent in the thread list, with their current activity and status.
- Local MCP Connections - Connect to HTTP MCP servers over Unix sockets on macOS/Linux and local named pipes on Windows. Verify the connected OS user before sending requests, with support for server-issued session bearer tokens.
- Archive Performance - Reduce repeated Git checks during bulk archive and cleanup, and keep navigation refreshes scoped to affected resources and directory membership.
- Settings - Preserve full custom Codex home paths instead of displaying a misleading abbreviation, and prevent automation action menus from being clipped.
- Git Updates - Download and verify newer PwrDrvr Git runtimes from Settings, then explicitly choose which version to use or roll back to the previous selection. Show download and verification progress, with cancellation. The bundled macOS and Linux runtime is updated to 2.56.0-dev-pwrgit.4.

## v1.3.12 - 2026-11-04

- Quiet Restart - Add "Quiet & Continue After Restart" when quitting with running threads. Stop their turns and continue them a few at a time after the next launch, holding other queued messages and automatic work until those continuations start. A restart notice shows progress and offers "Start everything now."
- To-do Destinations - Search for an existing destination thread with the jump palette's search engine, including keyboard navigation and clearer thread details.
- Model Pickers - Apply consistent model ordering across desktop and messaging, grouping superseded models under Other. Save launchpad choices under the correct provider and keep remote choices from changing local defaults.
- Remote Threads - Keep a new thread in the project selected on its owning machine, without jumping to another project when startup finishes or referenced directories are attached. Show remote running turns in grey in the project index.
- Pull Request Watches - Keep watches waiting until real CI checks run instead of treating missing checks as success.
- Archive Recovery - Preserve ACP archive metadata when loading replay history, and limit single-thread cleanup's Git discovery to the relevant worktrees.
- Navigation and Previews - Show progress badges in the jump palette, keep hover cards clear of their source chip, and shorten text without splitting Unicode characters.
- Messaging - Request the first typing indicator before backend startup so incoming requests receive earlier feedback.
- Bundled Git - Ship a pinned PwrDrvr Git runtime on macOS and Linux, with verified runtime inventories and a bundled Linux CA certificate store. Windows continues using bundled Dugite Git.

## v1.3.11 - 2026-11-04

- Thread Locks and Queues - Hold Claude's own follow-ups and wake-ups while a thread is locked. Release lock-held entries in arrival order, preserve each reason when work is held more than once, and keep the lock card visible above To-dos.
- Scheduled Actions - Stop failed actions from automatically rerunning or returning to the composer. Hold later queued work behind a failed scheduled action until it is resolved.
- Waiting For - List live Claude /loop wake-ups and session cron jobs alongside other pending work. Route prerequisite PR waits through Continue After and bound the panel's reads and refreshes.
- Archive Cleanup - Show worktree cleanup progress, protected checkouts, and failures in Settings, with an explicit retry action. Fence cleanup ownership and reclaim worktrees only after their final reference is released.
- Worktrees and Handoffs - Preserve handoff ancestry, fork handed-off threads without depending on the old source checkout, and avoid carrying Git LFS hooks into imported worktrees. Refuse peer To-do worktrees that would reuse the main checkout.
- To-do Delivery - Find the owning machine for an existing-thread destination and show its thread information card. Start peer To-do worktrees from the repository's default branch.
- Reviews and Models - Scope review PR choices and base branches to the selected project. Reject incompatible provider, model, effort, and speed settings instead of silently dropping them.
- Monitor and MCP Tools - Give job monitors read-only forge tools for CI, PR, log, and artifact checks. Make MCP resource routes discoverable through tool search.
- Navigation and Rewind - Preserve Back and Forward navigation during thread startup, keep loaded pinned threads after reopening a project, and clear stale rewind overlays and composer prompts.
- Resource Management - Close idle ACP sessions and their MCP servers, keep Codex alive during foreground reads, and finish shared command discovery before quitting.
- Responsiveness - Reduce Git and SSH launches for PR metadata and shorten transcript and turn-preparation waits. Keep Outpost navigation and Attention ordering aligned with desktop behavior.

## v1.3.10 - 2026-11-03

- Calm Motion - Add an appearance option that lets spinners, thinking indicators, and status pulses animate briefly, then hold still. The system's Reduce Motion setting still stops them entirely.
- Waiting For - See the monitors, PR watches, scheduled actions, background tasks, and dependencies that can wake a thread in one panel. See what a thread lock or paused project is holding, with controls to stop or release supported work.
- Project Ordering - Drag projects to pin, unpin, or reorder them directly in the project index. Back and Forward navigation skips archived threads.
- Managed MCP Connections - Forward tool progress and cancellation, support browser-link requests with explicit consent, and provide thread directory roots to local-command servers. Codex MCP calls can report progress too.
- Codex Resource Management - Unload unused threads and stop their MCP servers instead of leaving idle processes behind. Recycle long-lived app servers only while idle, with active work and outstanding requests protected.
- Plan Limits - Keep quota readings in one forward-only store across providers so stale updates do not roll usage backward.
- Usage and Cost - Price Haiku usage and retain task-monitor cost estimates instead of losing them during refreshes.
- Claude Session Recovery - Explain when Claude Code has deleted a conversation needed for resume, fork, or rewind. Preserve the PwrAgent transcript and distinguish this from other session errors.
- Worktree Recovery - Snapshot and restore archived Claude and ACP worktrees, and retire completed review threads before cleaning up their worktrees.
- To-do Routing - Queue requests sent to the current thread, match remote-only projects by repository rather than name, and start peer To-do worktrees from the default branch.
- Forge Automation - Release a locked thread's Auto-fix ownership, honor configured Claude forge-tool approvals without duplicate prompts, and show Forge Automation on peer-only project rows.
- Thread Navigation - Keep starting-thread titles and pins stable, clear scheduled badges after startup, and allow marking a directory read while its threads are active.
- CI Downloads - Store downloaded CI artifacts with their owning thread and replace repeat downloads safely. Older unowned CI downloads are cleared and can be downloaded again.
- Outpost Versions and Sync - Show CLI and running-daemon versions, identify when an update requires a daemon restart, and align remote titles, read marks, and refreshes with desktop behavior.
- Shutdown and Startup - Wait for Settings and Claude command discovery to finish before quitting, and retain terminal events that arrive while a turn is starting.
- UI and Messaging - Keep image previews visible when work is collapsed, make busy indicators consistently respect reduced motion, avoid unnecessary messaging-settings refreshes, and order current and superseded models consistently.
- Windows Packaging - Match the updated bundled Git layout so Git LFS verification no longer blocks Windows installer creation.
- Minor - Security and dependency updates, more reliable automation status transitions, and test-infrastructure improvements.

## v1.3.9 - 2026-11-02

- Forge Tool Rules - Set project-specific permissions for each agent or model, covering PRs, comments, issues, CI reruns, and merges. Claude Auto and Full Access turns honor the configured policies.
- Forge Automation - Pause a project's PR activity or independently disable automatic conflict repairs, CI repairs, and PR-watch wake-ups. Review held wake-ups when resuming; held work survives restarts. Manage these controls from a connected project's window too.
- Claude Artifacts - Enable Claude Code's artifact tools in Claude threads, including design and slide workflows. Show named activity rows and links to published pages without automatically opening a browser.
- MCP Forms and Approvals - Route supported forms from managed MCP servers to the requesting thread, preserve discovery through reconnects, and avoid duplicate Claude gateway approvals while honoring connection consent.
- Claude Usage and History - Report usage during running turns, prevent stale readings from moving plan limits backward, and show each provider's own allowance in the Pricing rail. Page long Claude transcripts and load history when opening a thread mid-turn.
- Task Monitors - Let Claude monitors wait through watchers, preserve their brief and last observed state during recovery, and prevent unrelated turns from entering monitor recovery.
- Pull Requests and Auto-fix - Find and attach PRs after GitHub or GitLab repository renames, including from checkouts with old remote names or moved workspaces. Restore CI watches after reruns and give new Auto-fix problems their own repair attempts.
- Remote Thread Families - Reorder and nest peer-owned sub-threads in local trays, including moving grandchildren in one drop. Preserve live ordering and children when archiving across machines.
- Navigation and To-dos - Show recent activity in the thread jump palette, keep To-do group headers and lens controls visible, and offer new-thread actions on peer-only projects. Sidebar actions use the owning machine's providers and refreshed capabilities.
- Prompt Attribution - Clearly label monitor, To-do, and other PwrAgent-originated prompts. Preserve message origins through steering and recovery without attributing them to an operator's own prompt.
- Reviews and Messaging - Start and report agent-scheduled reviews on Claude threads, require a pushed head before offering PR creation, and expose Grok's Default and Full Access permissions in messaging.
- Transcript and Terminal Polish - Keep a stopped turn's last work expanded when no final reply follows. Initialize terminal renderers when first shown, reuse idle terminal snapshots on reattachment, and reduce tooltip observation overhead.

## v1.3.8 - 2026-11-01

- Scheduled Sends - Schedule a message for after the selected model's short-term rate limit resets, with a buffer before sending.
- To-do Delivery - Send a To-do request to an existing thread instead of starting a new one, including across connected machines. Review the destination before sending.
- Image Previews - Automatically display supported local images referenced in Codex and Claude replies, including Windows paths and images on connected machines.
- Remote Startup - Show submission time, owner-side startup progress, and elapsed time when starting a remote thread. Cancel startup while it is still cancellable, with clear status when the owner disconnects.
- Worktree Safety - Preserve attached worktrees during directory reconciliation and inherit repository trust for verified registered worktrees when moving threads.
- Thread Families - Preserve children on connected machines when archiving nested threads.
- Review Queue - Keep review requests queued while a new thread or Environment is starting, preserving the selected reviewer and scheduled send time.
- Diagnostics and UI - Keep rendering captures from taking over existing Chromium traces or debugger sessions. Share status-dot timing and stop usage-warning pulses after two cycles to reduce unnecessary animation work.
- Outpost Publishing - Separate accepted npm submissions from delayed, read-only registry verification so processing lag is not mistaken for a failed publish. Preserve receipts for recovery without republishing or rebuilding desktop assets.

## v1.3.7 - 2026-10-31

- Navigation - Add configurable shortcuts for sidebar lenses, including a quick Attention toggle. Restore the selected thread and expanded projects after restart, keep new threads at the top of project pins, and prevent long directory names from overlapping the new-thread button.
- To-do Plans - Give a thread started from a To-do card its own plan checklist, including on compatible connected machines. Fold long plans and collapse dispatch settings to keep cards compact.
- CI Tools - Let agents download GitHub Actions artifacts and request failed CI job reruns through PwrAgent's forge tools, with operator-controlled rerun permissions.
- Job Monitors - Give lightweight monitors read-only access to selected MCP connections for cloud status checks. Improve monitor handoff reminders and drain Claude monitor work during shutdown.
- Claude Feedback - Show recovery notices, output-limit stops, and refusals instead of leaving unexplained stalled turns.
- Claude Images - Store transcript images separately from conversation history to avoid repeatedly loading large inline payloads, with safer concurrent image writes on Windows.
- Thread Families - Preserve child groups and ordering when archiving a nested thread.
- Pull Requests and Remote Work - Track explicitly attached fork PRs and their CI, and retry failed Environment launches on the machine that owns the thread.
- Usage and Responsiveness - Bound Usage Activity history reads, reduce thinking-indicator redraws and Git branch-probe overhead, and merge duplicate Fable usage limits.
- Rendering Diagnostics - Capture rendering activity from Troubleshooting settings without enabling Developer Mode or restarting, and save a sanitized local summary.
- MCP Workflow Guides - Make built-in tool-selection and waiting-on-work guides discoverable to compatible MCP clients.

## v1.3.6 - 2026-10-30

- Thread Families - Drag an existing thread onto another sidebar thread to make it a sub-thread. Reorganize parent-child relationships locally and on connected machines, with protection against circular links.
- Claude Task Monitors - Hand CI and long-running job waits to lightweight PwrAgent monitors. Choose each provider's monitor model in Settings, or use the Codex helper model.
- Claude Tool Results - Display images returned by Claude tools and show MCP calls as clearly named transcript rows.
- Approval Details - Make long tool-approval values fully readable, including in messaging, so you can inspect the requested action before approving it.
- Merge To-dos - Show a live pull-request chip on merge cards, with status, a hover preview, and a direct link to the PR.

## v1.3.5 - 2026-10-29

- Offline HTML and File Previews - Open HTML files with local images and styles in an offline sandbox. Scripts are off by default; external links require confirmation. Add compact file-viewer headers and file chips in transcripts.
- Project Navigation - Add a project index beside the sidebar's thread list for quick project jumps. Move launchpad connection cards into an optional sidebar tab, show result ages in the jump palette, and improve keyboard navigation.
- Claude and Worktree Handoffs - Continue Claude conversations in another checkout and move existing worktree threads into a fresh worktree. Keep the original worktree tracked after a fresh-start handoff.
- Windows Updates - Install downloaded updates silently and automatically relaunch PwrAgent when installation finishes.
- Federation Labels - Use instance short names consistently in menus, remote windows, search, and usage displays so connected machines are easier to identify.
- Image Paste - Preserve image quality and animated GIF/WebP attachments while avoiding repeated resize and recompression passes. Show preparation progress before sending.
- Linear Paste - Attach images included in pasted Linear issues and display the issue's details as a compact transcript header.
- Approval Shortcuts - Answer approvals from a notice's Review menu without switching threads. Show correct thread titles outside the loaded sidebar page, with clearer delivery and retry status.
- Messaging and Final Answers - Preserve the originating Slack or Telegram destination through handoffs, completions, monitors, and continuations. Keep progress in Working Updates and use only the turn's last assistant message as final text across transcripts, automations, and messaging.
- Live To-dos - Stream card changes instead of repeatedly listing everything, including through compatible gateways. Keep cards visible while owners are busy. New To-do worktrees start from the repository's default branch rather than inheriting unrelated feature commits.
- To-do Dispatch - Choose the machine, model, speed, workspace mode, and environment before starting a handoff. Match projects across machines by repository, claim work handled in the current thread up front, and open cards directly from a thread's To-do count.
- Provider Reliability - Run supported Bonsai models in isolated Codex runtimes, preserve Codex availability after provider imports, and choose a provider the remote owner can actually run when starting drafts or sub-threads.
- MCP Visibility and Compatibility - Clearly separate PwrAgent-managed connections from Codex and Claude's own MCP servers. Fix Grok's rejection of Sandboxer MCP tools, and make the bundled Claude CLI available in integrated terminals when no existing installation is on PATH.
- Agent Controls and Attribution - Preserve delegation ancestry and show resolved worker model settings. Honor forge-tool Auto policies in Codex Auto turns, and report excessive approval-denial stops as failures rather than unexplained interruptions.
- Cross-Machine Usage - Include sub-threads on other machines in thread-family pricing totals, with visibility into unavailable remote usage.
- Pull Requests and Workspaces - Find PRs pushed under a different remote branch name and keep nested worktree changes out of the parent checkout's working-state reports.
- Transcript Performance - Read deferred tool details directly with bounded command-output reads. Keep transcript rows associated with their original turns during refreshes.
- Security Hardening - Deny renderer permissions by default, block permission access from embedded previews, and restrict application-window navigation to the intended renderer. HTML previews also block WebRTC when scripts are enabled. Voice retains explicit microphone and camera opt-in.
- Navigation Polish - Keep the sidebar steady when opening threads, preserve MCP counts during remote refreshes, prevent stale reads from undoing newer Attention state, and let the mark-read shortcut work from the composer.

## v1.3.4 - 2026-10-26

- Sandboxer Sign-In - Connect Sandboxer through browser OAuth without installing its CLI. Existing CLI configurations remain supported, with connection method, thread selections, and cleanup ownership preserved.
- GitHub and GitLab Tools - Give agents built-in tools for PRs, merge requests, issues, reviews, comments, and merges. Operator policies control reads and writes, with separate authorization for messaging-triggered changes.
- Claude Fork and Rewind - Fork Claude conversations into separate threads and workspaces. Rewind conversations with optional file restoration, see rewind markers, and undo an eligible Claude rewind before sending the next message.
- Codex Provider Import - Import compatible model-provider definitions from existing Codex configurations into Settings. Review the imported settings and supply credentials separately.
- To-do Dispatch - Choose the provider, model, and reasoning effort before starting a To-do thread. Reuse recent choices, browse remote projects, and copy or preview proposed prompts as formatted Markdown.
- Review Tracking - Clearly distinguish addressed, declined, and deferred findings, with deferred work linked to To-do cards. Claude review cards identify the PRs targeted by the review.
- MCP Controls - Reduce repeated Sandboxer approvals and allow conversation-scoped consent for an MCP connection's tools. Remote MCP selection and verification consistently use the owning machine.
- Sidebar and PR Visibility - Show branch drift in PR cards and name a lone open PR in the rollup chip. X-ray reveals one thread's details without shifting the list.
- Performance and Storage - Reduce redundant database writes and read only the sub-agent cards needed for pricing and display. Improve large-thread paging and preserve settled Markdown while the incremental renderer loads.
- Navigation and Terminals - Put the integrated-terminal toggle beside the composer's other tools, jump directly to pending questions, preserve restored scroll positions, and clear stale Codex quit blockers without hiding genuine background work.

Compatibility: Claude rewind requires eligible recorded prompts and file checkpoints. Selecting Sandboxer now allows its sandbox tools by default unless overridden; input forms and browser authorization still prompt.

## v1.3.3 - 2026-10-26

- Codex Model Providers - Run Codex threads against additional OpenAI Responses-compatible endpoints, including other API accounts, hosted models, and local servers. Configure providers, model lists, connection tests, and pricing in Settings.
- Claude Workspace Support - Add Plan mode and access to linked directories. Display file diffs, plan cards, targeted tool activity, and context-compaction events natively in the transcript.
- Thread Rewind - Rewind Codex and Grok conversations from a prompt, including on remote threads, and return that prompt to the composer.
- Environment Management - Edit project setup scripts, platform-specific commands, Run actions, and cleanup scripts in Settings. Agent handoffs can explicitly select an Environment.
- Local MCP Servers - Configure command-line MCP servers through the managed gateway, with connection testing, secret storage, and per-thread access controls.
- Cleaner Interface - Add Minimal information density, a combined PR-status chip, and X-ray mode to reveal hidden details. Settings sections are grouped by purpose.
- Sandboxer Lifecycle - Enable Sandboxer from the New thread launchpad and automatically release a thread's sandboxes once all its attached PRs merge or close. PR watches can now wake threads on merge or closure.
- Federation Performance - Improve forwarded-service throughput with windowed binary transfers, while retaining compatibility with older peers.
- Usage and Responsiveness - Show Claude and Grok account limits in Usage Activity and remote usage pace from the owner. Reduce long-thread pricing work, sub-agent storage overhead, and repeated database writes from running Environment actions.
- Approvals and To-dos - Surface pending approvals in persistent notice cards. Separate a handoff's prerequisites from the work its new thread will perform.
- Thread Recovery - Recover threads whose worktree folder is missing by recreating the worktree, continuing in the main checkout, or archiving. Improve visibility of background work and outstanding work when quitting.
- Messaging - Improve cross-thread delivery notices, expose binding controls consistently, and retrieve final-reply images without expensive transcript-page reads.

Compatibility: Custom Codex endpoints must support the Responses API; existing threads retain their provider. Rewind currently supports conversation history for Codex and Grok, not Claude or file restoration.

## v1.3.2 - 2026-10-24

- Claude Background Work - Background commands and sub-agents keep running after a response finishes, with visible task status and stop controls. New messages reuse the live session, steering no longer aborts responses, and failed turns show clear errors.
- Queue Controls - Pause individual queued messages without blocking later messages, then resume them when ready. Available in the composer and Star Map, with more reliable pause state, ordering, and held-message labels.
- Sandboxer Remote Compute - Add an optional built-in MCP connection for remote Linux builds, tests, file operations, and hosted ports. Requires an installed, authenticated Sandboxer CLI; disabled by default.
- Transcript Performance - Reduce repeated Markdown parsing during streaming and transcript refreshes. An optional Incremental Markdown Rendering experiment further reduces parsing work for long responses; off by default.
- Transcript Clarity - Keep messages, tool activity, final answers, and usage summaries in their proper turns. Collapse interim replies, continuation notices, and delivery details to make completed work easier to scan.
- Usage and Storage - Stop rewriting the usage ledger on every launch, reducing startup work and database writes while preserving recorded turn times. Show combined parent/sub-thread pricing for remote threads.
- Federation Workflows - Refresh remote questions, To-dos, and Git information more reliably. Find the correct machine's threads in `#` references, preserve cross-machine links, and retain project Environment selections across providers and remote starts.
- MCP Requests - Support MCP input and confirmation requests in Claude sessions, with clearer labels, form validation, and safer browser-link consent.
- To-dos - Copy complete cards, individual steps, unfinished steps, or multiple cards as Markdown. Keep long cards compact and include projects beyond the first navigation page.
- Grok Feedback - Show meaningful retry, sub-agent, compaction, and background-task updates instead of unknown ACP events.

Important: MCP browser-link requests must now be reviewed in the desktop app; they cannot be approved directly from messaging.

## v1.3.1 - 2026-10-23

- Federation Port Forwarding - Access development servers running beside remote threads through an explicit local forward. The Ports panel provides connection controls, browser links, forwarding status, and traffic counts. Supports HTTP, WebSockets, HTTPS pass-through, and TCP.
- Remote File Attachments - Drop, paste, or pick files in a remote thread's composer to transfer them to the owning machine. Uploads show progress, cancellation, and retry controls. Requires incoming-file permission on the owner.
- Claude Sessions and Reviews - Thread names now appear during the first turn instead of waiting for completion. Review findings display meaningful categories such as Correctness and Efficiency instead of an unknown-priority badge.
- Usage and Cost - Prevent agents from silently assigning expensive parent models to lightweight task monitors. Explicit operator-selected monitor settings remain supported.
- Grok Permissions - Honor native Auto permission controls when supported by the installed Grok runtime, keeping permissions separate from planning mode.
- Images and To-dos - Preserve newly pasted images when Grok/ACP conversations reopen. Disconnected Federation instances produce a compact availability notice without obscuring available To-dos.

Compatibility: New Federation capabilities require compatible builds on the participating machines. Port forwarding requires explicit operator activation.

## v1.3.0 - 2026-10-23

### Claude Code Sessions

PwrAgent now works with **Claude Code sessions**, alongside Codex and Grok. Built-in support includes model and effort selection, streaming tool activity, approvals, questionnaires, MCP connections, resumable conversations, native session titles, and usage reporting with plan-limit meters and reset countdowns.

### More Highlights

- Code Reviews - Claude's `/code-review` findings appear as tracked review cards, with reported fixes synchronized back to those findings. Standard review actions select a supported reviewer while preserving the thread's workspace.
- Continue After - Automatically resume work when another turn finishes, a PR becomes reviewable, CI passes, or a PR merges. Dependencies survive restarts without model-driven polling. Choose an operator reminder instead of automatic continuation, optionally starting a new thread.
- Federated Thread Controls - Act on remote To-dos, approvals, questionnaires, replies, and review findings through the owning machine. Manage remote MCP connections and linked repositories from mounted threads and remote viewers.
- Federated Search - Search transcript content across connected machines, with results appearing progressively and including matching snippets and links to the conversation.
- MCP and Automations - Test connections with visible discovery progress and clearer failure details. Automation allowlists can select offered MCP Gateway connections independently of the Agent's current selections.
- Queues and Organization - Reorder queued messages in the composer and Star Map. Drag folders and sub-threads to organize the sidebar, including mixed-provider and remote sub-threads, with drag-to-pin and unpin.
- Voice and Star Map - Voice Manager can open local or remote threads in the UI. Live voice tracks whether camera awareness is enabled, waiting for an observation, or disabled. Star Map keeps the manager card accessible when navigating the canvas.
- Access Defaults - New Codex and Claude threads default to Auto, with separate provider defaults in Settings. Existing threads retain their access settings.
- Usage Visibility - Clearer Claude usage limits and reset countdowns, accurate five-hour versus weekly limit labels, and usage-detail cards that remain on screen.
- Performance and Reliability - Faster bulk archive cleanup, safer worktree removal, and more reliable context compaction that honors selected model settings and releases queued follow-ups afterward. Improved PR discovery and clearer Grok tool activity.
- Security - Updated Electron networking protections and disabled lifecycle hooks and notification commands in background Codex helpers.

Upgrade notes: Legacy Codex/Claude launchpad "Default Access" selections reset to the new default. Select your preferred access in Settings. Update both machines to use the new Federation controls.

## v1.3.0-prerelease.4 - 2026-10-22

- Claude Reviews - Show `/code-review` findings as tracked review cards and synchronize reported fixes. Standard review actions now choose a supported reviewer and preserve the thread's workspace.
- Federated Search - Search remote transcript content, not just titles and summaries. Results appear progressively as connected machines respond, with matching snippets and links.
- Voice and Star Map - Let Voice Manager open local or remote threads in the UI. Keep the Star Map manager card visible when the canvas is panned or zoomed.
- New Thread Access - Default new Codex and Claude threads to Auto, with per-provider access defaults in Settings. Existing threads retain their access.
- Usage Charts - Keep usage-detail cards on screen and correctly distinguish five-hour limits from weekly limits, including after resets.

Upgrade note: Legacy Codex/Claude launchpad "Default Access" selections are reset to the new default. Operators who prefer Default Access can select it in Settings.

## v1.3.0-prerelease.3 - 2026-10-22

- Federated To-dos - Complete remote approvals, questionnaires, replies, and review actions through the owning machine. Synchronize question dismissals across viewers and preserve selected findings when a repair request fails.
- MCP Diagnostics - Add visible "Test connection" controls with discovery progress and clearer failure details. Improve cancellation and recovery when discovery stalls.
- Automation MCP Access - Select offered MCP Gateway connections directly in automation allowlists, including connections not already selected by the Agent.
- Claude Naming - Use Claude's native session titles and respect manual renames. Claude and ACP queue labels no longer trigger implicit Codex helper calls.
- Git and Navigation - Refresh Claude and ACP branch state for accurate PR discovery, and keep sidebar clicks from jumping to another occurrence of the same thread.
- Grok Tools - Prevent stale status updates from disconnecting MCP access during an active turn.
- Helper Safety - Keep lifecycle hooks and notification commands disabled for background Codex helpers, including fallback starts.

## v1.3.0-prerelease.2 - 2026-10-22

- Claude - Add plan-limit meters and clearer reset countdowns, improve remembered usage limits and sign-in status, and refresh model catalogs with versioned labels.
- Remote MCP Access - Select and verify a remote thread's MCP connections from mounted threads and remote viewers, subject to owner permissions.
- Federated To-dos and Reviews - View and act on remote To-dos and tracked review findings, with actions routed to the owning machine. Requires updated builds on both ends.
- Navigation Reliability - Show unread sub-threads in their own project, recover navigation coverage after provider failures, and surface failed sidebar actions as notices.
- Pull Requests - Prevent unrelated fork PRs from being attached automatically and repair stale automatic attachments while preserving explicit selections.
- Cleanup Safety and Performance - Protect replaced worktree directories during Windows cleanup and stop repeatedly processing archives whose cleanup is already complete.

## v1.3.0-prerelease.1 - 2026-10-21

- Claude - Added built-in Claude support through the official Agent SDK, with model and effort selection, approvals, questionnaires, MCP connections, resumable conversations, and usage reporting.
- Continue After - Resume a thread when another turn finishes, a PR becomes reviewable, CI passes, or a PR merges. Dependencies survive restarts without model-driven polling.
- Dependency Reminders - Choose a reminder instead of an automatic continuation, with an optional action to start a new thread.
- Message Queues - Drag queued messages into a new order in the composer and Star Map, with keyboard controls.
- Context Compaction - Honor the selected model and reasoning settings, recover from known invalid-message-ID failures, and release queued follow-ups after compaction.
- Archive Performance - Reduce redundant work during bulk cleanup and improve diagnostics for delayed cleanup.

## v1.2.2 - 2026-10-19

- Terminals - Keep multiple terminal tabs per thread, with names, activity indicators, and restored scrollback after restarting. Commands are not replayed.
- To-dos - Add checklists to follow-ups and answer questions from other local threads directly in the panel, without switching conversations.
- Code Reviews - Track unresolved findings in To-dos, fix or decline individual findings, and see repair progress. Stale reviews and archived threads no longer clutter the queue.
- Forge and CI Tools - Agents can inspect GitHub/GitLab status, CI runs, jobs, checks, artifact listings, and bounded logs through built-in PwrAgent tools.
- Archive Cleanup - Warn about pending cleanup when quitting and resume it on the next launch. Improve repair of leftover worktrees and empty containers.
- Federation and Messaging - Deliver reply images from their owning machine, improve cross-machine fork/upstream project matching, and resolve remote drafts more reliably.
- Performance - Reduce repeated inventory scans, bulk-archive discovery, relationship rebuilding, and Token Miser history reads in large profiles.

## v1.2.1 - 2026-10-13

- Voice Activity - Group consecutive tool calls into compact, expandable rows, with clearer thread labels and inspectable arguments and results.
- Tool Details - Expand dynamic tool calls in regular transcripts even when they have no title, including replayed history.
- Thread Navigation - Make "Load more threads" easier to find with a full-width button directly below the thread rows.

## v1.2.0 - 2026-10-12

- Thread Organization - Actionable to-dos with project assignments, a unified "Waiting on You" view for approvals and questions, and thread locks for safer handoffs.
- Keyboard and Navigation - Configurable shortcuts, inline renaming, archive undo, cross-project pinned groups, and project-scoped quick navigation.
- Director Voice - Optional camera cues complement voice control with presence and gesture detection. Requires a local decision model; gestures never approve actions.
- Federated Work - More reliable conversation transfers, branch selection, project moves, remote file previews, and Cloudflare sign-in renewal. Workspace archives respect the receiving machine's permissions while keeping scripts executable.
- Usage and Cost - Account-filtered usage across machines and profiles, interactive spending breakdowns, and combined totals for threads and their sub-threads.
- Files and Images - In-app previews for structured data and logs, clickable filenames in transcripts, and synchronized before/after image comparisons.
- Messaging - Richer Telegram replies with tables, formulas, and mixed media, cleaner private-agent delivery, and correctly ordered delivery receipts.
- Appearance - Independent light and dark themes, automatic OS switching, and theme-matched macOS Dock icons.
- Agent Controls - Separate managed Codex Latest/Prerelease tracks, conversation-scoped MCP approvals, and persistent output and Stop controls for running actions. Pending MCP prompts recover without reopening the thread or losing questionnaire answers.
- Performance and Updates - Less navigation and Star Map churn, paced archive cleanup without false blocks from unrelated metadata refreshes, improved recovery, Linux package updates, and replacement of downloaded updates when a newer release arrives.

## v1.2.0-prerelease.5 - 2026-10-11

- Keyboard Shortcuts - Customize thread-action shortcuts in Settings. Rename threads inline, and undo local thread archiving without losing your place in the sidebar.
- To-dos - Assign or change a card's target project directly from the card, making it clear where its actions will run.
- File Previews - Existing filenames in inline code become preview or editor links, including remote files when the owning instance permits access.
- Federation and Worktrees - Copied threads appear immediately in their destination project and retain their source branch when available. Project moves preserve worktree isolation and detach threads from their previous group.
- Archive Cleanup - Fix worktrees being left behind after archiving persisted threads, while protecting shared and externally owned checkouts.
- Running Actions - Keep logs and Stop controls available when changing or clearing an environment, rather than losing visibility into processes still running.
- Messaging and Grok - Keep delivery receipts in their correct transcript position. Unsupported Grok builds now queue follow-ups normally instead of attempting steering and failing.

## v1.2.0-prerelease.4 - 2026-10-09

- MCP Approvals - Allow a tool once or for the conversation, reducing repeated prompts while keeping permission scoped to that connection and tool.
- Usage and Cost - See combined spending for a thread and its sub-threads, with individual cost breakdowns and direct links.
- Attention Queue - Load up to 100 threads initially instead of ten, making running and waiting work easier to find.
- New Threads - Respect your launchpad's configured access mode instead of silently resetting new chats to Default Access.
- Performance - Reduce redundant sidebar rebuilding and history parsing during archiving and pull-request bookkeeping.
- Desktop Polish - Keep queued-message images clear of row actions, improve image viewing, and make the storage-maintenance window follow the app's theme.

## v1.2.0-prerelease.3 - 2026-10-08

- Waiting on You - The To-dos panel now gathers approvals, forms, and questions across threads and projects, with unread counts and inline approval actions. Sidebar labels show exactly what each thread needs.
- Usage and Cost - Filter usage by provider account across machines and profiles. Inspect and pin chart time slices to see which threads and models contributed to spending.
- Logs - Rebuilt the Logs window with filtering, surrounding context, line selection, bookmarks, and copying selected lines together with troubleshooting diagnostics.
- Cloudflare Federation - Added browser sign-in prompts and renewal reminders. Sign-in setup invites can now be exported without re-entering the Cloudflare API token.
- Thread Handoff - Git transfers now fetch published references instead of copying repository history, fixing tracked-symlink failures. Git handoffs require a clean, published workspace; non-Git workspaces retain archive-based transfer.
- Project Navigation - Scope the quick-jump palette with @project mentions and combine search terms without busy projects crowding out results.
- Performance and Reliability - Moved archive cleanup into a paced background queue, improved navigation-list recovery, and corrected overlapping Codex quota updates and repeated-warning dismissal.

## v1.2.0-prerelease.2 - 2026-10-07

- Director Voice - Added optional camera cues for gestures, presence, and head nods or shakes, with conversation-aware filtering to avoid repeated interruptions. Requires a configured local decision model; disabled by default, and gestures never approve actions.
- Managed Codex Builds - Choose Latest or Prerelease independently. Latest now installs only promoted builds, keeping experimental runtimes opt-in.
- File Previews - Open JSON, YAML, TOML, CSV, and logs inside PwrAgent, with syntax coloring, table views, and linked-line navigation for local and federated threads.
- Profiles and Menus - Reorder or hide profiles, use shortcuts for the first nine visible profiles, and access consistent PwrSuite menus across platforms.
- Appearance - Added theme-matched light and dark Dock icons, including macOS 26 Liquid Glass rendering, and improved terminal colors and Nerd Font glyphs.
- Accounts and Usage - Recover missing Codex account, plan, and quota information after interrupted startup, and prevent stale readings from appearing as current usage.
- Federation and Navigation - Fixed incoming-file permission reporting, kept active child threads visible during discovery, and improved project navigation and Git refresh.
- Updates and Reliability - Let Beta Prerelease users receive newer stable release candidates, reduced irrelevant Codex startup warnings, and improved clean shutdown.

## v1.2.0-prerelease.1 - 2026-10-06

- Thread To-dos - Turn agent follow-ups into visible reminders with actions to start reviews, merge pull requests, or hand work to another thread or machine.
- Thread Control - Lock a thread with an explanatory note to prevent new turns while its workspace is handed off. Added /fork with workspace choices and clearer sub-thread creation.
- Color Themes - Choose independent dark and light themes, including Catppuccin, Solarized, Gray, and Blue, with automatic switching alongside the OS.
- Telegram and Messaging - Added richer replies with tables, formulas, footnotes, collapsible sections, and mixed media. Private monitor and sub-agent updates no longer leak into chat delivery.
- Image Review - Inspect local image edits with Before, After, and pixel-difference views, synchronized zoom, and navigation across changed images.
- Queues and Star Map - Added readable queued-message titles, grouped cross-thread guidance, and queue-or-steer controls directly on Star Map cards.
- Performance and Recovery - Reduced repeated navigation reads and unnecessary Star Map redraws. Failed interface windows can recover automatically without stopping running agents.
- Linux Updates - Added update checking, downloads, and explicitly authorized installation for DEB, RPM, and pacman packages, with copyable terminal fallback commands.
- Usage and Cost - Added estimated pricing for previously unobserved Codex threads, improved usage-chart responsiveness, and corrected Token Miser retrieval accounting.
- MCP Reliability - Improved connection recovery across instance changes, preserved authorization choices, and stopped canceled requests from making healthy connections appear unavailable.

## v1.1.6 - 2026-10-02

- Live Voice - Talk to local Codex threads, or use Director voice to check on work, start threads, and steer agents across connected machines, with transcripts and action receipts.
- Thread Housekeeping - Automatically archive inactive threads by age or project limits while protecting active work and pins. Optional permanent deletion remains disabled by default.
- Model Controls - Simplified helper defaults to one model and reasoning setting. Added Ultrafast controls when the Codex runtime advertises support.
- Agent Tools - Fixed Full Access and automation MCP grants, and applied configured MCP defaults consistently to messaging and delegated threads.
- Work Visibility - Restored Codex sub-agent visibility, cleared phantom background commands, and synchronized turn-error dismissal.
- Federation - Improved machine identification and remote-thread controls, including keeping mounted remote threads pinned at the top.
- Everyday Work - Improved automation-editor navigation and attachment browsing.
- Token Miser - Preserved explicitly requested historical output and added opt-in diagnostic capture for investigating summarization problems.

## v1.1.5 - 2026-10-02

- Federated Work - Copy or move Codex conversations and their Git workspace between compatible machines, preserving history and uncommitted work; choose where new threads and worktree sub-threads run.
- Star Map and References - Open instances directly from the Federation preview, identify machines with shared short names, and mention machines and profiles in the composer.
- Helper Models - Choose model and reasoning defaults for thread titles, monitors, Token Miser, usage analysis, and other automatic helper turns in Settings.
- Usage and Cost - See account-limit pace and projections in Pricing and AI Providers, with a 30-day Usage Activity view and corrected Grok helper pricing.
- Linux Downloads - Added Fedora RPMs, Arch/Omarchy pacman packages, and tar.gz archives for x64 and arm64 alongside DEBs.
- Background Commands - Inspect output and runtime details and stop Codex background commands from the Actions rail while continuing the conversation.
- Thread Organization - Keep selected pins above newly created threads and restore archived threads in place.
- Everyday Reliability - Added buttons to awaited private messaging replies, improved incoming file-transfer recovery, kept document viewers open across thread updates, and reduced repeated navigation and archive-loading work.

## v1.1.4 - 2026-09-30

- Models - Added GPT-6.1 Sol to the model picker with usage pricing.
- Managed Builds - Added a PwrAgent Codex build switch and visible download progress for managed Codex and Grok runtimes.
- Usage Activity - Open usage in its own window and analyze turns or threads with either Codex or Grok.
- PwrSuite - Download verified PwrSnap and PwrGit installers from compact New Thread launchpad tiles.
- Federation - Redesigned connection status and Activity views; long remote environment setups now show progress and can finish without the old timeout.
- Thread Reliability - Recover from unexpected Codex server exits without requiring an app restart, and protect active turns during history repair.
- Everyday Work - Preview interactive SVGs in transcripts, see tool thinking after a turn, and follow automation failures to their owning thread.

## v1.1.3 - 2026-09-28

- MCP Connections - Supported existing threads can discover and invoke newly added tools from their selected connections, with current permissions and approval checked on each call.
- Federation - Preview remote Markdown files locally through permission-controlled file pull; file and terminal capability switches now save immediately.
- Usage Activity - Compare attributed usage and account limits across selected instances, inspect costly turns, and request bounded analysis on demand.
- PR Monitoring - Evaluate Auto-fix promptly after a PR lookup; a new activity view shows checks, repair decisions, and budgets.
- Cost Control - Detect polling hidden inside Code Mode so monitor-job suggestions catch it; an optional review can flag less obvious repeated loops.
- Active Work - Thread navigation and Attention show sub-agents still running after the parent turn ends, and Enter submission keeps the composer focused.

## v1.1.2 - 2026-09-28

- Federation - Push files between instances with receiver-controlled file and remote-shell permissions; remote links open in the local viewer.
- Agent Workflows - Turn existing Codex threads into Agents and get monitor-job suggestions during repeated polling.
- Projects and Search - Jump to projects from Cmd+K, scope thread search to projects, archive selected projects, and move threads into existing worktrees.
- Usage and Cost - Codex discovers PwrAgent tools on demand instead of loading the full catalog at turn start, reducing initial input tokens while preserving access to those tools.
- Token Miser - Optionally summarize selected output with source references, with corrected cost and savings accounting.
- Updates - A newer release discovered in Settings now downloads in the background and presents the existing restart flow.
- Storage Maintenance - Large profiles can opt into startup cleanup with visible progress and cancellation.
- Pull Requests - Show live status and repository-qualified provenance in composer and transcript PR references.
- Performance and Reliability - Load selected threads more efficiently in large profiles, prevent duplicate tool calls from creating duplicate handoffs, and stop cross-thread updates from replaying attached images.

## v1.1.1 - 2026-09-26

- Federation - Restored Cloudflare gateway discovery in installed macOS builds, added a persistent gateway on/off control, and now warns connected peers before shutdown.
- Linux Credentials - Detects an unencrypted secret backend and selects an available system secret store without disrupting an already working encrypted setup.
- Updates - Beta Prerelease users can receive a suffix-free final release while it is staged as a GitHub Pre-release.
- Codex Questions - Presents asynchronous questions as answerable cards in desktop and messaging, with replies Codex can recognize.
- Reviews - Find and target pull requests across attached worktrees; queued reviews remain visible and run ahead of later follow-ups.
- Writing and Automations - Enables Markdown math by default and gives the Automations editor consistent, keyboard-operable selectors.
- Startup and Shutdown - Refreshes Git discovery in Settings when it finishes and keeps the database available through final shutdown cleanup.
- Thread Navigation - Keeps the transcript and composer in place when Find or linked-message jumps reach the end of a thread.

## v1.1.0 - 2026-09-25

- Federation and Remote Work - Connect PwrAgent installations securely and work across them as one workspace, with mounted threads, live viewers, remote terminals, and cross-instance search.
- Star Map - Navigate local and federated projects in a full-screen workspace that brings thread activity, attention, sub-agents, and agent-driven actions together.
- Messaging Access and Automations - Govern messaging with role-based access control and auditable decisions. A rebuilt automation editor makes triggers, filters, execution identity, routing, and run status usable day to day.
- Slack and Messaging - Show which agent replied and share working progress without flooding a channel, alongside stronger agent sessions and agent-delivered files.
- Agent Runtimes and Tools - Add a managed Grok Build, local Codex-compatible models, and operator-authorized MCP connections.
- Performance and Cost - Keep large transcripts and remote work responsive, while Token Miser and per-model accounting make replay costs easier to control.
- Reviews and CI Recovery - Expand managed review across providers and let the owning agent respond to failed PR checks and merge conflicts through bounded repair turns.
- Desktop Portability - Bundle Git and Git LFS, and add a native Apple Silicon download and update path.

## v1.1.0-beta.5 - 2026-09-23

- Update Banner - Kept Cancel and release-note actions clear of download progress, stabilized the banner width across update states, and prevented a late download completion from turning an intended Cancel click into Restart.
- Pricing - Completed turns now show their duration even when final usage arrived early. Aggregate GPT-6 usage estimates use short-context rates when a request-level context band is unavailable, while measured request costs retain their exact pricing.
- MCP Sign-In - Kept browser sign-in progress, Cancel, and errors on each connection row so other connections remain usable while authorization is pending.

## v1.1.0-beta.4 - 2026-09-23

- Local Codex Models - Added support for local Codex-compatible models, optional loopback Responses bridges, model discovery, and profile-scoped Codex configuration overlays.
- Bundled Git and LFS - PwrAgent now defaults to its bundled Git and Git LFS runtime, removing the dependency on a compatible system installation while preserving explicit overrides.
- Star Map Manager - Let an agent inspect the open Star Map and help highlight, restore, open, pin, move, archive, and fly between threads.
- Reviews - Choose the review execution mode per request and pin an attached pull request so stacked-review work targets the intended published diff.
- Updates and Providers - Moved update controls into their own Settings page; provider refresh now shows per-provider progress, runs concurrently, and can be cancelled.
- Windows Environments - Added native PowerShell environment setup and live setup progress for Windows threads.
- Federation - Improved Cloudflare Access setup feedback, retry behavior, listener checks, backend overrides, and retained unsaved Settings edits.
- Messaging - Kept Slack attachments on the intended reply destination and included reviewer context when review work starts from messaging.
- Thread and Composer Reliability - Added workspace-aware subthread and fork actions, prevented stale snapshots from reviving completed turns, and fixed composer autocomplete update loops.
- Models and Controls - Added Codex Auto access mode, showed newer Codex models with GPT-6 Sol/Luna pricing, and added Grok 4.7 and Fast pricing.
- MCP and Navigation - Made MCP diagnostics concise, bounded connection inventory work, retained review cards through refreshes, and reduced unnecessary navigation and backend reads.
- Minor - Improved provider credit formatting, empty-workspace presentation, image attachment focus behavior, and setup diagnostics.

## v1.1.0-beta.3 - 2026-09-20

This beta includes the unshipped beta.2 changes and the following work.

- Apple Silicon Updates - Added signed Apple Silicon macOS packages and native updater routing alongside universal downloads.
- Managed MCP Connections - Select operator-authorized MCP connections when creating threads, discover gateway tools, support internal servers, and recover from stuck authorizations.
- Messaging Automations - Use a searchable surface picker, let an inbound automation watch several conversations, and keep triggers and results consistent across provider surfaces.
- Messaging - Added Discord response-mode destinations to the picker and improved Slack connection diagnostics and default-route search.
- Thread Organization - Move threads between projects across desktop, messaging, and remote-work surfaces.
- Cloudflare Access Federation - Configure Cloudflare Access endpoints with guided service-token and sign-in flows.
- Agent Models and Context - Added Kimi Code 2.x support, surfaced Kimi and Grok context usage, and corrected ACP model and thought-level selection.
- Star Map and Remote Terminals - Reduced pan and terminal-resize work, preserved responsive loading controls, and eliminated duplicate remote resize traffic.
- Streaming Performance - Bounded transcript, activity, Token Miser, and tool-output reconciliation work so active threads remain responsive.
- Updates - Link every version named in update surfaces directly to its release notes.
- Reliability - Preserved unsaved Federation settings, retained failed task-monitor context, recognized Grok memory-flush updates, and reduced disconnected federation noise.
- Distribution - Closed the Windows signing archive dependency set so release signing can load its full electron-builder toolchain.
- Minor - Improved image-lightbox dismissal, surface-picker labels, Federation control theming, and general navigation polish.

## v1.1.0-beta.2 - 2026-09-15

- Managed MCP Gateway - Added a PwrAgent-managed gateway for operator-authorized MCP connections.
- Apple Silicon Updates - Added signed Apple Silicon macOS packages and native updater routing alongside the existing universal download. Added a stable signed Windows installer alias.
- Federation and Remote Work - Compressed federation protocol frames, clarified endpoint setup, reduced refresh traffic, and made remote browsing retain mounts, relationships, unread state, and viewer ancestry more reliably.
- Star Map - Made Star Map intake an agent turn, ranked relevant projects, and revealed the new thread directly in the selected workspace.
- Star Map Performance - Reduced work while panning the map and resizing remote terminals.
- Reviews and Forge Support - Added GitLab merge-request status and CLI settings, local pull-request branch reviews, copyable review findings, and attached-PR priority in thread references.
- Transcript and Composer - Added on-demand Mermaid diagrams, shared image lightbox gestures and copy actions, selectable/copyable thread errors, and visible steer-when-ready delivery progress.
- Updates and Recovery - Added a live menu update check with progress and cancel controls, retained a last-known-good Codex runtime at startup, and improved rejected-authentication recovery by profile.
- Update Channels - Let Beta installs upgrade to a newer Stable release when one is available.
- Navigation Performance - Eliminated several sidebar, composer, federation, and thread-row render or refresh loops while keeping remote navigation bounded and responsive.
- Linux Desktop - Added native Linux window chrome and explicit Electron sandbox setup guidance.
- Minor - Improved directory selection, launch error visibility, diagnostics timestamps, GitHub CLI notice handling, PwrGit OAuth presentation, and provider branding.

## v1.1.0-beta.1 - 2026-09-11

This promotes the 1.1 train to the Beta Latest track after the alpha releases.

- Remote Threads - Restored remote project and thread displays, preserved mounted pull requests while selecting threads, and nested newly created threads beneath the thread that created them.
- Navigation - Loaded visible navigation even when the window lacks focus, clarified selected unpinned directory threads, and kept thread breadcrumbs anchored to the primary project.
- Composer and Launchpad - Kept send controls visible beneath PwrSuite cards, prevented attachment-tooltip clipping, and retained tooltips through mount animations.
- Agent Reliability - Serialized Codex history recovery and suppressed Grok update notices when that runtime is disabled.
- Performance - Retained transcript resize subscriptions and indexed pending-spend-alert recovery to reduce repeated background work.
- Security - Patched Hono and js-yaml vulnerabilities.
- Minor - Unified PwrGit/PwrSnap connection icon sizing, improved sidebar paging controls, removed a startup warning from work summaries, and normalized network-stat precision.

## v1.1.0-alpha.5 - 2026-09-08

- PwrGit - Added PwrGit as a connection option when starting a new MCP-backed thread.
- Federation Connectivity - Show active peer connections and endpoints, preserve configured endpoint priority, and use stable Mac names throughout federation views.
- Remote Thread Browsing - Restored bounded navigation and transcript hydration, with progressive federation browsing that avoids unbounded background loads.
- Star Map - Prevented duplicate hydration and made loading safe under React Strict Mode.
- Token Miser - Kept live evaluation data visible in the selected detail view and evaluate smaller substantive output at the 2,000-character threshold.
- Navigation Performance - Coalesced navigation invalidation, provider listings, and directory enrichment to reduce unnecessary refresh churn.

## v1.1.0-alpha.4 - 2026-09-08

This pre-protocol-rewrite alpha captures the current federation behavior as a rollback baseline before the upcoming federation rewrite.

- Federation Reliability - Scoped federation toggles to their owning app instance, surfaced every failed endpoint instead of hiding secondary failures, restored PwrSnap after revoked sessions, and made network-activity traffic readable in one-second bars.
- Star Map and Transcript - Restored image interactions in Star Map transcripts, added native-context-menu image copying, and corrected transcript message timestamps.
- Performance - Reduced managed sub-agent navigation CPU work, avoided unnecessary Markdown reparsing and concurrent Git remote lookups, and kept remote pricing cards stable while live state changes.
- Usage and Pricing - Preserved earlier turns when later usage arrives, refreshed idle Codex usage from the sidebar, and displayed credit balances as rounded credits.
- Agent Controls - Kept MCP action menus visible and interactive, while preserving source provenance and correctly evaluating mixed Code Mode output.
- Diagnostics - Added directory-enrichment probe diagnostics and retained CPU profiles until hot-trigger capture completes.
- Minor - Updated Electron, Undici, node-pty, and compatible development tooling.

## v1.1.0-alpha.3 - 2026-09-06

- GPT-6 Astra - Added GPT-6 Astra as a selectable provider model, with correct context-window pricing for multi-request turns.
- Cross-Platform Updates - Fixed Windows and Linux updater-channel metadata publication, and made installed builds follow their own release feed while clearly showing all Stable/Beta and Latest/Prerelease slots.
- Federation - Added a network activity monitor and streamed federated jump-search results, making remote-thread discovery more visible and responsive while hardening remote-owner searches and reconnection behavior.
- macOS Appearance - Added the modern Icon Composer app-icon format, keeping PwrAgent's icon correct on macOS 26 while preserving the legacy icon path for older macOS versions.
- Performance - Reduced background work by retaining directory mappings until the filesystem changes, loading the PDF runtime only on demand, and bounding Token Miser storage and accounting reads with temporary original-output retention. Added sustained main-process CPU visibility for diagnosis.
- Thread Reliability - Kept the composer available during thread setup, held queued actions after provider failures, retained live review cards through delayed refreshes, and preserved cross-thread message content and provenance.
- Usage and Pricing - Added Luna Reserve and Codex credit-balance visibility, refreshed Codex usage limits, surfaced retry and connection warnings, and preserved pricing for failed turns.
- GitHub Operations - Backed off polling after outages while recovering on reconnect, and stopped repeated pull-request auto-fixer dispatch decisions from creating unnecessary activity.
- Minor - Improved archive failure visibility, setup-failure recovery, queued-action layout, and provider-action feedback.

## v1.1.0-alpha.2 - 2026-09-03

- Token Miser - Added a one-click managed runtime, release-safety gate, evaluation controls, a Pricing-rail summary, and per-model spend attribution. Improved accounting and recovery across compaction, active turns, and profile changes.
- Messaging - Added Discord response-mode controls and thread-as-reply routing, plus Slack agent sessions and a create-from-manifest install wizard. Removed an up-to-15-second Discord inbound-to-turn delay by deferring channel and server metadata enrichment, so inbound turn start time no longer grows with the desktop thread count.
- Star Map - Restores workspace layouts, supports image attachments and slash commands in chat cards, exposes attention and sub-agent state in the map, and adds off-screen navigation arrows for large workspaces.
- Agent Operations - Added sub-agent ownership lenses, clearer review project and pull-request provenance, selected-Git controls, and visible signer information for agent tools.
- Grok Build - Names the managed build channel in Settings and lets operators check for and apply runtime updates with signature-rejection feedback.
- Pricing - Breaks spending down by model instead of only provider, with more accurate GPT-5.6 Sol pricing and clearer cost and replay-savings summaries.
- Desktop Reliability - Preserved composer mentions and launch prompts, retained active work with its transcript turn, recovered mounted remote threads after reconnection, and reduced unnecessary Git and navigation work.
- Windows Downloads - Added a stable signed Windows installer alias and checksum support, making the latest Windows installer easier to link and verify.
- Minor - Improved Settings navigation and save feedback, provider hub screens, accessible list structure, cross-theme provider icons, and compact UI density.

## v1.1.0-alpha.1 - 2026-08-20

This is the first 1.1 release, and it is an alpha on the Beta channel's
Prerelease track. It carries every fix shipped in 1.0.1 through 1.0.3,
including signed Windows installers and Linux DEB packages.

- Secure Federation - Added profile-to-profile federation so separate PwrAgent instances can see and drive each other's work. Enrolled identities are exchanged over a Noise-encrypted control channel, with local, Tailscale Serve/Funnel, Cloudflare Tunnel, and SSH transports, multi-path gateway endpoints, and optional Access-token and mTLS edge controls.
- Remote Threads and Terminals - Federated threads can be mounted, pinned, and opened in reusable remote viewer windows, with live transcript, image, and pull-request synchronization, nested child threads across instances, integrated remote terminals over a relayed PTY, and one unified Cmd/Ctrl+K search across every connected instance.
- Star Map - Added the full-screen Star Map mission-control surface for local and remote work. Threads orbit as cards in orbit, projects-as-suns, and galactic lenses, with project clouds, per-instance load and control cards, floating chat cards with a real Markdown composer and mid-turn sends, faceted filter chips, WASD flight, pan and zoom, drag, snapping and alignment guides, marquee multi-select, and fly-to-thread from Cmd/Ctrl+K.
- Messaging Automations - Rebuilt Automations into an operator-ready workflow: a clear list and editor organized around what each automation runs as, condition-list inbound filters, scoped sender access, explicit execution identity, routing, and lifecycle visibility. Automations were validated end to end against Slack.
- Slack - Added a branded Slack App Home, agent and binding identity on replies, and opt-in Live Working Updates cards so one rate-aware Thinking Steps card shows an agent's progress instead of filling the channel with streaming messages. Also added Settings-managed routes, persisted sender labels, private terminal responses, and final assistant image delivery.
- Messaging Access Control - Added role-based access control for messaging actors and destinations, with a configurable capability catalog, a dedicated Access Control pane with a permission graph, auditable decisions, and fail-closed behavior on invalid policy. Existing setups keep working unchanged until a policy is defined.
- Messaging Files - Added the `send_messaging_file` agent tool, letting an agent deliver an approved local file through a connected messaging surface.
- Grok Build - Added a managed, downloadable PwrDrvr Grok Build runtime with signature verification and in-app update controls, plus ACP steering, rewind, and budget support, Working Updates, image inputs, and end-to-end PwrAgent review on Grok.
- CI Monitor and Auto-Fixer - Added GitHub pull-request monitoring that wakes the owning agent on CI failures or merge conflicts and dispatches bounded repair turns, with linked failed-run context on the auto-fix card, dispatch limits, clear repair ownership, and a settings pane to tune it.
- Attention and Drafts - Added the Attention and Drafts lenses so live, review-ready, unread, and unsent work can be triaged without disturbing the normal Inbox and Recents flows, including per-machine turn counts and unsent-draft chips on thread rows.
- Tool-Output Accounting - Added a tool-output incident explorer with replay-cost visualization, warnings when tool use is amplifying replay cost, one consolidated warning card per thread, and a dedicated tool-call tracking tab.
- Managed Review - Managed review now runs on Grok and Kimi as well as Codex, with per-review provider, model, and reasoning overrides and review tool activity shown directly in the transcript.
- Transcript and Composer - Added LaTeX math rendering, a transcript image gallery, explicit PDF attachment previews with bounded local PDF analysis, rich-text HTML copy, inline code copy, hash thread references and chipified pasted references, navigable tool messages, a compact live run strip above the composer, and adjustable transcript density and text size.
- MCP and Sub-agents - Added Codex MCP server management, status, and reload in Settings, PwrSnap MCP connections, native Codex agent thread and sub-agent disclosure, read-only sub-agent transcript windows, and the ability to stop a running sub-agent.
- Usage and Pricing - Added configurable usage alerts, captured Codex account usage, and added release pricing settings.
- Scheduling - New thread starts can now be scheduled, and scheduled thread actions survive restarts.
- Performance - Kept live transcript updates, review derivation, history paging, and edited-file grouping linear as threads grow, batched live token-usage and tool-invocation writes, filled Star Map clouds on a frame budget, and added a checked-in SQLite write-volume budget for the whole run.
- Reliability - Kept the startup thread on screen instead of flashing the composer, stopped an endless retry for threads Codex no longer has, and repaired Windows Authenticode verification for the bundled Grok runtime at both packaging and launch.
- Minor - Added a Dock profile launcher, a Git settings tab, a troubleshooting settings section, protocol capture controls, sidebar multi-selection, mark-unread, archived-thread filtering, directory active-thread counts, per-line log copy, and copyable local diagnostics.

## v1.0.0-beta.50 - 2026-07-31

- AI Provider Defaults - Added configurable default model, reasoning, access mode, and service tier per provider, applied to new threads and launchpads without overriding saved thread choices.
- GPT-5.6 Pricing and Monitors - Updated GPT-5.6 Terra and Luna pricing and Codex Credits estimates, and made monitor threads use PwrAgent's managed model and reasoning defaults unless explicitly overridden.
- Provider Support - Refreshed ACP model discovery, added Kimi thinking controls and Grok 4.5 effort choices, improved current CLI discovery, and kept disabled providers out of model pickers.
- Messaging Reviews - Added messaging `/review` routing with a project-scoped configuration summary, preserved chosen answers and access, and fixed review lifecycle, response-mode, and Working Updates behavior.
- Messaging Traceability - Linked inbound message origins into the transcript, showing provider and sender attribution while improving Slack file-share authorization, command picker refresh, and pairing behavior.
- Agent Tools and Sub-agents - Exposed PwrAgent tools to ACP agents over MCP and added live sub-agent lifecycle activity to transcripts and detail views.
- Pull Requests - Added background pull-request status polling with priority tiers, live PR link chips, tracked-remote discovery, and correct cross-repository references.
- Thread Reliability - Windowed very large thread histories while preserving Find, kept collapsed directories and launchpad settings stable across navigation, and hardened queued-turn, terminal, and agent lifecycle handling.
- Minor - Improved contrast for warning toasts, sanitized ACP command output, and updated compatible AI SDK, editor, and tooling dependencies.

## v1.0.0-beta.49 - 2026-07-15

- Composer References - Added `@` directory and file references, with durable chips, reference pickers, and drag-and-drop or paste support for non-image files. Referenced projects are linked to the thread automatically when sent.
- Scheduled Messages - Added Scheduled and Queued indicators to sidebar threads, plus reliable Send now controls and an explicit schedule toggle while editing.
- Integrated Terminals - Running terminals now survive navigation and view refreshes instead of becoming detached from the UI; active terminals are visible from thread rows and the quit dialog.
- Diagnostics - Added Developer Mode heap snapshots and copyable process IDs for investigating idle resource usage.
- Thread Navigation - Added Cmd/Ctrl+K quick thread search, improved find-bar focus behavior, and stopped streamed transcript updates from unexpectedly scrolling the current view.
- Launchpads and Directories - Cancelling a new-thread or sub-thread launchpad now clears stale persisted drafts and phantom directory rows while preserving recoverable text with ArrowUp; empty directories can now be removed directly.

## v1.0.0-beta.48 - 2026-07-13

- GPT-5.6 Models - Added Codex GPT-5.6 Sol, Terra, and Luna to model discovery and pickers, including model-specific reasoning choices such as `max` and `ultra`, per-model reasoning memory, and GPT-5.6 pricing/Codex Credits estimates.
- Composer Scheduling - Added scheduled sends from the composer, with quick choices like 15m, 30m, 1h, 2h, and future reset timing when available; scheduled drafts stay editable/deletable until dispatch.
- Tool Output Accounting - Added opt-in experimental tool-output accounting in the Pricing panel, including noisy command categories, recent invocations, warning/error/debug counts, truncation signals, and polling alerts.
- Messaging - Fixed Telegram Stop buttons after controller restarts, restored queued Steer actions when an active turn still exists, and kept messaging handoffs targeted at the requested repo instead of falling back to scratch/generated workspaces.
- Handoffs and PR Refresh - Prevented cross-project handoffs from becoming broken subthreads, and refreshed retained PR chips correctly for detached-HEAD worktree threads.
- Reliability and Navigation - Added quit confirmation for running integrated terminals, hardened terminal shutdown callbacks, kept background title-helper usage on standard pricing, and revealed history-selected threads in collapsed or scrolled-out sidebar sections.
- Agent Tooling - Added a repo-local Codex rollout forensics skill for bounded tool-output accounting analysis.

## v1.0.0-beta.47 - 2026-07-09

- AI Providers - Fixed Refresh and backend discovery so disabled ACP providers are no longer probed, preventing disabled agents such as Gemini from triggering browser login flows while still allowing cached disabled entries to remain visible.
- Codex Discovery - Updated Codex discovery so Settings can find Codex from renamed ChatGPT.app bundles and Homebrew installs even when PwrAgent launches with a sparse macOS PATH.

## v1.0.0-beta.46 - 2026-07-09

- Linked Projects - Fixed attached managed worktrees so their observed branch stays scoped to the linked directory instead of overwriting the thread-wide branch, preventing false branch drift and stale branch chips.
- Pull Request Discovery - Updated post-turn PR refresh to use branch/path context per linked workspace, so secondary attached worktrees can attach matching PRs without corrupting primary workspace metadata.
- Review Command - Fixed the `/review` project picker so switching projects refreshes the base branch list, default branch, commit suggestions, and review working directory for the selected workspace.
- Launchpad - Preserved the operator's current thread selection while a directory launchpad is still materializing, so late setup completion no longer yanks focus back to the newly created thread.
- Worktree Branch Picker - Fixed grouped new-worktree subthreads so branch pickers keep the full branch inventory when git status arrives before the synthetic launchpad row exists.

## v1.0.0-beta.45 - 2026-07-07

- Agent Handoffs - Fixed delegated coding threads so handoff-created threads no longer appear as persona Agent threads, while explicit Agent flows and manually marked Agent threads keep their Agent marker.
- Thread Navigation - Normalized existing handoff threads on read so accidental Agent badges from older handoff instructions disappear without clearing intentionally marked Agent metadata.
- Worktree Branches - Improved grouped subthread branch pickers so they immediately show the full known branch inventory, reuse cached branch status across worktrees, and still keep per-worktree current branch and upstream state accurate.

## v1.0.0-beta.44 - 2026-07-07

- Review Command - Fixed `/review` in multi-worktree threads so PwrAgent requires the intended project when ambiguous, runs the review from the selected workspace, and uses the thread-derived base branch instead of guessing `main` or `master`.
- Edits Panel - Corrected edited-file diff stats so dirty chips expand collapsed untracked directories, zero-line changes use file-count labels, and the All files view shows the current net worktree diff instead of historical summed edits.
- Forked Threads - Kept forked-thread Edits views scoped to work done after the fork, so copied ancestor history no longer appears as edits made in the fork.
- Agent Handoffs - Fixed grouped handoffs launched from subthreads so new delegated threads stay visible as siblings under the root thread instead of disappearing as hidden grandchildren.
- Pricing - Preserved completed-turn usage durations after a turn settles or a thread is reopened, keeping elapsed-time cards consistent with live turns.
- Thread Titles - Stopped rejecting generated titles solely because they omit ticket or PR references from quoted prompt context.
- Dependencies - Refreshed production and development dependencies, including `node-pty`, Vite toolchain packages, and npm patch groups.

## v1.0.0-beta.43 - 2026-07-06

- Messaging Working Updates - Reworked messaging progress controls around a single Working Updates dial, with in-turn prose routed through the same coalescing policy and streaming controls hidden by default unless explicitly enabled.
- Messaging Streaming - Fixed provider streaming edits to coalesce with exponential backoff and flush final answers immediately, reducing Telegram/Slack/Mattermost rate-limit pressure during long turns.
- Inbound Automations - Hardened inbound-triggered automations with restart-safe hourly run caps, visible skipped-run markers for throttled messages, and provider-aware destination pickers that preserve friendly conversation titles.
- Slack Authorization - Fixed group-DM detection so Slack slash commands and block actions no longer trust spoofable `mpdm-` channel names when applying conversation access gates.
- Pricing - Added Live turn markers, running per-turn durations, observed cold/hot context replay counts, and sub-agent replay visibility so token usage and cost attribution match what the app actually observed.
- Forked Threads - Fixed forked-thread pricing so inherited parent context is shown as a zero-cost fork point instead of being re-billed as a historical usage estimate.
- Messaging Activity - Fixed the MSG titlebar popover hover path so operators can move from the status button into the panel without pinning it open.
- Tooling - Added correctness-only ESLint in CI without adopting Prettier, then reduced the baseline warning count by removing dead code and low-risk hygiene issues.

## v1.0.0-beta.42 - 2026-07-04

- Updates - Fixed macOS restart-to-update so Squirrel.Mac can finish swapping the downloaded app before PwrAgent quits or relaunches, preventing relaunch into the old version or exiting without applying the update.
- Release Publishing - Fixed prerelease-tagged builds so future beta releases are born as GitHub `Pre-release` instead of accidentally becoming Latest before operator promotion.
- Dependencies - Refreshed production AI and messaging SDK dependencies, including AI SDK, xAI, Feishu/Lark, LINE, and Mattermost packages.

## v1.0.0-beta.41 - 2026-07-03

- Inbound Automations - Added Slack and Telegram message-triggered automations with provider/conversation pickers, sender and text filters, live preview, task prompts, and reply-to-source or Agent-context-only results.
- Automation Safety - Added coalescing, idempotency, per-automation run limits, crash-safe delivery markers, and source-message loop protection for inbound-triggered runs.
- Slack Authorization - Redesigned Slack access around explicit DM, team, channel, channel-user, response-mode, and group-DM controls, with locked-down defaults for fresh configs.
- Slack Pairing and Settings - Reworked Slack pairing, onboarding, and Settings so operators can approve users, channels, and teams independently from one observed pairing flow.
- Messaging Delivery - Fixed provider streaming so Slack, Mattermost, and Feishu post the first stream chunk then edit it, and stopped completed turns from flooding channels with repeated final messages.
- Messaging Rate Limits - Updated Slack and Mattermost delivery budgets to allow normal agent-turn bursts while preserving throttling for real channel saturation.
- Thread Context - Added thread controls for removing stale PR associations and linking additional project directories without changing the underlying agent transcript.
- Agent Handoffs - Fixed cross-project handoffs so agents bind worktree creation to an explicit trusted target directory instead of accidentally reusing the parent workspace.
- Markdown Files - Added in-app previews for local `.md` transcript links and a detached Files window for opening multiple Markdown files in the thread workspace context.
- Composer and Markdown - Preserved bold/marked text around whitespace, horizontal rules, and `- --` list text across compose, edit, render, and copy-back flows.
- Integrated Terminal - Preserves live terminal views when switching threads or hiding the terminal, avoiding scrollback resets and replay noise.
- Review Command - Defaults bare `/review` to the base branch target, focuses the chooser, and lets Enter start the selected review without another click.
- Thread Search and Visibility - Thread search now finds pasted thread UUIDs, and clean Codex handoff threads stay visible in the interactive thread list.
- Messaging Activity - Made the Activity window denser, resizable, and collapsible; fixed the MSG titlebar control hover target across text and icons.
- Usage Visibility - Exposed system title-helper runs in sub-agent and pricing views so automatic thread naming is visible and attributable.
- Minor - Compact long environment action durations, fixed stale PR-chip tooltips after browser handoff, skipped disabled Grok thread listing noise, and updated `actions/checkout` to v7.

## v1.0.0-beta.40 - 2026-06-29

- Workspace Moves - Added same-thread workspace moves so agents can move the current thread into a linked worktree and continue there without creating a child handoff thread.
- Agent Coordination - Exposed pending workspace moves to thread inspection tools, deduped duplicate move requests, and kept queued turns behind the move continuation.
- Composer Paste - Fixed HTML-only pastes inside active code blocks and blockquotes so SQL and other multi-line content stays inside the current block.
- Thread State - Fixed idle thread refresh races that could detach an active review turn and leave the renderer stuck thinking after the review completed.
- Thread List Refresh - Pauses long-idle navigation polling after 30 minutes without activity and reduces repetitive diagnostics to debug logs.
- Composer State - Replaces promoted optimistic user-message placeholders when the matching real Codex item arrives, avoiding duplicate-looking prompts while preserving true repeated submissions.

## v1.0.0-beta.39 - 2026-06-28

- Workspace Handoffs - Improved handoff creation visibility so pending child-thread setup is surfaced before slow worktree or environment setup completes, reducing duplicate handoffs.
- Workspace Branch State - Fixed local handoff branch metadata so branch chips and drift checks recover from stale `HEAD` data and use the current linked checkout.
- Integrated Terminal - Fixed terminal launches to open in the thread's current handoff workspace instead of falling back to stale project metadata or the home directory.
- Startup Recovery - Skips unloadable automation rows created by newer builds without mutating them, reports skipped automations at startup, and shows a native error dialog with log access for early boot failures.
- Release Notes - Automated GitHub Release note publishing from `CHANGELOG.md` after release assets upload, with extraction tests and non-empty body verification.
- Minor - Refreshed TipTap/ProseMirror dependencies and third-party license metadata.

## v1.0.0-beta.38 - 2026-06-26

- Worktree Handoffs - Fixed new-worktree handoffs so requested worktree isolation is enforced, setup failures are surfaced, and agent-created threads cannot silently fall back to the caller's workspace.
- Worktree Forks - Improved fork-into-new-worktree flow with immediate environment setup progress, streamed setup output, and corrected branch metadata for detached destination worktrees.
- Branch Context - Added base-branch metadata to thread rows, branch tooltips, and agent-facing thread status so release-branch work can show base branch and ahead/behind-base state.
- Updates - Fixed update checks to ignore tag-only or assetless failed releases instead of 404ing on a missing latest-mac.yml.
- Release Packaging - Pinned Windows packaging to the Visual Studio 2022 runner path and locked that expectation in release:check so native rebuilds do not fail on VS 2026 runner images.
- Reliability - Bounded SQLite WAL/log churn and added guardrails against future append-heavy autoincrement tables.

## v1.0.0-beta.37 - 2026-06-24

- Thread Pricing - Enabled the Pricing tab by default and kept sub-agent rows aligned with the selected USD and Codex Credits display units.
- Agent Handoffs - Fixed agent-created handoffs so ungrouped delegated threads can no longer silently reuse the caller's worktree outside grouped subthreads.
- Shutdown Reliability - Quieted branch-drift and app-server close races so late Codex responses and shutdown refreshes do not produce noisy errors during app close.
- Security and Dependencies - Updated production and test dependencies, refreshed third-party licenses, and forced transitive Undici versions to patched releases.
- Minor Fixes - Fixed reasoning-only and empty tool-response handling in the legacy direct-xAI Grok backend. This does not apply to Grok Build via ACP.

## v1.0.0-beta.36 - 2026-06-21

- Agent Handoff Tools - Added PwrAgent app, thread, messaging, and task handoff tools so agents can inspect and coordinate work across PwrAgent surfaces.
- Codex Subagents - Added native Codex subagent visibility in the context rail, including clearer subagent kinds and details.
- Integrated Terminal - Added a per-thread terminal from the thread header so command-line work can stay attached to the active thread and workspace.
- Worktree Edits - Added non-turn file changes to the context rail and sidebar chips, while filtering noisy untracked directories and deduping active-turn edits.
- Pricing - Added a persistent thread pricing ledger with running totals, context replay estimates, and corrected GPT-5.5 historical pricing.
- Messaging Attachments - Added Markdown artifact previews and file attachments so messaging surfaces can share generated docs and inspect attachments from agent tools.
- Messaging Questionnaires - Added support for Codex skill questionnaires, durable pending prompts, and direct final-answer submission from messaging flows.
- Worktree Launchpad - Added a searchable branch picker and unified project/branch picker popovers for repos with many branches.
- Composer - Improved complex Markdown pastes, including blockquoted lists, mixed blockquote content, nested rich lists, and prefixed initial code blocks.
- Approvals - Improved approval prompts with backend-provided choices and clearer file-change approval context.
- Thread List - Fixed input-needed threads, delayed unread clearing, PR chip check refreshes, overflowing sidebar chips, and masthead/sidebar alignment.
- Thread UI - Improved env action cards, settings toggles, tooltip dismissal, image lightbox close behavior, terminal resize blending, and sidebar resize CPU usage.
- Security and Privacy - Avoided unnecessary keychain prompts and redacted Codex environment success logs.
- Minor - Refreshed PwrAgent v2 design prototypes, resolved Dependabot npm alerts, stabilized test flakes, improved CI ripgrep installation, and updated release-note guidance.

## v1.0.0-beta.35 - 2026-06-15

- Improved composer paste handling so rich clipboard content reconstructs lists, preserves inline code styling, and handles nested fenced code blocks consistently.
- Added Escape-key handling to close the thread search screen without disturbing the current thread context.
- Fixed pull-request progress chips so merged PR commits count as pushed work.
- Polished thread hierarchy layout by vertically centering the sub-thread toggle on the title line.
- Updated production and development dependencies, including Vite, Tiptap/ProseMirror, and Node type definitions.
- Fixed release packaging after the Vite/Rollup update by pinning Rollup to a mature native-binary set that satisfies the repository's dependency age policy.

## v1.0.0-beta.34 - 2026-06-15

- Added deep-linking from thread search results to the matched message, including loading older history when needed and landing on the highlighted match instead of the bottom of the thread.
- Improved edited-file rows with a single-row transcript layout, clearer status pills, ignored-file indicators, repo-relative paths, open-in-editor actions, and clickable timestamps that scroll back to the relevant transcript turn.
- Defaulted the context rail to pinned-open for discoverability while preserving explicit unpin preferences and fixing the rail resize handle accessibility contract.
- Improved pull-request status freshness by refreshing retained PR chips by URL and fanning out status updates to every matching PR key.
- Fixed startup blocking by profiling launch work, unblocking startup paths, and keeping Codex shell policy aligned with hydrated environment state.
- Fixed messaging-launched threads so launchpad environment setup runs before the first turn and environment selections are hydrated before the first prompt.
- Polished sidebar and thread-list layout with narrower lens labels, a compact "Dirs" label at small widths, flush sub-thread parent rows, standardized disclosure chevrons, and broader thread-list cache reuse.
- Fixed composer pastes that mix prose and fenced code so paragraph breaks are preserved when rich clipboard HTML is available.
- Fixed the release workflow's Windows setup path by avoiding the pnpm action setup failure mode on Windows runners.

## v1.0.0-beta.33 - 2026-06-14

- Added browser-style Back/Forward navigation across threads and search results, including keyboard and mouse navigation shortcuts.
- Added search shortcuts: Cmd/Ctrl+Shift+F for global thread search, Cmd/Ctrl+F for in-thread find, sidebar quick-jump, and PR-number search.
- Added Sub-thread and Fork actions to child thread cards, inserting new child threads directly below the source card without creating invisible deeper nesting.
- Moved edited files into the context rail, with per-turn grouping, persistent edit history, dirty/unpushed thread chips, and live git-state refresh.
- Added commit/push state badges for edited-file groups, including copyable short SHAs and clearer diff stat rendering.
- Polished the edited-files rail with fixed headers, controlled scrolling, better file-row sizing, pinned file rows, and bounded/debounced git-state resolution.
- Made Codex turn failures durable in the transcript and sidebar state, with sticky failure toasts and retained diagnostics.
- Tightened sidebar density, reduced gutters, capped long directory thread lists behind Show more/less, and improved thread chip ordering.
- Fixed transcript wrapping for long unbroken plain-text runs.
- Fixed malformed nested code fence rendering.
- Fixed stale messaging turns stuck in waiting state.
- Hid retired Codex 5.3 models.
- Improved branch-drift checks by reusing navigation thread lists.
- Reduced noisy per-thread routing logs during content search.

## v1.0.0-beta.32 - 2026-06-11

- Added a "without a directory" option for new threads so users can start work without first choosing or linking a project folder.
- Added independent draft, conflicted, and closed pull-request chip states so thread rows can show PR status more accurately.
- Improved the thread search panel with tighter integration and polish after the beta.31 search launch.
- Modeled Codex reviews as subagents and refined sub-agent cards in the context rail.
- Shared pull-request status across related threads and rendered Pull Requests as cards consistent with the Sub-Agents tab.
- Preserved image attachment filenames through composer and transcript handling.
- Added token usage cost breakdowns for completed turns.
- Clarified monitor command ownership in messaging and command surfaces.
- Fixed desktop polish issues including thin classic scrollbars and the macOS fullscreen stoplight inset.

## v1.0.0-beta.31 - 2026-06-11

- Added agentic thread search with a dedicated search panel, FTS-backed thread indexing, provider adapters, navigation contracts, and renderer/main coverage so users can search across existing agent threads instead of manually scanning the sidebar.
- Added subagent task monitoring and dynamic PwrAgent tool-routing foundations, including task monitor tools, thread and messaging agent tools, shared contracts, and backend wiring for future agent-driven thread and messaging workflows.
- Redesigned the thread context rail into tabbed panels for thread info, linked projects, pull requests, provider status, and subagents, with shell-level panel toggles and keyboard chords that avoid Windows double-toggle and macOS Option-compose issues.
- Improved Windows desktop behavior with custom frameless window chrome, source-display window placement, main-window-close app quit behavior, and a themed quit-confirmation dialog that hides the native menu bar.
- Improved composer and transcript usability with redesigned pasted-image attachments, materialized transcript data images, preserved Codex message timestamps and usage pricing, oversized diff omission, lower transcript DOM weight, and capped renderer protocol payloads.
- Improved messaging reliability with status card pickers, outbound activity summaries, transcript-tail resume reposts, deleted Telegram topic cleanup, projected launchpad option materialization, slow-mode status navigation, and ACP replay leak prevention.
- Added in-app update controls in Settings, clearer update actions, and corrected release process guidance so beta releases that should update users stay on GitHub's Latest channel.
- Expanded hot CPU diagnostics with capture presets, heap snapshot handoff, compact profile handoff behavior, paused wakeup sampling during CPU profiles, dev performance-measure pruning, and reduced replay typecheck overhead.
- Fixed environment setup, review turns, Kimi approval commands, PR/title detection, noisy logs, broken stdio failures, env-action elapsed formatting, sidebar sticky-header coverage, child-worktree branch selection, and launchpad review state seeding.
- Updated release/CI Actions to newer setup actions and added broad regression coverage across agent tools, backend registry behavior, messaging, transcript rendering, update checks, window placement, keyboard accelerators, thread search, and hot CPU profiling.

## v1.0.0-beta.30 - 2026-06-08

- Added the Windows port foundation with a Windows CI lane, NSIS installer packaging, Git-for-Windows bash command execution, process-tree cleanup, and cross-platform path handling. Windows installers are built as unsigned workflow artifacts while code signing is still pending.
- Fixed directory/thread organization so the same thread never appears under multiple directory rows, ACP worktree threads group under their repository row, and pinned thread ordering works globally across Codex and ACP backends.
- Fixed queued replies so they still dispatch after a completed turn changes branch state, while fresh sends continue to run the selected-thread branch-drift preflight.
- Improved messaging-launched threads so the first message is materialized through the normal launchpad path, environment setup can run before the first turn, and partial launch failures bind the created thread instead of orphaning it.
- Improved messaging status cards with real backend metadata for usage, account, and rate-limit state, while redacting OpenAI account email outside direct messages.
- Made onboarding messaging setup safer by making Skip the default action and gating Continue behind the acknowledgement checkbox with clearer visual feedback.
- Added clearer Env action feedback in the composer with immediate Run-button spinner state, second-granularity live durations, and a short success-confirmation window.
- Added Codex and ACP parity gates that compare real captured turns against the shared agent-kit normalizers, including the resolved ACP tool path parity fix.
- Updated desktop runtime, production, development, Tiptap/ProseMirror, Vite, and agent-kit dependencies; hardened CI/test behavior and purged raw protocol captures from fixtures.

## v1.0.0-beta.25 - 2026-06-07

- Reworked ACP provider discovery around the shared agent-kit multi-install engine so Gemini, Grok, Kimi, and Qwen can find PATH installs, well-known install directories, and manual overrides through one consistent path.
- Rebuilt Settings -> AI Providers so Codex and ACP providers live in one screen, each ACP provider appears even when it is not installed, discovered installs can be pinned with Using/Use rows, manual paths work across providers, and providers can be disabled individually.
- Fixed ACP chat launch selection so the launched provider binary matches the install shown as Using in Settings and disabled providers are hidden from new-thread choices.
- Fixed Kimi Code mode handling so Kimi uses one ACP runtime-mode selector and no longer sends the legacy rejected `/yolo` command when the provider advertises its own modes.
- Fixed Gemini ACP recovery paths so failed launchpads can return to the editable draft, concrete Homebrew/user-bin executables are preferred, slow provider failures show visible waiting activity, and reloaded Gemini threads keep their real history.
- Improved ACP transcript reliability by keeping live tool activity in transcript order and adding local smoke/parity harnesses for real-agent ACP validation and the next normalizer migration.
- Moved shared Codex discovery, JSON-RPC, and ACP substrate toward published `@pwrdrvr` agent-kit packages while preserving release/license metadata.
- Fixed smaller desktop and release issues including skill catalog refresh after changes, latest-request token-usage labeling, onboarding profile graduation, release download stats, and the Electron 41.7.1 patch update.

## v1.0.0-beta.24 - 2026-06-06

- Fixed local Codex environment hydration so successful project setup can preserve non-secret toolchain environment values for future local Codex threads and environment actions.
- Improved terminal outcome notifications with short auto-close behavior, stale notification cleanup when a new turn starts, Show routing, and clearer project/thread context.
- Added profile-scoped persistence for the selected thread-list lens so PwrAgent reopens on the last-used Inbox, Created, or Directories view without first painting the default tab.
- Reduced renderer CPU from thinking scanner animations by moving scanner phase alignment into CSS animation delays instead of frame-by-frame root variable updates.
- Added release maintenance-branch support for future long-lived `releases/<major>.<minor>` patch trains, with CI and release metadata checks covering `releases/**`.
- Tightened Codex environment profile test isolation so CODEX_HOME assertions no longer leak through the real login-shell environment probe.

## v1.0.0-beta.23 - 2026-06-05

- Fixed Kimi Code ACP discovery so GUI-launched PwrAgent can find the default `~/.kimi-code/bin/kimi` install path and detect ACP support from the `kimi acp --help` exit code instead of brittle help text.
- Added a durable ACP capability freshness cache so opening Settings no longer launches every discovered ACP agent just to refresh capabilities and model lists.
- Improved hot renderer CPU diagnostics with per-core CPU percentages, Settings controls, bounded heap snapshot capture, and live profiler reconfiguration without an app restart.
- Added more preset thread reactions in the thread-list reaction picker.
- Switched desktop Codex App Server protocol usage to the published `@pwrdrvr/codex-app-server-protocol` package while keeping dependency boundaries intact.
- Fixed release packaging so the Lark Suite axios-range shim follows the deployed SDK version instead of silently breaking on SDK upgrades.

## v1.0.0-beta.22 - 2026-06-04

- Fixed native desktop approval notifications so the notification `Approve` action resolves the pending approval through the normal server-request flow, contributed by Serhii Novachenko (@serejja) in #637.
- Kept unsupported platforms on passive notification behavior while sharing approval decision mapping between renderer and notification approval paths.

## v1.0.0-beta.21 - 2026-06-03

- Added sub-thread grouping in the sidebar and real Codex thread forks, including same-worktree forks, managed-worktree forks, UI-only sub-thread launchpad creation, collapse state, and child ordering in thread lists.
- Added the foundation for Codex thread migration between profiles, with Settings -> Thread Management source selection, Copy/Move starts, replay validation, source archive safeguards, and main-process-only rollout path handling.
- Added bounded scrolling for long transcript code blocks and blockquotes so large outputs stay readable without stretching the entire transcript.
- Added a native File -> New Thread command with `CmdOrCtrl+N`, contributed by Serhii Novachenko (@serejja) in #628.
- Added sidebar masthead tooltips for Automations, Settings, and New Thread icon buttons, contributed by Serhii Novachenko (@serejja) in #627.
- Added hot renderer CPU diagnostics that can be enabled from Settings in packaged builds and writes profile-scoped `.cpuprofile` artifacts after sustained renderer CPU spikes.
- Fixed queued and review turn handling so queued blockers persist per thread, stale review Thinking/Stop state clears correctly, and failed or cancelled pre-start queued turns clean up visible pending UI.
- Fixed Codex terminal turn failures so failed turns surface in the transcript and bound messaging conversations instead of disappearing into logs.
- Fixed transcript and automation polish including markdown rendering for automation details, slash autocomplete reopening after query edits, copyable pull request URLs from thread-list chips, and dependency/update maintenance.

## v1.0.0-beta.20 - 2026-06-01

- Added Qwen Code as a first-class ACP backend with local discovery, configurable executable path, model/mode support, launchpad/runtime plumbing, and Qwen-specific permission handling.
- Added provider-native commands in the composer slash menu so ACP/Codex command shortcuts can be surfaced from the active backend while preserving local skill mentions.
- Added a messaging status controller popover with a master on/off switch, per-platform status rows, degradation details, and quick access to messaging activity.
- Added quit confirmation when Codex or ACP threads are active or queued, with a Settings -> General opt-out for operators who prefer immediate quit behavior.
- Improved turn reliability by queueing follow-up sends while a thread is thinking, stabilizing review turns, and preventing queued review dispatch races.
- Improved Codex Fast mode behavior by wiring the Fast checkbox to Codex's `priority` service tier, clearing stale service tiers when Fast is off, and keeping launchpad settings aligned with the submitted UI state.
- Improved Codex usage and transcript handling with image-token accounting, cached/uncached/reasoning token display, list-price estimates, reusable local image inputs, and stronger hydration for image turns.
- Improved environment actions with clearer spawn-failure diagnostics, stale-shell fallback behavior, terminal-ordered stdout/stderr output, stable live-output selection, and protocol-capture support.
- Fixed desktop usability issues including spellcheck context menus, copyable activity/error cards, clearer unavailable reasons when Codex is logged out, external Codex session filtering, generated Codex chat cleanup, image-only steering-card cleanup, and safer shutdown window lifecycle handling.
- Improved performance, packaging, and maintenance with lazy-loaded Settings/Onboarding screens, renderer vendor chunk splitting, Electron runtime repair, normalized profile log scoping, quieter background polling logs, and dependency updates.

## v1.0.0-beta.19 - 2026-05-30

- Added opt-in native attention notifications for background approval requests, user-input questions, and terminal turn completion/failure/cancellation, contributed by Serhii Novachenko (@serejja) in #578.
- Fixed onboarding wizard and Codex config warning overlay clickability while preserving draggable titlebar behavior, contributed by Serhii Kushch (@serhiikushch) in #588.
- Added the Grok CLI ACP backend with local discovery, custom path override, Default/Full Access control via `/always-approve`, Grok session-summary title updates, and canonical Grok transcript/backend labels.
- Hid the legacy direct-xAI AgentCore Grok backend behind an experimental flag and clarified that the Settings → Models Grok API key only applies to that experimental backend.
- Removed the misleading editable Codex profile strategy control from Settings → General while keeping onboarding replay inference for existing profile pairings.
- Improved desktop runtime dependency handling by separating Electron-adjacent Dependabot groups and adding a fallback that verifies and restores a runnable Electron binary after install.
- Updated Electron and development tooling dependencies, then restored the pinned runtime path required by CI and packaging.

## v1.0.0-beta.18 - 2026-05-26

- Added Agent-attached automation scheduling with interval, weekday, and weekly schedules, run history, startup reconciliation, manual runs, messaging delivery, and global Automations management.
- Added automation inspection tools for Agent threads so agents can inspect attached automations, recent runs, and captured run artifacts without injecting synthetic transcript context.
- Added Kimi Code CLI as a first-class ACP backend with local discovery, backend labels, launchpad/runtime plumbing, permission-mode handling, and serialized hidden control prompts for Full Access.
- Improved ACP transcript and history handling with metadata-only session rows, append-only rollout JSONL fallback history, provider `session/load` replay preference, thought/commentary streaming, and protocol capture coverage.
- Added an experimental setting to filter unrelated live transcript events so noisy background threads do not churn the selected thread session state.
- Moved the operator docs site out of this repo into `pwrdrvr/docs.pwragent.ai`, with screenshot capture tooling updated for the sibling docs checkout.
- Added docs screenshot capture coverage for onboarding wizard and LiveWorkRail.
- Updated production dependencies, including Tiptap, React, better-sqlite3, electron-log, AI SDK/xAI, Discord, Feishu, Slack, and Grammy.
- Fixed dependency hygiene with a `qs` security override for Feishu SDK, a Node v24-aligned `@types/node` pin, and minor dev-tool updates.
- Fixed the release workflow typecheck heap limit that caused the `v1.0.0-beta.17` prepare job to abort before publishing.

## v1.0.0-beta.17 - 2026-05-26

- Added Agent-attached automation scheduling with interval, weekday, and weekly schedules, run history, startup reconciliation, manual runs, messaging delivery, and global Automations management.
- Added automation inspection tools for Agent threads so agents can inspect attached automations, recent runs, and captured run artifacts without injecting synthetic transcript context.
- Added Kimi Code CLI as a first-class ACP backend with local discovery, backend labels, launchpad/runtime plumbing, permission-mode handling, and serialized hidden control prompts for Full Access.
- Improved ACP transcript and history handling with metadata-only session rows, append-only rollout JSONL fallback history, provider `session/load` replay preference, thought/commentary streaming, and protocol capture coverage.
- Added an experimental setting to filter unrelated live transcript events so noisy background threads do not churn the selected thread session state.
- Moved the operator docs site out of this repo into `pwrdrvr/docs.pwragent.ai`, with screenshot capture tooling updated for the sibling docs checkout.
- Added docs screenshot capture coverage for onboarding wizard and LiveWorkRail.
- Updated production dependencies, including Tiptap, React, better-sqlite3, electron-log, AI SDK/xAI, Discord, Feishu, Slack, and Grammy.
- Fixed dependency hygiene with a `qs` security override for Feishu SDK, a Node v24-aligned `@types/node` pin, and minor dev-tool updates.

## v1.0.0-beta.16 - 2026-05-23

- Added Linux Debian package release support for x64/amd64 and arm64, with stable latest-download aliases, manual package upgrades, desktop launcher integration, and published `SHA256SUMS`.
- Added ACP registry-backed desktop backends with allowlisted agent discovery, install records, Settings management, stdio runtime support, and hardened binary checksum/platform checks.
- Added ACP runtime mode selection in messaging flows so `/new` and bound-thread status cards expose discovered runtime modes and keep privileged modes gated.
- Added explicit backend/provider selection for messaging-created new threads, including `/new`, `/resume --new`, and New help actions.
- Added Telegram forum topic ownership so monitor fanout can create, bind, report permissions for, and safely clean up thread-owned topics.
- Surfaced Codex config trust warnings in the desktop UI with a Trust action for project-local config, hooks, and exec policy warnings.
- Surfaced subagent review/collaboration activity in transcripts, including spawned/waited agent status and returned agent output.
- Fixed long threads opening at the top and made Jump to latest land at the bottom in one click.
- Fixed messaging Full Access approvals so inherited Full Access can start cleanly while explicit escalation remains guarded.
- Fixed Workspace worktree handoff controls for non-git workspaces, composer inline-mode escape behavior, thread title hit targets, and repaired-mtime thread timestamps.
- Fixed Linux Debian metadata so package builds include the required project homepage.
- Fixed Linux packaging so electron-builder accepts the deployed Feishu SDK dependency tree after the root `axios` security override.
- Fixed the Linux desktop-entry packaging configuration that caused the `v1.0.0-beta.14` release workflow to fail before artifacts were published.

## v1.0.0-beta.15 - 2026-05-23

- Added Linux Debian package release support for x64/amd64 and arm64, with stable latest-download aliases, manual package upgrades, desktop launcher integration, and published `SHA256SUMS`.
- Added ACP registry-backed desktop backends with allowlisted agent discovery, install records, Settings management, stdio runtime support, and hardened binary checksum/platform checks.
- Added ACP runtime mode selection in messaging flows so `/new` and bound-thread status cards expose discovered runtime modes and keep privileged modes gated.
- Added explicit backend/provider selection for messaging-created new threads, including `/new`, `/resume --new`, and New help actions.
- Added Telegram forum topic ownership so monitor fanout can create, bind, report permissions for, and safely clean up thread-owned topics.
- Surfaced Codex config trust warnings in the desktop UI with a Trust action for project-local config, hooks, and exec policy warnings.
- Surfaced subagent review/collaboration activity in transcripts, including spawned/waited agent status and returned agent output.
- Fixed long threads opening at the top and made Jump to latest land at the bottom in one click.
- Fixed messaging Full Access approvals so inherited Full Access can start cleanly while explicit escalation remains guarded.
- Fixed Workspace worktree handoff controls for non-git workspaces, composer inline-mode escape behavior, thread title hit targets, and repaired-mtime thread timestamps.
- Fixed the Linux desktop-entry packaging configuration that caused the `v1.0.0-beta.14` release workflow to fail before artifacts were published.

## v1.0.0-beta.14 - 2026-05-23

- Added Linux Debian package release support for x64/amd64 and arm64, with stable latest-download aliases, manual package upgrades, desktop launcher integration, and published `SHA256SUMS`.
- Added ACP registry-backed desktop backends with allowlisted agent discovery, install records, Settings management, stdio runtime support, and hardened binary checksum/platform checks.
- Added ACP runtime mode selection in messaging flows so `/new` and bound-thread status cards expose discovered runtime modes and keep privileged modes gated.
- Added explicit backend/provider selection for messaging-created new threads, including `/new`, `/resume --new`, and New help actions.
- Added Telegram forum topic ownership so monitor fanout can create, bind, report permissions for, and safely clean up thread-owned topics.
- Surfaced Codex config trust warnings in the desktop UI with a Trust action for project-local config, hooks, and exec policy warnings.
- Surfaced subagent review/collaboration activity in transcripts, including spawned/waited agent status and returned agent output.
- Fixed long threads opening at the top and made Jump to latest land at the bottom in one click.
- Fixed messaging Full Access approvals so inherited Full Access can start cleanly while explicit escalation remains guarded.
- Fixed Workspace worktree handoff controls for non-git workspaces, composer inline-mode escape behavior, thread title hit targets, and repaired-mtime thread timestamps.

## v1.0.0-beta.13 - 2026-05-22

- Added transcript copy controls for full messages, code blocks, blockquotes, and launchpad error text.
- Added selected-thread project breadcrumbs, with a clickable thread title that scrolls the matching sidebar row into view.
- Fixed transcript wrapping for long inline and fenced-code lines.
- Added the first-run onboarding wizard, including theme/density setup, Codex profile model selection, optional messaging setup, paired PwrAgent/Codex profile provisioning, and replay support.
- Added bootstrap-mode startup so fresh installs and missing profile names no longer silently create or bind to the operator's existing `default` Codex profile.
- Added onboarding prerequisite checks for Codex CLI discovery and xAI API key setup, with Linux discovery paths and deferred Codex spawning while onboarding is incomplete.
- Fixed onboarding messaging setup so provider secrets start the runtime during the wizard, pairing can be approved inline, and Telegram pairing is more tolerant of whitespace and typo cases.
- Fixed queued-turn release handling to prevent duplicate queued turn submission.
- Fixed Linux auxiliary window menus and Linux onboarding startup behavior.
- Fixed empty thread panes and directory headers so window dragging/selection chrome behaves correctly.
- Added an Apple signing secret upload helper for release maintenance.

## v1.0.0-beta.12 - 2026-05-20

- Added a WCAG AA accessibility gate for the desktop renderer, including baseline fixes for composer autocomplete, sidebar tabs, resize controls, and transcript list semantics.
- Added IntelliJ IDEA and Warp autodiscovery for desktop application settings.
- Added Electron E2E coverage proving appearance theme and density updates broadcast across auxiliary windows.
- Improved LiveWorkRail expanded-diff scrolling so sticky file toggles pin flush to the rail header without a visual gap.
- Fixed environment setup transcript output so command/path/output text can be selected and copied while setup is still running.
- Enforced SQL and renderer color lint checks in CI.
- Patched dependency advisories by pinning updated `brace-expansion`, `ws`, and `protobufjs` resolutions.

## v1.0.0-beta.11 - 2026-05-19

- Added archived-thread settings with project/profile grouping, restored-thread filtering, and worktree restore handling.
- Added visible Codex environment setup and action-run failure diagnostics, including streamed command output, status anchors above the composer, dismiss controls, and safer stale-run cleanup.
- Added first-run profile bootstrap plumbing so new profiles can defer Codex thread loading until onboarding completes when the onboarding gate is enabled.
- Improved LiveWorkRail behavior with a working collapse chevron, merged summary title, sticky per-file diff headers, and real Electron E2E coverage for collapse behavior.
- Improved theme polish with renderer color-literal linting, light/dark token documentation, screenshot theme/density controls, synced appearance updates across auxiliary windows, and better light-theme titlebar contrast.
- Fixed compact-density skill chips so composer and transcript chips remain visible outside the thread list.
- Updated GitHub Actions dependency maintenance to focus Dependabot on major action bumps, including release/download-artifact and docs-site action updates.

## v1.0.0-beta.10 - 2026-05-18

- Added a live work rail above the composer that keeps active and last-turn plan, edited-files, and changed-files context visible without duplicating transcript rows.
- Added inline expansion for edited-file diffs in the live work rail, plus collapse and sidebar docking controls for the rail.
- Added a macOS Profiles menu and profile switching flow so profiles can be opened and managed from the app menu.
- Fixed git worktree and handoff operations so git commands run with the prepared desktop environment instead of a stale or incomplete process environment.
- Improved transcript ordering and file-change rendering coverage around live work, changed files, and wall-clock timestamp ties.

## v1.0.0-beta.9 - 2026-05-18

- Fixed Settings -> Updates so the prerelease channel displays the highest available semver version instead of whichever GitHub prerelease appeared first by publish order.
- Fixed a transcript ordering race where file-change activity like "Changed 1 file" could appear after later tool or assistant activity during fast event bursts.
- Improved live file-change transcript handling so repeated file deltas merge through the same session-state path as other optimistic activity.

## v1.0.0-beta.8 - 2026-05-17

- Added an update channel setting so the desktop app can check either the latest stable release or prerelease builds.
- Added light/dark/auto appearance controls and density variants, with shared theme bootstrapping across desktop windows.
- Added pinned and manually sorted directories in the sidebar, including navigation persistence, reorder controls, and context-menu shortcuts.
- Added Settings access from the macOS app menu and gated developer-only menu items behind a desktop setting.
- Tightened directory row spacing, sidebar scrolling, and pin-reorder affordances.
- Fixed Codex environment setup path handling so configured setup commands stay bounded to the intended workspace.
- Cleared the axios advisory set with a pinned dependency override.
- Updated the README and docs site with stronger download/docs calls to action, accessibility checks, figure captions, and PwrAgent branding.

## v1.0.0-beta.7 - 2026-05-17

- Added desktop auto-update restart banner plumbing so installed updates can surface an in-app restart prompt in builds after this bridge release.
- Improved updater state handling with preload, IPC, renderer, and E2E coverage for update download and restart flows.
- Fixed the About settings version display so the packaged app no longer repeats the version string.
- Added Open Graph and Twitter Card metadata to the docs site for cleaner social previews.
- Updated the repository GitHub Sponsors metadata.

## v1.0.0-beta.6 - 2026-05-16

- Moved the macOS release pipeline to a two-stage build where the prepare job runs tests, builds the signing input without Apple secrets, hashes the artifact, and hands it to a protected signing job.
- Scoped Apple signing and notarization secrets to the GitHub `apple-signing` environment so the final release job requires explicit environment approval before secrets are exposed.
- Kept Universal macOS packaging and the stable `PwrAgent.dmg` latest-download alias while exercising the isolated signing flow.
- Updated the release runbook and release skill with the new environment approval expectations for beta/stable desktop releases.
- Added Dependabot workflow and package update coverage, including pinned GitHub Action bumps for the release workflow.

## v1.0.0-beta.5 - 2026-05-16

- Switched the macOS release build to a Universal Apple Silicon + Intel package, with versioned Universal DMG/ZIP artifacts and a stable `PwrAgent.dmg` alias for latest-release website downloads.
- Added persistent composer draft recovery so previous draft text can be restored with the Up Arrow after navigation, reloads, and app restarts.
- Fixed release and license help links so About/Settings opens the PwrAgent release page and bundled license disclosures in branded app windows.
- Fixed profile-scoped directory filtering so workspace rows and scratch projects stay tied to the active PwrAgent profile.
- Fixed Codex environment setup commands so actions run from the thread workspace instead of the wrong directory.
- Updated docs for composer draft recovery, Universal release packaging, and the public latest-DMG download flow.
- Updated the release skill and release runbook to match the Universal macOS workflow and stable `PwrAgent.dmg` alias.

## v1.0.0-beta.4 - 2026-05-16

- Added PwrAgent and Codex profile management, including profile-scoped settings, Codex account email display, and faster default-profile startup.
- Added Codex environment setup controls so launchpads can surface, configure, and run repository setup commands before starting work.
- Hardened Codex binary discovery by rejecting stale or blocked Codex executables before launch and improving PATH hydration for desktop sessions started outside a shell.
- Added Feishu / Lark messaging support with inbound event handling, outbound formatting, credential validation, settings UI, status icons, and setup docs.
- Expanded messaging controls with Full Access shortcuts, a monitor command, mention-help new-thread shortcuts, a skills browser in status cards, resume reply reposting, and safer lease cleanup during shutdown.
- Improved workspace and navigation reliability around managed worktree labels, worktree directory consolidation, selected-thread read state, PR terminal refreshes, branch-drift handling, context rail hover behavior, and stale PR chips.
- Improved desktop ergonomics with a logs help window, source links that open at target lines, copyable thread metadata chips, safer pasted text and image labels, visible directory header controls, and refined launchpad setup output.
- Published the first docs.pwragent.ai docs site with desktop, settings, messaging, provider setup, rate-limit, streaming, and Codex usage guides.
- Strengthened release and CI reliability with Node 24 action updates, docs-site-only CI skipping, pinned ripgrep installation, pnpm supply-chain hardening, binary asset attributes, and screenshot post-processing.

## v1.0.0-beta.3 - 2026-05-12

- Rebuilt the beta.2 release contents after fixing the ASAR verification rule that incorrectly rejected LINE's runtime PNG brand icon.
- Added a Full Access confirmation dialog that explains filesystem, network, exfiltration, and supply-chain risks before switching a thread or launchpad out of Default Access.
- Added LINE as a first-class messaging provider with webhook signature verification, outbound rendering, attachment handling, credential testing, settings UI, status icons, and setup docs.
- Improved desktop review workflows by queueing `/review` starts during active turns, preventing helper-thread title sync, and making review result cards wrap long file paths with clearer severity badges.
- Improved transcript markdown rendering with dedicated table bubbles, content-aware table column profiling, horizontal overflow handling, and better layouts for review/findings tables.
- Fixed several desktop stability issues, including navigation refresh loops, queued-turn release timing, accepted branch-drift state, Codex app-server PATH hydration, Git discovery failures, and stale messaging state for archived threads.
- Added in-app changelog access from Settings and the Help menu, with `CHANGELOG.md` shipped in the Electron bundle.
- Added native macOS screenshot capture tooling for README-quality desktop screenshots from replay fixtures.
- Polished messaging visuals and behavior with Slack activity icons, context-rail-safe status indicators, clearer git discovery failure surfaces, and safer Telegram/archived-thread state cleanup.

## v1.0.0-beta.2 - 2026-05-12

- Added a Full Access confirmation dialog that explains filesystem, network, exfiltration, and supply-chain risks before switching a thread or launchpad out of Default Access.
- Added LINE as a first-class messaging provider with webhook signature verification, outbound rendering, attachment handling, credential testing, settings UI, status icons, and setup docs.
- Improved desktop review workflows by queueing `/review` starts during active turns, preventing helper-thread title sync, and making review result cards wrap long file paths with clearer severity badges.
- Improved transcript markdown rendering with dedicated table bubbles, content-aware table column profiling, horizontal overflow handling, and better layouts for review/findings tables.
- Fixed several desktop stability issues, including navigation refresh loops, queued-turn release timing, accepted branch-drift state, Codex app-server PATH hydration, Git discovery failures, and stale messaging state for archived threads.
- Added in-app changelog access from Settings and the Help menu, with `CHANGELOG.md` shipped in the Electron bundle.
- Added native macOS screenshot capture tooling for README-quality desktop screenshots from replay fixtures.
- Polished messaging visuals and behavior with Slack activity icons, clearer git discovery failure surfaces, and safer Telegram/archived-thread state cleanup.

## v1.0.0-beta.1 - 2026-05-11

- Moved the desktop release channel from alpha to beta after the latest dogfooding fixes.
- Expanded messaging with Slack support, pairing-code authorization, channel binding notifications, slow-mode handling, long-lived status callbacks, hot-applied runtime and authorization updates, startup bot/account metadata, and a redesigned mobile-first handoff branch workflow.
- Improved Codex and desktop workflow safety with auth profile mapping, local-mode fallback outside git repositories, safer handoff behavior that avoids rewriting rollout files, grouped profile scratch projects, and clearer branch-drift dialogs.
- Added navigation and workspace polish with recents thread pins, directory-scoped pinned threads, refreshed git and PR metadata, archive cleanup failure reporting, and transcript/composer spacing fixes.
- Updated distribution readiness with the placeholder `pwragent` npm package, MIT license metadata, generated third-party license disclosures, and release packaging checks that ship first-party and third-party license files.
- Hardened messaging and desktop edge cases around Telegram General topic routing, typing renewal, deferred new-thread failures, callback persistence, unbound callback cleanup, thread creation gating, empty-state layout, runtime tooltips, and thread name routing through the app server.

## v1.0.0-alpha.8 - 2026-05-08

- Fixed workspace handoff controls so directory/workspace migration is blocked while a thread has an active turn, including active turns reported by backend lifecycle notifications and messaging callbacks.
- Fixed new Codex thread startup so the first turn no longer sends a premature `thread/resume` before the initial rollout exists.
- Kept thread reactions synchronized across refreshes, multiple desktop instances, and legacy overlay-store read/write paths.
- Stopped repeated pull-request refresh loops during live Codex turns by coalescing in-flight refreshes and reusing fresh persisted results.
- Improved messaging settings contact lists with authorized contact labels, resolved display names, legacy authorized-ID preservation, stale lookup protection, and sanitized lookup labels.

## v1.0.0-alpha.7 - 2026-05-08

- Fixed GitHub CLI discovery for desktop sessions launched from Finder or the Dock by probing common install locations, supporting configured `gh` paths, and exposing validation controls in Settings.
- Added inline validation for Telegram, Discord, and Mattermost authorization IDs, plus copyable rejected actor and conversation IDs in Messaging Activity.
- Preserved queued mid-turn composer replies when navigating away from a thread and returning before the queued reply is sent or cleared.
- Streamlined release operations with reconstructed early changelog entries, direct maintainer release-metadata pushes, and post-build GitHub Release note updates.

## v1.0.0-alpha.6 - 2026-05-08

- Advanced the desktop v2 interface with new status tokens and iconography, redesigned settings screens, sticky directory headers, PR chips, thread reactions, and project-directory picker affordances.
- Expanded messaging with capability discovery, adaptive command rendering, a canonical help surface, bot-mention command aliases, Mattermost support, official provider icons, and clearer streaming-response guidance.
- Improved Codex execution safety with a single app-server process, queued permission-mode changes, explicit approval/sandbox policy propagation, and default-access workspace-write enforcement.
- Hardened messaging, settings, and transcript behavior with provider identifier validation, SQLite input-binding coverage, safer config persistence, Discord/Telegram shutdown fixes, transcript ordering tie-breaks, and reaction preservation on refresh.
- Strengthened release and CI operations with the redesigned DMG installer, release-skill squash-merge flow, broader pull-request CI coverage, and live agent-core smoke-test skipping when unrelated files change.

## v1.0.0-alpha.5 - 2026-05-04

- Fixed launchpad composer drafts so rich text formatting and intentional blank lines survive app restarts without compounding extra spacing.
- Added a guarded desktop release metadata check so release tags must match `apps/desktop/package.json` and `CHANGELOG.md` before signing and notarization begin.

## v1.0.0-alpha.4 - 2026-05-04

- Rebranded the desktop app from PwrAgnt to PwrAgent.
- Relocated desktop config and state under the PwrAgent home/profile layout backed by SQLite.
- Added optional streaming responses for hosted messaging providers.
- Fixed recent desktop regressions around worktree thread deduplication, Tiptap draft preservation, Better SQLite rebuilds, messaging startup logging, and worktree storage controls.

## v1.0.0-alpha.3 - 2026-05-03

- Added the custom desktop titlebar using the macOS `hiddenInset` window style.

## v1.0.0-alpha.2 - 2026-05-03

- Hardened remote messaging thread status flows.
- Hid the development-only runtime identity indicator in production desktop builds.

## v1.0.0-alpha.1 - 2026-05-03

- Fixed packaged-app startup issues that could leave the desktop window blank or prevent provider loading.
- Continued hardening the first release pipeline after the initial alpha packaging pass.

## v1.0.0-alpha.0 - 2026-05-03

- Added the first macOS arm64 desktop release pipeline with electron-builder packaging, signing, notarization, GitHub release publishing, and auto-update wiring.
- Added release runbooks and PwrDrvr LLC product metadata for the signed desktop app.
- Fixed release-test portability by avoiding a hard dependency on `rg` in the shell-command test path.
