import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  THREAD_GIT_ACTIONS_CAPABILITY,
  type CommitAndPushThreadRequest,
  type CommitAndPushThreadResponse,
  type DraftThreadCommitMessageRequest,
  type DraftThreadCommitMessageResponse,
  type ReadThreadCommitPushPlanRequest,
  type ReadThreadCommitPushPlanResponse,
  type SwitchThreadBranchRequest,
  type SwitchThreadBranchResponse,
  type ThreadGitActionRefusal,
} from "@pwragent/shared/contracts/thread-git-actions";

/** What a viewer hears when the owning instance predates these actions. */
export const THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to switch branches or commit and push from here.";

/** What a viewer hears when the owner does not grant it turn control. */
export const THREAD_GIT_ACTIONS_FORBIDDEN_MESSAGE =
  "The owning instance does not let this one change its checkouts.";

/** What a federation window hears for a request that names no owner. */
export const THREAD_GIT_ACTIONS_NO_OWNER_MESSAGE =
  "Git actions run on the machine that owns the thread.";

/** The only thread fields that cross to an owner. */
export type ThreadGitActionThread = {
  backend: AppServerBackendKind;
  threadId: string;
};

/**
 * Where a window's Git action runs: on this instance, on the peer that owns
 * the thread, or nowhere.
 */
export type ThreadGitActionRoute =
  | { kind: "local"; thread: ThreadGitActionThread }
  | { kind: "remote"; target: FederationRemoteTarget; thread: ThreadGitActionThread }
  | { kind: "refused"; refusal: ThreadGitActionRefusal };

export function readThreadGitActionThread(value: unknown): ThreadGitActionThread | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { backend?: unknown; threadId?: unknown };
  if (typeof record.backend !== "string" || !isAppServerBackendKind(record.backend)
    || typeof record.threadId !== "string" || !record.threadId.trim()) {
    return undefined;
  }
  return { backend: record.backend, threadId: record.threadId };
}

function readRemoteTarget(value: unknown): FederationRemoteTarget | undefined {
  if (!value || typeof value !== "object") return undefined;
  const target = value as { scope?: unknown; instanceId?: unknown };
  return target.scope === "remote" && typeof target.instanceId === "string" && target.instanceId.trim()
    ? { scope: "remote", instanceId: target.instanceId }
    : undefined;
}

/**
 * Routes a window's request, like Attach and Detach folder. A request naming
 * a remote target runs on that owner. A federation window shows another
 * machine's threads, whose checkouts are not here, so its request must name
 * the owner. Anything else is this instance's own thread. Only the thread
 * crosses to an owner: never a target, which would send it on again.
 */
export function routeThreadGitAction(
  request: unknown,
  sender: { fromFederationWindow: boolean },
): ThreadGitActionRoute {
  const thread = readThreadGitActionThread(request);
  if (!thread) return { kind: "refused", refusal: { ok: false, reason: "invalid", message: "No thread was named." } };
  const target = readRemoteTarget((request as { federationTarget?: unknown }).federationTarget);
  if (target) return { kind: "remote", target, thread };
  if (sender.fromFederationWindow) {
    return { kind: "refused", refusal: { ok: false, reason: "no_checkout", message: THREAD_GIT_ACTIONS_NO_OWNER_MESSAGE } };
  }
  return { kind: "local", thread };
}

/** The owner's copy of a viewer's branch switch: the allowlisted fields only. */
export function readPeerSwitchThreadBranchRequest(value: unknown): SwitchThreadBranchRequest | undefined {
  const thread = readThreadGitActionThread(value);
  const branch = (value as { branch?: unknown } | undefined)?.branch;
  return thread && typeof branch === "string" ? { ...thread, branch } : undefined;
}

/** The owner's copy of a viewer's Commit & push: the allowlisted fields only. */
export function readPeerCommitAndPushThreadRequest(value: unknown): CommitAndPushThreadRequest | undefined {
  const thread = readThreadGitActionThread(value);
  const record = value as { message?: unknown; remote?: unknown } | undefined;
  return thread && typeof record?.message === "string" && typeof record.remote === "string"
    ? { ...thread, message: record.message, remote: record.remote }
    : undefined;
}

/**
 * A push URL with its credentials removed. An HTTP(S) remote can carry a
 * token as its user name, so both parts go; another scheme's user name is a
 * login, and only its password goes. An scp-style `user@host:path` has no
 * password. A URL that names a scheme but does not parse is left out.
 */
export function redactRemoteUrlCredentials(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url.includes("://") ? undefined : url;
  }
  const web = parsed.protocol === "http:" || parsed.protocol === "https:";
  if (!parsed.password && !(web && parsed.username)) return url;
  parsed.password = "";
  if (web) parsed.username = "";
  return parsed.toString();
}

/** The checkout the owner reads for a viewer, with its push URLs' credentials removed. */
export function redactCommitPushPlanForPeer(
  response: ReadThreadCommitPushPlanResponse,
): ReadThreadCommitPushPlanResponse {
  if (!response.ok) return response;
  return {
    ...response,
    remotes: response.remotes.map(({ url, ...remote }) => {
      const redacted = url === undefined ? undefined : redactRemoteUrlCredentials(url);
      return redacted === undefined ? remote : { ...remote, url: redacted };
    }),
  };
}

function invalid(message: string): ThreadGitActionRefusal {
  return { ok: false, reason: "invalid", message };
}

/** The owner's registry methods these actions run on. */
export type ThreadGitActionsOwner = {
  switchThreadBranch(request: SwitchThreadBranchRequest): Promise<SwitchThreadBranchResponse>;
  readThreadCommitPushPlan(request: ReadThreadCommitPushPlanRequest): Promise<ReadThreadCommitPushPlanResponse>;
  draftThreadCommitMessage(request: DraftThreadCommitMessageRequest): Promise<DraftThreadCommitMessageResponse>;
  commitAndPushThread(request: CommitAndPushThreadRequest): Promise<CommitAndPushThreadResponse>;
};

/**
 * A peer's requests for this instance's threads. The router already required
 * turn_control; each reads only its allowlisted fields and runs exactly as
 * this instance's own window's request does.
 */
export function serveThreadGitActionsForPeer(owner: () => ThreadGitActionsOwner): ThreadGitActionsOwnerAdapter {
  return {
    async switchThreadBranch(request) {
      const owned = readPeerSwitchThreadBranchRequest(request);
      return owned ? await owner().switchThreadBranch(owned) : invalid("No thread or branch was named.");
    },
    async readThreadCommitPushPlan(request) {
      const owned = readThreadGitActionThread(request);
      return owned
        ? redactCommitPushPlanForPeer(await owner().readThreadCommitPushPlan(owned))
        : invalid("No thread was named.");
    },
    async draftThreadCommitMessage(request) {
      const owned = readThreadGitActionThread(request);
      return owned ? await owner().draftThreadCommitMessage(owned) : invalid("No thread was named.");
    },
    async commitAndPushThread(request) {
      const owned = readPeerCommitAndPushThreadRequest(request);
      return owned ? await owner().commitAndPushThread(owned) : invalid("No thread, message or remote was named.");
    },
  };
}

/** The owner side of the four methods, as the federation bridge registers them. */
export type ThreadGitActionsOwnerAdapter = {
  switchThreadBranch(request: unknown): Promise<SwitchThreadBranchResponse>;
  readThreadCommitPushPlan(request: unknown): Promise<ReadThreadCommitPushPlanResponse>;
  draftThreadCommitMessage(request: unknown): Promise<DraftThreadCommitMessageResponse>;
  commitAndPushThread(request: unknown): Promise<CommitAndPushThreadResponse>;
};

/** The federation runtime calls a viewer makes for a peer's Git action. */
export type ThreadGitActionsFederationRuntime = {
  remoteTargetSupportsCapability(target: FederationRemoteTarget, capability: FederationCapability): boolean;
  remoteBackend(target: FederationRemoteTarget): ThreadGitActionsOwner;
};

/**
 * Why a viewer does not send a Git action to `target`: the owner predates
 * the actions, or withholds turn control. The owner checks the grant again;
 * this only spares the viewer a round trip it knows will fail.
 */
export function remoteThreadGitActionRefusal(
  target: FederationRemoteTarget,
  runtime: Pick<ThreadGitActionsFederationRuntime, "remoteTargetSupportsCapability">,
): ThreadGitActionRefusal | undefined {
  if (!runtime.remoteTargetSupportsCapability(target, THREAD_GIT_ACTIONS_CAPABILITY)) {
    return { ok: false, reason: "unsupported", message: THREAD_GIT_ACTIONS_UNSUPPORTED_MESSAGE };
  }
  if (!runtime.remoteTargetSupportsCapability(target, "turn_control")) {
    return { ok: false, reason: "forbidden", message: THREAD_GIT_ACTIONS_FORBIDDEN_MESSAGE };
  }
  return undefined;
}
