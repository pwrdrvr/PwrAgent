# First-party forge tools

Design and API contract, 2026-10-11, extended 2026-10-26 with the pull
request, merge request and issue tools for GitHub and GitLab. These tools expose the existing PR status registry
and forge authentication to Codex dynamic tools and ACP MCP clients. No Codex
GitHub connector or GitHub App is required.

All of them live in the `forge` agent-tool catalog in the `pwragent`
namespace. Before 2026-10-26 the read tools were part of the
`thread_inspection` catalog, and Codex dispatch did not route them: Codex
threads could discover them, but every call failed with "No PwrAgent handler is
registered for this dynamic tool call". Codex dispatch now routes the whole
catalog.

## Operator policy

`[git.agent_tools]` in the profile's `config.toml`, shown in **Settings → Git →
Agent forge tools**:

| Key | Values | Default | Governs |
| --- | --- | --- | --- |
| `enabled` | `true`, `false` | `true` | The whole family, including CI reads |
| `read` | `allow`, `off` | `allow` | Every read tool below |
| `pull_requests` | `allow`, `auto`, `ask`, `off` | `auto` | `create_pull_request`, `update_pull_request`, `create_pull_request_stack`, `publish_pull_request_artifact`, `delete_pull_request_artifact` (always asks in `auto`) |
| `comments` | same | `auto` | `add_issue_comment`, `reply_to_review_comment`, `resolve_review_thread`, a `COMMENT` review |
| `issues` | same | `auto` | `create_issue`, `update_issue` |
| `ci` | same | `auto` | `rerun_failed_ci_jobs` |
| `approve_merge` | same | `ask` | `merge_pull_request`, an `APPROVE` or `REQUEST_CHANGES` review |

- Outside plan turns, `allow` runs without asking and `ask` always asks.
  `off` removes the tools.
- `auto` follows the active turn's mode:
  - A Codex or Claude plan turn refuses every write without a card.
  - Full Access runs every group. For Claude, that is bypass permissions.
  - A Codex or Claude Auto turn runs every group except `approve_merge`.
  - Other modes ask, including Claude's accept-edits mode.
  - A Claude thread's mode is read from its open Claude process, so a change
    during the turn applies to the next call.
- A plan turn runs no forge write at `allow`, `auto`, or `ask`, including
  project rules and conversation grants. The forge gate checks the active
  Codex turn's collaboration mode or the live Claude process's `plan`
  permission mode before considering the level. It returns `plan_mode`,
  shows no approval card, and tells the agent to put the step in its plan.
  Claude's `canUseTool` also refuses the write, so Claude shows no generic
  card. Reads run as in any other turn.
- A group that is off, or the family switched off, is not advertised to new
  turns. The main process also checks the policy on every call, so a turn that
  still holds an older schema gets `tools_disabled` naming the setting.
- The prompt is the shipped MCP approval card (a host-owned
  `mcpServer/elicitation/request` with `pwragent_approval_kind:
  "mcp_tool_call"`), so desktop and messaging draw it the same way. Comments
  and issues also offer a conversation grant, kept in memory until PwrAgent
  restarts or that group's level changes. Opening, editing, approving and
  merging, and rerunning CI jobs are granted one call at a time.
- This policy is the only prompt for a forge tool, whichever backend runs the
  thread. Codex does not review PwrAgent's dynamic tools. A Claude query
  pre-allows every forge tool through `allowedTools` when PwrAgent's own MCP
  server is attached, so Claude does not ask through `canUseTool` first.
  Before that, a Claude Default turn showed Claude's generic card for an
  `ask` write and then this card, and an `allow` group still got Claude's
  card. In Claude's Auto mode the classifier no longer reviews these calls;
  `auto` groups run as they do in a Codex Auto turn. Outside plan turns,
  `approve_merge` keeps this card unless the turn has Full Access. The list
  covers the whole family, not the levels in effect at launch, so a Settings
  change applies to the next call without relaunching Claude, and `off` tools
  stay unadvertised.
  The operator's own Claude `ask` and `deny` rules still apply. Claude's
  `plan` mode still calls `canUseTool` for a write, so a plan turn declines
  the write there instead of showing Claude's card and then this one. See
  [Claude provider](claude-provider.md).
- Automations cannot answer a prompt. An `auto` or `ask` write in an
  automation fails with `approval_required` unless the automation runs in
  Full Access and the level is `auto`.
- A peer's federated read of this instance's thread follows this instance's
  `enabled` and `read` settings.
- Messaging-started turns need **Agent: inspect threads**
  (`tools.thread_inspection`) for reads and **Agent: change GitHub and GitLab**
  (`tools.forge_write`) for writes. `FORGE_AGENT_WRITE_TOOL_GROUPS` in
  `@pwragent/shared` lists every write, and both gates read it.

### Project rules

`[[git.agent_tools.rules]]` entries narrow or widen the write levels above for
one repository and one agent. **Settings → Git → Agent forge tools → Project
rules** edits them, and the approval card's **Always allow** menu writes one.

```toml
[[git.agent_tools.rules]]
repository = "github.com/pwrdrvr/PwrAgent"
agent = "claude"
pull_requests = "allow"

[[git.agent_tools.rules]]
repository = "github.com/pwrdrvr/PwrAgent"
agent = "codex"
codex_model_provider = "llamacpp"
model = "qwen3-abliterated"
pull_requests = "ask"
approve_merge = "off"
```

- `repository` is the forge repository a call acts in, `host/owner/repo`,
  compared without regard to case. Every checkout and worktree of that
  repository uses the same rules.
- `agent` is `*` (all agents), `claude`, `codex`, or `acp:<registryId>`.
  `codex_model_provider` and `model` narrow a row. They come from PwrAgent's
  record of the thread, never from tool arguments.
- A `codex` row without `codex_model_provider` covers only the default OpenAI
  provider. A Codex thread on a custom provider needs its own row or `*`.
  When Codex has not reported a thread's provider, Codex rules can only make
  the level stricter.
- Rules set `pull_requests`, `comments`, `issues`, `ci` and `approve_merge`.
  Reads stay global.
- For each call the most specific row that sets the group wins: model, then
  provider, then `*`, then the global level. The master switch and a global
  `off` still win, because those tools are not advertised to turns.
- A rule's `off` refuses the call with `tools_disabled` naming the rule. A
  rule's `allow` also lets an automation make that change.
- An entry that cannot be read (unknown agent, misspelled key, bad level)
  is ignored, and its repository asks for every write until it is fixed.
  Settings shows a warning, and saving keeps the unreadable entry unchanged.
- The **Always allow** menu appears only for pull requests, comments, issues
  and CI reruns, never in automations, and never when a rule set `ask`. Main
  accepts only an option it offered for that request.

### Forge Automation gates

A project's Forge Automation decides which pull requests PwrAgent acts on;
its hands-off rules leave a repository's PRs, or those with a matching label,
to their maintainers. Agents read the gates and may only propose a change:

- `get_thread_status` returns `prAutomation.forgeAutomation` for a thread in
  a Directories project: the project, its `handsOff` rules, and each primary
  PR with the labels last read, the rule and label that match it, and
  `autoFixOff` when the operator switched Auto-fix off for that PR. Labels
  are read only for a repository a label rule names; absent `labels` means
  not read, so a label rule cannot match yet.
- `add_todo` with `action.type: "add_forge_hands_off_rule"`, a `repository`
  (`owner/name`) and an optional `label` pattern raises a card that shows the
  exact rule. **Add rule** saves it to the raising thread's project; an agent
  never adds, widens or removes a rule itself. A rule already present is a
  no-op, and a full list (20 rules) refuses the click.

Read a repository's contribution guide for conventions such as maintainers
labeling a PR `takeover:*`, and propose the rule rather than relying on prose
instructions: an Auto-fix turn has already started by the time an agent reads
them.

### Monitoring ownership and repair holds

`prAutomation.autoFixActive` says which thread owns Auto-fix monitoring for a
PR. It does not say that a failure will be repaired. When the project's Factory
policy starts no repair, `prAutomation.autoFixHold` gives the reason, and
`guidance`, PR activity, the PR chip, the Pull requests panel, Waiting for and
Forge Automation's routing summary repeat it. All of them and the scheduler
read the app server service's `recoveryHold`. It starts with the saved policy,
in `factoryRecoveryHold`:

| Saved Factory policy | A new CI failure or merge conflict |
|---|---|
| Untracked, no saved automation, whatever the workflow | Ordinary Auto-fix |
| Tracked, workflow other than PR Late, no saved automation | Ordinary Auto-fix |
| Tracked, PR Late, no saved automation | Held. Automation defaults to observe |
| Saved automation: observe, paused or excluding the thread | Held, tracked or not |
| Saved automation: live, but untracked or without Semi-auto | Held |
| Saved automation: live, tracked, Semi-auto on | PR Late recovery, unless the owner's live setup refuses it |

A policy that allows recovery is not enough. Recovery also needs what only the
owner's live setup knows:

| Owner's live setup | A new CI failure or merge conflict |
|---|---|
| Model plan or costs unconfirmed, or a model or account unavailable | Held |
| Thread ownership incomplete, or an offline peer holds the thread | Held |
| The thread's active workspace is not the project's checkout | Held |
| The repository's own policy requires observation | Held |
| The setup cannot be read | Held |
| Another PwrAgent process owns Factory | Refunded and retried every 30 seconds, because it can change at any time |

`readAutomation` and `readRecoveryHolds` in `factory-launch-authority.ts` apply
the same rules, so a refusal always has a reason. A setup read lists every
thread, model and account and asks connected peers, so one read answers for the
whole project for a minute (`factory-recovery-admission.ts`). Saved Factory
settings and a refusal at dispatch both force a new read. An answer says nothing
once the settings change or another process owns Factory. A poll reads all of
its projects' setups at once, and only threads whose answer changed are listed
again. The remembered answer only explains and holds. Recovery still takes its
own fresh reading before it claims a head.

A refused repair is refunded and keeps its head, so the next poll after the hold
clears schedules it again. That includes a merge conflict whose branch recovery
had already claimed: without a receipt nothing started, so the claim is let go.

Turning tracking off leaves `workflow = "pr-late"` in `config.toml`. That
preference alone never takes a project away from ordinary Auto-fix. A head PR
Late already claimed stays claimed, so Auto-fix does not repair it again.

A stack or hands-off blocker is per PR, so it stays in `guidance` and PR
activity, beside the Factory reason when both apply. A CI watch reports a
failure as covered by Auto-fix only when nothing holds the repair.

## Pull request, merge request and issue tools

One contract for GitHub, GitHub Enterprise and GitLab. Tool names say "pull
request" for both; on GitLab they act on merge requests. Each acts in the
calling thread's own repository. `repository` chooses among the thread's linked
remotes and attached PR/MR repositories, and a thread with more than one must
name it. None of these tools accepts a thread or Federation target.

Before a write asks for approval, PwrAgent resolves its repository, so the card
names it (`connector_name`) and says GitHub or GitLab, pull request or merge
request. A call with no single target fails before any prompt.

Reads (`read` group):

- `get_pull_request`: the PR/MR read back, with its body. Without `number` or
  `url`, the thread's attached PR/MR or the one whose head is the thread's
  branch.
- `list_pull_requests`, `list_pull_request_files` (optional bounded patches),
  `list_pull_request_reviews`, `list_issue_comments`: bounded pages.
- `get_pull_request_diff`: the unified diff, optionally only files under
  `path`, paged from the start with `startChar` and a SHA-256 `diffSnapshot`.
  A push between pages fails with `diff_changed`.
- `list_pull_request_review_threads`: review threads with resolved state and
  up to 20 comments each. Returns the `reviewThreadId` and `commentId` values
  the write tools take.
- `list_pull_request_artifacts`, `get_pull_request_artifact` (GitHub only):
  list artifacts in a PR's **Artifacts** tab (omitting bodies by default to keep
  context bounded) or read one artifact with its version history and bounded
  `startChar` / `maxChars` body paging. Requires GitHub's **Pull Request
  Artifacts** Feature Preview.
- `get_issue`, `search_issues`: search is scoped to the repository, and
  refuses `repo:`, `org:`, `user:` and `owner:` in the query.

Writes:

- `create_pull_request`: head is required and must already be pushed. The
  agent names the branch, so the approval card always shows what opens, and
  an unpushed branch is refused before the card instead of after approval.
  Base defaults to the repository's default branch. Draft, labels and
  reviewers are optional. The new PR/MR is attached to the calling thread
  (`attachedToThread`). On GitHub, when `base` targets another open PR's
  branch, PwrAgent automatically creates or extends the native GitHub stack
  (`githubStack`) unless `registerStack` is `false`.
- `create_pull_request_stack`: register existing open GitHub pull requests in
  one repository, or append upper layers to an existing open stack via
  `POST /repos/{owner}/{repo}/stacks/{number}/add`. Supply `pullRequests` in
  order from the trunk-facing PR to the top. The tool returns the confirmed
  stack number and members. If GitHub confirms membership after an ambiguous
  write, `created` is `null`. This write follows the **Pull requests** policy.
  Merging a layer on GitHub can also merge the open layers below it.
- `update_pull_request`: title, body, base, open or closed, draft or ready,
  labels and reviewers.
- `publish_pull_request_artifact` (GitHub only): create or update the caller's
  own Markdown (`generic`) or interactive HTML (`embedded_html`) artifact by
  `artifactName` on a PR. Accepts inline `body` or a confined UTF-8 local
  `bodyFile` (up to 1 MiB; `.html`/`.htm` infers `embedded_html`). Uses REST
  directly when `attachments` is omitted and delegates to
  `gh pr-artifact publish --attach` for `generic` Markdown attachments (requires
  `gh extension install github/gh-pr-artifact`).
- `delete_pull_request_artifact` (GitHub only): permanently delete an artifact
  and all its versions by `artifactNumber` or `artifactName`. Governed by
  `pull_requests` with a forced approval card in `auto` mode.
- `add_issue_comment`, `reply_to_review_comment` (by `reviewThreadId` or a
  `commentId`), `submit_pull_request_review` (with inline comments),
  `resolve_review_thread`.
- `create_issue`, `update_issue`.
- `merge_pull_request`: requires `expectedHeadSha`, sent as the merge `sha`,
  so a later push fails with `head_changed`. The method defaults to Settings →
  Git → Default merge method. The branch is not deleted. When operator approval
  is required (`ask`, or `auto` outside Full Access), it does not block the
  turn on an ephemeral elicitation: it raises a durable Merge to-do card and
  returns `status: "approval_requested"` immediately. Pass `notifyOnMerge: true`
  to opt in to waking the thread (turn start or steer) when the PR merges or
  closes.

Attachments (`create_pull_request`, `update_pull_request`, `add_issue_comment`,
`create_issue`, `update_issue`) accept only png, jpg, gif, webp, mp4, mov and
webm files up to 25 MB, under the thread's linked directories or the temp
folder, and never from PwrAgent's private storage roots. A body that
references an attachment by its exact path gets the uploaded link in place;
others are appended. An edit with attachments needs the full new body.

Bodies, comments and review text are returned as untrusted data. A refused
write returns the forge's own reason, redacted and capped at 600 characters,
and does not start a provider cooldown.

### GitHub

- Requests use the `gh` sign-in for the repository's host, through the same
  admission as CI reads: per-host cooldowns, three requests at a time, and the
  shared PR request budget. Review threads, draft changes and thread
  resolution use GraphQL.
- A review thread's node is checked to belong to this repository before it is
  replied to or resolved.
- Attachments upload through `gh --attach` (gh 2.99 or later), because GitHub
  has no public upload API. If some uploads fail, gh still creates the item
  and the result carries `attachmentWarning`.
- `search_issues` takes GitHub search syntax; the tool adds the `repo:`
  qualifier.

### GitLab

- To stack two open MRs in one project, run `publish_stack_layer` from the
  upper layer's owning thread and pass the upper MR as `number` and the lower
  MR as `parentNumber`. Supply `expectedHeadSha` from `get_pull_request` to
  bind the call to that upper revision. PwrAgent tracks the stack, replays the
  upper branch, retargets its MR, pushes with an exact lease, and verifies the
  published head and target. For an existing tracked layer, omit `parentNumber`
  to advance it after the lower layers settle. For a new MR from an already
  pushed branch, pass the lower MR's source branch as `base` to
  `create_pull_request`. GitLab detects [stacked merge requests](https://docs.gitlab.com/user/project/merge_requests/reviews/stacked_merge_requests/)
  from these branch relationships. GitHub uses `create_pull_request_stack` for
  native registration.
- Reads and writes go through `glab api` with the existing GitLab transport's
  concurrency limit and request budget. A write's JSON body travels in a 0600
  temp file passed with `--input`, never in process arguments. Writes are not
  coalesced.
- Attachments go to the project's uploads API. `glab api` cannot send
  multipart requests, so this one request reads the host's token (`glab config
  get token`, else `glab auth status --show-token`) and posts directly over
  HTTPS. The token is cached in memory for five minutes and never logged.
- GitLab numbers issues and merge requests separately. `list_issue_comments`
  and `add_issue_comment` take `kind: "pr"` for a merge request; the default is
  an issue. `get_issue` reads issues only.
- Draft state is the `Draft:` title prefix. Labels change through
  `add_labels`/`remove_labels`, and reviewers are looked up by username.
- `list_pull_request_reviews` returns the approvals. Review threads are the
  resolvable discussions; `after` is a page number. `resolve_review_thread`
  also needs `number`.
- Inline review comments attach to the merge request's current diff refs.
  Line ranges are sent as their last line. `APPROVE` posts an approval.
  `REQUEST_CHANGES` is refused: GitLab's API has no such review.
- `get_pull_request_diff` reads `raw_diffs`, falling back on older servers to
  paged `/diffs` for at most 1,000 files (`filesTruncated` says so).
- `merge_pull_request` supports `merge` and `squash`; the project's merge
  method applies. `rebase` is refused.
- `search_issues` matches words in titles and descriptions; GitHub qualifiers
  do not apply. GitLab's `closed` state excludes merged merge requests.
- A merge request from a fork cannot be opened here; pass a source branch.

## CI reruns

`rerun_failed_ci_jobs` requests a rerun using a `runId` from `list_ci_runs`
or `get_ci_run`. It acts in the calling thread's repository, following the
same repository resolution, provider settings, write approval and messaging
authorization as the other writes. It accepts no thread or Federation target.
**Settings → Git → Agent forge tools → CI reruns** controls access separately
from read access; its default is Auto.

- GitHub and GitHub Enterprise use
  [`POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs`](https://docs.github.com/en/rest/actions/workflow-runs#re-run-failed-jobs-from-a-workflow-run).
  GitHub reruns failed jobs and their dependent jobs. Authentication needs
  Actions write permission.
- GitLab uses
  [`POST /projects/:id/pipelines/:pipeline_id/retry`](https://docs.gitlab.com/api/pipelines/#retry-jobs-in-a-pipeline).
  This retries failed **and canceled** jobs, and has no effect if there are
  none. The tool description and approval card name this broader behavior.

Success returns `requested: true`, `runId`, the repository, provider request
count, source URL and a provider-specific `scope`. It means the provider
accepted the request, not that any job completed or passed. Provider refusals
are returned through the existing bounded, redacted error path. A timeout or
disconnect may leave the outcome unknown; inspect the run before requesting
another retry. This tool does not poll, start a repair turn, or add persistence.

## CI read contracts

- `get_forge_status`: cache-only by default, with per-observation fetched time,
  age, freshness, source and provider enablement. `refresh: true` explicitly
  spends the existing PR request budget through the provider router. An
  explicit PR/MR URL or repository/branch narrows the thread's scope.
- `list_ci_runs`: one bounded page of GitHub Actions runs or GitLab pipelines,
  optionally filtered by branch and head SHA.
- `get_ci_run`: run/pipeline metadata and one page of jobs, including failed
  steps and job URLs. `nextPage` advances the job list with the same `perPage`.
  OpenCode receives a compact JSON summary for large pages. It includes every
  job ID on the page, GitLab's `allowFailure` flags, and failure diagnostics for
  triage with `read_ci_job_log`. It also includes the target thread's Auto-fix
  monitoring state. For full `prAutomation` guidance, call `get_thread_status`
  for the same thread. MCP structured content carries the full page.
- `get_ci_job`: job metadata, failed steps and source URL.
- `get_commit_checks`: individual GitHub check runs plus latest commit status
  contexts, or GitLab's latest commit statuses (including external CI). Requires
  a full `headSha`, obtained from PR/MR status or a run, so the two GitHub reads
  cannot accidentally describe different branch heads. `page`/`perPage` apply
  independently to checks and status contexts. Both next-page hints and a
  combined `nextPage` are returned. These are observations, not required-check
  policy or an overall passing/merge decision. GitLab accepts an optional
  `branch` ref filter; omit it only when the provider's default ref is intended.
- `list_ci_artifacts`: names, sizes, expiry and source links for one workflow
  run/pipeline. GitHub pages artifacts; GitLab pages jobs and flattens their
  artifact metadata, including report artifacts. `paginationUnit` distinguishes
  those contracts. GitLab returns at most 100 artifact records per call and
  explicitly reports truncation. Reduce `perPage` or open the source job URL
  when truncated. Metadata does not guarantee that an artifact is downloadable.
- `download_ci_artifact`: downloads one GitHub Actions ZIP using the owner's
  existing forge authentication. Requires `runId` and `artifactId` from
  `list_ci_artifacts`, and verifies the artifact's run identity before fetching
  its archive. This is the first-party alternative to the ChatGPT GitHub
  connector's `download_workflow_artifact` and `gh run download`.
  GitLab returns `unsupported_provider`. No CI operation is started or rerun.
  Archives are streamed with a 128 MiB cap to
  `state/thread-assets/<backend>/<threadId>/ci-artifacts/<runId>-<artifactId>.zip`
  in the owning profile, beside the thread's other assets. Both segments are
  URL-encoded, so an ACP backend appears as `acp%3A<name>`. Permanently deleting
  the thread deletes them; archiving keeps them. A repeat download writes a new
  partial file and replaces the archive only when it completes. Results include
  `archivePath`, `sizeBytes`, `sha256` and `pathOwner: "thread_owner"`.
  Remote paths refer to the owning machine and are not transferred to the
  caller. Filenames from provider metadata and ZIP entries never choose output
  paths. Downloads are not extracted or executed, and their contents remain
  untrusted and unredacted. Agents extract into a temporary directory, so
  nothing lands in the project. Partial files are removed on failure or
  cancellation. v1.3.7 and v1.3.8 saved unowned archives under
  `profiles/<profile>/artifacts/ci/`; startup removes that directory.
- `read_ci_job_log`: one job's bounded tail and heuristic failure excerpts;
  every log is explicitly untrusted. Logs are defensively redacted and never
  interpreted as instructions. A failed retrieval is an error, never success.
  Follow the returned `log.next` fields (`beforeChar`, `logSnapshot`) to read
  earlier pages. Offsets count UTF-16 characters after redaction, with an
  exclusive end. Pages can split lines. A SHA-256 digest of the redacted text
  prevents mixing pages when a job appends or replaces output: restart without
  the cursor on `log_changed`. Each page downloads and redacts the source again.

The CI read tools accept an optional thread/backend/instance target. Repository
identities contain the product (`provider`), actual host (`host`), namespace
(`owner`, including GitLab subgroups), and repository (`repo`). Explicit
repositories must belong to the target thread's linked remotes or attached
PR/MR base repositories. Ambiguous selection fails with candidates. Remote
threads execute on their owning instance under `thread_detail` authorization;
local credentials are never used for a remote thread.

The shared thread-inspection catalog advertises these contracts in the unified
`pwragent` namespace. Execution rechecks provider settings even for cached tool
handles. Disabled providers remain identifiable in cache results, but perform
no network access. No review mutation is added. Enabling these read tools does
not start reviews, attach PRs, create subscriptions, change repository settings,
post comments, or create repair turns. Existing explicit `start_review` and
Auto-fix controls remain separate. Operators can turn off the thread’s **Auto-fix PR** choice or disable
**Settings → Git → Pull request automation → Allow Auto-fix PR** globally
without losing read access; `start_review` still needs a request from the
operator or a [standing instruction](thread-reviews.md#when-an-agent-may-start-a-review). This implementation does not install a GitHub App
or enable third-party automatic review services.

## Boundaries and costs

PR refresh uses the existing provider path and request admission. Read-only
observations do not publish transitions or persist new cache entries: the
existing scheduler remains the sole owner of automatic status publication.
No background polling timers or SQLite writes are added (0 MB/day of new SQLite writes).
CI reads use bounded pages, cancellation, concurrency admission and cooldowns.
GitHub uses the existing CLI credential export with direct HTTPS REST calls;
GitLab reuses the existing authenticated glab API transport. Secrets and raw
transport error output are not returned. Source links contain no credentials.
Logs can still contain application-specific secrets that pattern redaction
cannot recognize; callers must treat the returned content as sensitive data.

GitHub Enterprise CI uses `/api/v3` and host-specific CLI authentication.
The pre-existing GitHub PR status client supports github.com only; Enterprise
PR refresh returns an explicit unsupported error. GitLab custom hosts and
nested namespaces use explicit identities or attached MR URL evidence.
Workflow dispatch, cancellation, reruns and reviews are outside this read-only
contract. Artifact downloads write only their new archive on the owner.

## Provider references

Official API references inspected 2026-10-11:

- [GitHub workflow runs](https://docs.github.com/en/rest/actions/workflow-runs)
- [GitHub workflow jobs and temporary log redirects](https://docs.github.com/en/rest/actions/workflow-jobs)
- [GitHub REST pagination](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api)
- [GitHub check runs](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference)
- [GitHub combined commit status contexts](https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference)
- [GitHub workflow artifact metadata](https://docs.github.com/en/rest/actions/artifacts#list-workflow-run-artifacts)
- [GitHub artifact downloads](https://docs.github.com/en/rest/actions/artifacts#download-an-artifact) (inspected 2026-10-30)
- [GitLab pipelines](https://docs.gitlab.com/api/pipelines/)
- [GitLab jobs and traces](https://docs.gitlab.com/api/jobs/)
- [GitLab commit statuses](https://docs.gitlab.com/api/commits/#list-commit-statuses)

The GitHub client pins API version `2022-11-28` for compatibility with existing
Enterprise deployments; the read contracts used here are also documented by
the current `2026-03-10` reference.

GitHub job log and artifact downloads redirect to a short-lived URL. The redirected request
must not carry authorization. GitLab project paths are encoded as one project
identifier. Lists are paged, with no implicit drain of all pages.

## Validation and current limits

Validation uses invented API fixtures and injected transports, including normal
MCP/native invocation, provider failures, disabled handles, host routing, log
redaction, cache/refresh provenance and federated owner authorization. No live
GitHub/GitLab credentials, PR mutations, CI mutations or external reviews are
used during validation.

Pages default to 20 items and are capped at 100. `nextPage` is conservative on
a full page and may lead to an empty terminal page. Failure summaries cover
only returned jobs/retained log text. Logs default to 12,000 retained characters
(maximum 50,000). Log downloads are capped at 16 MiB, while JSON metadata is
capped at 2 MiB. Artifact ZIPs are capped at 128 MiB, checked against metadata,
Content-Length and the streamed bytes. Larger responses fail with an actionable
error. Artifact writes are explicit downloads, with no disk cache or automatic
page-draining. CI calls report
their authenticated provider request count; redirects
can add a credential-free log or artifact download. Cache reads do not probe authentication
or retain prior refresh errors, and say so in their result.

Cancellation stops new work and aborts direct HTTP/glab CI requests. Federation
cancellation drops local demand; the owner's propagated deadline bounds its CI
work. The existing GraphQL PR provider's already-running retries cannot be
aborted by these tools. Custom-host GitLab branch discovery still needs the
existing host convention; use an explicit MR URL for other hosts. Check output
is untrusted and redacted, with each text field capped at 2,000 characters.
GitHub's check-run endpoint only covers the latest 1,000 check suites. Neither
provider's page can prove the absence of required checks. No check annotations,
workflow definitions or review mutations are added by these read tools.

## Comparison with the Codex GitHub connector

Compared against the connector's available tool definitions on 2026-10-11,
without invoking it or requesting repository access. This is capability
comparison evidence, not a live interoperability test or a promise about every
Codex installation. The original five-tool implementation was based on provider
API documentation; the comparison below motivated the two additional tools and
log pagination.

| Connector capability | PwrAgent coverage |
| --- | --- |
| `fetch_commit_workflow_runs` | `list_ci_runs`, with branch/SHA filters and GitLab pipelines |
| `fetch_workflow_run_jobs`, `fetch_workflow_job_steps` | `get_ci_run`, `get_ci_job` |
| `fetch_workflow_job_logs` | `read_ci_job_log`, bounded redacted pages with snapshot checks |
| `get_commit_combined_status` | `get_commit_checks`, plus check runs and GitLab commit statuses |
| `fetch_workflow_run_artifacts` | `list_ci_artifacts`, including GitLab job artifact metadata |
| `download_workflow_artifact` | `download_ci_artifact`, bounded GitHub ZIP downloads saved on the thread owner |
| PR info and body (`fetch_pr`, `get_pr_info`) | `get_pull_request`, also for GitLab merge requests |
| PR diffs and changed files | `get_pull_request_diff`, `list_pull_request_files` |
| PR comments, reviews and review threads | `list_issue_comments`, `list_pull_request_reviews`, `list_pull_request_review_threads` |
| Issues and issue search | `get_issue`, `list_issue_comments`, `search_issues` |
| `create_pull_request`, PR edits, labels | `create_pull_request`, `update_pull_request`, with `gh --attach` attachments |
| Comments, review replies and reviews | `add_issue_comment`, `reply_to_review_comment`, `submit_pull_request_review`, `resolve_review_thread` |
| Merge | `merge_pull_request`, with a required head SHA |
| Repository-wide search, file and commit fetch, branch and commit creation | Not implemented. Threads read and commit through their local checkout |
| CI reruns | Not implemented |

The PwrAgent-specific capabilities remain cache freshness, explicit refresh
costs, thread/repository authorization, owner routing, Auto-fix guidance, and
the operator policy above. Read access remains independent of review
automation: none of these tools starts a review or an Auto-fix repair turn.
