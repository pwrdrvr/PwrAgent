import type { CyberAccessProgram } from "../codex-daybreak";
import type { CodexSpeed } from "../codex-speed";
import type { ProjectRepositoryIdentity } from "../federation-project-match";
import type { FederationRemoteTarget, FederationTarget } from "./federation";
import { federatedThreadIdentityKey } from "./federation";
import { buildThreadIdentityKey, isAppServerBackendKind } from "./navigation";
import { isThreadExecutionMode } from "../thread-execution-mode";
import type { ThreadTodoNativeAccessMode } from "../thread-todo-access";
import type { ResolvedInitialThreadContinueAfter } from "./thread-dependencies";

import type {
  AppServerBackendKind,
  ThreadExecutionMode,
  ThreadIdentifier,
} from "./normalized-app-server";

/**
 * Thread to-dos: small cards a thread raises with a tool call when the next
 * step belongs to the operator — review the work, merge the PR, start a
 * proposed follow-up thread, or just a reminder that should not scroll away
 * with the transcript.
 *
 * The thread only proposes. Every action runs when the operator clicks it,
 * in the main process, with the operator's own gh and backend credentials.
 * A card belongs to the thread that raised it; the tool context supplies
 * the thread, never the arguments.
 */
export const PWRAGENT_THREAD_TODO_OPERATION_NAMES = [
  "add_todo",
  "update_todo",
  "list_todos",
  "resolve_todo",
] as const;

export type PwrAgentThreadTodoOperationName =
  (typeof PWRAGENT_THREAD_TODO_OPERATION_NAMES)[number];

export const THREAD_TODO_STATUSES = ["open", "done", "dismissed"] as const;

export type ThreadTodoStatus = (typeof THREAD_TODO_STATUSES)[number];

/** Kind follows the action, so the agent cannot label a merge "Done". */
export type ThreadTodoKind = "reminder" | "review" | "merge" | "handoff";

export type ThreadTodoWorkMode = "local" | "worktree";

/**
 * Where a start-thread card files the thread it starts. `sibling` files it
 * beside the raising thread, under that thread's parent, or top-level when
 * the raising thread has none. `sub_thread` files it under the raising
 * thread. `top_level` starts a thread of its own in the project. The agent
 * proposes one on the card; the operator can pick another before starting.
 */
export const THREAD_TODO_PLACEMENTS = ["sibling", "sub_thread", "top_level"] as const;

export type ThreadTodoPlacement = (typeof THREAD_TODO_PLACEMENTS)[number];

export function isThreadTodoPlacement(value: unknown): value is ThreadTodoPlacement {
  return (
    typeof value === "string"
    && (THREAD_TODO_PLACEMENTS as readonly string[]).includes(value)
  );
}

/**
 * Why a start cannot be nested: its parent must be on the same machine and
 * in the same project.
 */
export type ThreadTodoPlacementLock = "project" | "machine";

/**
 * The placement a start uses. A start for another project, or on another
 * machine, is always top-level. Otherwise the operator's pick, then the
 * agent's proposal, then a sibling. An owner that predates siblings
 * (`legacyDefault`) made a sub-thread when nothing was named, so its default
 * stays that. `refused` is set when the operator asked for a sub-thread that
 * cannot exist, so the owner can refuse instead of quietly ignoring it. A
 * sibling there is just top-level: a sibling of a top-level thread is one.
 */
export function resolveThreadTodoPlacement(params: {
  requested?: ThreadTodoPlacement;
  proposed?: ThreadTodoPlacement;
  crossProject: boolean;
  otherMachine: boolean;
  legacyDefault?: boolean;
}): { placement: ThreadTodoPlacement; lock?: ThreadTodoPlacementLock; refused?: true } {
  const lock: ThreadTodoPlacementLock | undefined = params.crossProject
    ? "project"
    : params.otherMachine ? "machine" : undefined;
  if (lock) {
    return {
      placement: "top_level",
      lock,
      ...(params.requested === "sub_thread" ? { refused: true as const } : {}),
    };
  }
  return { placement: params.requested ?? params.proposed ?? (params.legacyDefault ? "sub_thread" : "sibling") };
}

/** A thread a started thread is filed under. */
export type ThreadTodoParentThread = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Set when the parent lives on another federation instance. */
  instanceId?: string;
};

/**
 * The parent a settled placement files the new thread under: the raising
 * thread for a sub-thread, the raising thread's own parent for a sibling,
 * and none for top-level or for a sibling of a top-level thread.
 */
export function threadTodoPlacementParent(
  placement: ThreadTodoPlacement,
  source: ThreadTodoParentThread,
  sourceParent: ThreadTodoParentThread | undefined,
): ThreadTodoParentThread | undefined {
  if (placement === "sub_thread") return source;
  if (placement === "sibling") return sourceParent;
  return undefined;
}

/**
 * What a placement amounts to, for display and for comparing picks: a
 * sibling of a thread with no parent is a top-level thread.
 */
export function effectiveThreadTodoPlacement(
  placement: ThreadTodoPlacement,
  sourceHasParent: boolean,
): ThreadTodoPlacement {
  return placement === "sibling" && !sourceHasParent ? "top_level" : placement;
}

export const THREAD_TODO_PLACEMENT_LOCK_MESSAGES: Record<ThreadTodoPlacementLock, string> = {
  project: "Work for another project always starts as a top-level thread there.",
  machine: "A thread on another machine starts at the top of its project there.",
};

/**
 * How the operator lands a PR. The operator picks it when clicking, not the
 * agent: the default comes from Settings, and a pick from the card's menu
 * sticks for that project.
 */
export const THREAD_TODO_MERGE_METHODS = ["squash", "rebase", "merge"] as const;

export type ThreadTodoMergeMethod = (typeof THREAD_TODO_MERGE_METHODS)[number];

export const DEFAULT_THREAD_TODO_MERGE_METHOD: ThreadTodoMergeMethod = "squash";

export function isThreadTodoMergeMethod(
  value: unknown,
): value is ThreadTodoMergeMethod {
  return (
    typeof value === "string"
    && (THREAD_TODO_MERGE_METHODS as readonly string[]).includes(value)
  );
}

/**
 * What a merge control says for each method. The button says what it will
 * do; the menu says it as GitHub does. A to-do card and an agent's merge
 * approval read the same words.
 */
export const THREAD_TODO_MERGE_METHOD_LABELS: Record<
  ThreadTodoMergeMethod,
  { button: string; menu: string; verb: string; description: string }
> = {
  squash: {
    button: "Squash merge",
    menu: "Squash and merge",
    verb: "Squash merge",
    description: "Combine the commits into one on the base branch.",
  },
  rebase: {
    button: "Rebase merge",
    menu: "Rebase and merge",
    verb: "Rebase and merge",
    description: "Replay each commit onto the base branch.",
  },
  merge: {
    button: "Merge",
    menu: "Create a merge commit",
    verb: "Merge",
    description: "Keep every commit and add a merge commit.",
  },
};

/** The merge methods a forge accepts. GitLab takes merge and squash. */
export function forgeMergeMethods(
  provider: "github" | "gitlab",
): ThreadTodoMergeMethod[] {
  return provider === "gitlab"
    ? THREAD_TODO_MERGE_METHODS.filter((method) => method !== "rebase")
    : [...THREAD_TODO_MERGE_METHODS];
}

/**
 * The method a merge runs with, before anyone is asked. The order is the one
 * a to-do card uses, with the caller's own request first: the request, then
 * the operator's pick for the project, then the Settings default. A choice
 * the forge does not accept is skipped, and the first offered method is the
 * last resort.
 */
export function settleMergeMethod(input: {
  offered: readonly ThreadTodoMergeMethod[];
  requested?: ThreadTodoMergeMethod;
  remembered?: ThreadTodoMergeMethod;
  fallback?: ThreadTodoMergeMethod;
}): ThreadTodoMergeMethod {
  const accepts = (method: ThreadTodoMergeMethod | undefined): method is ThreadTodoMergeMethod =>
    method !== undefined && input.offered.includes(method);
  if (accepts(input.requested)) return input.requested;
  if (accepts(input.remembered)) return input.remembered;
  if (accepts(input.fallback)) return input.fallback;
  return input.offered[0] ?? DEFAULT_THREAD_TODO_MERGE_METHOD;
}

/** Provider, model and effort for a local to-do dispatch. */
export type ThreadTodoModelSettings = {
  backend: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
};

export function sameThreadTodoModelSettings(
  a: ThreadTodoModelSettings,
  b: ThreadTodoModelSettings,
): boolean {
  return a.backend === b.backend
    && a.model === b.model
    && a.reasoningEffort === b.reasoningEffort;
}

/** Shared by the chip and the owner that runs a dispatch. */
export function resolveThreadTodoModelSettings(params: {
  thread: ThreadTodoModelSettings;
  action?: ThreadTodoAction;
  lastDispatch?: ThreadTodoModelSettings;
  pick?: ThreadTodoModelSettings;
}): { settings: ThreadTodoModelSettings; source: "pick" | "memory" | "suggestion" | "thread" } {
  if (params.pick) return { settings: params.pick, source: "pick" };
  const action = params.action;
  // A provider explicitly proposed for this card outranks the source's
  // dispatch history. Older cards retain their remembered defaults.
  if (params.lastDispatch && !(action?.type === "start_thread" && action.backend)) {
    return { settings: params.lastDispatch, source: "memory" };
  }
  if (action?.type === "start_thread" && (action.backend || action.model || action.reasoningEffort)) {
    const sameBackend = !action.backend || action.backend === params.thread.backend;
    return {
      settings: {
        backend: action.backend ?? params.thread.backend,
        model: action.model ?? (sameBackend ? params.thread.model : undefined),
        reasoningEffort: action.reasoningEffort ?? (sameBackend ? params.thread.reasoningEffort : undefined),
      },
      source: "suggestion",
    };
  }
  return { settings: params.thread, source: "thread" };
}

export type DirectorTodoDestination = {
  instanceId: string;
  instanceLabel: string;
  isLocal: boolean;
};

export const DIRECTOR_TODO_OWNER_PREFIX = "director-todo:";

/**
 * Whether a card belongs to a project instead of a thread, as Director's
 * proposals do. Only these have no raising thread whose provider, model and
 * access a start can inherit. A thread's own card keeps inheriting when it
 * names a machine, so never read `directorDestination` for this.
 */
export function isDirectorTodoOwner(threadId: string): boolean {
  return threadId.startsWith(DIRECTOR_TODO_OWNER_PREFIX);
}

export type ThreadTodoAction =
  | {
      type: "start_review";
      /**
       * The pull request the review is for, as its URL. A PR offer names it so
       * the composer opens on that PR rather than guessing from the checkout.
       */
      pullRequest?: string;
    }
  | {
      type: "send_message";
      prompt: string;
      target: ThreadTodoMessageTarget;
    }
  | {
      type: "merge_pull_request";
      /** A PR number or URL, as `gh pr merge` accepts it. */
      pullRequest: string;
      /** Exact head commit SHA checked by the requesting agent; refuses if the head moved. */
      expectedHeadSha?: string;
      /** Optional custom merge/squash commit title proposed by the agent. */
      commitTitle?: string;
      /** Optional custom merge/squash commit message body proposed by the agent. */
      commitMessage?: string;
    }
  | {
      /**
       * Raised by PwrAgent, never by an agent, when a `marked_done`
       * prerequisite holds this card's thread's wait on the operator
       * (`blockedOn: "operator"`). Running it marks that prerequisite done
       * as the operator, which the wait's owner checks is still open.
       */
      type: "mark_dependency_done";
      /** The wait, on the card's own thread. */
      dependencyId: string;
      /** Its held `marked_done` prerequisite. */
      conditionIndex: number;
    }
  | {
      /**
       * An agent's proposal to add one hands-off rule to the raising
       * thread's project Forge Automation. Only the operator's click saves
       * it; an agent never changes the rules itself.
       */
      type: "add_forge_hands_off_rule";
      /** Destination repository, `owner/name`. */
      repository: string;
      /** Label pattern (`*` wildcard). Absent covers every PR into it. */
      label?: string;
    }
  | {
      type: "start_thread";
      prompt: string;
      title?: string;
      /** Destination provider. Absent inherits the raising thread's provider. */
      backend?: AppServerBackendKind;
      model?: string;
      reasoningEffort?: string;
      /** The new thread's permissions. Absent inherits the source's mode. */
      executionMode?: ThreadExecutionMode;
      /**
       * The operator's pick of an agent's own access mode on the card, set
       * only by the operator. It applies to that agent alone; `executionMode`
       * holds its level. An agent's change of `executionMode` clears it.
       */
      nativeAccessMode?: ThreadTodoNativeAccessMode;
      /** Owner-verified machine for exact start proposals. Keep the original wire name for older viewers. */
      directorDestination?: DirectorTodoDestination;
      workMode?: ThreadTodoWorkMode;
      /**
       * Sibling of the raising thread, sub-thread of it, or a new top-level
       * thread in the project. Absent is a sibling on an owner that
       * advertises `thread_todo_placement_sibling`, else a sub-thread. A
       * start for another project or on another machine is always top-level.
       */
      placement?: ThreadTodoPlacement;
      /**
       * Optional durable Continue After wait registered on the new thread as
       * soon as the operator starts it on this machine.
       */
      continueAfter?: ResolvedInitialThreadContinueAfter;
    };

export type ThreadTodoActionType = ThreadTodoAction["type"];

/** A destination captured in a proposal; the operator can replace it before sending. */
export type ThreadTodoMessageTarget = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  instanceId?: string;
  title?: string;
  instanceLabel?: string;
};

export function parseThreadTodoMessageTarget(value: unknown): ThreadTodoMessageTarget | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const target = value as Record<string, unknown>;
  if (typeof target.backend !== "string" || !isAppServerBackendKind(target.backend)
    || typeof target.threadId !== "string" || !target.threadId.trim()) return undefined;
  for (const field of ["instanceId", "title", "instanceLabel"] as const) {
    if (target[field] !== undefined && (typeof target[field] !== "string" || !target[field].trim())) return undefined;
  }
  return {
    backend: target.backend,
    threadId: target.threadId.trim(),
    ...(typeof target.instanceId === "string" ? { instanceId: target.instanceId.trim() } : {}),
    ...(typeof target.title === "string" ? { title: target.title.trim() } : {}),
    ...(typeof target.instanceLabel === "string" ? { instanceLabel: target.instanceLabel.trim() } : {}),
  };
}

/**
 * A project as the Directories lens files it: `key` is the directory key
 * (`directory:<repo root>`), shared by worktrees, or `workspace:<root>` for Scratch. `label` and
 * `path` are captured when the card is raised, so a card still reads right
 * after the project is renamed or removed.
 */
export type ThreadTodoProject = {
  key: string;
  label: string;
  path: string;
  /**
   * Normalized canonical repository identity (`provider/org/repo`, e.g.
   * `github.com/pwrdrvr/pwragent`) derived from cached checkout Git remote
   * metadata without spawning per-card git subprocesses.
   */
  repositoryKey?: string;
  /** Normalized configured fetch remotes, including fork and upstream. */
  repositoryKeys?: readonly string[];
};

/** A workspace key names an owner's Scratch root, never a shared checkout. */
export function isThreadTodoScratch(project?: Pick<ThreadTodoProject, "key">): boolean {
  return typeof project?.key === "string" && project.key.startsWith("workspace:");
}

export type ThreadTodoStartedThread = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Set when the thread was started on a federation peer. */
  instanceId?: string;
  instanceLabel?: string;
  /**
   * The environment's setup failed, but the thread started and shows the
   * setup's output. The operator should look at the thread.
   */
  setupFailure?: string;
};

/** The wire result carries any additional launch notices after this summary. */
export function threadTodoStartSummary(started: Pick<ThreadTodoStartedThread, "instanceLabel" | "setupFailure">): string {
  const where = started.instanceLabel ? ` on ${started.instanceLabel}` : "";
  return `Started thread${where}${started.setupFailure ? ". Its environment setup failed" : ""}`;
}

/** Longest setup failure a started thread records; the thread holds the rest. */
export const THREAD_TODO_SETUP_FAILURE_MAX_LENGTH = 500;

export const THREAD_TODO_ACTION_TYPES = [
  "start_review",
  "merge_pull_request",
  "start_thread",
  "send_message",
  "add_forge_hands_off_rule",
  "mark_dependency_done",
] as const satisfies readonly ThreadTodoActionType[];

/**
 * One step of a multi-step card. The id is minted by the main process, so
 * an agent checks a step by the id it was handed back, never by position.
 *
 * A prerequisite is something the operator must do before the card's action
 * can run, such as cloning a repository the new thread will work in. Plain
 * steps on a start_thread card are the new thread's work, so they never hold
 * the start back; see threadTodoBlockingItems.
 */
export type ThreadTodoItem = {
  id: string;
  text: string;
  checked: boolean;
  prerequisite?: true;
};

export type ThreadTodoCiApproval = {
  url: string;
  repository: string;
  runId: number;
  environments: string[];
  /**
   * GitHub's id for each of `environments`, in the same order. Present only
   * when every environment has one, with the run's attempt and head commit:
   * only then can the card approve the gate from PwrAgent. An owner that
   * predates in-app review never sends them, so its cards offer Review on
   * GitHub alone.
   */
  environmentIds?: number[];
  attempt?: number;
  ref?: string;
  headSha?: string;
};

/**
 * The operator approves a GitHub deployment gate from a CI approval card.
 * Everything but `id` is what the card showed; the owner re-reads the run
 * and its pending deployments and refuses unless they still match. There
 * is no agent tool for this.
 */
export type ReviewThreadTodoCiDeploymentRequest = {
  federationTarget?: FederationRemoteTarget;
  id: string;
  url: string;
  repository: string;
  runId: number;
  attempt: number;
  headSha: string;
  environments: string[];
  environmentIds: number[];
};

/** The approval card's in-app review, when the card can offer one. */
export function threadTodoCiDeploymentReviewRequest(
  todo: Pick<ThreadTodo, "id" | "federationTarget">,
  approval: ThreadTodoCiApproval,
): ReviewThreadTodoCiDeploymentRequest | undefined {
  const { environmentIds, attempt, headSha } = approval;
  if (!environmentIds || environmentIds.length !== approval.environments.length
    || attempt === undefined || !headSha) return undefined;
  return {
    ...(todo.federationTarget ? { federationTarget: todo.federationTarget } : {}),
    id: todo.id,
    url: approval.url,
    repository: approval.repository,
    runId: approval.runId,
    attempt,
    headSha,
    environments: [...approval.environments],
    environmentIds: [...environmentIds],
  };
}

export type ThreadTodo = {
  id: string;
  /** Project-owned card. Use its project for navigation. */
  ownerKind?: "project";
  /** A projected tracked review, whose status is owned by review tracking. */
  reviewId?: string;
  /** Present only on a viewer projection; state remains on the owner. */
  federationTarget?: FederationRemoteTarget;
  mergeMethod?: ThreadTodoMergeMethod;
  /** Read-time projection from the owner, delivered with the card. */
  dispatchDefaults?: {
    /** The owner cannot call another instance. The operator's viewer must do the start. */
    startThroughViewer?: true;
    thread: ThreadTodoModelSettings;
    lastDispatch?: ThreadTodoModelSettings;
    /** The raising thread's speed, which a same-provider start inherits. */
    threadSpeed?: { serviceTier?: string; fastMode?: boolean };
    /** The raising thread's access, which a card without a mode inherits. */
    threadExecutionMode?: ThreadExecutionMode;
    /** The raising thread's parent, which a sibling is filed under. */
    threadParent?: ThreadTodoParentThread;
  };
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** Current owner title projected when listing cards; never persisted with the card. */
  threadTitle?: string;
  /** Re-adding an open card with the same key updates it in place. */
  key?: string;
  /**
   * Set when a thread dependency, or a wait marked done (`merge-hold:<id>`),
   * raised the card for the operator. Each raises at most one card, whatever
   * its status.
   */
  dependencyId?: string;
  /** Read-time projection of GitHub signing or deployment gates that raised this card. */
  ciApprovals?: ThreadTodoCiApproval[];
  kind: ThreadTodoKind;
  status: ThreadTodoStatus;
  title: string;
  detail?: string;
  /**
   * Checkable steps, prerequisites first, then in the thread's order. A card
   * with an unchecked blocking step (threadTodoBlockingItems) is not done:
   * resolving it done or running its action takes an explicit
   * `allowOpenItems`.
   */
  items?: ThreadTodoItem[];
  action?: ThreadTodoAction;
  /**
   * The raising thread's workspace when the card was created. Merge and
   * start-thread run from it, so a card keeps working after the thread moves.
   */
  cwd?: string;
  /** The raising thread's project when the card was raised. */
  sourceProject?: ThreadTodoProject;
  /**
   * The project the work is for, when the thread named one other than its
   * own ("build this in PwrSnap"). Merge and start-thread run there.
   */
  targetProject?: ThreadTodoProject;
  /** What the action produced, e.g. "Merged" or the started thread. */
  result?: string;
  startedThread?: ThreadTodoStartedThread;
  /** The last action failure. The card stays open. */
  error?: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
};

/** Open cards one thread may hold at once, so a looping turn cannot flood. */
export const THREAD_TODO_MAX_OPEN_PER_THREAD = 20;
export const THREAD_TODO_TITLE_MAX_LENGTH = 120;
export const THREAD_TODO_DETAIL_MAX_LENGTH = 1_000;
export const THREAD_TODO_PROMPT_MAX_LENGTH = 20_000;
/** Steps one card may hold; a longer plan belongs in more than one card. */
export const THREAD_TODO_MAX_ITEMS = 20;
/**
 * Prerequisites one card may hold. They show in full above the resting
 * card's step window, so the cap bounds the card's resting height too.
 */
export const THREAD_TODO_MAX_PREREQUISITES = 5;
export const THREAD_TODO_ITEM_TEXT_MAX_LENGTH = 200;
export const THREAD_TODO_ORIGIN_ID_MAX_LENGTH = 200;

/**
 * Reads the to-do marker on a message origin
 * (`AppServerThreadMessageOrigin.threadTodo`). A peer asserts it, so every
 * reader runs it through here: a non-empty id within the cap, and an optional
 * trimmed title cut to the card title cap. Anything else is no marker.
 */
export function threadTodoMessageOriginFromUnknown(
  value: unknown,
): { id: string; title?: string } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string") return undefined;
  const id = record.id.trim();
  if (!id || id.length > THREAD_TODO_ORIGIN_ID_MAX_LENGTH) return undefined;
  const title = typeof record.title === "string"
    ? record.title.trim().slice(0, THREAD_TODO_TITLE_MAX_LENGTH).trim()
    : "";
  return { id, ...(title ? { title } : {}) };
}

/**
 * Checks an agent's or the operator's step texts: an array of non-empty
 * strings within the limits. Texts are trimmed; order is kept.
 */
export function parseThreadTodoItemTexts(
  value: unknown,
  field = "items",
  maxItems = THREAD_TODO_MAX_ITEMS,
): { ok: true; value: string[] } | { ok: false; message: string } {
  if (!Array.isArray(value)) {
    return { ok: false, message: `${field} must be an array of step texts.` };
  }
  if (value.length > maxItems) {
    return {
      ok: false,
      message: `${field} may hold at most ${maxItems} steps.`,
    };
  }
  const texts: string[] = [];
  for (const [index, entry] of value.entries()) {
    const text = typeof entry === "string" ? entry.trim() : "";
    if (!text) {
      return {
        ok: false,
        message: `${field}[${index}] must be a non-empty string.`,
      };
    }
    if (text.length > THREAD_TODO_ITEM_TEXT_MAX_LENGTH) {
      return {
        ok: false,
        message: `${field}[${index}] must be at most ${THREAD_TODO_ITEM_TEXT_MAX_LENGTH} characters.`,
      };
    }
    texts.push(text);
  }
  return { ok: true, value: texts };
}

/**
 * The card's steps after the thread restates them. A text that matches an
 * existing step keeps that step's id and checked state, so a re-raised card
 * does not undo the operator's ticks; each existing step matches at most
 * once, in order. New texts start unchecked, and steps the thread left out
 * are dropped.
 *
 * Steps and prerequisites merge separately: `texts` restates the plain
 * steps and `prerequisites` the prerequisites. A list left undefined keeps
 * the card's entries of that kind as they are. Prerequisites come first.
 */
export function mergeThreadTodoItems(
  existing: readonly ThreadTodoItem[] | undefined,
  texts: readonly string[] | undefined,
  newId: () => string,
  prerequisites?: readonly string[],
): ThreadTodoItem[] {
  const current = existing ?? [];
  const merge = (
    kept: readonly ThreadTodoItem[],
    restated: readonly string[] | undefined,
    prerequisite: boolean,
  ): ThreadTodoItem[] => {
    if (restated === undefined) return [...kept];
    const unmatched = [...kept];
    return restated.map((text) => {
      const index = unmatched.findIndex((item) => item.text === text);
      const match = index === -1 ? undefined : unmatched.splice(index, 1)[0];
      return {
        id: match ? match.id : newId(),
        text,
        checked: match ? match.checked : false,
        ...(prerequisite ? { prerequisite: true as const } : {}),
      };
    });
  };
  return [
    ...merge(current.filter((item) => item.prerequisite), prerequisites, true),
    ...merge(current.filter((item) => !item.prerequisite), texts, false),
  ];
}

export function threadTodoOpenItems(
  todo: Pick<ThreadTodo, "items">,
): ThreadTodoItem[] {
  return (todo.items ?? []).filter((item) => !item.checked);
}

/** The card's plain steps, without its prerequisites. */
export function threadTodoSteps(
  todo: Pick<ThreadTodo, "items">,
): ThreadTodoItem[] {
  return (todo.items ?? []).filter((item) => !item.prerequisite);
}

export function threadTodoPrerequisites(
  todo: Pick<ThreadTodo, "items">,
): ThreadTodoItem[] {
  return (todo.items ?? []).filter((item) => item.prerequisite === true);
}

/**
 * Unchecked steps that hold the card back: its action does not run, and it
 * is not done, while any is open, unless the operator overrides.
 *
 * On start_thread and send_message cards only prerequisites block. Plain
 * steps describe the destination thread's work. On reminder, review and
 * merge cards, every open step is the operator's work and blocks.
 */
export function threadTodoBlockingItems(
  todo: Pick<ThreadTodo, "items" | "action">,
): ThreadTodoItem[] {
  const open = threadTodoOpenItems(todo);
  return todo.action?.type === "start_thread" || todo.action?.type === "send_message"
    ? open.filter((item) => item.prerequisite === true)
    : open;
}

/**
 * What a list of open entries is called in a question or an error:
 * "prerequisite(s)" when every one is a prerequisite, else "step(s)".
 */
export function threadTodoItemNoun(items: readonly ThreadTodoItem[]): string {
  const prerequisites = items.length > 0 && items.every((item) => item.prerequisite);
  const noun = prerequisites ? "prerequisite" : "step";
  return items.length === 1 ? noun : `${noun}s`;
}

/**
 * "2 of 4" for a card with steps; undefined for one without.
 *
 * A start_thread card counts its prerequisites instead. Its plain steps
 * are the new thread's plan: nothing ticks them on this card, which closes
 * at the start, so a count of them would sit at 0. The started thread gets
 * them as its own card keyed `plan`, and ticks them there.
 */
export function threadTodoItemProgress(
  todo: Pick<ThreadTodo, "items" | "action">,
): { checked: number; total: number; noun: "steps" | "prerequisites" } | undefined {
  const prerequisitesOnly = todo.action?.type === "start_thread" || todo.action?.type === "send_message";
  const counted = prerequisitesOnly ? threadTodoPrerequisites(todo) : threadTodoSteps(todo);
  const total = counted.length;
  if (total === 0) return undefined;
  return {
    checked: counted.filter((item) => item.checked).length,
    total,
    noun: prerequisitesOnly ? "prerequisites" : "steps",
  };
}

export type ListThreadTodosRequest = {
  federationTarget?: FederationRemoteTarget;
  status?: ThreadTodoStatus | "all";
  backend?: AppServerBackendKind;
  threadId?: ThreadIdentifier;
  /**
   * When true on a local viewer request without a thread filter, collect open
   * cards from all connected Federation peers in addition to local cards and
   * report disconnected enrolled peers in `unavailableInstances`.
   */
  includeConnectedPeers?: boolean;
};

/** An expected gap in the To-dos view, rather than a failed operator action. */
export type TodoUnavailableInstance = {
  instanceId: string;
  label: string;
  reason: "disconnected" | "unsupported";
};

/**
 * How long a To-do read that met a busy owner waits before its one read
 * more. The main-process view hub and the renderer's Done list share it.
 */
export const THREAD_TODO_BUSY_RETRY_MS = 1_000;

/**
 * A pinned thread whose owner was busy, so the listing holds none of its
 * cards. A viewer keeps that thread's last cards and lists again later.
 */
export type TodoBusyThread = {
  federationTarget: FederationRemoteTarget;
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
};

export type ListThreadTodosResponse = {
  errors?: string[];
  unavailableInstances?: TodoUnavailableInstance[];
  busyThreads?: TodoBusyThread[];
  todos: ThreadTodo[];
  /** What a merge card's primary button does, so its label can say so. */
  mergeMethods?: ThreadTodoMergeMethodPreferences;
};

export type ThreadTodoMergeMethodPreferences = {
  /** `[git] default_merge_method`. */
  defaultMethod: ThreadTodoMergeMethod;
  /** The operator's last pick from a card's menu, per project key. */
  byProject: Record<string, ThreadTodoMergeMethod>;
};

/** The project a card's actions run in: its target, else where it came from. */
export function threadTodoActionProject(
  todo: Pick<ThreadTodo, "sourceProject" | "targetProject">,
): ThreadTodoProject | undefined {
  return todo.targetProject ?? todo.sourceProject;
}

export function resolveThreadTodoMergeMethod(
  todo: Pick<ThreadTodo, "sourceProject" | "targetProject" | "mergeMethod">,
  preferences: ThreadTodoMergeMethodPreferences | undefined,
): ThreadTodoMergeMethod {
  const projectKey = threadTodoActionProject(todo)?.key;
  return settleMergeMethod({
    offered: THREAD_TODO_MERGE_METHODS,
    requested: isThreadTodoMergeMethod(todo.mergeMethod) ? todo.mergeMethod : undefined,
    remembered: projectKey ? preferences?.byProject[projectKey] : undefined,
    fallback: preferences?.defaultMethod,
  });
}

export type ResolveThreadTodoRequest = {
  federationTarget?: FederationRemoteTarget;
  id: string;
  /** `open` reopens a done or dismissed card (Undo). */
  status: ThreadTodoStatus;
  /**
   * With `done`, how the work got done when no action ran:
   * `handled_elsewhere` when the operator pasted a handoff prompt into an
   * agent outside PwrAgent, `sent_here` when it went to this thread as a
   * reply. Recorded as the result.
   */
  resolution?: ThreadTodoResolution;
  /**
   * With `done`, complete the card although some of its steps are still
   * unchecked. Without it the main process refuses, naming the open steps.
   */
  allowOpenItems?: boolean;
};

export type ResolveThreadTodoBatchItem = {
  id: string;
  status: Exclude<ThreadTodoStatus, "open">;
  resolution?: ThreadTodoResolution;
  allowOpenItems?: boolean;
};

/** Resolve multiple open cards at once. Local cards commit in one SQLite transaction. */
export type ResolveThreadTodoBatchRequest = {
  federationTarget?: FederationRemoteTarget;
  items: ResolveThreadTodoBatchItem[];
};

export type ResolveThreadTodoBatchResponse = {
  todos: ThreadTodo[];
  failed?: Array<{ id: string; error: string }>;
};

/** The operator ticks or unticks one step. One commit. */
export type SetThreadTodoItemCheckedRequest = {
  /** Messaging acknowledgement: refuse if the shown prerequisite has changed. */
  prerequisiteAcknowledgement?: { text: string; updatedAt: number };
  federationTarget?: FederationRemoteTarget;
  id: string;
  itemId: string;
  checked: boolean;
};

/**
 * A start_thread card's plain steps, sent to the thread it started. The owner
 * raises them as that thread's own card, keyed `plan`, which the thread ticks
 * with update_todo. Needs `thread_todo_plan` on the owner.
 */
export type RaiseThreadTodoPlanRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  /** The starting card's title. The owner names the card "Plan: <title>". */
  title: string;
  items: string[];
};

export type ThreadTodoResolution = "handled_elsewhere" | "sent_here";

export const THREAD_TODO_RESOLUTION_RESULTS: Record<ThreadTodoResolution, string> = {
  handled_elsewhere: "Handled elsewhere",
  sent_here: "Sent to this thread",
};

export function isThreadTodoResolution(value: unknown): value is ThreadTodoResolution {
  return value === "handled_elsewhere" || value === "sent_here";
}

export type RunThreadTodoActionRequest = {
  /** Exact proposal reviewed in a remote window or mounted thread. */
  seenPrompt?: string;
  /** Source mode shown when a viewer starts a proposal with inherited access. */
  seenSourceExecutionMode?: ThreadExecutionMode;
  /** A remote card's owner requires the viewer to execute cross-instance starts. */
  startThroughViewer?: true;
  federationTarget?: FederationRemoteTarget;
  id: string;
  /** Start a new thread from a handoff proposed for an existing thread. */
  startNewThread?: boolean;
  /** Send a handoff's prompt to this existing thread instead of creating one. */
  messageTarget?: ThreadTodoMessageTarget;
  /**
   * Merge cards only. Absent: the project's remembered pick, else the
   * configured default.
   */
  mergeMethod?: ThreadTodoMergeMethod;
  /** Remember `mergeMethod` for the card's project: a pick from the menu. */
  rememberMergeMethod?: boolean;
  /**
   * Handoff cards only: start the thread on this federation instance
   * instead of the card's owner.
   */
  startOnInstanceId?: string;
  /**
   * Handoff cards only: the provider, model and effort, checked against the
   * catalog of the instance that starts the thread.
   */
  modelSettings?: ThreadTodoModelSettings;
  /** Handoff cards only: the operator's Where, replacing the card's. */
  workMode?: ThreadTodoWorkMode;
  /**
   * Handoff cards only: the operator's placement, replacing the card's.
   * A viewer sends it only to an owner that advertises
   * `thread_todo_placement`, and a sibling only to one that also advertises
   * `thread_todo_placement_sibling`. The owner refuses a sub-thread it
   * cannot make.
   */
  placement?: ThreadTodoPlacement;
  /**
   * Handoff cards only: an environment id on the instance that starts the
   * thread, or `none`. Absent keeps that instance's default.
   */
  environment?: string;
  /**
   * Handoff cards only, Codex: the new thread's speed. Absent inherits the
   * raising thread's on a same-provider start on the card's owner.
   */
  speed?: CodexSpeed;
  /** Explicit operator choice for this start only. */
  cyberAccessProgram?: Exclude<CyberAccessProgram, "standard">;
  /** Viewer-local snapshot used to apply the native terminal receipt. */
  reviewedCard?: ThreadTodo;
  /**
   * Run although some steps are unchecked. A run that succeeds marks the
   * card done, so it follows the same rule as resolving it.
   */
  allowOpenItems?: boolean;
  /**
   * Handoff cards that start a thread: the access the operator saw on the
   * card when they started it (`threadTodoSeenExecutionMode`). The owner
   * refuses the start when the stored card no longer says the same, so an
   * agent's `update_todo` cannot raise access between the operator's view
   * and the run.
   */
  seenExecutionMode?: ThreadTodoSeenExecutionMode;
  /**
   * Handoff cards that start a thread: the agent mode the operator saw
   * picked on the card (`threadTodoSeenNativeAccessMode`). Checked like
   * `seenExecutionMode`.
   */
  seenNativeAccessMode?: string;
};

/** The start proposal for this run, including an operator's redirect. */
export function threadTodoStartActionForRun(
  action: ThreadTodoAction | undefined,
  options?: Pick<RunThreadTodoActionRequest, "startNewThread" | "messageTarget">,
): Extract<ThreadTodoAction, { type: "start_thread" }> | undefined {
  if (options?.messageTarget) return undefined;
  if (action?.type === "start_thread") return action;
  if (action?.type === "send_message" && options?.startNewThread === true) {
    return { type: "start_thread", prompt: action.prompt };
  }
  return undefined;
}

/** A start card's access as shown: its named mode, or `inherit` for none. */
export type ThreadTodoSeenExecutionMode = ThreadExecutionMode | "inherit";

export function isThreadTodoSeenExecutionMode(value: unknown): value is ThreadTodoSeenExecutionMode {
  return value === "inherit" || isThreadExecutionMode(value);
}

/** The access a start card shows: what an operator who starts it has seen. */
export function threadTodoSeenExecutionMode(
  action: Extract<ThreadTodoAction, { type: "start_thread" }>,
): ThreadTodoSeenExecutionMode {
  return action.executionMode ?? "inherit";
}

/**
 * Whether a start card's stored access differs from what the operator saw.
 * Any difference refuses, a lowered mode included: the operator confirmed
 * one card, and the one about to run is another. A caller that predates
 * `seenExecutionMode` confirmed nothing, so only a Full Access card, the
 * one mode the desktop gate holds back, is refused for it.
 */
export function threadTodoStartAccessChanged(
  action: Extract<ThreadTodoAction, { type: "start_thread" }>,
  seen: ThreadTodoSeenExecutionMode | undefined,
  seenNative?: string,
): boolean {
  if (seenNative !== undefined && threadTodoSeenNativeAccessMode(action) !== seenNative) return true;
  if (seen === undefined) return action.executionMode === "full-access";
  return threadTodoSeenExecutionMode(action) !== seen;
}

/** A start card's agent-mode pick as shown: `backend mode`, or `none`. */
export function threadTodoSeenNativeAccessMode(
  action: Extract<ThreadTodoAction, { type: "start_thread" }>,
): string {
  const native = action.nativeAccessMode;
  return native ? `${native.backend} ${native.id}` : "none";
}

/**
 * The environments a handoff can start with on one instance. Ask the card's
 * owner with the card's `id`; ask any other instance with the card's
 * `project`, which that instance matches to its own copy.
 */
export type ListThreadTodoDispatchEnvironmentsRequest = {
  /** Explicit `local` reads the gateway even in a remote viewer window. */
  federationTarget?: FederationTarget;
  id?: string;
  /** Exact project key on the named machine for a fixed destination. */
  projectKey?: string;
  /**
   * The card's project, asked of another machine. Its repository identity,
   * from the card's owner, finds a copy filed under another name: PwrAgnt
   * here and PwrAgent there clone one origin.
   */
  project?: ThreadTodoProject & ProjectRepositoryIdentity;
  /**
   * With `id`: answer only the repository the card's project clones, without
   * reading environments. Another machine is then asked by origin.
   */
  repositoryOnly?: boolean;
};

export type ThreadTodoDispatchEnvironment = { id: string; name: string };

export type ListThreadTodoDispatchEnvironmentsResponse = {
  /** False when the instance has no copy of the card's project. */
  projectFound: boolean;
  /** The instance's own name for the project. */
  projectLabel?: string;
  environments: ThreadTodoDispatchEnvironment[];
  /**
   * What a start uses unless the operator picks: the raising thread's
   * environment in the same project on its owner, else the project's preset.
   */
  defaultEnvironmentId?: string;
  defaultSource: "thread" | "project" | "none";
  /**
   * Asked by card id with `repositoryOnly`: the repository the card's
   * project clones, so another machine can be asked for its copy by origin
   * rather than by name.
   */
  repositoryKey?: string;
  repositoryKeys?: string[];
};

export type ThreadTodoMutationResponse = {
  todo: ThreadTodo;
};

/**
 * The projects in the operator's card picker, including Scratch. Agent
 * name matching stays limited to directories.
 */
export type ListThreadTodoProjectsRequest = { federationTarget?: FederationRemoteTarget };

export type ListThreadTodoProjectsResponse = {
  projects: ThreadTodoProject[];
};

/**
 * The operator's pick from a card's project menu. `null`, or the key of the
 * card's own project, returns the card to the thread's project.
 */
export type SetThreadTodoProjectRequest = {
  federationTarget?: FederationRemoteTarget;
  id: string;
  projectKey: string | null;
};

/**
 * The operator's pick from a start card's Access menu, stored on the card.
 * Starting it still passes the Full Access gate, which judges the stored
 * mode. A native pick names one of the destination agent's own modes, with
 * its level as `executionMode`.
 */
export type SetThreadTodoAccessRequest = {
  federationTarget?: FederationRemoteTarget;
  id: string;
  executionMode: ThreadExecutionMode;
  nativeAccessMode?: ThreadTodoNativeAccessMode;
};

/**
 * Open cards at one revision of a To-do feed. A viewer reads one snapshot,
 * then applies each `ThreadTodoFeedDelta` in revision order.
 */
export type ThreadTodoFeedSnapshot = {
  /** Changes when the feed restarts. A delta from another epoch is a gap. */
  epoch: string;
  revision: number;
  /** Newest first. */
  todos: ThreadTodo[];
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  errors?: string[];
  unavailableInstances?: TodoUnavailableInstance[];
};

/**
 * One revision of change to a To-do feed: cards upserted or removed, or a
 * new status. A field that is present replaces the viewer's value; an empty
 * `errors` or `unavailableInstances` clears it. `resync` asks the viewer to
 * read a new snapshot.
 *
 * An owner sends one card per delta, named by `backend` and `threadId`, so
 * a viewer subscribed to a few threads receives only theirs. Federation
 * carries it as the `thread/todos/delta` event to viewers that advertise
 * `thread_todo_feed`.
 */
export type ThreadTodoFeedDelta = {
  epoch: string;
  revision: number;
  backend?: AppServerBackendKind;
  threadId?: ThreadIdentifier;
  upserts?: ThreadTodo[];
  removedIds?: string[];
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  errors?: string[];
  unavailableInstances?: TodoUnavailableInstance[];
  resync?: true;
};

/** An identity-less notification refreshes the whole list after owner discovery. */
export type ThreadTodosChangedEvent = {
  at: number;
  federationTarget?: FederationRemoteTarget;
  /** Refresh desktop viewers without posting a navigator to a messaging binding. */
  viewerOnly?: true;
} & ({
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
} | { backend?: undefined; threadId?: undefined });

/**
 * Whether the operator can move a card to another project. A review starts
 * on the card's own thread, and a merge names one pull request in the
 * thread's own repository: pointing it at another project would run the merge
 * there, against whatever that repository's pull request of the same number
 * is. Neither has a project to choose.
 */
export function threadTodoProjectIsChoosable(
  todo: Pick<ThreadTodo, "kind" | "action">,
): boolean {
  return todo.kind !== "review"
    && todo.action?.type !== "start_review"
    && todo.kind !== "merge"
    && todo.action?.type !== "merge_pull_request"
    // The rule belongs to the raising thread's project.
    && todo.action?.type !== "add_forge_hands_off_rule"
    // The wait belongs to the card's own thread.
    && todo.action?.type !== "mark_dependency_done"
    && !(todo.action?.type === "start_thread" && todo.action.directorDestination);
}

export function threadTodoKindForAction(
  action: ThreadTodoAction | undefined,
): ThreadTodoKind {
  switch (action?.type) {
    case "start_review":
      return "review";
    case "merge_pull_request":
      return "merge";
    case "start_thread":
    case "send_message":
      return "handoff";
    default:
      return "reminder";
  }
}

export function isThreadTodoStatus(value: unknown): value is ThreadTodoStatus {
  return (
    typeof value === "string"
    && (THREAD_TODO_STATUSES as readonly string[]).includes(value)
  );
}

const REMOTE_THREAD_TODO_ID = /^remote-todo:([^:]+):(.+)$/;

/**
 * A peer's card as a viewer names it. Owner-local ids are only unique on
 * their owner, so the viewer qualifies each with the owner's instance id.
 */
export function remoteThreadTodoId(target: Pick<FederationRemoteTarget, "instanceId">, id: string): string {
  return `remote-todo:${encodeURIComponent(target.instanceId)}:${encodeURIComponent(id)}`;
}

/** Whether `id` is a viewer's name for a peer's card, from `remoteThreadTodoId`. */
export function isRemoteThreadTodoId(id: string): boolean {
  return REMOTE_THREAD_TODO_ID.test(id);
}

/**
 * The id `target`'s owner knows a viewer's card by. An id that is not a
 * viewer's remote id is already owner-local. Throws for a card another
 * owner holds, which `target` could never find.
 */
export function ownerLocalThreadTodoId(id: string, target: Pick<FederationRemoteTarget, "instanceId">): string {
  const remote = parseRemoteThreadTodoId(id);
  if (!remote) return id;
  if (remote.instanceId !== target.instanceId) throw new Error("To-do owner does not match its target.");
  return remote.id;
}

/**
 * The owner and owner-local id inside a viewer's remote id, or undefined for
 * an id without the `remote-todo:` prefix. Throws for a prefixed id that
 * `remoteThreadTodoId` could not have produced.
 */
export function parseRemoteThreadTodoId(id: string): { instanceId: string; id: string } | undefined {
  if (!id.startsWith("remote-todo:")) return undefined;
  const match = REMOTE_THREAD_TODO_ID.exec(id);
  if (!match) throw new Error("Invalid remote to-do id.");
  try {
    return { instanceId: decodeURIComponent(match[1]!), id: decodeURIComponent(match[2]!) };
  } catch {
    throw new Error("Invalid remote to-do id.");
  }
}

/** The same owner-qualified key navigation uses for mounted threads. */
export function threadTodoThreadKey(todo: Pick<ThreadTodo, "backend" | "threadId" | "federationTarget">): string {
  return todo.federationTarget
    ? federatedThreadIdentityKey({ backend: todo.backend, threadId: todo.threadId, target: todo.federationTarget })
    : buildThreadIdentityKey(todo.backend, todo.threadId);
}

const THREAD_TODO_START_UNCONFIRMED = "Start not confirmed.";

/** The error a card keeps when another machine may have started its thread. */
export function threadTodoStartUnconfirmedMessage(instanceLabel: string): string {
  return `${THREAD_TODO_START_UNCONFIRMED} The thread may already be running on ${instanceLabel}. Check there before you start it again.`;
}

/** What to check, when a card's last error leaves it open whether the thread started. */
export function threadTodoStartUnconfirmedDetail(error: string | undefined): string | undefined {
  return error?.startsWith(THREAD_TODO_START_UNCONFIRMED)
    ? error.slice(THREAD_TODO_START_UNCONFIRMED.length).trim() : undefined;
}
