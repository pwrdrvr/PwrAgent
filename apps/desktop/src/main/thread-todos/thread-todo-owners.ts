import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";

export type TodoOwner = Pick<AppServerThreadSummary, "id" | "source" | "title" | "archivedAt"> & {
  federation?: unknown;
};

export type TodoOwnerRef = {
  backend: AppServerBackendKind;
  threadId: string;
};

export type TodoOwnerLookup = {
  /** Complete local provider listing for multi-owner queries. */
  loadOwners: () => Promise<readonly TodoOwner[]>;
  /** Targeted single-owner point lookup; avoids scanning the full profile inventory. */
  resolveOwner?: (owner: TodoOwnerRef) => Promise<TodoOwner | undefined>;
  /**
   * Maximum distinct non-managed owners to resolve via `resolveOwner` before
   * falling back to `loadOwners`. Defaults to 1.
   */
  maxPointLookups?: number;
  /** Private managed sub-agent keys, scoped to `keys` when small or all when omitted. */
  readManagedKeys?: (keys?: readonly string[]) => ReadonlySet<string>;
  /** Maximum distinct owner keys for scoped managed-membership lookup. Defaults to 32. */
  maxScopedManagedKeys?: number;
};

const DEFAULT_SCOPED_MANAGED_OWNER_LIMIT = 32;

function isAvailableLocalTodoOwner(owner: TodoOwner | undefined): owner is TodoOwner {
  return owner !== undefined && !owner.federation && owner.archivedAt === undefined;
}

/**
 * Cards outlive thread listings and archive events can be missed while the
 * app is closed. Use the owner's complete provider listing, never the
 * sidebar's loaded slice or the existence of an overlay, to decide which
 * cards are reachable. Single-thread queries can supply a point `resolveOwner`
 * lookup and scoped `readManagedKeys` check to stay O(1) in profile size;
 * multi-owner queries read one listing without per-card provider lookups.
 */
export async function listThreadTodosForAvailableOwners(
  todos: ThreadTodo[],
  loadOwnersOrLookup: (() => Promise<readonly TodoOwner[]>) | TodoOwnerLookup,
): Promise<ThreadTodo[]> {
  if (todos.length === 0) return [];

  const distinctOwners = new Map<string, TodoOwnerRef>();
  for (const todo of todos) {
    if (todo.ownerKind === "project") continue;
    const key = buildThreadIdentityKey(todo.backend, todo.threadId);
    if (!distinctOwners.has(key)) {
      distinctOwners.set(key, { backend: todo.backend, threadId: todo.threadId });
    }
  }

  if (!distinctOwners.size) return todos;

  const lookup: TodoOwnerLookup = typeof loadOwnersOrLookup === "function"
    ? { loadOwners: loadOwnersOrLookup }
    : loadOwnersOrLookup;

  if (lookup.readManagedKeys) {
    const ownerKeys = [...distinctOwners.keys()];
    const scopedLimit = lookup.maxScopedManagedKeys ?? DEFAULT_SCOPED_MANAGED_OWNER_LIMIT;
    const managed = lookup.readManagedKeys(ownerKeys.length <= scopedLimit ? ownerKeys : undefined);
    for (const key of managed) {
      distinctOwners.delete(key);
    }
    if (distinctOwners.size === 0) return todos.filter((todo) => todo.ownerKind === "project");
  }

  const owners = new Map<string, TodoOwner>();
  const maxPointLookups = lookup.maxPointLookups ?? 1;
  if (lookup.resolveOwner && distinctOwners.size <= maxPointLookups) {
    const resolveOwner = lookup.resolveOwner;
    const resolved = await Promise.all(
      [...distinctOwners.entries()].map(async ([key, ref]) => [key, ref, await resolveOwner(ref)] as const),
    );
    for (const [key, ref, owner] of resolved) {
      if (
        isAvailableLocalTodoOwner(owner)
        && owner.source === ref.backend
        && owner.id === ref.threadId
      ) {
        owners.set(key, owner);
      }
    }
  } else {
    for (const thread of await lookup.loadOwners()) {
      if (!isAvailableLocalTodoOwner(thread)) continue;
      const key = buildThreadIdentityKey(thread.source, thread.id);
      if (!distinctOwners.has(key) || owners.has(key)) continue;
      owners.set(key, thread);
      if (owners.size === distinctOwners.size) break;
    }
  }

  return todos.flatMap((todo) => {
    if (todo.ownerKind === "project") return [todo];
    const owner = owners.get(buildThreadIdentityKey(todo.backend, todo.threadId));
    return owner ? [{ ...todo, threadTitle: owner.title }] : [];
  });
}
