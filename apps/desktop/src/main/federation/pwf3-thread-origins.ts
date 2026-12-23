import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FederationThreadCreation } from "@pwragent/federation/federation-router";
import type { ThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { guardOrigins } from "./pwf3-thread-authority";

interface Parent {
  parentThreadId?: string;
  parentThreadBackend?: string;
  parentBackend?: string;
}

// Persist only owner-assigned origins. The digest prevents backend or thread
// identifiers from becoming file paths. A missing record is an unowned thread.
export class ThreadOrigins {
  private readonly peers = new Map<string, string>();

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(root)) {
      if (!/^[a-f0-9]{64}$/.test(file)) continue;
      const owner = readFileSync(join(root, file), "utf8");
      if (!owner) throw new Error("Invalid thread origin");
      this.peers.set(file, owner);
    }
  }

  private key(backend: string, id: string) {
    return createHash("sha256").update(JSON.stringify([backend, id])).digest("hex");
  }

  get(backend: string, id: string) {
    if (this.peers.size === 0) return undefined;
    return this.peers.get(this.key(backend, id));
  }

  created(authority: ThreadAuthority, backend: string, threadId: string) {
    if (!backend || !threadId) throw new Error("Missing created thread identity");
    if (authority.creationOrigin !== undefined) this.persist(this.key(backend, threadId), authority.creationOrigin);
  }

  guardCreation(authority: ThreadAuthority, backend: string, input: Parent, sourceId?: string) {
    if (sourceId === undefined && !input.parentThreadId) return;
    guardOrigins(authority, () => {
      const origins: Array<string | undefined> = [];
      if (sourceId !== undefined) origins.push(sourceId ? this.get(backend, sourceId) : undefined);
      if (input.parentThreadId) origins.push(this.get(input.parentThreadBackend ?? input.parentBackend ?? backend, input.parentThreadId));
      return origins;
    });
  }

  // The owner resolves the draft and invokes both hooks inside the operation.
  // A retry only receives the original promise, even when no stamp was needed.
  launchpad(authority: ThreadAuthority): FederationThreadCreation {
    return {
      authorizeParent: (backend, id) => guardOrigins(authority, () => [this.get(backend, id)]),
      onThreadMaterialized: thread => this.created(authority, thread.backend, thread.threadId),
    };
  }

  private persist(key: string, owner: string) {
    // A retried launchpad operation can return the same child.
    if (this.peers.get(key) === owner) return;
    const dest = join(this.root, key);
    const tmp = join(this.root, `.tmp-${randomUUID()}`);
    writeFileSync(tmp, owner, { flag: "wx", mode: 0o600 });
    try {
      linkSync(tmp, dest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && readFileSync(dest, "utf8") === owner) {
        this.peers.set(key, owner);
        return;
      }
      throw error;
    } finally {
      unlinkSync(tmp);
    }
    this.peers.set(key, owner);
  }
}
