import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ThreadTodo,
  ThreadTodoAction,
  ThreadTodoItem,
  ThreadTodoKind,
  ThreadTodoMergeMethod,
  ThreadTodoModelSettings,
  ThreadTodoProject,
  ThreadTodoStatus,
} from "@pwragent/shared/contracts/thread-todos";

export type ThreadTodoResult = Pick<ThreadTodo, "result" | "startedThread">;

/** Private evidence from an owner workflow, never from add_todo arguments. */
export type DreamingReviewDelivery = {
  runId: string;
  projectKey?: string;
  root?: string;
  citations?: Pick<ThreadTodo, "backend" | "threadId">[];
};

export type InsertThreadTodoRecord = {
  id: string;
  backend: AppServerBackendKind;
  threadId: string;
  key?: string;
  kind: ThreadTodoKind;
  title: string;
  detail?: string;
  action?: ThreadTodoAction;
  cwd?: string;
  sourceProject?: ThreadTodoProject;
  targetProject?: ThreadTodoProject;
  items?: ThreadTodoItem[];
  dependencyId?: string;
  dreamingReview?: DreamingReviewDelivery;
  now: number;
};

export type ReplaceThreadTodoContentRecord = {
  id: string;
  kind: ThreadTodoKind;
  title: string;
  detail?: string;
  /** The whole list as it should read; absent or empty clears it. */
  items?: ThreadTodoItem[];
  action?: ThreadTodoAction;
  cwd?: string;
  sourceProject?: ThreadTodoProject;
  targetProject?: ThreadTodoProject;
  now: number;
};

/** Thread cards and dispatch preferences without host database handles. */
export interface ThreadTodoStorage {
  /** Atomically reserve the exact owner-generated repair across processes. */
  registerBuilder?(actor: Pick<ThreadTodo, "backend" | "threadId">, card: Record<string, unknown>, evidence: unknown): void;
  hasDreamingSuccessor?(todo: ThreadTodo): boolean;
  claimDreamingBuilder?(todo: ThreadTodo): boolean;
  transaction<T>(work: () => T): T;
  insert(record: InsertThreadTodoRecord): ThreadTodo;
  replaceContent(record: ReplaceThreadTodoContentRecord): ThreadTodo;
  setStatus(params: {
    id: string;
    status: ThreadTodoStatus;
    now: number;
    result?: ThreadTodoResult;
  }): ThreadTodo;
  setItems(params: { id: string; items: ThreadTodoItem[]; now: number }): ThreadTodo;
  setError(params: { id: string; error: string; now: number }): ThreadTodo;
  get(id: string): ThreadTodo | undefined;
  findByDependency(dependencyId: string): ThreadTodo | undefined;
  findOpenByKey(params: {
    backend: AppServerBackendKind;
    threadId: string;
    key: string;
  }): ThreadTodo | undefined;
  countOpen(params: { backend: AppServerBackendKind; threadId: string }): number;
  list(params: {
    status?: ThreadTodoStatus | "all";
    backend?: AppServerBackendKind;
    threadId?: string;
    limit?: number;
  }): ThreadTodo[];
  /** Every open merge card and PR review/merge offer card, unbounded by list limits. */
  listOpenPullRequestCards(): ThreadTodo[];
  dismissOpenForThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
    now: number;
  }): number;
  getThreadModelSettings(backend: AppServerBackendKind, threadId: string): ThreadTodoModelSettings | undefined;
  setThreadModelSettings(backend: AppServerBackendKind, threadId: string, settings: ThreadTodoModelSettings): void;
  rememberDispatch(backend: AppServerBackendKind, threadId: string, settings: ThreadTodoModelSettings, source: ThreadTodoModelSettings): void;
  listProjectMergeMethods(): Record<string, ThreadTodoMergeMethod>;
  getProjectMergeMethod(directoryKey: string): ThreadTodoMergeMethod | undefined;
  setProjectMergeMethod(params: {
    directoryKey: string;
    method: ThreadTodoMergeMethod;
    now: number;
  }): boolean;
}
