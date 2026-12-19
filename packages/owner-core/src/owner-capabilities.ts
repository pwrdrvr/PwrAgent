import type { NavigationQueryPage, NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";
import { projectNavigationQuery, type NavigationQueryIndex, type NavigationQueryMaterialization } from "./navigation-query-projection";
import type { RenameThreadRequest, RenameThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadAuthority } from "./thread-origin";

type Thread = Pick<RenameThreadRequest, "backend" | "threadId">;
export type RenameThread = Omit<RenameThreadRequest, "federationTarget">;

// Constructed by the authenticated ingress, never deserialized from input.
// A route names the originating principal first and the receiving hop last.
export interface OwnerContext {
  readonly owner: string;
  readonly principal: string;
  readonly delegatedNamespace?: string;
  readonly route: readonly string[];
  readonly deadlineAt?: number;
  readonly signal?: AbortSignal;
}

export interface OwnerOperationContext extends OwnerContext {
  readonly grants: { readonly renameThread: boolean };
  readonly threads: ThreadAuthority;
  readonly origin: (thread: Thread) => string | undefined;
}

export class OwnerOperationError extends Error {
  constructor(readonly reason: "denied" | "origin" | "deadline", message: string) {
    super(message);
  }
}

export interface OwnerThreadService {
  // Receipt reads and retries need the same authorization without an effect.
  authorizeRename(context: OwnerOperationContext, target: Thread): void;
  rename(context: OwnerOperationContext, request: RenameThread): Promise<RenameThreadResponse>;
}

export interface SidebarContext extends OwnerContext {
  // Re-evaluate against the authenticated connection, including the hop.
  readonly current: () => { navigation: boolean; git: boolean };
}

export interface SidebarSource {
  scopeKey: string;
  loadIndex(): Promise<NavigationQueryIndex>;
}

type ReadPage = (context: SidebarContext, request: NavigationQueryRequest, source: SidebarSource) => Promise<NavigationQueryPage>;

export class OwnerNavigationService {
  constructor(private readonly readPage: ReadPage) {}

  authorize(context: SidebarContext, git = false) {
    context.signal?.throwIfAborted();
    if (context.deadlineAt !== undefined && context.deadlineAt <= Date.now()) {
      throw new OwnerOperationError("deadline", "Sidebar deadline expired");
    }
    const grants = context.current();
    if (!context.owner || !context.principal || context.route[0] !== context.principal
      || !grants.navigation || (git && !grants.git)) {
      throw new OwnerOperationError("denied", "Sidebar is not permitted");
    }
    return grants;
  }

  async sidebar(context: SidebarContext, request: NavigationQueryRequest, source: SidebarSource) {
    this.authorize(context);
    if (request.inventory === "viewer" && context.principal !== context.owner) {
      throw new OwnerOperationError("denied", "Viewer inventory is local");
    }
    const page = await this.readPage(context, request, source);
    this.authorize(context);
    return page;
  }

  // Materialize one observation for codecs that own their page boundaries.
  // Only live ranks and PR overlays need the store's view lifetime.
  async collection(context: SidebarContext, request: NavigationQueryRequest, index: NavigationQueryIndex,
    liveScope?: string): Promise<NavigationQueryMaterialization> {
    this.authorize(context);
    if (!liveScope) return projectNavigationQuery({ index, request });
    const source = { scopeKey: liveScope, loadIndex: async () => index };
    const first = await this.sidebar(context, request, source);
    const entries = [...first.entries];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await this.sidebar(context, { ...request, cursor }, source);
      entries.push(...page.entries);
      cursor = page.nextCursor;
    }
    return { ...first, directories: first.directories ?? [], entries };
  }
}

export interface OwnerCapabilitiesHost {
  readonly navigation: OwnerNavigationService;
  readonly threads: OwnerThreadService;
}

export function createOwnerCapabilitiesHost(port: {
  renameThread(request: RenameThread): Promise<RenameThreadResponse>;
}, navigation: OwnerNavigationService): OwnerCapabilitiesHost {
  function authorizeRename(context: OwnerOperationContext, target: Thread) {
    context.signal?.throwIfAborted();
    if (context.deadlineAt !== undefined && context.deadlineAt <= Date.now()) {
      throw new OwnerOperationError("deadline", "Rename deadline expired");
    }
    if (!context.owner || !context.principal || context.route[0] !== context.principal || !context.grants.renameThread) {
      throw new OwnerOperationError("denied", "Rename is not permitted");
    }
    if (!context.threads.allows(() => [context.origin(target)])) {
      throw new OwnerOperationError("origin", "Thread origin mismatch");
    }
  }

  return {
    navigation,
    threads: {
      authorizeRename,
      async rename(context, { backend = "codex", threadId, name, expectedName }) {
        authorizeRename(context, { backend, threadId });
        // The owner's naming lifecycle serializes the compare-and-set, provider
        // write, metadata and notification. Once admitted it owns completion.
        return port.renameThread({
          backend, threadId, name, ...(expectedName !== undefined && { expectedName }),
        });
      },
    },
  };
}
