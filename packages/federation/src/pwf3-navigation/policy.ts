import { Pwf3CollectionId as Id, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Session } from "../pwf3-transport/session";

const rules = {
  THREAD_LIST: [1n, 1], PROJECT_DIRS: [1n, 1], WORKSPACE_DIRS: [17n, 5],
  WORKSPACE_BRANCHES: [17n, 5], WORKSPACE_COMMITS: [17n, 5], THREAD_QUEUE: [1n, 2],
  THREAD_PRS: [17n, 5], THREAD_SUBAGENTS: [1n, 2], THREAD_AUDIT_LOGS: [3n, 2],
  SCHEDULED_ACTIONS: [1n, 6], THREAD_TODOS: [1n, 3], THREAD_DEPENDENCIES: [1n, 4], PEER_DIRECTORY: [1n, 1],
} as const satisfies Record<keyof typeof Id, readonly [bigint, number]>;

export function collectionRule(id: unknown) {
  const name = (Object.keys(Id) as (keyof typeof Id)[]).find(key => Id[key] === id);
  return name && rules[name];
}

export function denied(session: Session, id: Id) {
  const rule = collectionRule(id);
  if (!rule) return E.ERR_INVALID_REQUEST;
  const [scope, profile] = rule;
  if ((session.scopes & scope) !== scope) return E.ERR_SCOPE_DENIED;
  if (!session.profiles?.get(profile) || !session.profiles.get(1)) return E.ERR_PROFILE_UNSUPPORTED;
}
