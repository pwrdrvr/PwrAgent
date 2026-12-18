import type {
  AppServerBackendKind,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationSnapshot } from "@pwragent/shared/contracts/navigation";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";

/** Collection reads have a payload budget, independent of the socket ceiling. */
export const FEDERATION_COLLECTION_PAGE_BYTES = 256 * 1024;
export const FEDERATION_COLLECTION_PAGE_ROWS = 100;

/** For merge-based notifications only. Never split replacement snapshots this way. */
export function partitionFederationCollection<T>(items: readonly T[]): T[][] {
  const pages: T[][] = [];
  let page: T[] = [];
  let bytes = 2;
  for (const item of items) {
    const itemBytes = collectionBytes(item);
    // Reserve space for the envelope and its params wrapper.
    if (itemBytes + 2 > FEDERATION_COLLECTION_PAGE_BYTES - 4096) {
      throw new Error("One Federation collection item exceeds its notification budget.");
    }
    if (page.length >= FEDERATION_COLLECTION_PAGE_ROWS
      || bytes + itemBytes + 1 > FEDERATION_COLLECTION_PAGE_BYTES - 4096) {
      pages.push(page);
      page = [];
      bytes = 2;
    }
    bytes += itemBytes + (page.length ? 1 : 0);
    page.push(item);
  }
  if (page.length) pages.push(page);
  return pages;
}

export type FederationProjectPageRequest = {
  projectKey?: string;
  afterKey?: string;
};

export type FederationProjectPage = Pick<
  NavigationSnapshot,
  "backend" | "fetchedAt" | "directories" | "launchpadDefaults"
> & { nextAfterKey?: string };

export type FederationArchivedThreadLookupRequest = {
  backend: AppServerBackendKind;
  threadIds: string[];
  /** Also return owner-read parent links for archive promotion ancestry. */
  includeParent?: true;
};

export type FederationArchivedThreadLookupResponse = {
  threads: AppServerThreadSummary[];
  /** Presence acknowledges the owner read, including a root's absent parent. */
  parentLinks?: Array<{
    backend: AppServerBackendKind;
    threadId: string;
    parentThreadId?: string;
    parentThreadBackend?: AppServerBackendKind;
    parentThreadInstanceId?: string;
  }>;
};

export function projectFederationProjectPage(
  snapshot: Pick<NavigationSnapshot, "backend" | "fetchedAt" | "directories" | "launchpadDefaults">,
  request: FederationProjectPageRequest,
): FederationProjectPage {
  const page: FederationProjectPage = {
    backend: snapshot.backend,
    fetchedAt: snapshot.fetchedAt,
    launchpadDefaults: snapshot.launchpadDefaults,
    directories: [],
  };
  assertCollectionBytes(page);
  const directories = snapshot.directories
    .filter((directory) => directory.kind !== "unlinked"
      && (request.projectKey === undefined || directory.key === request.projectKey)
      && (request.afterKey === undefined || directory.key > request.afterKey))
    .sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
  for (const directory of directories) {
    // A project picker never consumes directory membership. In particular,
    // do not send every thread key merely to display a project label.
    const candidate = {
      key: directory.key, kind: directory.kind, label: directory.label,
      path: directory.path, localAvailability: directory.localAvailability,
      ...(directory.checkoutPaths ? { checkoutPaths: directory.checkoutPaths } : {}),
      ...(directory.repositoryKey ? { repositoryKey: directory.repositoryKey } : {}),
      needsAttentionCount: directory.needsAttentionCount, latestUpdatedAt: directory.latestUpdatedAt,
      pinnedRank: directory.pinnedRank, threadKeys: [],
    };
    const next = {
      ...page,
      directories: [...page.directories, candidate],
      nextAfterKey: directory.key,
    };
    if (page.directories.length >= FEDERATION_COLLECTION_PAGE_ROWS
      || collectionBytes(next) > FEDERATION_COLLECTION_PAGE_BYTES) {
      if (page.directories.length === 0) {
        throw new Error("One project exceeds the Federation project-page budget.");
      }
      page.nextAfterKey = page.directories[page.directories.length - 1]!.key;
      return page;
    }
    page.directories.push(candidate);
  }
  return page;
}

export function validateArchivedThreadLookup(
  request: FederationArchivedThreadLookupRequest,
): Set<string> {
  if (!request || !isAppServerBackendKind(request.backend)
    || (request.includeParent !== undefined && request.includeParent !== true)
    || !Array.isArray(request.threadIds)
    || request.threadIds.length > FEDERATION_COLLECTION_PAGE_ROWS
    || request.threadIds.some((id) => typeof id !== "string" || !id || id.length > 1024)) {
    throw new Error("Archived lookup requires at most 100 non-empty thread IDs.");
  }
  return new Set(request.threadIds);
}

export type FederationArchivedThreadSummaryFieldPolicy = "forward" | "strip";

/**
 * Exhaustive projection policy for `projectFederationArchivedThreads`. Adding
 * a field to `AppServerThreadSummary` fails typecheck until its archived-lookup
 * wire disposition is declared here.
 */
export const FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY = {
  contextWindow: "strip",
  id: "forward",
  title: "forward",
  titleSource: "forward",
  threadStatus: "strip",
  isPinned: "strip",
  summary: "strip",
  projectKey: "forward",
  createdAt: "forward",
  updatedAt: "forward",
  archivedAt: "forward",
  archiveRetentionStartedAt: "strip",
  archiveRetentionProtectedReason: "strip",
  linkedDirectories: "forward",
  gitBranch: "strip",
  gitOriginUrl: "strip",
  observedGitBranch: "strip",
  gitWorkingState: "strip",
  source: "forward",
  executionMode: "strip",
  model: "strip",
  serviceTier: "strip",
  reasoningEffort: "strip",
  fastMode: "strip",
  cyberAccessProgram: "strip",
  acpRuntime: "strip",
  jobMonitorCreationControl: "strip",
  workspaceHandoff: "strip",
  workspaceMissing: "strip",
  workspaceHibernated: "strip",
  codexEnvironmentRuntime: "strip",
  worktreeSnapshots: "strip",
  codexNativeSubAgent: "strip",
  codexInternalSubAgent: "strip",
  codexNativeSubAgents: "strip",
} as const satisfies Record<
  keyof AppServerThreadSummary,
  FederationArchivedThreadSummaryFieldPolicy
>;

const ARCHIVED_THREAD_SUMMARY_FORWARD_KEYS = (
  Object.keys(FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY) as Array<keyof AppServerThreadSummary>
).filter((key) => FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY[key] === "forward");

/** Exact-ID proof, not a fuzzy search or a viewer-side archive scan. */
export function projectFederationArchivedThreads(
  threads: readonly AppServerThreadSummary[],
  request: FederationArchivedThreadLookupRequest,
): { threads: AppServerThreadSummary[] } {
  const ids = validateArchivedThreadLookup(request);
  const result = {
    threads: threads.filter((thread) => {
      if (thread.source !== request.backend || !ids.has(thread.id)) return false;
      ids.delete(thread.id);
      return true;
    })
      .map((thread): AppServerThreadSummary => {
        const projected: Record<string, unknown> = {};
        for (const key of ARCHIVED_THREAD_SUMMARY_FORWARD_KEYS) {
          if (!Object.hasOwn(thread, key)) {
            continue;
          }
          const value = thread[key];
          if (value !== undefined) {
            projected[key] = value;
          }
        }
        return projected as AppServerThreadSummary;
      }),
  };
  assertCollectionBytes(result);
  return result;
}

function collectionBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function assertCollectionBytes(value: unknown): void {
  if (collectionBytes(value) > FEDERATION_COLLECTION_PAGE_BYTES) {
    throw new Error("Federation collection response exceeds its byte budget.");
  }
}
