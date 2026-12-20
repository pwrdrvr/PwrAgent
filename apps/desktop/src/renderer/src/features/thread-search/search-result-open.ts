import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  federatedThreadIdentityKey,
  isRemoteFederationTarget,
  type FederatedThreadRef,
  type FederationRemoteTarget,
  type FederationTarget,
} from "@pwragent/shared/contracts/federation";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { type ThreadSearchResult } from "@pwragent/shared/contracts/thread-search";

/**
 * Where an opened search result goes.
 *
 * - `this-window`: select the thread here. In the main window, `federationTarget`
 *   names a peer's thread to mount into the sidebar first; in a remote viewer
 *   fronting that same peer, `federationTarget` names the viewer's own owner so
 *   selection and the find-bar deep link keep the canonical remote key.
 * - `owner-window`: open or focus a different peer's remote viewer window on it.
 * - `main-window`: open or focus this machine's main window on a local thread
 *   clicked from inside a remote viewer window.
 */
export type SearchResultOpenPlan =
  | {
      kind: "this-window";
      backend: AppServerBackendKind;
      federationTarget?: FederationRemoteTarget;
      threadId: string;
      threadKey: string;
    }
  | {
      kind: "owner-window";
      target: FederationRemoteTarget;
      initialThread: FederatedThreadRef;
    }
  | {
      kind: "main-window";
      backend: AppServerBackendKind;
      threadId: string;
    };

/**
 * A click on a search result. The main window (no `windowTarget`) shows
 * every result in place, a peer's included, the way thread links and Cmd+K
 * do: the owner's remote viewer window opens only from the result's own
 * Remote viewer button. A remote viewer belongs to one owner: it shows that
 * owner's own results in place (with canonical remote identity and find-bar
 * deep link), hands another peer's result to that peer's window, and hands a
 * local result to the main window.
 */
export function planSearchResultOpen(
  result: {
    backend: AppServerBackendKind;
    federation?: ThreadSearchResult["federation"];
    threadId: string;
  },
  windowTarget: FederationTarget | undefined,
): SearchResultOpenPlan {
  const ref = result.federation?.ref;
  const remoteWindow = windowTarget && isRemoteFederationTarget(windowTarget)
    ? windowTarget
    : undefined;
  if (!ref || !isRemoteFederationTarget(ref.target)) {
    if (remoteWindow) {
      return {
        kind: "main-window",
        backend: result.backend,
        threadId: result.threadId,
      };
    }
    return {
      kind: "this-window",
      backend: result.backend,
      threadId: result.threadId,
      threadKey: buildThreadIdentityKey(result.backend, result.threadId),
    };
  }
  if (remoteWindow && remoteWindow.instanceId !== ref.target.instanceId) {
    return { kind: "owner-window", target: ref.target, initialThread: ref };
  }
  return {
    kind: "this-window",
    backend: ref.backend,
    federationTarget: ref.target,
    threadId: ref.threadId,
    threadKey: federatedThreadIdentityKey(ref),
  };
}
