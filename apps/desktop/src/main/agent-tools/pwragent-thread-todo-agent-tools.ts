import type {
  AppServerBackendKind,
  AppServerThreadReviewEntry,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  PwrAgentThreadTodoOperationName,
  ThreadTodo,
  ThreadTodoStatus,
} from "@pwragent/shared/contracts/thread-todos";
import {
  PWRAGENT_THREAD_TODO_OPERATION_NAMES,
  THREAD_TODO_DETAIL_MAX_LENGTH,
  THREAD_TODO_ITEM_TEXT_MAX_LENGTH,
  THREAD_TODO_MAX_ITEMS,
  THREAD_TODO_MAX_PREREQUISITES,
  THREAD_TODO_PROMPT_MAX_LENGTH,
  THREAD_TODO_TITLE_MAX_LENGTH,
  parseThreadTodoItemTexts,
  parseThreadTodoMessageTarget,
  THREAD_TODO_PLACEMENTS,
  threadTodoPrerequisites,
  threadTodoSteps,
} from "@pwragent/shared/contracts/thread-todos";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { isAppServerBackendKind, type ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import {
  MAX_HANDS_OFF_RULE_TEXT,
  normalizeHandsOffRepository,
} from "@pwragent/shared/project-forge-automation";
import { parseInitialThreadContinueAfter } from "@pwragent/shared/contracts/thread-dependencies";
import type {
  AgentToolCallContext,
  AgentToolDefinition,
  AgentToolDispatchResult,
} from "./agent-tool-definition.js";
import { agentToolFailure, agentToolSuccess } from "./agent-tool-definition.js";
import { localMemberRole } from "../member-containment";
import { getOptionalOwnerHostServices } from "../owner-host";
import { AgentToolRouter } from "./agent-tool-router.js";
import { buildInitialContinueAfterInputSchema } from "./continue-after-schema.js";
import type {
  AddThreadTodoAction,
  AddThreadTodoInput,
  ThreadTodoActionPatch,
  UpdateThreadTodoInput,
} from "../thread-todos/thread-todo-service.js";
import { ThreadTodoError } from "../thread-todos/thread-todo-service.js";
import {
  buildPwrAgentThreadReviewToolDefinitions,
  type PwrAgentThreadReviewHandler,
} from "./pwragent-thread-review-agent-tools";

export const PWRAGENT_THREAD_TODO_UNAVAILABLE_MESSAGE =
  "PwrAgent to-do tools are not available.";

const KEY_MAX_LENGTH = 80;
const PROJECT_MAX_LENGTH = 1_000;
const MODEL_SETTING_MAX_LENGTH = 200;
const EXECUTION_MODES = ["default", "auto", "full-access"] as const satisfies
  readonly ThreadExecutionMode[];
const WORK_MODES = ["local", "worktree"] as const;
const PLACEMENT_DESCRIPTION = [
  "sibling, the default, files the new thread beside this one, under this thread's parent.",
  "A sibling of a top-level thread is another top-level thread.",
  "Use sub_thread only for work that belongs to this thread alone, such as a fix it depends on.",
  "Use top_level for work unrelated to this thread's parent.",
  "Work for another project is always top_level, and sub_thread is refused there.",
  "The operator can change it before starting.",
].join(" ");
const TODO_WRITING_GUIDANCE = [
  "Write titles, details, and handoff prompts in clear, natural language for the operator.",
  "Use normal spacing and complete sentences, without compressed agent shorthand.",
  "Organize longer prompts with Markdown headings, lists, and tables where helpful.",
].join(" ");
// Repeated on add_todo and list_todos: a backend that loads tool schemas on
// demand may not read resolve_todo until the work is done.
const CLAIM_GUIDANCE = [
  "When the operator asks you to do a card's work in this thread, claim it first.",
  "Call resolve_todo with resolution sent_here before you start, as the card's Do it here button does.",
].join(" ");

type ThreadTodoToolContext = {
  draftsOnly?: boolean;
  turnId?: string;
  backend: AppServerBackendKind;
  threadId: string;
  /** Internal-only: set by ForgeToolBridge when merge_pull_request raises a durable approval card. */
  bypassMergeOfferGate?: boolean;
};

type TodoOwner = Pick<ThreadTodoToolContext, "backend" | "threadId">;

export type LegacyParentResolver = (child: TodoOwner, parentId: string) => AppServerBackendKind | undefined;

const OWNER_PROPERTIES = {
  backend: { type: "string", description: "Local descendant's provider. Supply with threadId." },
  threadId: { type: "string", description: "Local descendant's thread ID. Supply with backend." },
};
const OWNER_GUIDANCE =
  "Defaults to this thread. Coordinators can pass backend and threadId together for one local child or deeper descendant without waking it.";

export type PwrAgentThreadTodoHandler = {
  loadLegacyParentResolver?: () => Promise<LegacyParentResolver>;
  readParentSnapshot?: <T>(inspect: (lookup: (owner: TodoOwner) => Pick<
    ThreadOverlayState, "backend" | "threadId" | "parentThreadId" | "parentThreadBackend"
      | "parentThreadInstanceId" | "archiveTombstonedAt"
  > | undefined) => T) => T;
  reviews?: PwrAgentThreadReviewHandler;
  /** Returns IDs whose import failed and may be retried with a later read. */
  importReviews?: (context: ThreadTodoToolContext, entries: AppServerThreadReviewEntry[]) => readonly string[] | void;
  add: (
    context: ThreadTodoToolContext,
    input: AddThreadTodoInput,
  ) => Promise<{ todo: ThreadTodo; created: boolean }>;
  update: (
    context: ThreadTodoToolContext,
    target: { id?: string; key?: string },
    input: UpdateThreadTodoInput,
  ) => Promise<ThreadTodo>;
  list: (
    context: ThreadTodoToolContext,
    status: ThreadTodoStatus | "all",
  ) => ThreadTodo[] | Promise<ThreadTodo[]>;
  resolve: (
    context: ThreadTodoToolContext,
    target: {
      id?: string;
      key?: string;
      status: Exclude<ThreadTodoStatus, "open">;
      /** With done: the operator handed the card to this thread. */
      resolution?: "sent_here";
      allowOpenItems?: boolean;
    },
  ) => ThreadTodo | Promise<ThreadTodo>;
};

export function buildPwrAgentThreadTodoToolRouter(
  handler: PwrAgentThreadTodoHandler | undefined,
): AgentToolRouter {
  return new AgentToolRouter([
    ...buildPwrAgentThreadTodoToolDefinitions(handler),
    ...buildPwrAgentThreadReviewToolDefinitions(handler?.reviews),
  ], {
    unsupportedMessage: "Unsupported PwrAgent to-do tool.",
  });
}

export function isPwrAgentThreadTodoToolName(
  tool: string,
): tool is PwrAgentThreadTodoOperationName {
  return (PWRAGENT_THREAD_TODO_OPERATION_NAMES as readonly string[]).includes(tool);
}

const textField = { type: "string" };
const checklist = { type: "array", items: textField };
const draftFields = { title: textField, detail: textField, key: textField, items: checklist, prerequisites: checklist };
const proposalFields = { type: { type: "string", enum: ["start_thread"] }, prompt: textField, title: textField };
const containedFields = {
  add_todo: {
    ...draftFields,
    action: { type: "object", additionalProperties: false, properties: proposalFields, required: ["type", "prompt"] },
  },
  update_todo: { ...draftFields, id: textField, check: checklist, uncheck: checklist, prompt: textField },
  list_todos: { status: { type: "string", enum: ["open", "done", "dismissed", "all"] } },
  resolve_todo: {
    id: textField, key: textField, status: { type: "string", enum: ["done", "dismissed"] },
    allowOpenItems: { type: "boolean" },
  },
} satisfies Record<PwrAgentThreadTodoOperationName, Record<string, unknown>>;

function containedCards(): boolean {
  return !!getOptionalOwnerHostServices() && localMemberRole() === "contained";
}

function acceptsDraft(operation: PwrAgentThreadTodoOperationName, args: Record<string, unknown>): boolean {
  if (Object.keys(args).some((key) => !Object.hasOwn(containedFields[operation], key))) return false;
  const action = args.action;
  return action === undefined || (operation === "add_todo" && !!action && typeof action === "object"
    && !Array.isArray(action) && "type" in action && action.type === "start_thread"
    && Object.keys(action).every((key) => Object.hasOwn(proposalFields, key)));
}

export function buildPwrAgentThreadTodoToolDefinitions(
  handler: PwrAgentThreadTodoHandler | undefined,
): AgentToolDefinition<PwrAgentThreadTodoOperationName>[] {
  const restricted = containedCards();
  return PWRAGENT_THREAD_TODO_OPERATION_NAMES.map((operation) => ({
    namespace: PWRAGENT_TOOL_NAMESPACE,
    name: operation,
    annotations: { readOnlyHint: operation === "list_todos" },
    description: restricted
      ? `${operation} for this thread only. Use id or key for updates and resolution. A start_thread prompt is a proposal only. Only the operator can choose a destination and launch it.`
      : descriptionForOperation(operation),
    inputSchema: restricted ? {
      type: "object", additionalProperties: false, properties: containedFields[operation],
      ...(operation === "add_todo" ? { required: ["title"] } : {}),
    } : inputSchemaForOperation(operation),
    deferLoading: false,
    dispatch: async (args, context): Promise<AgentToolDispatchResult> => {
      if (!handler) {
        return agentToolFailure({
          code: "internal_error",
          message: PWRAGENT_THREAD_TODO_UNAVAILABLE_MESSAGE,
        });
      }
      try {
        // A live session can still hold the full catalog after a role change.
        const draftsOnly = containedCards();
        if (draftsOnly && (!context.threadId?.trim() || !acceptsDraft(operation, args))) {
          return agentToolFailure({ code: "invalid_arguments", message: "Only this thread’s reminders, checklists and start_thread drafts are allowed." });
        }
        return await dispatchOperation(operation, args, context, handler, draftsOnly);
      } catch (error) {
        if (error instanceof ThreadTodoError) {
          return agentToolFailure({ code: error.code, message: error.message });
        }
        return agentToolFailure({
          code: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  }));
}

async function withTodoOwner<T>(
  args: Record<string, unknown>,
  caller: TodoOwner,
  handler: PwrAgentThreadTodoHandler,
  use: (owner: TodoOwner) => T | Promise<T>,
): Promise<T> {
  if ("instanceId" in args) {
    throw new ThreadTodoError("invalid_arguments", "To-do targets must be local. Remote instances are unsupported.");
  }
  if (!("backend" in args) && !("threadId" in args)) return use(caller);
  const { backend, threadId } = args;
  if (typeof backend !== "string" || !isAppServerBackendKind(backend)
    || typeof threadId !== "string" || !threadId.trim()) {
    throw new ThreadTodoError("invalid_arguments", "Supply a valid backend and threadId together.");
  }
  const target = { backend, threadId };
  const isCaller = (owner: TodoOwner) => owner.backend === caller.backend && owner.threadId === caller.threadId;
  if (isCaller(target)) return use(caller);
  if (args.resolution === "sent_here") {
    throw new ThreadTodoError("invalid_arguments", "sent_here applies only to the calling thread.");
  }

  // Never stitch together links from different placements. If a legacy
  // lookup must await providers, restart from the target on a fresh snapshot.
  const check = (resolveLegacy?: LegacyParentResolver) => handler.readParentSnapshot?.((lookup) => {
    const visited = new Set<string>();
    let owner: TodoOwner = target;
    let found = false;
    while (visited.size < 128) {
      const key = JSON.stringify([owner.backend, owner.threadId]);
      if (visited.has(key)) break;
      visited.add(key);
      // Continue above the caller so a cycle through it cannot confer access.
      found ||= isCaller(owner);
      const row = lookup(owner);
      if (row && (row.backend !== owner.backend || row.threadId !== owner.threadId
        || row.archiveTombstonedAt !== undefined)) break;
      // Detachment retains handoff provenance. Only current local links count.
      if (!row?.parentThreadId || row.parentThreadInstanceId) return found;
      if (!row.parentThreadBackend && !resolveLegacy) return "legacy";
      const parentBackend = row.parentThreadBackend ?? resolveLegacy?.(owner, row.parentThreadId);
      if (!parentBackend) break;
      owner = { backend: parentBackend, threadId: row.parentThreadId };
    }
    return false;
  });
  let allowed = check();
  if (allowed === "legacy" && handler.loadLegacyParentResolver) {
    allowed = check(await handler.loadLegacyParentResolver());
  }
  if (allowed === true) return use(target);
  throw new ThreadTodoError("not_found", "Target must be this thread or a verified local descendant.");
}

async function dispatchOperation(
  operation: PwrAgentThreadTodoOperationName,
  args: Record<string, unknown>,
  callContext: AgentToolCallContext,
  handler: PwrAgentThreadTodoHandler,
  draftsOnly: boolean,
): Promise<AgentToolDispatchResult> {
  const context = {
    ...(draftsOnly ? { draftsOnly: true } : {}),
    backend: callContext.backend,
    threadId: callContext.threadId,
  };
  switch (operation) {
    case "add_todo": {
      const parsed = normalizeAddTodoArgs(args);
      if (!parsed.ok) {
        return agentToolFailure({ code: "invalid_arguments", message: parsed.message });
      }
      const { todo, created } = await handler.add({ ...context, ...(callContext.turnId ? { turnId: callContext.turnId } : {}) }, parsed.value);
      return agentToolSuccess({ created, todo: summarizeTodo(todo) });
    }
    case "update_todo": {
      const parsed = normalizeUpdateTodoArgs(args);
      if (!parsed.ok) {
        return agentToolFailure({ code: "invalid_arguments", message: parsed.message });
      }
      const todo = await handler.update(context, parsed.target, parsed.value);
      return agentToolSuccess({ todo: summarizeTodo(todo) });
    }
    case "list_todos": {
      const status = args.status === undefined ? "open" : args.status;
      if (
        status !== "open"
        && status !== "done"
        && status !== "dismissed"
        && status !== "all"
      ) {
        return agentToolFailure({
          code: "invalid_arguments",
          message: "list_todos status must be open, done, dismissed or all.",
        });
      }
      const todos = await withTodoOwner(args, context, handler, (owner) => handler.list(owner, status));
      return agentToolSuccess({ todos: todos.map(summarizeTodo) });
    }
    case "resolve_todo": {
      const id = optionalString(args.id);
      const key = optionalString(args.key);
      const status = args.status === undefined ? "done" : args.status;
      if (!id && !key) {
        return agentToolFailure({
          code: "invalid_arguments",
          message: "resolve_todo requires id or key.",
        });
      }
      if (status !== "done" && status !== "dismissed") {
        return agentToolFailure({
          code: "invalid_arguments",
          message: "resolve_todo status must be done or dismissed.",
        });
      }
      if (args.allowOpenItems !== undefined && typeof args.allowOpenItems !== "boolean") {
        return agentToolFailure({
          code: "invalid_arguments",
          message: "resolve_todo allowOpenItems must be true or false.",
        });
      }
      if (args.resolution !== undefined && args.resolution !== "sent_here") {
        return agentToolFailure({
          code: "invalid_arguments",
          message: "resolve_todo resolution must be sent_here.",
        });
      }
      if (args.resolution !== undefined && status !== "done") {
        return agentToolFailure({
          code: "invalid_arguments",
          message: "resolve_todo resolution applies only to done.",
        });
      }
      const todo = await withTodoOwner(args, context, handler, (owner) => handler.resolve(owner, {
        ...(id ? { id } : {}),
        ...(key ? { key } : {}),
        status,
        ...(args.resolution === "sent_here" ? { resolution: "sent_here" as const } : {}),
        ...(args.allowOpenItems === true ? { allowOpenItems: true } : {}),
      }));
      return agentToolSuccess({ todo: summarizeTodo(todo) });
    }
  }
}

export function normalizeAddTodoArgs(
  args: Record<string, unknown>,
): { ok: true; value: AddThreadTodoInput } | { ok: false; message: string } {
  const title = optionalString(args.title);
  if (!title) {
    return { ok: false, message: "add_todo requires a non-empty title." };
  }
  if (title.length > THREAD_TODO_TITLE_MAX_LENGTH) {
    return {
      ok: false,
      message: `add_todo title must be at most ${THREAD_TODO_TITLE_MAX_LENGTH} characters.`,
    };
  }
  const detail = optionalString(args.detail);
  if (detail && detail.length > THREAD_TODO_DETAIL_MAX_LENGTH) {
    return {
      ok: false,
      message: `add_todo detail must be at most ${THREAD_TODO_DETAIL_MAX_LENGTH} characters.`,
    };
  }
  const key = optionalString(args.key);
  if (key && key.length > KEY_MAX_LENGTH) {
    return {
      ok: false,
      message: `add_todo key must be at most ${KEY_MAX_LENGTH} characters.`,
    };
  }
  const instanceId = optionalString(args.instanceId);
  const project = optionalString(args.project);
  if (project && project.length > PROJECT_MAX_LENGTH) {
    return {
      ok: false,
      message: `add_todo project must be at most ${PROJECT_MAX_LENGTH} characters.`,
    };
  }
  const checklist = readChecklistTexts(args, "add_todo");
  if (!checklist.ok) {
    return checklist;
  }
  const action = normalizeAction(args.action);
  if (action && !action.ok) {
    return action;
  }
  return {
    ok: true,
    value: {
      title,
      ...(detail ? { detail } : {}),
      ...checklist.value,
      ...(key ? { key } : {}),
      ...(project ? { project } : {}),
      ...(instanceId ? { instanceId } : {}),
      ...(action ? { action: action.value } : {}),
    },
  };
}

function normalizeAction(
  value: unknown,
): { ok: true; value: AddThreadTodoAction } | { ok: false; message: string } | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "add_todo action must be an object." };
  }
  const action = value as Record<string, unknown>;
  if (action.continueAfter !== undefined && action.type !== "start_thread") {
    return {
      ok: false,
      message: "action.continueAfter is only supported when action.type is start_thread.",
    };
  }
  switch (action.type) {
    case "send_message": {
      const prompt = optionalString(action.prompt);
      const target = parseThreadTodoMessageTarget(action.target);
      if (!prompt || prompt.length > THREAD_TODO_PROMPT_MAX_LENGTH || !target) {
        return { ok: false, message: "send_message requires a prompt of at most 20000 characters and target with backend and threadId." };
      }
      return { ok: true, value: { type: "send_message", prompt, target } };
    }
    case "start_review": {
      if (action.pullRequest === undefined) {
        return { ok: true, value: { type: "start_review" } };
      }
      const pullRequest = normalizePullRequestReference(action.pullRequest);
      if (!pullRequest || (!pullRequest.startsWith("https://") && !Number.isSafeInteger(Number(pullRequest)))) {
        return {
          ok: false,
          message: "start_review pullRequest must be a PR number or a github.com pull request URL.",
        };
      }
      // The owner resolves a number against the calling thread before saving.
      return { ok: true, value: { type: "start_review", pullRequest } };
    }
    case "merge_pull_request": {
      const pullRequest = normalizePullRequestReference(action.pullRequest);
      if (!pullRequest) {
        return {
          ok: false,
          message:
            "merge_pull_request requires pullRequest: a PR number or a github.com pull request URL.",
        };
      }
      // The merge method is the operator's pick at click time, so any
      // method the agent names is ignored rather than refused.
      return {
        ok: true,
        value: { type: "merge_pull_request", pullRequest },
      };
    }
    case "add_forge_hands_off_rule": {
      const repository = normalizeHandsOffRepository(action.repository);
      if (!repository) {
        return { ok: false, message: "add_forge_hands_off_rule requires repository as owner/name, the PRs' destination repository." };
      }
      if (action.label !== undefined && typeof action.label !== "string") {
        return { ok: false, message: "add_forge_hands_off_rule label must be a string." };
      }
      const label = optionalString(action.label);
      if (label && label.length > MAX_HANDS_OFF_RULE_TEXT) {
        return { ok: false, message: `add_forge_hands_off_rule label must be at most ${MAX_HANDS_OFF_RULE_TEXT} characters.` };
      }
      return { ok: true, value: { type: "add_forge_hands_off_rule", repository, ...(label ? { label } : {}) } };
    }
    case "start_thread": {
      const prompt = optionalString(action.prompt);
      if (!prompt) {
        return { ok: false, message: "start_thread requires a non-empty prompt." };
      }
      if (prompt.length > THREAD_TODO_PROMPT_MAX_LENGTH) {
        return {
          ok: false,
          message: `start_thread prompt must be at most ${THREAD_TODO_PROMPT_MAX_LENGTH} characters.`,
        };
      }
      const workMode = action.workMode;
      if (workMode !== undefined && !isOneOf(workMode, WORK_MODES)) {
        return { ok: false, message: "start_thread workMode must be local or worktree." };
      }
      const placement = action.placement;
      if (placement !== undefined && !isOneOf(placement, THREAD_TODO_PLACEMENTS)) {
        return { ok: false, message: "start_thread placement must be sibling, sub_thread or top_level." };
      }
      const executionMode = action.executionMode;
      if (executionMode !== undefined && !isOneOf(executionMode, EXECUTION_MODES)) {
        return {
          ok: false,
          message: "start_thread executionMode must be default, auto or full-access.",
        };
      }
      const title = optionalString(action.title);
      const backend = action.backend;
      if (backend !== undefined && (typeof backend !== "string" || !isAppServerBackendKind(backend))) {
        return { ok: false, message: "start_thread backend must name a registered provider." };
      }
      const model = optionalString(action.model);
      const reasoningEffort = optionalString(action.reasoningEffort);
      let continueAfter: ReturnType<typeof parseInitialThreadContinueAfter> extends { ok: true; value: infer V } | { ok: false; message: string } ? V | undefined : never;
      if (action.continueAfter !== undefined) {
        const parsed = parseInitialThreadContinueAfter(action.continueAfter, "start_thread continueAfter");
        if (!parsed.ok) return parsed;
        continueAfter = parsed.value;
      }
      return {
        ok: true,
        value: {
          type: "start_thread",
          prompt,
          ...(title ? { title: title.slice(0, THREAD_TODO_TITLE_MAX_LENGTH) } : {}),
          ...(backend ? { backend } : {}),
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(executionMode ? { executionMode } : {}),
          ...(workMode ? { workMode } : {}),
          ...(placement ? { placement } : {}),
          ...(continueAfter ? { continueAfter } : {}),
        },
      };
    }
    default:
      return {
        ok: false,
        message:
          "add_todo action.type must be start_review, merge_pull_request, start_thread, send_message or add_forge_hands_off_rule.",
      };
  }
}

/**
 * The card's step and prerequisite texts, each left out when absent so a
 * restated card keeps that list. Prerequisites have their own, smaller cap.
 */
function readChecklistTexts(
  args: Record<string, unknown>,
  operation: "add_todo" | "update_todo",
):
  | { ok: true; value: { items?: string[]; prerequisites?: string[] } }
  | { ok: false; message: string } {
  const value: { items?: string[]; prerequisites?: string[] } = {};
  for (const [field, maxItems] of [
    ["items", THREAD_TODO_MAX_ITEMS],
    ["prerequisites", THREAD_TODO_MAX_PREREQUISITES],
  ] as const) {
    if (args[field] === undefined) continue;
    const texts = parseThreadTodoItemTexts(args[field], `${operation} ${field}`, maxItems);
    if (!texts.ok) return texts;
    value[field] = texts.value;
  }
  return { ok: true, value };
}

/**
 * update_todo's fields are a patch: an absent field is left alone, and an
 * empty string clears an optional one back to its default. That keeps
 * "use another model" from making the thread restate the whole card.
 */
export function normalizeUpdateTodoArgs(
  args: Record<string, unknown>,
):
  | { ok: true; target: { id?: string; key?: string }; value: UpdateThreadTodoInput }
  | { ok: false; message: string } {
  const id = optionalString(args.id);
  const key = optionalString(args.key);
  if (!id && !key) {
    return { ok: false, message: "update_todo requires id or key." };
  }
  const value: UpdateThreadTodoInput = {};
  if (args.title !== undefined) {
    const title = optionalString(args.title);
    if (!title) {
      return { ok: false, message: "update_todo title cannot be empty." };
    }
    if (title.length > THREAD_TODO_TITLE_MAX_LENGTH) {
      return {
        ok: false,
        message: `update_todo title must be at most ${THREAD_TODO_TITLE_MAX_LENGTH} characters.`,
      };
    }
    value.title = title;
  }
  const detail = readClearable(args.detail, "detail", THREAD_TODO_DETAIL_MAX_LENGTH);
  if (detail && !detail.ok) return detail;
  if (detail) value.detail = detail.value;
  const project = readClearable(args.project, "project", PROJECT_MAX_LENGTH);
  if (project && !project.ok) return project;
  if (project) value.project = project.value;
  const checklist = readChecklistTexts(args, "update_todo");
  if (!checklist.ok) return checklist;
  Object.assign(value, checklist.value);
  for (const field of ["check", "uncheck"] as const) {
    if (args[field] === undefined) continue;
    const ids = readItemIds(args[field], field);
    if (!ids.ok) return ids;
    if (ids.value.length > 0) value[field] = ids.value;
  }

  const action: ThreadTodoActionPatch = {};
  if (args.prompt !== undefined) {
    const prompt = optionalString(args.prompt);
    if (!prompt) {
      return { ok: false, message: "update_todo prompt cannot be empty." };
    }
    if (prompt.length > THREAD_TODO_PROMPT_MAX_LENGTH) {
      return {
        ok: false,
        message: `update_todo prompt must be at most ${THREAD_TODO_PROMPT_MAX_LENGTH} characters.`,
      };
    }
    action.prompt = prompt;
  }
  const threadTitle = readClearable(args.threadTitle, "threadTitle", THREAD_TODO_TITLE_MAX_LENGTH);
  if (threadTitle && !threadTitle.ok) return threadTitle;
  if (threadTitle) action.title = threadTitle.value;
  const backend = readClearable(args.backend, "backend", MODEL_SETTING_MAX_LENGTH);
  if (backend && !backend.ok) return backend;
  if (backend?.ok) {
    if (backend.value !== null && !isAppServerBackendKind(backend.value)) {
      return { ok: false, message: "update_todo backend must name a registered provider, or be empty to inherit." };
    }
    action.backend = backend.value;
  }
  for (const field of ["model", "reasoningEffort"] as const) {
    const parsed = readClearable(args[field], field, MODEL_SETTING_MAX_LENGTH);
    if (parsed && !parsed.ok) return parsed;
    if (parsed) action[field] = parsed.value;
  }
  const executionMode = readClearableChoice(args.executionMode, "executionMode", EXECUTION_MODES);
  if (executionMode && !executionMode.ok) return executionMode;
  if (executionMode) action.executionMode = executionMode.value;
  const workMode = readClearableChoice(args.workMode, "workMode", WORK_MODES);
  if (workMode && !workMode.ok) return workMode;
  if (workMode) action.workMode = workMode.value;
  const placement = readClearableChoice(args.placement, "placement", THREAD_TODO_PLACEMENTS);
  if (placement && !placement.ok) return placement;
  if (placement) action.placement = placement.value;
  if (args.clearContinueAfter !== undefined && typeof args.clearContinueAfter !== "boolean") {
    return { ok: false, message: "update_todo clearContinueAfter must be true or false." };
  }
  if (args.clearContinueAfter === true && args.continueAfter !== undefined) {
    return { ok: false, message: "update_todo cannot combine continueAfter with clearContinueAfter." };
  }
  if (args.clearContinueAfter === true) {
    action.continueAfter = null;
  } else if (args.continueAfter !== undefined) {
    const parsed = parseInitialThreadContinueAfter(args.continueAfter, "update_todo continueAfter");
    if (!parsed.ok) return parsed;
    action.continueAfter = parsed.value;
  }
  if (args.pullRequest !== undefined) {
    const pullRequest = normalizePullRequestReference(args.pullRequest);
    if (!pullRequest) {
      return {
        ok: false,
        message: "update_todo pullRequest must be a PR number or a github.com pull request URL.",
      };
    }
    action.pullRequest = pullRequest;
  }
  if (Object.keys(action).length > 0) value.action = action;
  if (Object.keys(value).length === 0) {
    return { ok: false, message: "update_todo needs at least one field to change." };
  }
  return {
    ok: true,
    target: { ...(id ? { id } : {}), ...(key ? { key } : {}) },
    value,
  };
}

function readItemIds(
  value: unknown,
  name: "check" | "uncheck",
): { ok: true; value: string[] } | { ok: false; message: string } {
  if (
    !Array.isArray(value)
    || value.length > THREAD_TODO_MAX_ITEMS + THREAD_TODO_MAX_PREREQUISITES
    || !value.every((entry) => typeof entry === "string" && entry.trim())
  ) {
    return {
      ok: false,
      message: `update_todo ${name} must be an array of at most ${THREAD_TODO_MAX_ITEMS + THREAD_TODO_MAX_PREREQUISITES} step ids.`,
    };
  }
  return { ok: true, value: [...new Set(value.map((entry: string) => entry.trim()))] };
}

/** Absent → undefined; "" → clear (null); otherwise the trimmed string. */
function readClearable(
  value: unknown,
  name: string,
  maxLength: number,
): { ok: true; value: string | null } | { ok: false; message: string } | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    return { ok: false, message: `update_todo ${name} must be a string.` };
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    return { ok: false, message: `update_todo ${name} must be at most ${maxLength} characters.` };
  }
  return { ok: true, value: trimmed || null };
}

function readClearableChoice<T extends string>(
  value: unknown,
  name: string,
  choices: readonly T[],
): { ok: true; value: T | null } | { ok: false; message: string } | undefined {
  if (value === undefined) return undefined;
  if (value === "") return { ok: true, value: null };
  if (!isOneOf(value, choices)) {
    return { ok: false, message: `update_todo ${name} must be ${choices.join(", ")}, or empty to clear it.` };
  }
  return { ok: true, value };
}

function isOneOf<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return typeof value === "string" && (choices as readonly string[]).includes(value);
}

/**
 * `gh pr merge` takes a number, a URL or a branch. Branch names are refused:
 * the card must name one PR, not whatever the branch points at when clicked.
 */
export function normalizePullRequestReference(value: unknown): string | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? String(value) : undefined;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim().replace(/^#/, "");
  if (/^[1-9]\d*$/.test(trimmed)) {
    return trimmed;
  }
  return /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/[1-9]\d*\/?$/.test(trimmed)
    ? trimmed.replace(/\/$/, "")
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function summarizeTodo(todo: ThreadTodo): Record<string, unknown> {
  return {
    id: todo.id,
    ...(todo.key ? { key: todo.key } : {}),
    kind: todo.kind,
    status: todo.status,
    title: todo.title,
    ...(todo.detail ? { detail: todo.detail } : {}),
    ...summarizeItems(todo),
    ...(todo.action ? { action: todo.action } : {}),
    ...(todo.targetProject
      ? { project: { label: todo.targetProject.label, path: todo.targetProject.path } }
      : {}),
    ...(todo.result ? { result: todo.result } : {}),
    ...(todo.error ? { error: todo.error } : {}),
    createdAt: new Date(todo.createdAt).toISOString(),
  };
}

/** Steps and prerequisites as two lists, each in the order the thread gave. */
function summarizeItems(todo: ThreadTodo): Record<string, unknown> {
  if (!todo.items) return {};
  const steps = threadTodoSteps(todo).map(({ id, text, checked }) => ({ id, text, checked }));
  const prerequisites = threadTodoPrerequisites(todo)
    .map(({ id, text, checked }) => ({ id, text, checked }));
  return {
    ...(steps.length > 0 ? { items: steps } : {}),
    ...(prerequisites.length > 0 ? { prerequisites } : {}),
  };
}

function descriptionForOperation(operation: PwrAgentThreadTodoOperationName): string {
  switch (operation) {
    case "add_todo":
      return [
        "Raise a to-do card for the operator on this thread.",
        "Cards stay in the corner of the transcript and in the To-dos panel.",
        "Use one when the next step is the operator's.",
        "Use start_review when the work is ready for review.",
        "When reviewing a PR, set action.pullRequest so Start review selects it if it is attached to the thread.",
        "Use merge_pull_request only after a review covers the PR head, its findings are settled, and CI is green.",
        "PwrAgent raises review and merge offers for the thread's attached PR itself.",
        "Check prAutomation.reviewReadiness first, and do not duplicate its offer.",
        "A merge card for a PR head that is unreviewed, or whose review has unsettled findings, is refused.",
        "Use start_thread for follow-up work. For Git work, set action.workMode=worktree unless the instructions require sharing a checkout. Give the child its task in the assigned checkout.",
        "Set action.continueAfter when the new thread should resume after a prerequisite. Omit backend and threadId in a condition to wait on this thread.",
        "Leave action.placement as sibling unless the work belongs to this thread alone, which is sub_thread.",
        "Set action.backend for a cross-provider proposal. handoff_task creates a thread immediately and does not configure a card.",
        "Find registered backend ids and modelOptions in list_instance_projects. Models are validated against the destination provider.",
        "Use send_message to preview a request for an active thread. Archived targets are refused. Name its target and prompt. The operator sends it.",
        "Prefer this over start_thread when an existing thread owns the work.",
        "Use add_forge_hands_off_rule to propose leaving a repository's PRs to their maintainers. A label narrows the rule to matching PRs. Those PRs get no Auto-fix, Review or Merge cards. Read the current rules in get_thread_status prAutomation.forgeAutomation first. The operator's click saves the rule to this thread's project. You never change the rules yourself.",
        TODO_WRITING_GUIDANCE,
        "Omit the action for a reminder that must not be lost.",
        "The operator clicks to run an action, and you never run it.",
        "Do not use cards for progress updates.",
        "Pass a stable key to update one card instead of adding another each turn.",
        "For a multi-step follow-up, raise one card with items, its checkable steps, rather than one card per step.",
        "On a start_thread card, items are the new thread's plan and never block starting it.",
        "The new thread gets those steps as its own checklist card, keyed plan, to tick as it works.",
        "It does not see this card, so its prompt must still carry the steps.",
        "Use prerequisites only for what the operator must do before the thread can start.",
        "Cloning a repository the thread will work in is one example.",
        "Leave prerequisites out when the thread can start right away.",
        "On a send_message card, items are the requested work and do not block sending. Include those steps in the prompt.",
        "On reminder, review, and merge cards, items are the operator's steps.",
        "A card with unchecked blocking steps cannot be marked done until they are checked.",
        "Re-adding a key with items keeps the id and checked state of every step whose text is unchanged.",
        "Use update_todo to change some fields of a card you already raised.",
        CLAIM_GUIDANCE,
        "Pass project when the work is for another project, and raise one card per project.",
        "For a start_thread card on a specific machine, pass instanceId and project together. Use the exact project key from list_instance_projects on that machine, including its Scratch workspace key for a fresh folder.",
      ].join(" ");
    case "update_todo":
      return [
        "Change some fields of one of this thread's open to-do cards, by id or key.",
        TODO_WRITING_GUIDANCE,
        "Fields you omit stay as they are.",
        "Pass an empty string to clear an optional field back to its default.",
        "Use it when the operator asks to change a card, such as its model, effort or permissions.",
        "Pass check or uncheck with step or prerequisite ids to tick them as they are finished.",
        "A model may be named by id or by its display name, and the card stores the id.",
        "Set backend to change the destination provider. Also set model and reasoningEffort for that provider. Clear them with empty strings to use its defaults.",
      ].join(" ");
    case "list_todos":
      return ["List to-do cards. Defaults to open cards.", OWNER_GUIDANCE, CLAIM_GUIDANCE].join(" ");
    case "resolve_todo":
      return [
        "Mark a to-do card done or dismissed by id or key.",
        OWNER_GUIDANCE,
        "Use resolution sent_here only on your own cards.",
        "Use it when a card no longer applies.",
        CLAIM_GUIDANCE,
        "Otherwise the card stays open while you work, and the operator can start or dismiss it again.",
        "Marking a card done fails while any of its steps is unchecked, and the error names them.",
        "On a start_thread card only its prerequisites count.",
        "Check finished steps with update_todo first.",
        "Dismiss works regardless.",
      ].join(" ");
  }
}

function inputSchemaForOperation(
  operation: PwrAgentThreadTodoOperationName,
): Record<string, unknown> {
  switch (operation) {
    case "add_todo":
      return {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: {
            type: "string",
            description: `Card title, at most ${THREAD_TODO_TITLE_MAX_LENGTH} characters. Say what the operator should do, such as "Ready to merge".`,
          },
          detail: {
            type: "string",
            description: "One or two sentences of context shown under the title.",
          },
          items: {
            type: "array",
            maxItems: THREAD_TODO_MAX_ITEMS,
            items: { type: "string", maxLength: THREAD_TODO_ITEM_TEXT_MAX_LENGTH },
            description: [
              "Checkable steps, in order.",
              `Each step is at most ${THREAD_TODO_ITEM_TEXT_MAX_LENGTH} characters, and a card holds at most ${THREAD_TODO_MAX_ITEMS} steps.`,
              "Steps start unchecked, and the result gives each step's id.",
              "Re-adding a key with items replaces the list.",
              "A step whose text is unchanged keeps its id and checked state.",
              "A new text starts unchecked, and a step you leave out is removed.",
              "Omit items to keep the card's steps as they are.",
              "On start_thread and send_message cards these are the destination thread's steps and do not block dispatch.",
            ].join(" "),
          },
          prerequisites: {
            type: "array",
            maxItems: THREAD_TODO_MAX_PREREQUISITES,
            items: { type: "string", maxLength: THREAD_TODO_ITEM_TEXT_MAX_LENGTH },
            description: [
              "Checkable steps the operator must finish before the card's action runs.",
              "Use them only for work the operator has to do first.",
              "Cloning a repository and pointing the card at it is one example.",
              "The operator is asked to confirm before starting while one is unchecked.",
              "They are shown above the steps and merged like items.",
              `A card holds at most ${THREAD_TODO_MAX_PREREQUISITES} prerequisites.`,
            ].join(" "),
          },
          key: {
            type: "string",
            description:
              "Stable identifier. Adding with the key of an open card updates it in place. Use a new key to change a fixed machine or project.",
          },
          instanceId: { type: "string", description: "start_thread only. Propose this exact machine and its project key for the operator to launch. Omit to let the operator pick a machine." },
          project: {
            type: "string",
            description:
              "The project the work is for. Pass a projectKey from list_instance_projects, a project name, or a path inside the project or its worktree. Omit for this thread's own project.",
          },
          action: {
            type: "object",
            description: "The one action the card's button runs. Omit for a reminder.",
            required: ["type"],
            properties: {
              type: {
                type: "string",
                enum: ["start_review", "merge_pull_request", "start_thread", "send_message", "add_forge_hands_off_rule"],
              },
              repository: {
                type: "string",
                description: "add_forge_hands_off_rule only: the destination repository of the PRs to leave alone, as owner/name.",
              },
              label: {
                type: "string",
                description: "add_forge_hands_off_rule only: a label pattern, * matching any text and case ignored, such as takeover:*. Omit to cover every PR into the repository.",
              },
              pullRequest: {
                type: "string",
                description: [
                  "Optional for start_review. Pass the full github.com URL or a PR number from this thread's attachments or repository.",
                  "Required for merge_pull_request. Pass the full github.com URL or a PR number in this thread's repository. The operator picks the merge method.",
                ].join(" "),
              },
              prompt: {
                type: "string",
                description:
                  "The complete task and context. For start_thread, use the assigned checkout. Do not ask the child to create another worktree.",
              },
              target: {
                type: "object",
                description: "send_message only: the existing destination thread. Find it with search_threads or read_thread first. The operator can change it before sending.",
                required: ["backend", "threadId"],
                properties: {
                  backend: { type: "string" },
                  threadId: { type: "string" },
                  instanceId: { type: "string", description: "Remote owner, if on another machine." },
                  title: { type: "string", description: "Destination title shown in the preview." },
                  instanceLabel: { type: "string", description: "Remote machine label shown in the preview." },
                },
              },
              title: {
                type: "string",
                description: "start_thread only: a short name for the new thread.",
              },
              backend: {
                type: "string",
                description: "start_thread only: registered destination backend id from list_instance_projects, such as claude, acp:kimi, or acp:opencode. Omit to inherit this thread's provider. An explicit provider proposal overrides remembered dispatch settings. The operator can still pick settings on the card.",
              },
              model: {
                type: "string",
                description: "start_thread only: destination model id or display name from list_instance_projects. Stored as its validated id. Omit to inherit this thread's model for the same provider. When switching providers, omit to use destination defaults.",
              },
              reasoningEffort: {
                type: "string",
                description: "start_thread only: destination model's reasoning effort, such as medium, high or xhigh. Omit to inherit this thread's for the same provider, or use destination defaults when switching providers.",
              },
              executionMode: {
                type: "string",
                enum: [...EXECUTION_MODES],
                description:
                  "start_thread only: the new thread's permissions: default is Default Access, auto is Auto, and full-access is Full Access. Omit to use this thread's mode on an ordinary card. Machine-specific proposals default to Default Access.",
              },
              workMode: {
                type: "string",
                enum: ["local", "worktree"],
                description:
                  "start_thread only: use worktree for Git work unless the instructions require a shared checkout. PwrAgent creates it from the default branch. local shares the source directory and is used when omitted.",
              },
              placement: {
                type: "string",
                enum: [...THREAD_TODO_PLACEMENTS],
                description: `start_thread only: ${PLACEMENT_DESCRIPTION}`,
              },
              continueAfter: buildInitialContinueAfterInputSchema(
                "start_thread only: Continue After wait registered when the new thread starts on this machine.",
              ),
            },
          },
        },
      };
    case "update_todo":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", description: "The card's id, from add_todo or list_todos." },
          key: { type: "string", description: "An open card's key, instead of its id." },
          title: { type: "string" },
          detail: { type: "string", description: "Empty clears it." },
          items: {
            type: "array",
            maxItems: THREAD_TODO_MAX_ITEMS,
            items: { type: "string", maxLength: THREAD_TODO_ITEM_TEXT_MAX_LENGTH },
            description: [
              "The card's steps, restated in full.",
              "An unchanged text keeps its id and checked state, as with add_todo.",
              "An empty array removes every step.",
            ].join(" "),
          },
          prerequisites: {
            type: "array",
            maxItems: THREAD_TODO_MAX_PREREQUISITES,
            items: { type: "string", maxLength: THREAD_TODO_ITEM_TEXT_MAX_LENGTH },
            description: [
              "The card's prerequisites, restated in full, merged like items.",
              "An empty array removes every prerequisite.",
            ].join(" "),
          },
          check: {
            type: "array",
            items: { type: "string" },
            description: "Ids of steps to mark checked, from add_todo or list_todos.",
          },
          uncheck: {
            type: "array",
            items: { type: "string" },
            description: "Ids of steps to mark unchecked.",
          },
          project: {
            type: "string",
            description: "The project the work is for: a projectKey from list_instance_projects, a name, or a path. Empty returns the card to this thread's project.",
          },
          prompt: { type: "string", description: "Handoff or message cards: the complete proposed message." },
          threadTitle: { type: "string", description: "Handoff cards: the new thread's name. Empty clears it." },
          backend: {
            type: "string",
            description: "Handoff cards: registered destination backend id from list_instance_projects. Empty inherits this thread's provider. When changing providers, set a valid model and effort together. Clear them with empty strings for destination defaults.",
          },
          model: {
            type: "string",
            description: "Handoff cards: destination model id or display name. Empty inherits this thread's model for the same provider, or uses destination defaults when switching providers.",
          },
          reasoningEffort: {
            type: "string",
            description: "Handoff cards: destination model's reasoning effort, such as medium, high or xhigh. Empty inherits this thread's for the same provider, or uses destination defaults when switching providers.",
          },
          executionMode: {
            type: "string",
            enum: [...EXECUTION_MODES, ""],
            description: "Handoff cards: the new thread's permissions. Empty returns to this thread's.",
          },
          workMode: {
            type: "string",
            enum: [...WORK_MODES, ""],
            description: "Handoff cards: use worktree for Git work unless the instructions require a shared checkout. local shares the source directory. Empty clears the proposal.",
          },
          placement: {
            type: "string",
            enum: [...THREAD_TODO_PLACEMENTS, ""],
            description: `Handoff cards: ${PLACEMENT_DESCRIPTION} Empty clears the proposal.`,
          },
          continueAfter: buildInitialContinueAfterInputSchema(
            "Handoff cards: set or replace the Continue After wait registered when the new thread starts.",
          ),
          clearContinueAfter: {
            type: "boolean",
            description: "Handoff cards: pass true to remove the card's Continue After wait.",
          },
          pullRequest: {
            type: "string",
            description: "Merge cards: the PR number or github.com URL.",
          },
        },
      };
    case "list_todos":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          ...OWNER_PROPERTIES,
          status: {
            type: "string",
            enum: ["open", "done", "dismissed", "all"],
          },
        },
      };
    case "resolve_todo":
      return {
        type: "object",
        additionalProperties: false,
        properties: {
          ...OWNER_PROPERTIES,
          id: { type: "string" },
          key: { type: "string" },
          status: {
            type: "string",
            enum: ["done", "dismissed"],
            description: "Defaults to done.",
          },
          resolution: {
            type: "string",
            enum: ["sent_here"],
            description:
              "With done: the operator asked you to do the card's work in this thread. Resolve before you start, so the card cannot run twice.",
          },
          allowOpenItems: {
            type: "boolean",
            description:
              "With done: mark the card done although some steps are unchecked. Pass it only when the operator says the remaining steps no longer apply. Also pass it with resolution sent_here when those steps are the work you take on.",
          },
        },
      };
  }
}
