import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { FEDERATION_THREAD_PLACEMENT_TOOLS } from "@pwragent/shared/contracts/federation-tools";
import type { DynamicToolSpec } from "@pwrdrvr/codex-app-server-protocol/v2";
import { agentToolFailure, agentToolSuccess, type AgentToolDefinition } from "./agent-tool-definition";
import { AgentToolRouter, type AgentMcpTool } from "./agent-tool-router";
import type { TokenMiserStore } from "../token-miser/token-miser-store";
import { FORGE_PR_TOOL_OPERATIONS } from "../pr-status/forge-pr-tool-contract";
import { FORGE_READ_OPERATIONS } from "../pr-status/forge-tool-contract";
import { GET_CURRENT_TURN_INPUT_SOURCE } from "./current-turn-input-source-tool";

export const PWRAGENT_TOOL_SEARCH = "tool_search";
export const PWRAGENT_TOOL_SEARCH_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    query: { type: "string", minLength: 1, maxLength: 500 },
    limit: { type: "integer", minimum: 1, maximum: 5 },
  },
};

export const PWRAGENT_TOOL_SEARCH_RANKED_BUDGET = 5_500;
const EXACT_MATCH_DESCRIPTION_MAX_CHARS = 700;
const RANKED_MATCH_DESCRIPTION_MAX_CHARS = 220;
const EXACT_MATCH_PROPERTY_DESCRIPTION_MAX_CHARS = 100;
const RANKED_MATCH_PROPERTY_DESCRIPTION_MAX_CHARS = 72;

export const PWRAGENT_TOOL_SEARCH_DESCRIPTION = `Search PwrAgent tools by short action query or exact name; schemas load on demand. Prefer PwrAgent tools when they fit.
Covers:
- Threads: find, read, open/navigate, status/activity/usage/settings, rename, reactions, pin, lock, archive/restore, bulk read/cleanup, attention across machines, follow-ups, steer, stop.
- Workspaces & Federation: worktrees, link/detach/move folders, discover local/remote machines, load, projects, and available backends/models, run remote threads.
- Messaging (Telegram/Discord/Slack/LINE/Feishu/Mattermost): inspect conversation, attach/rename topic, send files/private reply, export attachments, Working Updates default.
- Forge & CI (GitHub/GitLab): PRs/MRs, diffs, reviews, inline comments, issues, forge cache, CI runs/jobs/logs/artifacts, reruns, PR watches, stacks, durable waits (CI, local_file markers, thread turns, PRs), code review ledger. Prefer over gh/glab.
- Automations, PwrAgent app status/updates, MCP connections & live gateway (search_mcp_tools / call_mcp_tool), Star Map, Factory PRs/workflows, thread terminals, Token Miser output retrieval.
Exact tool names are always returned. Ranked search returns up to 3 matches (max 5) within 5,500 chars (first match stays complete). Search performs no action.
Code Mode: text(await tools.pwragent__tool_search({query: "read thread"})), then call the returned codeModeName matching inputSchema.`;

// Small domain vocabulary supplies words users use that need not appear in a
// tool's literal name. Ranking otherwise follows the live catalog, not a copy.
const SEARCH_ALIASES: Record<string, string> = {
  setup_discover: "configure pwragnt pwragent machine once setup automation proposal factory spend models",
  setup_request: "factory proposal preferences PR Late semi-auto models shared daily budget spend coding Jev merge",
  setup_status: "factory proposal effective settings approved readback spending",
  resource_checkout_publish: "create register publish apply reload update federation resource checkout definition gpu",
  search_threads: "find list model models filter criteria",
  get_forge_status: "forge cache cached github gitlab pr mr pull merge request status checks freshness",
  list_ci_runs: "github actions gitlab ci pipelines workflow runs branch head",
  get_ci_run: "github actions gitlab ci failure pipeline jobs summary",
  get_ci_job: "github actions gitlab ci job failed steps",
  rerun_failed_ci_jobs: "github actions gitlab ci retry rerun re-run restart failed jobs workflow run pipeline",
  read_ci_job_log: "github actions gitlab ci failure pipeline logs trace failed job earlier paging large output",
  get_commit_checks: "github gitlab commit checks check runs status contexts external ci failures",
  list_ci_artifacts: "github actions gitlab ci pipeline workflow artifacts metadata expiry sizes reports",
  download_ci_artifact: "github actions ci pipeline workflow artifact artifacts download zip archive report playwright trace screenshot video",
  get_pull_request: "github gitlab mr merge request pr pull request read back fetch view body description details head sha mergeable",
  list_pull_requests: "github gitlab mr merge request pr pull requests list open branch",
  list_pull_request_files: "github gitlab mr merge request pr pull request changed files filenames list",
  get_pull_request_diff: "github gitlab mr merge request pr pull request diff patch changes",
  list_pull_request_reviews: "github gitlab mr merge request pr pull request reviews approved changes requested",
  list_pull_request_review_threads: "github gitlab mr merge request pr pull request review comments threads inline unresolved feedback",
  list_pull_request_artifacts: "github pr pull request artifacts tab list html markdown reports walkthrough visual diff pr-artifact",
  get_pull_request_artifact: "github pr pull request artifact read view body html markdown versions report pr-artifact",
  get_issue: "github gitlab issue read fetch view",
  list_issue_comments: "github gitlab issue pr pull request conversation comments",
  search_issues: "github gitlab search issues pull requests prs find",
  create_pull_request: "github gitlab mr merge request pr open create new pull request draft attach screenshot image video",
  update_pull_request: "github gitlab mr merge request pr edit update pull request retarget base target branch title body description ready draft close reopen labels reviewers attach screenshot",
  publish_pull_request_artifact: "github pr pull request artifact publish upload create update attach html report visual diff walkthrough evidence pr-artifact",
  delete_pull_request_artifact: "github pr pull request artifact delete remove pr-artifact",
  add_issue_comment: "github gitlab pr pull request issue comment post reply attach screenshot",
  reply_to_review_comment: "github gitlab mr merge request pr pull request review comment reply respond feedback",
  submit_pull_request_review: "github gitlab mr merge request pr pull request review approve request changes inline comments",
  resolve_review_thread: "github gitlab mr merge request pr pull request review thread resolve unresolve conversation",
  create_issue: "github gitlab issue open create new file bug",
  update_issue: "github gitlab issue edit update close reopen labels",
  merge_pull_request: "github gitlab mr merge request pr pull request merge squash rebase land",
  list_thread_terminals: "terminal shell console sessions tabs discover current output",
  read_terminal_output: "terminal shell console output logs ansi raw plain screen snapshot cursor",
  list_stacks: "stack restack gh stack rebase stack stacked PR stacked pull requests layer order catalog",
  plan_stack_operation: "stack restack gh stack rebase stack stacked PR adopt remove layer forecast",
  apply_stack_operation: "stack restack sync add branch adopt remove layer",
  publish_stack_layer: "github gitlab mr stack publish leased atomic push restack sync retarget merge parent layer",
  create_pull_request_stack: "github native register registration link associate existing open branch chain stacked PR pull requests gh stack forge",
  manage_stack_operation: "stack undo abort status local stack operation",
  steer_thread: "send attach file files transfer attachments",
  send_message_to_thread: "attach file files transfer attachments",
  handoff_task: "attach file files attachments delegate delegation child thread subagent worker workers spawn split parallel tasks worktree",
  start_review: "review code review run start launch trigger schedule reviewer sub agent pwragent codex claude model reasoning effort auto fix autofix pr pull request branch commit uncommitted changes",
  create_monitor_delegation: "job monitor polling long running command parallel tasks collect results",
  attach_thread_pull_request: "attach link associate pull request pr mr url number thread",
  detach_thread_pull_request: "detach unlink remove pull request pr mr url number thread wrong",
  watch_thread_pull_request: "wake notify stop cancel list watches watching attach pr ci",
  manage_thread_dependencies: "wait waiting prerequisite dependency dependencies dag notify notification continue after turn completion compaction compact recovery instruction reread subscription hook CI PR remind reminder operator todo mark done blocked hold merge do not merge until finishes follow up checklist peer local_file watch existing watcher marker terminal file",
  agent_memory: "memory index notes progress lessons already reported past attempts durable",
  notify_operator: "notify notification alert remind reminder ping tell operator user human attention toast desktop banner message later blocked approval finished done render complete scheduled at time cancel list",
  schedule_follow_up: "schedule later remind reminder wake timer time delay follow up check back again in minutes hours tomorrow sleep wait until cron loop one-shot survive restart cancel list",
  mutate_thread: "close closing archive restore rename pin lock unlock settle settled supersede park freeze model fast priority mode settings",
  mutate_threads: "bulk batch multiple many close closing archive restore pin unpin lock unlock settle settled unread read cleanup worktrees async wave",
  rename_current_thread: "rename name title this thread conversation self",
  manage_thread_reactions: "emoji emojis reaction reactions react tag badge label mark clear remove add set list eyes rocket review bug hunt",
  mark_project_read: "bulk batch clear dismiss unread read project folder directory repository all",
  // A single-thread archive stays with mutate_thread; these cover bulk cleanup.
  scan_thread_maintenance: "find clean cleanup old stale idle inactive unused worktrees checkouts disk space free maintenance bulk hibernate",
  apply_thread_maintenance: "run apply selected bulk archiving cleanup remove worktrees checkouts maintenance hibernate hibernation",
  open_thread_maintenance: "open show dialog window review cleanup maintenance",
  attach_thread_directory: "link repository project folder worktree",
  move_thread_workspace: "move project folder checkout worktree",
  register_thread_worktree: "register authorize adopt ownership external existing outside checkout worktree maintenance snapshot cleanup revoke unregister",
  list_federation_instances: "federation local machines computers hosts instances load capacity",
  get_federation_telemetry: "federation pwf3 telemetry diagnostics observability bytes traffic wire bandwidth compression zstd top talkers sub_reset resets refusals otlp metrics charts graphs troubleshoot",
  configure_federation_observability: "federation pwf3 observability otlp opentelemetry enable disable toggle configure settings endpoint aspire dashboard grafana lgtm jaeger charts graphs metrics logs troubleshoot bandwidth traffic",
  list_instance_projects: "federation local remote machine projects folders backend backends provider providers model models modelOptions available runtime subscription",
  create_instance_thread: "attach file files attachments federation run work another remote machine computer",
  list_attention_threads: "attention needs waiting unread running review queue summarize overview",
  get_current_messaging_surface: "telegram discord slack line lark feishu mattermost messaging conversation",
  get_messaging_working_updates_default: "read show current profile settings working updates default bound threads",
  set_messaging_working_updates_default: "change set save profile settings working updates default none mute bound threads",
  attach_thread_here: "telegram discord slack line lark feishu mattermost messaging attach topic",
  rename_current_messaging_conversation: "telegram discord slack line lark feishu mattermost rename topic",
  send_private_response: "telegram discord slack line lark feishu mattermost message private reply dm",
  send_messaging_file: "telegram discord slack line lark feishu mattermost send attachment file",
  list_messaging_attachments: "telegram discord slack line lark feishu mattermost received original attachment file pdf list save copy download",
  list_pending_thread_messages: "inbox inbound queue queued steers reports sender attachments blocked persistent recipient inspect",
  handle_pending_thread_messages: "inbox queued steers consume accept dismiss remove bulk reports current context",
  export_thread_message: "save download copy file workspace full exact original text markdown long transcript reply answer truncated",
  export_messaging_attachment: "telegram discord slack line lark feishu mattermost received original attachment file pdf save copy download export bytes folder",
  // Registered OpenAI Decisions. People ask for "a decision model", "a
  // classifier" or "a rubric", in the singular, rather than for the tool names.
  decisions_register: "decision decisions decide model prompt rubric classifier classify judge evaluate evaluator grade score predicate choice create define save reusable jev typesafe clef local",
  embeddings_embed: "embedding embeddings text vector vectors encode encoder similarity document PDF chunk batch inputsFile outputFile JSONL",
  knowledge_recall: "shared project role notes memory lessons search semantic vector citations recall lookup",
  knowledge_note: "remember lesson share note save record edit remove project role fact",
  dreaming_preview: "dreaming preview show scan repeating recurring failures retries errors costly tokens waste tool calls scripts repairs savings improvements",
  workflow_trigger: "start run now dreaming workflow trigger",
  project_search: "project code codebase repository repo search find where symbol definition function class file grep semantic meaning natural language question docs citations line range",
  decisions_list: "decision decisions registered existing available show prompts models",
  decisions_invoke: "decision decisions decide run evaluate classify classifier judge grade score answer test new input inputsFile outputFile jsonl file batch jev typesafe clef factory PR risk impact evidence coverage",
  decisions_update: "decision decisions edit change revise rubric prompt version",
  decisions_delete: "decision decisions remove retire",
  decisions_batch_results: "decision decisions batch results answers read page progress status background failed skipped",
  decisions_batch_cancel: "decision decisions batch cancel stop abort background",
  read_factory_project_setup: "factory project setup workflows policy presets skills gates tracker readiness enrollment caps models modelChoices accounts reasoning effort context spend",
  configure_factory_project_workflow: "set up factory project workflows assign preset steps gates enroll dry run set_models models reasoning effort context account fallback repair review investigation decision",
  read_factory_portfolio: "factory project group portfolio cross repository dependencies dreaming preview plan blocked ready results",
  manage_factory_portfolio: "factory project group portfolio coordination create edit launch schedule dependencies advance",
  read_factory_state: "factory board lanes projects todos backlog pr pull requests queue status",
  read_factory_pr_evidence: "factory pr evidence checks ci reviews staleness logic diff rebase docs tests federated thread",
  focus_factory_item: "factory window focus show open switch project mode board backlog brief prepare todos walkthrough policy pr drawer next item queue",
  assess_factory_pr: "factory pr assess risk evaluate decision model factory_pr_review_v1 jev impact regression evidence coverage",
  prepare_factory_pr: "factory pr prepare follow up instructions skills mbt scaling audit dispatch thread worktree",
  merge_factory_pr: "factory pr merge land squash rebase focused head sha immediate",
  schedule_factory_merge_after_ready: "factory pr conditional merge schedule after ready skills mbt scaling ci green review",
  review_factory_pr: "factory pr review code review independent managed review this pr owning thread coverage reviewer",
};

const STOP_WORDS = new Set(["a", "an", "and", "can", "for", "i", "in", "is", "it", "me", "my", "of", "on", "or", "our", "please", "the", "to", "use", "want", "with"]);

/**
 * Trim verbose tool/property prose on sentence or word boundaries without
 * cutting mid-word, so `tool_search` results stay concise and scannable.
 */
export function compactSearchDescription(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const budget = Math.max(1, maxChars - 1);
  const slice = normalized.slice(0, budget);
  // Prefer a clean sentence end when it preserves enough context.
  const sentenceEnd = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
  if (sentenceEnd >= Math.floor(maxChars * 0.45)) {
    return slice.slice(0, sentenceEnd + 1).trimEnd();
  }
  const lastSpace = slice.search(/\s+\S*$/u);
  const cut = lastSpace > Math.floor(budget * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function compactSchemaNode(
  node: unknown,
  maxPropertyDescriptionChars: number,
  isRoot: boolean,
  propertyName?: string,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => compactSchemaNode(item, maxPropertyDescriptionChars, false));
  }
  if (!node || typeof node !== "object") return node;
  const record = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!isRoot && key === "description" && typeof value === "string") {
      if (maxPropertyDescriptionChars > 0) {
        out[key] = compactSearchDescription(value, maxPropertyDescriptionChars);
      }
      continue;
    }
    if (!isRoot && key === "title" && typeof value === "string" && propertyName
      && value.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "") === propertyName.toLowerCase().replace(/[^a-z0-9]+/gu, "")) {
      continue;
    }
    if (key === "properties" || key === "patternProperties" || key === "$defs" || key === "definitions") {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const mapped: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
          mapped[propName] = compactSchemaNode(propSchema, maxPropertyDescriptionChars, false, propName);
        }
        out[key] = mapped;
        continue;
      }
    }
    if (key === "items" || key === "prefixItems" || key === "anyOf" || key === "oneOf" || key === "allOf" || key === "not"
      || (key === "additionalProperties" && value && typeof value === "object")) {
      out[key] = compactSchemaNode(value, maxPropertyDescriptionChars, false);
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Compact nested property/subschema prose descriptions while preserving 100%
 * of structural JSON Schema validation keywords (types, required, enums,
 * bounds, patterns, branches, additionalProperties).
 */
export function compactSearchSchema<T extends Record<string, unknown>>(
  schema: T,
  maxPropertyDescriptionChars = RANKED_MATCH_PROPERTY_DESCRIPTION_MAX_CHARS,
): T {
  return compactSchemaNode(schema, maxPropertyDescriptionChars, true) as T;
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word && !STOP_WORDS.has(word));
}

const forgeNames = new Set<string>([...FORGE_PR_TOOL_OPERATIONS, ...FORGE_READ_OPERATIONS]);

function exactToolNames(query: string): string[] {
  return (query.toLowerCase().match(/[a-z0-9_.]+/g) ?? [])
    .map((token) => token.replace(/\.+$/, "").replace(/^(?:tools\.|mcp__)/, "").replace(/^pwragent(?:__|\.)/, ""));
}

function hasAnyWord(terms: ReadonlySet<string>, text: string): boolean {
  return words(text).some((word) => terms.has(word));
}

// Short CLI-style searches otherwise tie with stack and Factory operations.
const prActions = new Map([
  ["view", "get_pull_request"],
  ["list", "list_pull_requests"],
  ["create", "create_pull_request"],
  ["edit", "update_pull_request"],
  ["diff", "get_pull_request_diff"],
  ["checks", "get_forge_status"],
  ["status", "get_forge_status"],
  ["merge", "merge_pull_request"],
  ["comment", "add_issue_comment"],
]);

function preferredPrTool(query: string): string | undefined {
  const match = /^(?:(?:gh|glab)\s+)?(?:pr|mr|pull request|merge request)\s+(\w+)$/i.exec(query.trim());
  if (match) return prActions.get(match[1].toLowerCase());
  const action = /^(\w+)\s+(?:pr|mr|pull request|merge request)$/i.exec(query.trim());
  return action ? prActions.get(action[1].toLowerCase()) : undefined;
}

// A stack name alone asks for the catalog. Restrict the vocabulary so a
// restack, merge, operation status or unrelated stack trace keeps its intent.
const stackReadWords = new Set(words(
  "stack stacks stacked gh github glab gitlab pr prs mr mrs pull request requests get read view show list inspect find this current order layer layers status health branches catalog",
));

function preferredStackTool(terms: string[]): string | undefined {
  if (!terms.some(term => term === "stack" || term === "stacks" || term === "stacked")) return undefined;
  const action = terms.join(" ").replace(/\bmerge requests?\b/g, "mr");
  if (/^(?:(?:how do|gitlab|glab) )?stack (?:gitlab |glab )?mrs?(?: |$)/.test(action)) return "publish_stack_layer";
  if (action.split(" ").every(term => stackReadWords.has(term) || /^\d+$/.test(term))) return "list_stacks";
  if (/^(?:create|register) (?:github )?(?:pr |pull request )?stack$/.test(action)) return "create_pull_request_stack";
  if (action === "gh stack create") return "create_pull_request_stack";
  if (action === "publish stack layer") return "publish_stack_layer";
  if (action === "plan stack operation") return "plan_stack_operation";
  if (action === "apply stack operation") return "apply_stack_operation";
  if (/^(?:manage|undo|abort|continue) stack operation$/.test(action)) return "manage_stack_operation";
  return undefined;
}

function isLocalDiff(terms: ReadonlySet<string>): boolean {
  return terms.has("diff")
    && hasAnyWord(terms, "git local unstaged staged cached")
    && !hasAnyWord(terms, "pr mr pull merge github gitlab");
}

function preferredWaitTool(query: string): string | undefined {
  const normalized = query.trim().toLowerCase().replace(/^please\s+/, "");
  if (/^job[ -]+monitor(?:\s+for\b|\s*[.!?]?$)/.test(normalized)
    || /^(?:create|start|launch|use)\s+(?:(?:a|the)\s+)?job[ -]+monitor\b/.test(normalized)) {
    return "create_monitor_delegation";
  }
  if (normalized === "ci_run") return "manage_thread_dependencies";
  // Match the requested action, since a status read can mention waiting jobs.
  const waitTarget = normalized.match(/^(?:wait(?:ing)?|watch(?:ing)?|monitor(?:ing)?|notify|notification|wake|poll(?:ing)?)\s+(.+)/)?.[1];
  if (!waitTarget) return undefined;
  if (/\b(?:with|using)\s+(?:(?:a|the)\s+)?job[ -]+monitor\b/.test(waitTarget)) {
    return "create_monitor_delegation";
  }
  if (/(?:^|\b(?:for|of|on)\s+)(?:(?:my|the|this|an?)\s+)?attached\s+(?:pr|mr|pull request|merge request)\b/.test(waitTarget)) {
    return "watch_thread_pull_request";
  }
  const terms = new Set(words(waitTarget));
  if (/\/(?:actions\/runs|-\/pipelines)\/\d+\b/.test(normalized)
    || (/\bgithub actions\b/.test(normalized) && hasAnyWord(terms, "run runs workflow workflows"))
    || (/\bgitlab\b/.test(normalized) && hasAnyWord(terms, "pipeline pipelines"))
    || (terms.has("ci") && hasAnyWord(terms, "standalone release") && hasAnyWord(terms, "run runs"))) {
    return "manage_thread_dependencies";
  }
  return undefined;
}

function isRuntimeModelDiscoveryQuery(query: string): boolean {
  const normalized = query.toLowerCase().replace(/[^a-z0-9]+/g, " ");
  const terms = new Set(words(query));
  // Threads can be the requested objects, with models as their filter. Keep
  // that distinct from model enumeration, including when availability is
  // mentioned in the criterion. A singular "current thread" can still be
  // context for the original request to inspect available runtime models.
  const requestsThreads = /\b(?:list|find|search|show|get|read|inspect|discover|enumerate)\s+(?:(?:all|my|our|the|current|recent|running|archived|coding|agent)\s+)*threads\b/.test(normalized)
    || /\bthreads?\s+(?:by|using|with|running|on|matching|filtered)\b/.test(normalized);
  const nonAgentProviderDomain = !hasAnyWord(terms, "model models modeloptions backend backends agent agents runtime subscription subscriptions")
    && hasAnyWord(terms, "git github gitlab forge pr prs mr mrs pull merge ci pipeline pipelines mcp checkout checkouts messaging telegram discord slack line lark feishu mattermost");
  const requestsFederationDiscovery = hasAnyWord(terms, "machine machines host hosts peer peers instances load capacity");
  return !requestsThreads && !nonAgentProviderDomain && !requestsFederationDiscovery
    && hasAnyWord(terms, "model models modeloptions backend backends provider providers")
    && (
      hasAnyWord(terms, "available availability list supported options enumerate catalog")
      || (hasAnyWord(terms, "models modeloptions providers backends") && hasAnyWord(terms, "show inspect read get find discover which what check"))
    )
    && !hasAnyWord(terms, "change set switch select configure update register create delete remove")
    && !hasAnyWord(terms, "decision decisions classifier classifiers rubric rubrics judge evaluator");
}

function describesRuntimeModelDiscovery(tool: { name: string; description: string }): boolean {
  const action = words(tool.name)[0] ?? "";
  // A mention in an example, optional setting, or cross-reference is not a
  // capability. Use the tool's own leading verb and opening purpose statement.
  const purpose = new Set(words(`${tool.name} ${tool.description.split(/[.!?](?:\s|$)/, 1)[0]}`));
  return hasAnyWord(new Set([action]), "list get read inspect search discover enumerate")
    && hasAnyWord(purpose, "model models provider providers backend backends")
    && !hasAnyWord(purpose, "decision decisions");
}

export function searchPwrAgentTools(catalog: DynamicToolSpec[], query: string, limit = 3) {
  const tools = catalog.flatMap((spec) =>
    spec.type === "namespace" && spec.name === PWRAGENT_TOOL_NAMESPACE
      ? spec.tools.filter((tool) => tool.name !== PWRAGENT_TOOL_SEARCH)
      : []
  );
  return rankPwrAgentTools(tools, query, limit, (tool, matchKind) => ({
    namespace: PWRAGENT_TOOL_NAMESPACE,
    name: tool.name,
    codeModeName: `${PWRAGENT_TOOL_NAMESPACE}__${tool.name}`,
    description: compactSearchDescription(
      tool.description,
      matchKind === "exact" ? EXACT_MATCH_DESCRIPTION_MAX_CHARS : RANKED_MATCH_DESCRIPTION_MAX_CHARS,
    ),
    inputSchema: compactSearchSchema(
      tool.inputSchema as Record<string, unknown>,
      matchKind === "exact" ? EXACT_MATCH_PROPERTY_DESCRIPTION_MAX_CHARS : RANKED_MATCH_PROPERTY_DESCRIPTION_MAX_CHARS,
    ),
  }));
}

function rankPwrAgentTools<T extends { name: string; description: string }, Definition>(
  tools: readonly T[],
  query: string,
  limit: number,
  definitionFor: (tool: T, matchKind: "exact" | "ranked") => Definition,
): Definition[] {
  // A named tool is a request, not a ranking hint. The 2026-10-01 Voice
  // manager turn asked for four names with limit 2, got two, then spent six
  // more searches recovering the rest. The limit caps only ranked matches.
  const requested = exactToolNames(query);
  const exact = new Map<string, T[]>(requested.map((name) => [name, []]));
  const remaining: T[] = [];
  for (const tool of tools) {
    const matches = exact.get(tool.name);
    if (matches) matches.push(tool);
    else remaining.push(tool);
  }
  const result = [...exact.values()].flatMap((matches) => matches.map((tool) => definitionFor(tool, "exact")));
  // Pure forge lookups need no ranked fill, even for a stale tool name.
  // Mixed queries still use the remaining words to discover related tools.
  if (requested.length && requested.every((name) => forgeNames.has(name))) return result;
  const bounded = Math.min(5, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 3));
  if (result.length >= bounded) return result;

  // A single inferred tool name can carry the same namespace prefixes as
  // an exact lookup. Keep those prefixes out of the stack intent vocabulary.
  const tokens = words(requested.length === 1 ? requested[0] : query);
  const uniqueTerms = new Set(tokens);
  if (!result.length) {
    // A specific intent must never fall through to a different operation
    // when its tool is missing from the live catalog.
    const target = preferredPrTool(query) ?? preferredStackTool(tokens);
    if (target) {
      const match = remaining.find(tool => tool.name === target);
      return match ? [definitionFor(match, "ranked")] : [];
    }
  }
  // A local diff can be the subject of another action, such as a code
  // review. Rank that action without scoring the local Git context.
  const localDiff = isLocalDiff(uniqueTerms);
  if (localDiff) {
    for (const term of ["diff", "git", "local", "unstaged", "staged", "cached", "repository", "repo"]) {
      uniqueTerms.delete(term);
    }
    if (!uniqueTerms.size) return result;
  }
  const terms = [...uniqueTerms];
  const runtimeModelDiscovery = isRuntimeModelDiscoveryQuery(query);
  const preferred = preferredWaitTool(query);
  const ranked = remaining.filter((tool) =>
    (!localDiff || tool.name !== "get_pull_request_diff")
    && (!runtimeModelDiscovery || describesRuntimeModelDiscovery(tool)),
  ).map((tool) => {
    const toolName = tool.name;
    const name = new Set(words(toolName));
    const aliases = new Set(words(SEARCH_ALIASES[toolName] ?? ""));
    const description = new Set(words(tool.description));
    const score = terms.reduce((total, term) =>
      total + (name.has(term) ? 8 : aliases.has(term) ? 6 : description.has(term) ? 1 : 0), 0);
    return { tool, toolName, score, preferred: toolName === preferred };
  }).filter((match) => match.preferred || match.score > 0)
    .sort((a, b) => Number(b.preferred) - Number(a.preferred) || b.score - a.score || a.toolName.localeCompare(b.toolName))
    .map(({ tool }) => tool);
  // Explicit names are requests, including their complete schemas. Only
  // ranked fill is budgeted, and its first result must remain callable even
  // when that one definition exceeds the budget by itself.
  let characters = JSON.stringify({ tools: result }).length;
  for (const tool of ranked) {
    if (result.length >= bounded) break;
    const definition = definitionFor(tool, "ranked");
    const addedCharacters = JSON.stringify(definition).length + (result.length ? 1 : 0);
    if (result.length && characters + addedCharacters > PWRAGENT_TOOL_SEARCH_RANKED_BUDGET) break;
    result.push(definition);
    characters += addedCharacters;
  }
  return result;
}

function runPwrAgentToolSearch<T>(
  args: Record<string, unknown>,
  search: (query: string, limit?: number) => T[],
) {
  if (
    typeof args.query !== "string" || !args.query.trim() || args.query.length > 500
    || (args.limit !== undefined && (!Number.isInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 5))
  ) {
    return agentToolFailure({ code: "invalid_arguments", message: "Provide a nonempty query of at most 500 characters and an optional integer limit from 1 to 5." });
  }
  const tools = search(args.query, args.limit as number | undefined);
  return agentToolSuccess({
    tools,
    ...(!tools.length ? {
      noMatchReason: isRuntimeModelDiscoveryQuery(args.query)
        ? "No tool in this thread's catalog lists available runtime models or subscription providers. Thread settings and registered decisions do not provide that capability."
        : "No matching tool in this thread's catalog. Try a more specific action or an exact tool name.",
    } : {}),
  });
}

export function searchPwrAgentMcpTools(catalog: AgentMcpTool[], args: Record<string, unknown>) {
  const result = runPwrAgentToolSearch(args, (query, limit = 3) =>
    rankPwrAgentTools(catalog, query, limit, (tool, matchKind) => ({
      ...tool,
      description: compactSearchDescription(
        tool.description,
        matchKind === "exact" ? EXACT_MATCH_DESCRIPTION_MAX_CHARS : RANKED_MATCH_DESCRIPTION_MAX_CHARS,
      ),
      inputSchema: compactSearchSchema(
        tool.inputSchema,
        matchKind === "exact" ? EXACT_MATCH_PROPERTY_DESCRIPTION_MAX_CHARS : RANKED_MATCH_PROPERTY_DESCRIPTION_MAX_CHARS,
      ),
    })),
  );
  if (!result.ok) return result;
  return agentToolSuccess(result.data, {
    mcpContentItems: [{ type: "text", text: JSON.stringify(result.data) }],
  });
}

export function buildPwrAgentToolSearchDefinition(
  catalog: DynamicToolSpec[],
  store?: TokenMiserStore,
): AgentToolDefinition {
  return {
    namespace: PWRAGENT_TOOL_NAMESPACE,
    name: PWRAGENT_TOOL_SEARCH,
    description: PWRAGENT_TOOL_SEARCH_DESCRIPTION,
    deferLoading: false,
    advertiseMcp: false,
    inputSchema: PWRAGENT_TOOL_SEARCH_INPUT_SCHEMA,
    dispatch: async (args, context) => {
      const result = runPwrAgentToolSearch(args, (query, limit) => searchPwrAgentTools(catalog, query, limit));
      if (!result.ok) return result;
      const visibleText = JSON.stringify(result.data);
      const delivery = store && context.turnId
        ? await store.prepareOwnerTextDelivery({ threadId: context.threadId, turnId: context.turnId, visibleText })
        : undefined;
      return agentToolSuccess(result.data, {
        contentItems: [{ type: "inputText", text: delivery?.text ?? visibleText }],
      });
    },
  };
}

/**
 * Tools a thread with a known working set loads eagerly when discovery is on.
 * Deferring them cost the Voice manager seven searches, about two minutes,
 * before its first useful call on 2026-10-01. Everything else stays behind
 * tool_search, so keep these short: each one is sent on every turn.
 */
export const VOICE_MANAGER_EAGER_TOOLS: ReadonlySet<string> = new Set([
  // Matches the tools VOICE_MANAGER_AGENT_INSTRUCTIONS names; a test holds them together.
  "read_operator_focus",
  "open_thread",
  "search_threads",
  "send_message_to_thread",
  "steer_thread",
  "stop_thread",
  "list_attention_threads",
  "mark_project_read",
  "list_federation_instances",
  "list_instance_projects",
  "create_instance_thread",
  "get_thread_status",
  "read_thread",
  "read_factory_state",
  "read_factory_pr_evidence",
  "focus_factory_item",
  "assess_factory_pr",
  "prepare_factory_pr",
  "merge_factory_pr",
  "schedule_factory_merge_after_ready",
  "review_factory_pr",
]);

/** Messaging surface tools plus the most-called PwrAgent tools in the default profile's logs. */
export const MESSAGING_EAGER_TOOLS: ReadonlySet<string> = new Set([
  "get_current_messaging_surface",
  "attach_thread_here",
  // Messaging-bound Codex threads intentionally receive the handoff declaration eagerly.
  "handoff_task",
  ...FEDERATION_THREAD_PLACEMENT_TOOLS,
  "read_thread",
  "get_thread_status",
  "check_thread_pull_request_status",
  "attach_thread_pull_request",
  "watch_thread_pull_request",
]);

/** Adds native Codex discovery to a parent dynamic-tool catalog. */
export function withPwrAgentToolDiscovery(
  catalog: DynamicToolSpec[],
  eagerTools: ReadonlySet<string> = new Set(),
): DynamicToolSpec[] {
  const bootstrap = new AgentToolRouter([buildPwrAgentToolSearchDefinition([])]).buildDynamicToolSpecs()[0];
  return catalog.map((spec) => {
    if (spec.type !== "namespace" || spec.name !== PWRAGENT_TOOL_NAMESPACE || bootstrap.type !== "namespace") return spec;
    return {
      ...spec,
      tools: [
        ...bootstrap.tools,
        ...spec.tools.filter((tool) => tool.name !== PWRAGENT_TOOL_SEARCH)
          .map((tool) => ({ ...tool, deferLoading: tool.name !== GET_CURRENT_TURN_INPUT_SOURCE && !eagerTools.has(tool.name) })),
      ],
    };
  });
}
