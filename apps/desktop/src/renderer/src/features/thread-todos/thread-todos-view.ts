import type {
  ResolveThreadTodoBatchItem,
  ResolveThreadTodoBatchResponse,
  ResolveThreadTodoRequest,
  RunThreadTodoActionRequest,
  ThreadTodo,
  ThreadTodoCiApproval,
  ThreadTodoMergeMethodPreferences,
  ThreadTodoProject,
  ThreadTodoResolution,
  ThreadTodoStatus,
  TodoBusyThread,
  TodoUnavailableInstance,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  StaleThreadTodoEntry,
  ThreadTodoStalenessThreadContext,
} from "@pwragent/shared/thread-todo-staleness";
import type { SubmitServerRequestRequest } from "@pwragent/shared/contracts/agent";
import type { OperatorWait } from "@pwragent/shared/operator-waits";
import type { InboxFleetStore } from "./inbox-fleet";
import type { InboxThreadProject } from "./inbox-project";
import type { OperatorQuestionTarget } from "../operator-requests/useOperatorRequests";

/** A federation peer a handoff card can name, with whether it can host a thread now. */
export type ThreadTodoInstance = {
  instanceId: string;
  label: string;
  /** Absent: available. */
  availability?: "available" | "offline" | "unsupported";
  /**
   * The peer advertises `thread_todo_dispatch_target`: as a card's owner it
   * applies Where, environment and speed, and it lists its environments.
   */
  dispatchTarget?: boolean;
  messageTarget?: boolean;
  startFromMessage?: boolean;
  /** The peer advertises `thread_todo_placement`: as a card's owner it honors a placement pick. */
  placement?: boolean;
  /** The peer advertises `thread_todo_placement_sibling`: it makes sibling threads, by default. */
  placementSibling?: boolean;
  /** The peer advertises `thread_todo_access`: as a card's owner it stores an Access pick. */
  access?: boolean;
};

/** This window's own machine. Without an instance id, a card cannot start here from a peer. */
export type ThreadTodoLocalMachine = {
  instanceId?: string;
  label: string;
};

export type ThreadTodoRunOptions = Omit<RunThreadTodoActionRequest, "id">;

/** What a run reports to its caller before it ends. */
export type ThreadTodoRunHooks = {
  /**
   * The run is going to the owner: at once, or once the operator confirms
   * Full Access. Never called for a start the operator cancels there.
   */
  onBegin?: () => void;
};

/** `allowOpenItems` completes a card done although steps are unchecked. */
export type ThreadTodoResolveOptions = Pick<ResolveThreadTodoRequest, "allowOpenItems">;
/**
 * "Do it here" on a card: the resolve options, plus the reply a review card
 * sends in place of a hand-off's prompt. A card that sends its own prompt
 * stays open; the reply's work settles it.
 */
export type ThreadTodoDoHereOptions = ThreadTodoResolveOptions & {
  prompt?: string;
  /** True when submitted from a review card's Auto-fix / Fix control. */
  reviewFix?: boolean;
};

/** What a hand-off's Do it here reports before it settles. */
export type ThreadTodoDoHereHooks = {
  /** The composer has the message. Never called when it refuses one. */
  onBegin?: () => void;
};

/** What a card's project menu reads and writes. */
export type ThreadTodoProjectMenu = {
  /** The projects a card can be for, fetched as the menu opens. */
  list: (todo: ThreadTodo) => Promise<ThreadTodoProject[]>;
  /** `null` returns the card to its thread's project. */
  set: (todo: ThreadTodo, projectKey: string | null) => Promise<ThreadTodo | undefined>;
};

/**
 * Everything ThreadView's to-do surfaces read, built once in App. The stack
 * and the rail panel share it, so both resolve and run cards the same way.
 */
export type ThreadTodosView = {
  /** Open cards across every thread, newest first. */
  open: ThreadTodo[];
  /** Open cards per `backend:threadId`, newest first. */
  openByThreadKey: ReadonlyMap<string, ThreadTodo[]>;
  /** Bumps on every change, so a resolved list can refetch. */
  revision: number;
  runningIds: ReadonlySet<string>;
  /** What a merge card's button does, per project. */
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  /** Peers a handoff can start on. Empty without federation. */
  instances: ThreadTodoInstance[];
  localMachine?: ThreadTodoLocalMachine;
  /** The cards' project menu. Absent where a card's project cannot change. */
  projectMenu?: ThreadTodoProjectMenu;
  /** Name of the thread a card belongs to. */
  threadTitle: (todo: ThreadTodo) => string;
  resolve: (
    todo: ThreadTodo,
    status: ThreadTodoStatus,
    resolution?: ThreadTodoResolution,
    options?: ThreadTodoResolveOptions,
  ) => Promise<ThreadTodo | undefined>;
  /** Batch resolve stale cards (1 local SQLite commit + owning peer routing). */
  resolveBatch?: (
    items: readonly ResolveThreadTodoBatchItem[],
  ) => Promise<ResolveThreadTodoBatchResponse>;
  /** Pre-loaded thread staleness context map (zero I/O, zero SQLite writes). */
  threadStalenessByKey?: ReadonlyMap<string, ThreadTodoStalenessThreadContext>;
  /** Operator "Keep active" override ids (local-only). */
  keepActiveIds?: ReadonlySet<string>;
  /** Mark a card as explicitly kept active so the stale scanner skips it. */
  keepActive?: (todo: ThreadTodo) => void;
  /** Precomputed stale ids & entries shared across rail badges, panel, and corner stack. */
  staleIds?: ReadonlySet<string>;
  staleEntries?: readonly StaleThreadTodoEntry[];
  /** Ticks or unticks one step of the card's checklist. */
  setItemChecked: (
    todo: ThreadTodo,
    itemId: string,
    checked: boolean,
  ) => Promise<ThreadTodo | undefined>;
  /** Runs a merge or handoff; resolves to the card as it ended. */
  run: (
    todo: ThreadTodo,
    options?: ThreadTodoRunOptions,
    hooks?: ThreadTodoRunHooks,
  ) => Promise<ThreadTodo | undefined>;
  /**
   * Approves a CI approval card's GitHub deployment gate on its owner.
   * Absent, the card offers Review on GitHub alone.
   */
  reviewCiDeployment?: (
    todo: ThreadTodo,
    approval: ThreadTodoCiApproval,
  ) => Promise<ThreadTodo | undefined>;
  /** Shows the card's own thread. */
  openThread: (todo: ThreadTodo) => void;
  /**
   * Shows a review card's thread scrolled to its review entry. A review with
   * no transcript entry opens the thread only.
   */
  openReview?: (todo: ThreadTodo) => void;
  /** Shows a thread a handoff card started. */
  openStartedThread: (todo: ThreadTodo) => void;
  /**
   * Resolved cards, newest first. A pinned owner that failed is reported in
   * `errors` beside the cards that did load. A pinned thread whose owner was
   * busy is named instead of listed, so the panel can keep its last cards.
   */
  listResolved?: () => Promise<{ todos: ThreadTodo[]; errors?: string[]; busyThreads?: TodoBusyThread[] }>;
  /** What threads are waiting on the operator for, most urgent first. */
  queueError?: string;
  /** Expected gaps in peer coverage, shown quietly below the queue. */
  unavailableInstances?: TodoUnavailableInstance[];
  waits: OperatorWait[];
  waitsByThreadKey: ReadonlyMap<string, OperatorWait[]>;
  /** Item keys the operator has had on screen: waits and cards. */
  seenKeys: ReadonlySet<string>;
  markSeen: (keys: readonly string[]) => void;
  /** Answers a wait's server request from its row. */
  respond: (
    wait: OperatorWait,
    response: SubmitServerRequestRequest["response"],
  ) => Promise<void>;
  dismissQuestion: (target: OperatorQuestionTarget) => Promise<void>;
  /** Question item keys this window dismissed, so open cards fold too. */
  dismissedQuestionKeys: ReadonlySet<string>;
  /** Shows the wait's thread, scrolled to a question's card. */
  openWait: (wait: OperatorWait) => void;
  /**
   * Answers a question in a thread no composer shows. Resolves true once the
   * thread's owner took the reply, and throws the owner's refusal.
   */
  answerQuestion?: (wait: OperatorWait, text: string) => Promise<boolean>;
  /** Answers `answerQuestion` sent, by `backend:threadId` NUL question item id. */
  sentQuestionAnswers?: ReadonlyMap<string, string>;
  /** Name of a thread, by `backend:threadId`. `title` is what its owner last called it. */
  threadTitleForKey: (threadKey: string, title?: string) => string;
  /** The project a thread belongs to, by `backend:threadId`. */
  threadProjectForKey: (threadKey: string) => InboxThreadProject | undefined;
  /** The other computers' queues, which All lists. Absent in a remote window. */
  fleet?: InboxFleetStore;
};
