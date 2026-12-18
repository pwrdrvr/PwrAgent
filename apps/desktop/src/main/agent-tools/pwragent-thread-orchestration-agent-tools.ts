import { readThreadFiles, threadFilesSchema } from "./thread-file-arguments";
import { isModelOptionSelections } from "@pwragent/shared/model-option-selections";
import { modelOptionsSchema } from "./model-options-schema";
import type { QueueReceipt } from "@pwragent/shared/contracts/agent";
import type {
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  AttachThreadDirectoryToolArgs,
  AttachThreadDirectoryWorkspaceMode,
  AttachThreadDirectoryWorktreeBranchMode,
  HandoffTaskGroupingMode,
  HandoffTaskMessagingAttachmentMode,
  HandoffTaskSeedMode,
  HandoffTaskToolArgs,
  HandoffTaskWorkspaceMode,
  DetachThreadDirectoryToolArgs,
  MoveThreadWorkspaceToolArgs,
  RegisterThreadWorktreeToolArgs,
  PwrAgentThreadOrchestrationOperationName,
  PwrAgentThreadOrchestrationRequest,
  PwrAgentThreadOrchestrationResponse,
  SendMessageToThreadToolArgs,
  SteerThreadToolArgs,
  StartReviewToolArgs,
  StopThreadToolArgs,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  ATTACH_THREAD_DIRECTORY_WORKSPACE_MODES,
  ATTACH_THREAD_DIRECTORY_WORKTREE_BRANCH_MODES,
  DEFAULT_MOVE_THREAD_WORKSPACE_STRATEGY,
  HANDOFF_TASK_GROUPING_MODES,
  HANDOFF_TASK_MESSAGING_ATTACHMENT_MODES,
  HANDOFF_TASK_SEED_MODES,
  HANDOFF_TASK_WORKSPACE_MODES,
  PWRAGENT_THREAD_ORCHESTRATION_OPERATION_NAMES,
  START_REVIEW_AFTER_ACTIONS,
  START_REVIEW_RUN_MODES,
  START_REVIEW_TARGET_TYPES,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import { parseInitialThreadContinueAfter } from "@pwragent/shared/contracts/thread-dependencies";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { buildInitialContinueAfterInputSchema } from "./continue-after-schema.js";
import {
  THREAD_WORKSPACE_HANDOFF_DIRECTIONS,
  THREAD_WORKSPACE_HANDOFF_STRATEGIES,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  AgentToolDefinition,
  AgentToolDispatchResult,
} from "./agent-tool-definition.js";
import {
  agentToolFailure,
  agentToolSuccess,
} from "./agent-tool-definition.js";
import { AgentToolRouter } from "./agent-tool-router.js";
import { normalizePullRequestUrl, PULL_REQUEST_SET_MAX, PULL_REQUEST_SET_MIN, pullRequestSetProblem } from "../../shared/pull-request-review";

import { factorySelectionSchema, parseFactorySelection } from "@pwragent/shared/turn-routing";
export const PWRAGENT_THREAD_ORCHESTRATION_UNAVAILABLE_MESSAGE =
  "PwrAgent thread handoff tools are not available.";

export type LocalThreadOrchestrationRequest<
  Operation extends PwrAgentThreadOrchestrationOperationName = PwrAgentThreadOrchestrationOperationName,
> = PwrAgentThreadOrchestrationRequest<Operation> & {
  signal?: AbortSignal;
  scriptRouting?: import("./agent-tool-definition").AgentToolCallContext["scriptRouting"];
};

export type PwrAgentThreadOrchestrationHandler = (
  request: LocalThreadOrchestrationRequest,
) =>
  | PwrAgentThreadOrchestrationResponse
  | Promise<PwrAgentThreadOrchestrationResponse>;

export type PwrAgentFederatedThreadMessageRequest = {
  backend: SendMessageToThreadToolArgs["backend"];
  threadId: SendMessageToThreadToolArgs["threadId"];
  instanceId?: SendMessageToThreadToolArgs["instanceId"];
  replaceQueueEntryId?: string;
  beforeDelivery?: () => Promise<void>;
  delivery?: "new_turn";
  resolutionMode?: "remembered_only" | "discover_only";
  input: AppServerTurnInputItem[];
  messageOrigin: AppServerThreadMessageOrigin;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  executionMode?: SendMessageToThreadToolArgs["executionMode"];
  approvalPolicy?: string;
  sandbox?: string;
};

export type PwrAgentFederatedThreadMessageResult = QueueReceipt & {
  turnError?: import("@pwragent/shared/turn-error").ThreadTurnError;
  backend: SendMessageToThreadToolArgs["backend"];
  threadId: SendMessageToThreadToolArgs["threadId"];
  turnId: string;
  queueStatus?: "queued";
  title?: string;
  instanceId: string;
  instanceLabel: string;
};

export type PwrAgentFederatedThreadMessageHandler = (
  request: PwrAgentFederatedThreadMessageRequest,
) => Promise<PwrAgentFederatedThreadMessageResult | undefined>;

export type PwrAgentFederatedThreadControlRequest = {
  operation: "steer" | "stop";
  backend: StopThreadToolArgs["backend"];
  threadId: StopThreadToolArgs["threadId"];
  instanceId?: StopThreadToolArgs["instanceId"];
  resolutionMode?: "remembered_only" | "discover_only";
  requestId: string;
  expectedTurnId?: string;
  input?: AppServerTurnInputItem[];
  messageOrigin?: AppServerThreadMessageOrigin;
};

export type PwrAgentFederatedThreadControlResult = QueueReceipt & {
  backend: StopThreadToolArgs["backend"];
  threadId: StopThreadToolArgs["threadId"];
  turnId: string;
  disposition: "interrupted" | "queued" | "steered";
  idempotentReplay?: boolean;
  instanceId: string;
  instanceLabel: string;
};

export type PwrAgentFederatedThreadControlHandler = (
  request: PwrAgentFederatedThreadControlRequest,
) => Promise<PwrAgentFederatedThreadControlResult | undefined>;

export class PwrAgentFederatedThreadMessageError extends Error {
  constructor(
    readonly code:
      | "ambiguous_owner"
      | "forbidden"
      | "internal_error"
      | "invalid_arguments"
      | "no_active_turn"
      | "peer_unavailable"
      | "stale_target"
      | "unsupported_backend"
      | "unsupported_capability"
      | "project_paused"
      | "provider_automation_restricted",
    message: string,
    readonly targetMeta?: {
      instanceId?: string;
      instanceLabel?: string;
      title?: string;
    },
  ) {
    super(message);
    this.name = "PwrAgentFederatedThreadMessageError";
  }
}

export function buildPwrAgentThreadOrchestrationToolRouter(
  handler: PwrAgentThreadOrchestrationHandler | undefined,
  options: { namespace?: string; unsupportedMessage?: string } = {},
): AgentToolRouter {
  return new AgentToolRouter(
    buildPwrAgentThreadOrchestrationToolDefinitions(handler, {
      namespace: options.namespace,
    }),
    {
      unsupportedMessage:
        options.unsupportedMessage ?? "Unsupported PwrAgent thread handoff tool.",
    },
  );
}

export function buildPwrAgentThreadOrchestrationToolDefinitions(
  handler: PwrAgentThreadOrchestrationHandler | undefined,
  options: { namespace?: string } = {},
): AgentToolDefinition<PwrAgentThreadOrchestrationOperationName>[] {
  return PWRAGENT_THREAD_ORCHESTRATION_OPERATION_NAMES.map((operation) => ({
    namespace: options.namespace ?? PWRAGENT_TOOL_NAMESPACE,
    name: operation,
    annotations: { readOnlyHint: false },
    description: descriptionForOperation(operation),
    inputSchema: inputSchemaForOperation(operation),
    deferLoading: false,
    dispatch: async (args, context): Promise<AgentToolDispatchResult> => {
      if (!handler) {
        return agentToolFailure({
          code: "internal_error",
          message: PWRAGENT_THREAD_ORCHESTRATION_UNAVAILABLE_MESSAGE,
        });
      }
      const normalizedArgs = normalizeArgsForOperation(operation, args);
      if (!normalizedArgs) {
        const specificError =
          operation === "handoff_task" && args.continueAfter !== undefined
            ? parseInitialThreadContinueAfter(args.continueAfter)
            : operation === "start_review"
              ? validateStartReviewArgs(args)
              : undefined;
        return agentToolFailure({
          code: "invalid_arguments",
          message:
            specificError && !specificError.ok
              ? specificError.message
              : invalidArgumentsMessageForOperation(operation),
        });
      }
      const response = await handler({
        operation,
        context: {
          backend: context.backend,
          threadId: context.threadId,
          callId: context.callId,
          turnId: context.turnId,
        },
        ...(operation === "handoff_task" && context.signal ? { signal: context.signal } : {}),
        ...(operation === "handoff_task" && context.scriptRouting ? { scriptRouting: context.scriptRouting } : {}),
        args: normalizedArgs,
      } as LocalThreadOrchestrationRequest);
      return threadOrchestrationResponseToAgentToolResult(response);
    },
  }));
}

function descriptionForOperation(
  operation: PwrAgentThreadOrchestrationOperationName,
): string {
  switch (operation) {
    case "register_thread_worktree":
      return "Register a known current-profile thread's existing linked checkout for snapshot and cleanup, including outside PwrAgent roots. Use only when the operator explicitly requests ownership registration. Pass the target backend, threadId and exact canonical worktreePath. Find them with search_threads/get_thread_status. Register and unregister always show an operator approval card, including in Full Access. Registration changes no files and grants no immediate removal: idle, activity, shared-owner and snapshot protections still apply. Tracked edits and non-ignored untracked files are saved before removal. Ignored files are deleted without recovery. Main checkouts, aliases and unrelated paths are refused. Use action=inspect to read the receipt and validity without writes, or action=unregister to revoke authorization. Provider cwd, PR links, directory trust and to-project moves never authorize registration.";
    case "handoff_task":
      return "Delegate to a PwrAgent child thread. Use selection for Factory routing (see routing_rule_test). Assigned workers require Full Access, task and optional title only. Check turnStartFailure and turnError before proceeding. Reuse the returned child ID after a failure. Prefer this to backend spawning unless requested or required. Agent settings inherit from the current turn. Same-project handoffs create grouped subthreads in new worktrees by default. Children must edit, build and run Git only in their assigned worktree, even if another holds the branch. For any named or linked local project or directory, pass its path as cwd. For an isolated worktree in that project, set workspaceMode=new_worktree. Set branchName only to an existing base ref. Omit cwd only to inherit the current project. Cross-project handoffs are not grouped. Use fork or same_workspace only when the user requests them. Use project_local for the project checkout. workspaceMode=none creates an unscoped scratch workspace. Do not use none as a fallback for work in a named project. Provider overrides need a registered backend and exact model ID. Set environment to an environment id or name from the project's .codex/environments, or environment=none for no environment. Omit it to give a same-project child this thread's environment. Report a failed setup from the result's environment field. For PR investigations, follow the waiting-on-work guide. With continueAfter the child waits on the parent by default. To wake the parent, call manage_thread_dependencies after handoff with the child backend and threadId in conditions. Do not retry while startup is pending. Inspect pendingHandoffs and return threadLink verbatim.";
    case "attach_thread_directory":
      return "Attach another Git directory to the current PwrAgent thread. Use this for user-requested cross-project work. Omit backend for the current thread. Use workspaceMode=local for the repository or new_worktree for a managed worktree. Default Access requires confirmation for an untrusted path. This tool does not change the primary cwd. To continue this thread in an existing worktree, use move_thread_workspace with direction=to-project and targetPath. Use detach_thread_directory to remove a temporary link.";
    case "detach_thread_directory":
      return "Detach a secondary directory from the current PwrAgent thread. Use this only when the user requests cleanup. You cannot detach the primary provider/runtime cwd. Pass directoryId when known. Otherwise, pass path or worktreePath from get_thread_status.";
    case "move_thread_workspace":
      return "Move the current thread workspace after this turn ends. Use direction=to-project with targetPath to adopt an existing Git checkout or worktree, including one managed by another agent. Files and branches stay in place, and adopted worktrees are preserved on thread archive. Default Access requires confirmation for an untrusted destination. Omit direction to create an isolated new worktree from the current checkout or worktree. Dirty non-ignored changes move with the thread. A previous worktree this thread owns is archived with a checkpoint. Pass baseRef, such as origin/main, to start fresh instead. A fresh move takes no changes and leaves the old workspace untouched. Archiving a Codex thread later removes an old worktree it owns. Pass sourcePath if that source is unclear. Do not create a child thread. After success, stop work and end the turn. PwrAgent updates cwd, reconnects ACP when necessary, and starts a continuation. Check pendingWorkspaceMoves only after the turn.";
    case "send_message_to_thread":
      return "Prefer steer_thread. A turnError means the accepted turn already failed. Pending messages are delivered together with separate sender, time and queue entries. Use delivery=new_turn for a distinct turn. Use get_thread_status on the local target for thread.pendingMessages. Replace one of yours with replaceQueueEntryId and a complete prompt before dispatch. Find targets with search_threads. Return threadLink verbatim.";
    case "steer_thread":
      return "Request delivery at another unarchived thread's next tool boundary. This starts one turn if idle. Compatible pending messages are delivered together with sender and time. A queued result awaits delivery, possibly behind Auto-fix or earlier tasks. Replace that queueEntryId via send_message_to_thread. Reuse requestId only for identical retries. Use stop_thread to interrupt.";
    case "stop_thread":
      return "Stop the active turn on another PwrAgent thread immediately. Use this only for an urgent interruption. This tool interrupts the backend and does not queue text. The owner rejects a stale expectedTurnId. Pass instanceId when known. Set includeRemote=false for local resolution. Reuse requestId only to retry the same stop. This thread cannot stop itself.";
    case "start_review":
      return "Schedule a code review of this PwrAgent thread after the current turn ends successfully. Supports all Review composer options: target, runMode, reviewBackend, model, reasoningEffort, afterReview, serviceTier, fastMode, and cwd. Target types are uncommittedChanges, baseBranch, pullRequest, pullRequests, commit, custom, branch, and path. Pass exact model IDs or display names like Astra 6.2. Set afterReview to auto-fix to automatically fix findings, or wait to leave them for the operator. For a requested next step, pass continuation instead of scheduling a timed follow-up. Use this only after an explicit operator request. Do not use computer use to click the Review composer. After success, stop work and end the turn. Do not poll or call this tool again.";
  }
}

const reasoningEffortDescription =
  "Use a model-supported effort. Codex persistent can use far more tokens.";

function inputSchemaForOperation(
  operation: PwrAgentThreadOrchestrationOperationName,
): Record<string, unknown> {
  switch (operation) {
    case "register_thread_worktree":
      return {
        type: "object", additionalProperties: false,
        required: ["backend", "threadId", "worktreePath"],
        properties: {
          backend: { type: "string" },
          threadId: { type: "string" },
          worktreePath: { type: "string", description: "Exact canonical root of the thread's existing linked checkout." },
          action: { type: "string", enum: ["register", "unregister", "inspect"], description: "Defaults to register. Inspect reads the authorization receipt without writes. Unregister revokes it." },
        },
      };
    case "attach_thread_directory":
      return {
        type: "object",
        additionalProperties: false,
        required: ["path"],
        properties: {
          backend: {
            type: "string",
            description:
              "Optional backend override. Omit it for the current thread. This implementation supports only the current thread.",
          },
          path: {
            type: "string",
            description:
              "Repository/local checkout path to attach, or to use as the parent repo for a new worktree. In Default Access, untrusted paths require operator confirmation first.",
          },
          workspaceMode: {
            type: "string",
            enum: ATTACH_THREAD_DIRECTORY_WORKSPACE_MODES,
            description:
              "`local` attaches the repository and is the default. `new_worktree` creates and attaches a managed worktree after PwrAgent trusts the source path.",
          },
          branchName: {
            type: "string",
            description:
              "Optional existing base branch/ref for workspaceMode=new_worktree, for example `origin/main`. This is not a new feature branch name.",
          },
          worktreeBranchMode: {
            type: "string",
            enum: ATTACH_THREAD_DIRECTORY_WORKTREE_BRANCH_MODES,
            description:
              "Whether the allocated worktree should be checked out on an attached branch or as a detached HEAD. Defaults to detached.",
          },
        },
      };
    case "detach_thread_directory":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          backend: {
            type: "string",
            description:
              "Optional backend override. Omit it for the current thread. This implementation supports only the current thread.",
          },
          directoryId: {
            type: "string",
            description: "Exact linked-directory id to detach when known.",
          },
          path: {
            type: "string",
            description: "Repository/local checkout path to detach.",
          },
          worktreePath: {
            type: "string",
            description: "Managed worktree path to detach.",
          },
        },
      };
    case "handoff_task":
      return {
        type: "object",
        additionalProperties: false,
        required: ["task"],
        properties: {
          attachments: threadFilesSchema,
          selection: factorySelectionSchema,
          task: {
            type: "string",
            description:
              "Give the child a concrete task in its assigned checkout. Select the workspace with cwd and workspaceMode. Do not ask the child to create a worktree.",
          },
          title: {
            type: "string",
            description:
              "Short child title.",
          },
          context: {
            type: "string",
            description:
              "Bounded context for the child's first prompt.",
          },
          seedMode: {
            type: "string",
            enum: HANDOFF_TASK_SEED_MODES,
            description:
              "`clean` starts a new thread and is the default. `fork` copies this transcript. Use `fork` only when the user requests it.",
          },
          groupingMode: {
            type: "string",
            enum: HANDOFF_TASK_GROUPING_MODES,
            description:
              "`subthread` is the same-project default. `none` does not group the thread. Cross-project handoffs are never grouped.",
          },
          workspaceMode: {
            type: "string",
            enum: HANDOFF_TASK_WORKSPACE_MODES,
            description:
              "`new_worktree` is the default for workspace handoffs. Combine it with cwd when the user selects another local project. `same_workspace` requires groupingMode=subthread. `project_local` uses the selected project checkout. `none` creates an unscoped scratch workspace. Do not use `none` as a fallback for work in a named project. `same` aliases `same_workspace`.",
          },
          cwd: {
            type: "string",
            description:
              "Filesystem path of the workspace source. This field is required when the user names another local project. It is also required when the user links or references a local directory. Combine it with workspaceMode=new_worktree for an isolated worktree. Omit it only to inherit the current project. A path in task or context does not select cwd.",
          },
          messagingAttachment: {
            type: "string",
            enum: HANDOFF_TASK_MESSAGING_ATTACHMENT_MODES,
            description:
              "Whether to attach the created thread to the current messaging location. Defaults to `auto` for messaging-originated turns and `none` otherwise.",
          },
          backend: {
            type: "string",
            description:
              "Registered backend override. Omit it to inherit the current backend. Use `acp:grok` for Grok or `acp:opencode` for OpenCode.",
          },
          model: {
            type: "string",
            description:
              "Match the UI label in list_instance_projects backends[].modelOptions and pass its exact id, including aliases.",
          },
          modelOptions: modelOptionsSchema,
          reasoningEffort: {
            type: "string",
            description: reasoningEffortDescription,
          },
          serviceTier: { type: "string" },
          fastMode: { type: "boolean" },
          executionMode: { type: "string" },
          approvalPolicy: { type: "string" },
          sandbox: { type: "string" },
          branchName: {
            type: "string",
            description:
              "For new_worktree. An existing local branch for attached mode, or an existing base ref such as origin/main for detached mode.",
          },
          worktreeBranchMode: {
            type: "string",
            enum: [...ATTACH_THREAD_DIRECTORY_WORKTREE_BRANCH_MODES],
            description: "For new_worktree. Omit for a detached HEAD with legacy branch-name parsing. Set detached to resolve branchName as an exact ref or revision in the source checkout. Set attached with the exact name of an existing local branch.",
          },
          environment: {
            type: "string",
            description:
              "Environment id or name from the project's `.codex/environments/*.toml`, or `none`. PwrAgent runs its setup in the child's workspace before the first turn. The child gets its Run commands and captured shell environment, such as PATH. Omit it and a same-project child inherits the parent thread's environment. A cross-project child gets none. An unknown name fails before a child exists and lists the available environments.",
          },
          continueAfter: buildInitialContinueAfterInputSchema(
            "The child waits after its first turn starts.",
          ),
        },
      };
    case "move_thread_workspace":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          backend: {
            type: "string",
            description:
              "Optional backend override. Omit it for the current backend. A same-thread move must use the current backend.",
          },
          direction: {
            type: "string",
            enum: THREAD_WORKSPACE_HANDOFF_DIRECTIONS,
            description:
              "Omit it to create a new worktree from the current workspace. `local-to-worktree` starts from the local checkout. `worktree-to-worktree` starts from a worktree. Use `to-project` with targetPath to continue in an existing checkout or worktree. Agent moves do not support `worktree-to-local`.",
          },
          targetPath: {
            type: "string",
            description:
              "Absolute root of an existing Git checkout or worktree, required for direction=to-project. Files and branches stay in place. Adopted worktrees are preserved when this thread is archived. Do not combine with branch strategies or source/repository fields.",
          },
          strategy: {
            type: "string",
            enum: THREAD_WORKSPACE_HANDOFF_STRATEGIES,
            description:
              `Optional workspace handoff branch strategy using the existing PwrAgent workspace handoff vocabulary. Defaults to ${DEFAULT_MOVE_THREAD_WORKSPACE_STRATEGY} unless leaveLocalBranch or newBranchName implies a branch strategy.`,
          },
          repositoryPath: {
            type: "string",
            description:
              "Repository/local checkout path that owns the worktree relationship.",
          },
          sourcePath: {
            type: "string",
            description:
              "Current workspace path to move. Provide this when the thread has multiple linked directories or the intended source path is not obvious.",
          },
          sourceBranch: { type: "string" },
          leaveLocalBranch: {
            type: "string",
            description:
              "Branch/ref to leave checked out in the local checkout when moving the current branch to a worktree.",
          },
          newBranchName: {
            type: "string",
            description:
              "Optional new branch name for the workspace handoff when strategy=new-branch.",
          },
          baseRef: {
            type: "string",
            description:
              "Existing ref, such as origin/main, where a fresh new worktree starts. Uncommitted changes stay in the source. Not valid with move-branch or to-project.",
          },
        },
      };
    case "send_message_to_thread":
      return {
        type: "object",
        additionalProperties: false,
        required: ["backend", "threadId", "prompt"],
        properties: {
          attachments: threadFilesSchema,
          backend: {
            type: "string",
            description:
              "Target backend. PwrAgent resolves the owner.",
          },
          threadId: {
            type: "string",
            description: "Target thread id.",
          },
          instanceId: {
            type: "string",
            description:
              "Owning remote instance id from create_instance_thread, search_federation_threads, or a cross-instance thread link. Omit for local threads or when unknown.",
          },
          includeRemote: {
            type: "boolean",
            description:
              "Set false for local lookup only. Defaults to true.",
          },
          replaceQueueEntryId: {
            type: "string",
            description: "queueEntryId of your own pending message to replace with the complete consolidated prompt. Preserves queue position and settings. Omit model and execution settings when replacing. A missing or already started entry fails without sending another message.",
          },
          delivery: {
            type: "string",
            enum: ["new_turn"],
            description: "Omit to group guidance and prefer steering. Set new_turn only for a distinct follow-up turn. Model or execution overrides also require a distinct turn and are never merged into guidance.",
          },
          prompt: {
            type: "string",
            description:
              "The guidance to deliver to the target thread.",
          },
          model: { type: "string" },
          reasoningEffort: {
            type: "string",
            description: reasoningEffortDescription,
          },
          serviceTier: { type: "string" },
          fastMode: { type: "boolean" },
          executionMode: { type: "string" },
          approvalPolicy: { type: "string" },
          sandbox: { type: "string" },
        },
      };
    case "steer_thread":
      return threadTurnControlInputSchema({ prompt: true });
    case "stop_thread":
      return threadTurnControlInputSchema({ prompt: false });
    case "start_review":
      return {
        type: "object",
        additionalProperties: false,
        required: ["target"],
        properties: {
          runMode: {
            type: "string",
            enum: START_REVIEW_RUN_MODES,
            description: "Review engine: `codex-sub-agent`, `pwragent-sub-agent`, or `claude-code-review`. Combined `pullRequests` default to `pwragent-sub-agent`, or `claude-code-review` in its own Claude thread and workspace. Cross-provider, ACP, and secondary-workspace reviews require `pwragent-sub-agent`. `branch` and `path` targets require `claude-code-review`.",
          },
          continuation: {
            type: "string",
            description: "Optional next instruction for this thread, e.g. 'Make a PR'. Runs once after a successful review and any requested auto-fix turn, including clean reviews. Leave out when no next step was requested.",
          },
          afterReview: {
            type: "string",
            enum: START_REVIEW_AFTER_ACTIONS,
            description: "Action after the review lands. `auto-fix` dispatches findings to this thread's agent, or passes `--fix` in `claude-code-review`. `wait` (default) leaves findings on the To-do card for the operator. Not supported for combined `pullRequests` reviews.",
          },
          reviewBackend: {
            type: "string",
            description: "Optional reviewer provider override such as `codex`, `acp:grok`, `acp:gemini`, or `acp:antigravity`. Omit to use this thread's provider, or the first installed managed reviewer. Picking another provider runs via `pwragent-sub-agent`.",
          },
          model: {
            type: "string",
            description: "Optional reviewer model ID or display name such as `gpt-6.2-astra` or `Astra 6.2`. Applies only to this review without changing the parent thread's model. Validated immediately against the reviewer's catalog. Unknown names return the available models.",
          },
          reasoningEffort: {
            type: "string",
            description: "Optional reasoning effort such as `low`, `medium`, `high`, `xhigh`, or `max`. In `claude-code-review`, sets the `/code-review` effort level.",
          },
          serviceTier: {
            type: "string",
            description: "Optional Codex service tier such as `fast`, `priority`, `flex`, or `ultrafast`.",
          },
          fastMode: {
            type: "boolean",
            description: "Optional Codex fast mode toggle for the review.",
          },
          cwd: {
            type: "string",
            description:
              "Optional linked workspace to review when the thread has multiple directories.",
          },
          target: {
            type: "object",
            additionalProperties: false,
            required: ["type"],
            properties: {
              type: {
                type: "string",
                enum: START_REVIEW_TARGET_TYPES,
              },
              url: { type: "string", description: "Attached pull request URL for `pullRequest`. Base and head commits are pinned at submission." },
              pullRequests: {
                type: "array",
                minItems: PULL_REQUEST_SET_MIN,
                maxItems: PULL_REQUEST_SET_MAX,
                description: "Distinct GitHub.com PRs from one repository, all attached to this thread. Required for the `pullRequests` target.",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["url"],
                  properties: { url: { type: "string" } },
                },
              },
              branch: { type: "string", description: "Base branch name for `baseBranch`, or target branch name for `branch` (`claude-code-review`)." },
              path: { type: "string", description: "File or directory path for `path` (`claude-code-review`)." },
              sha: { type: "string", description: "Commit SHA for `commit`." },
              title: {
                anyOf: [{ type: "string" }, { type: "null" }],
                description: "Optional commit title for `commit`.",
              },
              instructions: { type: "string", description: "Custom review instructions for `custom`." },
            },
          },
        },
      };
  }
}

function normalizeArgsForOperation(
  operation: PwrAgentThreadOrchestrationOperationName,
  args: Record<string, unknown>,
):
  | AttachThreadDirectoryToolArgs
  | DetachThreadDirectoryToolArgs
  | HandoffTaskToolArgs
  | MoveThreadWorkspaceToolArgs
  | RegisterThreadWorktreeToolArgs
  | SendMessageToThreadToolArgs
  | SteerThreadToolArgs
  | StartReviewToolArgs
  | StopThreadToolArgs
  | undefined {
  switch (operation) {
    case "register_thread_worktree": {
      if (Object.keys(args).some((key) => !["backend", "threadId", "worktreePath", "action"].includes(key))) return undefined;
      const backend = readTrimmedString(args.backend);
      const threadId = readTrimmedString(args.threadId);
      const worktreePath = readTrimmedString(args.worktreePath);
      if (!backend || !threadId || !worktreePath
        || (args.action !== undefined && args.action !== "register" && args.action !== "unregister" && args.action !== "inspect")) return undefined;
      return { backend: backend as RegisterThreadWorktreeToolArgs["backend"], threadId, worktreePath,
        ...(args.action ? { action: args.action as RegisterThreadWorktreeToolArgs["action"] } : {}) };
    }
    case "attach_thread_directory":
      return normalizeAttachThreadDirectoryArgs(args);
    case "detach_thread_directory":
      return normalizeDetachThreadDirectoryArgs(args);
    case "handoff_task":
      return normalizeHandoffTaskArgs(args);
    case "move_thread_workspace":
      return normalizeMoveThreadWorkspaceArgs(args);
    case "send_message_to_thread":
      return normalizeSendMessageToThreadArgs(args);
    case "steer_thread":
      return normalizeSteerThreadArgs(args);
    case "stop_thread":
      return normalizeStopThreadArgs(args);
    case "start_review":
      return normalizeStartReviewArgs(args);
  }
}

function invalidArgumentsMessageForOperation(
  operation: PwrAgentThreadOrchestrationOperationName,
): string {
  switch (operation) {
    case "register_thread_worktree":
      return "register_thread_worktree requires backend, threadId and worktreePath, and accepts action=register, unregister or inspect.";
    case "attach_thread_directory":
      return "attach_thread_directory requires a non-empty path and accepts only known workspaceMode/worktreeBranchMode values.";
    case "detach_thread_directory":
      return "detach_thread_directory requires at least one of directoryId, path, or worktreePath, and all provided string fields must be non-empty.";
    case "handoff_task":
      return "handoff_task requires a non-empty task and accepts worktreeBranchMode=attached or detached.";
    case "move_thread_workspace":
      return "move_thread_workspace accepts known direction/strategy values and non-empty strings. direction=to-project requires targetPath and cannot include source/repository fields, branch strategies, or baseRef; other directions cannot include targetPath. baseRef cannot be combined with worktree-to-local, strategy=move-branch, or leaveLocalBranch.";
    case "send_message_to_thread":
      return "send_message_to_thread requires non-empty backend, threadId, and prompt strings.";
    case "steer_thread":
      return "steer_thread requires non-empty backend, threadId, requestId, and prompt strings; includeRemote must be boolean when supplied, and instanceId cannot be combined with includeRemote=false.";
    case "stop_thread":
      return "stop_thread requires non-empty backend, threadId, and requestId strings; includeRemote must be boolean when supplied, and instanceId cannot be combined with includeRemote=false.";
    case "start_review":
      return "start_review requires a valid structured target and non-empty target-specific fields.";
  }
}

function normalizeAttachThreadDirectoryArgs(
  args: Record<string, unknown>,
): AttachThreadDirectoryToolArgs | undefined {
  const directoryPath = readTrimmedString(args.path);
  if (!directoryPath) {
    return undefined;
  }
  const workspaceMode =
    args.workspaceMode === undefined
      ? undefined
      : readChoice(args.workspaceMode, ATTACH_THREAD_DIRECTORY_WORKSPACE_MODES);
  if (args.workspaceMode !== undefined && !workspaceMode) {
    return undefined;
  }
  const worktreeBranchMode =
    args.worktreeBranchMode === undefined
      ? undefined
      : readChoice(
          args.worktreeBranchMode,
          ATTACH_THREAD_DIRECTORY_WORKTREE_BRANCH_MODES,
        );
  if (args.worktreeBranchMode !== undefined && !worktreeBranchMode) {
    return undefined;
  }

  const optionalStringFields = ["backend", "branchName"] as const;
  for (const field of optionalStringFields) {
    if (Object.hasOwn(args, field) && !readTrimmedString(args[field])) {
      return undefined;
    }
  }

  const backend = readTrimmedString(args.backend);
  const branchName = readTrimmedString(args.branchName);
  return {
    path: directoryPath,
    ...(backend
      ? { backend: backend as AttachThreadDirectoryToolArgs["backend"] }
      : {}),
    ...(workspaceMode
      ? { workspaceMode: workspaceMode as AttachThreadDirectoryWorkspaceMode }
      : {}),
    ...(branchName ? { branchName } : {}),
    ...(worktreeBranchMode
      ? {
          worktreeBranchMode:
            worktreeBranchMode as AttachThreadDirectoryWorktreeBranchMode,
        }
      : {}),
  };
}

function normalizeDetachThreadDirectoryArgs(
  args: Record<string, unknown>,
): DetachThreadDirectoryToolArgs | undefined {
  const optionalStringFields = [
    "backend",
    "directoryId",
    "path",
    "worktreePath",
  ] as const;
  for (const field of optionalStringFields) {
    if (Object.hasOwn(args, field) && !readTrimmedString(args[field])) {
      return undefined;
    }
  }

  const backend = readTrimmedString(args.backend);
  const directoryId = readTrimmedString(args.directoryId);
  const directoryPath = readTrimmedString(args.path);
  const worktreePath = readTrimmedString(args.worktreePath);
  if (!directoryId && !directoryPath && !worktreePath) {
    return undefined;
  }

  return {
    ...(backend
      ? { backend: backend as DetachThreadDirectoryToolArgs["backend"] }
      : {}),
    ...(directoryId ? { directoryId } : {}),
    ...(directoryPath ? { path: directoryPath } : {}),
    ...(worktreePath ? { worktreePath } : {}),
  };
}

function normalizeHandoffTaskArgs(
  args: Record<string, unknown>,
): HandoffTaskToolArgs | undefined {
  const attachments = readThreadFiles(args.attachments);
  if (args.attachments !== undefined && !attachments) return undefined;
  let selection;
  try {
    selection = args.selection === undefined ? undefined : parseFactorySelection(args.selection, args);
  } catch {
    return undefined;
  }
  const task = readTrimmedString(args.task);
  const worktreeBranchMode = readChoice(args.worktreeBranchMode, ATTACH_THREAD_DIRECTORY_WORKTREE_BRANCH_MODES);
  if (!task || (args.worktreeBranchMode !== undefined && !worktreeBranchMode)) {
    return undefined;
  }
  let continueAfter: HandoffTaskToolArgs["continueAfter"];
  if (args.continueAfter !== undefined) {
    const parsed = parseInitialThreadContinueAfter(args.continueAfter);
    if (!parsed.ok) return undefined;
    continueAfter = parsed.value;
  }
  if (args.modelOptions !== undefined && !isModelOptionSelections(args.modelOptions)) return undefined;
  return {
    ...(args.modelOptions !== undefined ? { modelOptions: args.modelOptions } : {}),
    task,
    ...(selection ? { selection } : {}),
    ...(attachments ? { attachments } : {}),
    ...(readTrimmedString(args.title)
      ? { title: readTrimmedString(args.title) }
      : {}),
    ...(readTrimmedString(args.context)
      ? { context: readTrimmedString(args.context) }
      : {}),
    ...(readChoice(args.seedMode, HANDOFF_TASK_SEED_MODES)
      ? {
          seedMode: readChoice(
            args.seedMode,
            HANDOFF_TASK_SEED_MODES,
          ) as HandoffTaskSeedMode,
        }
      : {}),
    ...(readChoice(args.groupingMode, HANDOFF_TASK_GROUPING_MODES)
      ? {
          groupingMode: readChoice(
            args.groupingMode,
            HANDOFF_TASK_GROUPING_MODES,
          ) as HandoffTaskGroupingMode,
        }
      : {}),
    ...(readChoice(args.workspaceMode, HANDOFF_TASK_WORKSPACE_MODES)
      ? {
          workspaceMode: readChoice(
            args.workspaceMode,
            HANDOFF_TASK_WORKSPACE_MODES,
          ) as HandoffTaskWorkspaceMode,
        }
      : {}),
    ...(readTrimmedString(args.cwd) ? { cwd: readTrimmedString(args.cwd) } : {}),
    ...(readTrimmedString(args.environment)
      ? { environment: readTrimmedString(args.environment) }
      : {}),
    ...(readChoice(
      args.messagingAttachment,
      HANDOFF_TASK_MESSAGING_ATTACHMENT_MODES,
    )
      ? {
          messagingAttachment: readChoice(
            args.messagingAttachment,
            HANDOFF_TASK_MESSAGING_ATTACHMENT_MODES,
          ) as HandoffTaskMessagingAttachmentMode,
        }
      : {}),
    ...(readTrimmedString(args.backend)
      ? { backend: readTrimmedString(args.backend) as HandoffTaskToolArgs["backend"] }
      : {}),
    ...(readTrimmedString(args.model)
      ? { model: readTrimmedString(args.model) }
      : {}),
    ...(readTrimmedString(args.reasoningEffort)
      ? { reasoningEffort: readTrimmedString(args.reasoningEffort) }
      : {}),
    ...(readTrimmedString(args.serviceTier)
      ? { serviceTier: readTrimmedString(args.serviceTier) }
      : {}),
    ...(typeof args.fastMode === "boolean" ? { fastMode: args.fastMode } : {}),
    ...(readTrimmedString(args.executionMode)
      ? {
          executionMode: readTrimmedString(
            args.executionMode,
          ) as HandoffTaskToolArgs["executionMode"],
        }
      : {}),
    ...(readTrimmedString(args.approvalPolicy)
      ? { approvalPolicy: readTrimmedString(args.approvalPolicy) }
      : {}),
    ...(readTrimmedString(args.sandbox)
      ? { sandbox: readTrimmedString(args.sandbox) }
      : {}),
    ...(readTrimmedString(args.branchName)
      ? { branchName: readTrimmedString(args.branchName) }
      : {}),
    ...(worktreeBranchMode ? { worktreeBranchMode } : {}),
    ...(continueAfter ? { continueAfter } : {}),
  };
}

function normalizeSendMessageToThreadArgs(
  args: Record<string, unknown>,
): SendMessageToThreadToolArgs | undefined {
  const attachments = readThreadFiles(args.attachments);
  if (args.attachments !== undefined && !attachments) return undefined;
  const backend = readTrimmedString(args.backend);
  const threadId = readTrimmedString(args.threadId);
  const instanceId = readTrimmedString(args.instanceId);
  const replaceQueueEntryId = readTrimmedString(args.replaceQueueEntryId);
  if (Object.hasOwn(args, "delivery") && args.delivery !== "new_turn") return undefined;
  if (Object.hasOwn(args, "replaceQueueEntryId") && !replaceQueueEntryId) {
    return undefined;
  }
  if (replaceQueueEntryId && [
    "model", "reasoningEffort", "serviceTier", "fastMode", "executionMode", "approvalPolicy", "sandbox",
  ].some((key) => Object.hasOwn(args, key))) {
    return undefined;
  }
  const prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt : undefined;
  if (!backend || !threadId || !prompt) {
    return undefined;
  }
  if (Object.hasOwn(args, "instanceId") && !instanceId) {
    return undefined;
  }
  if (
    (Object.hasOwn(args, "includeRemote")
      && typeof args.includeRemote !== "boolean")
    || (instanceId && args.includeRemote === false)
  ) {
    return undefined;
  }
  return {
    backend: backend as SendMessageToThreadToolArgs["backend"],
    threadId,
    ...(instanceId ? { instanceId } : {}),
    ...(typeof args.includeRemote === "boolean"
      ? { includeRemote: args.includeRemote }
      : {}),
    prompt,
    ...(attachments ? { attachments } : {}),
    ...(args.delivery === "new_turn" ? { delivery: "new_turn" as const } : {}),
    ...(replaceQueueEntryId ? { replaceQueueEntryId } : {}),
    ...(readTrimmedString(args.model)
      ? { model: readTrimmedString(args.model) }
      : {}),
    ...(readTrimmedString(args.reasoningEffort)
      ? { reasoningEffort: readTrimmedString(args.reasoningEffort) }
      : {}),
    ...(readTrimmedString(args.serviceTier)
      ? { serviceTier: readTrimmedString(args.serviceTier) }
      : {}),
    ...(typeof args.fastMode === "boolean" ? { fastMode: args.fastMode } : {}),
    ...(readTrimmedString(args.executionMode)
      ? {
          executionMode: readTrimmedString(
            args.executionMode,
          ) as SendMessageToThreadToolArgs["executionMode"],
        }
      : {}),
    ...(readTrimmedString(args.approvalPolicy)
      ? { approvalPolicy: readTrimmedString(args.approvalPolicy) }
      : {}),
    ...(readTrimmedString(args.sandbox)
      ? { sandbox: readTrimmedString(args.sandbox) }
      : {}),
  };
}

function threadTurnControlInputSchema(
  options: { prompt: boolean },
): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: options.prompt
      ? ["backend", "threadId", "requestId", "prompt"]
      : ["backend", "threadId", "requestId"],
    properties: {
      backend: {
        type: "string",
        description: "Backend type for the target thread.",
      },
      threadId: {
        type: "string",
        description: "Existing target thread id to control.",
      },
      instanceId: {
        type: "string",
        description:
          "Owning remote instance id when known. Omit for local threads or automatic ownership resolution.",
      },
      includeRemote: {
        type: "boolean",
        description:
          "Defaults to true. Set false to restrict resolution to the local instance.",
      },
      requestId: {
        type: "string",
        description:
          "Stable idempotency key. Reuse only to retry this exact action with identical arguments.",
      },
      expectedTurnId: {
        type: "string",
        description:
          options.prompt
            ? "Optional guard for inline steering. If that turn is no longer active, PwrAgent preserves the guidance as a follow-up instead."
            : "Optional compare-and-act guard. The action fails as stale if the owning instance reports another active turn.",
      },
      ...(options.prompt
        ? {
            attachments: threadFilesSchema,
            prompt: {
              type: "string",
              description:
                "Guidance to deliver into the active turn at the next tool completion or message boundary.",
            },
          }
        : {}),
    },
  };
}

function normalizeStopThreadArgs(
  args: Record<string, unknown>,
): StopThreadToolArgs | undefined {
  return normalizeThreadTurnControlArgs(args, false);
}

function normalizeSteerThreadArgs(
  args: Record<string, unknown>,
): SteerThreadToolArgs | undefined {
  return normalizeThreadTurnControlArgs(args, true);
}

function normalizeThreadTurnControlArgs(
  args: Record<string, unknown>,
  promptRequired: false,
): StopThreadToolArgs | undefined;
function normalizeThreadTurnControlArgs(
  args: Record<string, unknown>,
  promptRequired: true,
): SteerThreadToolArgs | undefined;
function normalizeThreadTurnControlArgs(
  args: Record<string, unknown>,
  promptRequired: boolean,
): StopThreadToolArgs | SteerThreadToolArgs | undefined {
  const attachments = readThreadFiles(args.attachments);
  if (args.attachments !== undefined && !attachments) return undefined;
  const backend = readTrimmedString(args.backend);
  const threadId = readTrimmedString(args.threadId);
  const instanceId = readTrimmedString(args.instanceId);
  const requestId = readTrimmedString(args.requestId);
  const expectedTurnId = readTrimmedString(args.expectedTurnId);
  const prompt = readTrimmedString(args.prompt);
  if (!backend || !threadId || !requestId || (promptRequired && !prompt)) {
    return undefined;
  }
  if (
    (Object.hasOwn(args, "instanceId") && !instanceId)
    || (Object.hasOwn(args, "expectedTurnId") && !expectedTurnId)
    || (Object.hasOwn(args, "includeRemote")
      && typeof args.includeRemote !== "boolean")
    || (instanceId && args.includeRemote === false)
  ) {
    return undefined;
  }
  const target = {
    backend: backend as StopThreadToolArgs["backend"],
    threadId,
    ...(instanceId ? { instanceId } : {}),
    ...(typeof args.includeRemote === "boolean"
      ? { includeRemote: args.includeRemote }
      : {}),
    requestId,
    ...(expectedTurnId ? { expectedTurnId } : {}),
  };
  return promptRequired
    ? { ...target, prompt: prompt as string, ...(attachments ? { attachments } : {}) }
    : target;
}

function normalizeStartReviewArgs(
  args: Record<string, unknown>,
): StartReviewToolArgs | undefined {
  const parsed = validateStartReviewArgs(args);
  return parsed.ok ? parsed.value : undefined;
}

function validateStartReviewArgs(
  args: Record<string, unknown>,
): { ok: true; value: StartReviewToolArgs } | { ok: false; message: string } {
  const runMode =
    args.runMode === undefined
      ? undefined
      : readChoice(args.runMode, START_REVIEW_RUN_MODES);
  if (args.runMode !== undefined && !runMode) {
    return {
      ok: false,
      message: `start_review runMode must be one of: ${START_REVIEW_RUN_MODES.join(", ")}.`,
    };
  }
  const afterReview =
    args.afterReview === undefined
      ? undefined
      : readChoice(args.afterReview, START_REVIEW_AFTER_ACTIONS);
  if (args.afterReview !== undefined && !afterReview) {
    return {
      ok: false,
      message: `start_review afterReview must be one of: ${START_REVIEW_AFTER_ACTIONS.join(", ")}.`,
    };
  }
  const targetRecord =
    args.target && typeof args.target === "object" && !Array.isArray(args.target)
      ? args.target as Record<string, unknown>
      : undefined;
  if (!targetRecord) {
    return {
      ok: false,
      message: "start_review requires a structured target object with a valid type.",
    };
  }

  let target: StartReviewToolArgs["target"] | undefined;
  switch (targetRecord.type) {
    case "uncommittedChanges":
      target = { type: "uncommittedChanges" };
      break;
    case "pullRequest": {
      const url = readTrimmedString(targetRecord.url);
      if (url) target = { type: "pullRequest", url: normalizePullRequestUrl(url) };
      break;
    }
    case "pullRequests": {
      const members: unknown = targetRecord.pullRequests;
      if (!Array.isArray(members) || members.length < PULL_REQUEST_SET_MIN
        || members.length > PULL_REQUEST_SET_MAX) {
        return {
          ok: false,
          message: `start_review pullRequests target requires ${PULL_REQUEST_SET_MIN} to ${PULL_REQUEST_SET_MAX} distinct GitHub.com pull request URLs.`,
        };
      }
      const urls: string[] = [];
      for (const member of members as unknown[]) {
        const url = member && typeof member === "object" && "url" in member
          ? readTrimmedString(member.url) : undefined;
        if (!url) {
          return {
            ok: false,
            message: "Each entry in start_review target.pullRequests requires a non-empty url.",
          };
        }
        urls.push(normalizePullRequestUrl(url));
      }
      const problem = pullRequestSetProblem(urls);
      if (problem) {
        return { ok: false, message: `start_review target.pullRequests is invalid: ${problem}` };
      }
      target = { type: "pullRequests", pullRequests: urls.map((url) => ({ url })) };
      break;
    }
    case "baseBranch": {
      const branch = readTrimmedString(targetRecord.branch);
      if (branch) {
        target = { type: "baseBranch", branch };
      }
      break;
    }
    case "branch": {
      const branch = readTrimmedString(targetRecord.branch);
      if (branch) {
        target = { type: "branch", branch };
      }
      break;
    }
    case "path": {
      const targetPath = readTrimmedString(targetRecord.path);
      if (targetPath) {
        target = { type: "path", path: targetPath };
      }
      break;
    }
    case "commit": {
      const sha = readTrimmedString(targetRecord.sha);
      if (sha) {
        target = {
          type: "commit",
          sha,
          title: readTrimmedString(targetRecord.title) ?? null,
        };
      }
      break;
    }
    case "custom": {
      const instructions = readTrimmedString(targetRecord.instructions);
      if (instructions) {
        target = { type: "custom", instructions };
      }
      break;
    }
    default:
      return {
        ok: false,
        message: `start_review target.type must be one of: ${START_REVIEW_TARGET_TYPES.join(", ")}.`,
      };
  }
  if (!target) {
    return {
      ok: false,
      message: `start_review target of type "${String(targetRecord.type)}" is missing its required non-empty field.`,
    };
  }

  for (const field of ["continuation", "cwd", "reviewBackend", "model", "reasoningEffort", "serviceTier"] as const) {
    if (Object.hasOwn(args, field) && args[field] !== undefined && !readTrimmedString(args[field])) {
      return {
        ok: false,
        message: `start_review ${field} must be a non-empty string when provided.`,
      };
    }
  }
  if (Object.hasOwn(args, "fastMode") && args.fastMode !== undefined && typeof args.fastMode !== "boolean") {
    return {
      ok: false,
      message: "start_review fastMode must be a boolean when provided.",
    };
  }

  const cwd = readTrimmedString(args.cwd);
  const reviewBackend = readTrimmedString(args.reviewBackend);
  const model = readTrimmedString(args.model);
  const reasoningEffort = readTrimmedString(args.reasoningEffort);
  const serviceTier = readTrimmedString(args.serviceTier);
  const fastMode = typeof args.fastMode === "boolean" ? args.fastMode : undefined;

  return {
    ok: true,
    value: {
      target,
      ...(runMode ? { runMode } : {}),
      ...(afterReview ? { afterReview } : {}),
      ...(args.continuation ? { continuation: readTrimmedString(args.continuation) } : {}),
      ...(cwd ? { cwd } : {}),
      ...(reviewBackend ? { reviewBackend: reviewBackend as StartReviewToolArgs["reviewBackend"] } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
    },
  };
}

function normalizeMoveThreadWorkspaceArgs(
  args: Record<string, unknown>,
): MoveThreadWorkspaceToolArgs | undefined {
  // Omitted, PwrAgent picks local-to-worktree or worktree-to-worktree from
  // where the thread works now.
  const direction =
    args.direction === undefined
      ? undefined
      : readChoice(args.direction, THREAD_WORKSPACE_HANDOFF_DIRECTIONS);
  if (args.direction !== undefined && !direction) {
    return undefined;
  }
  const strategy =
    args.strategy === undefined
      ? undefined
      : readChoice(args.strategy, THREAD_WORKSPACE_HANDOFF_STRATEGIES);
  if (args.strategy !== undefined && !strategy) {
    return undefined;
  }

  const optionalStringFields = [
    "backend",
    "targetPath",
    "repositoryPath",
    "sourcePath",
    "sourceBranch",
    "leaveLocalBranch",
    "newBranchName",
    "baseRef",
  ] as const;
  for (const field of optionalStringFields) {
    if (Object.hasOwn(args, field) && !readTrimmedString(args[field])) {
      return undefined;
    }
  }
  const backend = readTrimmedString(args.backend);
  const targetPath = readTrimmedString(args.targetPath);
  if (direction === "to-project") {
    if (!targetPath || [
      "strategy", "repositoryPath", "sourcePath", "sourceBranch", "leaveLocalBranch", "newBranchName", "baseRef",
    ].some((field) => Object.hasOwn(args, field))) {
      return undefined;
    }
  } else if (targetPath) {
    return undefined;
  }
  const repositoryPath = readTrimmedString(args.repositoryPath);
  const sourcePath = readTrimmedString(args.sourcePath);
  const sourceBranch = readTrimmedString(args.sourceBranch);
  const leaveLocalBranch = readTrimmedString(args.leaveLocalBranch);
  const newBranchName = readTrimmedString(args.newBranchName);
  const baseRef = readTrimmedString(args.baseRef);
  // A fresh worktree leaves the source on its branch, so nothing can move.
  if (
    baseRef
    && (direction === "worktree-to-local" || strategy === "move-branch" || leaveLocalBranch)
  ) {
    return undefined;
  }

  return {
    ...(direction ? { direction } : {}),
    ...(targetPath ? { targetPath } : {}),
    ...(strategy ? { strategy } : {}),
    ...(backend ? { backend: backend as MoveThreadWorkspaceToolArgs["backend"] } : {}),
    ...(repositoryPath ? { repositoryPath } : {}),
    ...(sourcePath ? { sourcePath } : {}),
    ...(sourceBranch ? { sourceBranch } : {}),
    ...(leaveLocalBranch ? { leaveLocalBranch } : {}),
    ...(newBranchName ? { newBranchName } : {}),
    ...(baseRef ? { baseRef } : {}),
  };
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readChoice<TValue extends string>(
  value: unknown,
  choices: readonly TValue[],
): TValue | undefined {
  return typeof value === "string" && choices.includes(value as TValue)
    ? (value as TValue)
    : undefined;
}

function threadOrchestrationResponseToAgentToolResult(
  response: PwrAgentThreadOrchestrationResponse,
): AgentToolDispatchResult {
  if (response.ok) {
    return agentToolSuccess(response.data);
  }
  return agentToolFailure({
    code: response.error.code,
    message: response.error.message,
    data: response.error.data,
  });
}
