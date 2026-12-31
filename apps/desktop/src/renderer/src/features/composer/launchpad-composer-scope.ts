import {
  isSubthreadLaunchpadKey,
  launchpadStorageKey,
  parseRemoteLaunchpadStorageKey,
} from "@pwragent/shared/contracts/navigation";
import { type FederationTarget } from "@pwragent/shared/contracts/federation";
import { readRendererFederationTarget } from "../../lib/federation-window";

/**
 * Composer scopes for launchpads.
 *
 * `launchpad:<directoryKey>` is the directory's one editable draft. Once a
 * draft is submitted it starts a thread, which can take minutes while a
 * worktree and environment setup run. The starting thread moves to its own
 * scope, `launchpad:starting:<creationId>:<storageKey>`, so follow-ups typed
 * while it starts stay with it and the directory's draft is free for the next
 * thread.
 *
 * A starting scope keeps the `launchpad:` prefix: the draft, queue, and
 * recovery stores treat it as a launchpad. It never resolves to the
 * directory's editable draft, which is what keeps a follow-up from being saved
 * as that directory's next prompt. Directory keys are `directory:` or
 * `workspace:` keys, so the `starting:` segment cannot collide with one.
 *
 * A peer's directory has its own editable draft, `launchpad:<storage key>`,
 * where the storage key names the peer (`launchpadStorageKey`). It never
 * shares a scope with this machine's draft for the same directory key.
 */
const LAUNCHPAD_SCOPE_PREFIX = "launchpad:";
const STARTING_LAUNCHPAD_SCOPE_PREFIX = "launchpad:starting:";

/** With no explicit owner, a remote window's drafts name the peer it fronts. */
function composerStorageKey(
  directoryKey: string,
  owner?: FederationTarget,
): string {
  const resolvedOwner = owner
    ?? (typeof window === "undefined" ? undefined : readRendererFederationTarget());
  return launchpadStorageKey(directoryKey, resolvedOwner);
}

export function buildLaunchpadComposerScopeKey(
  directoryKey: string,
  owner?: FederationTarget,
): string {
  return `${LAUNCHPAD_SCOPE_PREFIX}${composerStorageKey(directoryKey, owner)}`;
}

export function buildStartingLaunchpadComposerScopeKey(
  creationId: string,
  directoryKey: string,
  owner?: FederationTarget,
): string {
  return `${STARTING_LAUNCHPAD_SCOPE_PREFIX}${creationId}:${composerStorageKey(directoryKey, owner)}`;
}

export function startsFromLaunchpad(starting: string, editable: string): boolean {
  const source = getEditableLaunchpadStorageKey(editable);
  return source !== undefined && isStartingLaunchpadComposerScopeKey(starting)
    && getLaunchpadScopeStorageKey(starting) === source;
}

export function isStartingLaunchpadComposerScopeKey(scopeKey: string): boolean {
  return scopeKey.startsWith(STARTING_LAUNCHPAD_SCOPE_PREFIX);
}

/**
 * The directory whose editable launchpad draft this scope is, if any, by the
 * key its owner uses.
 */
export function getEditableLaunchpadDirectoryKey(
  scopeKey: string,
): string | undefined {
  return isStartingLaunchpadComposerScopeKey(scopeKey) ? undefined : getLaunchpadScopeDirectoryKey(scopeKey);
}

/**
 * Who owns an editable draft scope: the peer its key names, else this window's
 * own owner (`{ scope: "local" }`). Undefined for a starting scope, and for a
 * sub-thread draft, whose key names its machine without naming an owner.
 */
export function getEditableLaunchpadOwner(
  scopeKey: string,
): FederationTarget | undefined {
  const storageKey = getEditableLaunchpadStorageKey(scopeKey);
  if (storageKey === undefined || isSubthreadLaunchpadKey(storageKey)) {
    return undefined;
  }
  const peer = parseRemoteLaunchpadStorageKey(storageKey);
  return peer ? { scope: "remote", instanceId: peer.instanceId } : { scope: "local" };
}

/** Recovery keeps the directory's owner across submission. */
export function getLaunchpadScopeStorageKey(
  scopeKey: string,
): string | undefined {
  if (isStartingLaunchpadComposerScopeKey(scopeKey)) {
    const rest = scopeKey.slice(STARTING_LAUNCHPAD_SCOPE_PREFIX.length);
    const separator = rest.indexOf(":");
    return separator < 0 ? undefined : rest.slice(separator + 1);
  }
  return getEditableLaunchpadStorageKey(scopeKey);
}

function getEditableLaunchpadStorageKey(scopeKey: string): string | undefined {
  return scopeKey.startsWith(LAUNCHPAD_SCOPE_PREFIX)
    && !isStartingLaunchpadComposerScopeKey(scopeKey)
    ? scopeKey.slice(LAUNCHPAD_SCOPE_PREFIX.length)
    : undefined;
}

/** The directory a launchpad scope belongs to, editable or starting. */
export function getLaunchpadScopeDirectoryKey(
  scopeKey: string,
): string | undefined {
  const storageKey = getLaunchpadScopeStorageKey(scopeKey);
  return storageKey === undefined
    ? undefined
    : parseRemoteLaunchpadStorageKey(storageKey)?.directoryKey ?? storageKey;
}
