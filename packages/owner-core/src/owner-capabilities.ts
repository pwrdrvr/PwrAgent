import type { RenameThreadRequest, RenameThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadAuthority } from "./thread-origin";

type Thread = Pick<RenameThreadRequest, "backend" | "threadId">;
export type RenameThread = Omit<RenameThreadRequest, "federationTarget">;

// Constructed by the authenticated ingress, never deserialized from input.
// A route names the originating principal first and the receiving hop last.
export interface OwnerOperationContext {
  readonly owner: string;
  readonly principal: string;
  readonly delegatedNamespace?: string;
  readonly route: readonly string[];
  readonly grants: { readonly renameThread: boolean };
  readonly threads: ThreadAuthority;
  readonly origin: (thread: Thread) => string | undefined;
  readonly deadlineAt?: number;
  readonly signal?: AbortSignal;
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

export interface OwnerCapabilitiesHost {
  readonly threads: OwnerThreadService;
}

export function createOwnerCapabilitiesHost(port: {
  renameThread(request: RenameThread): Promise<RenameThreadResponse>;
}): OwnerCapabilitiesHost {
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
