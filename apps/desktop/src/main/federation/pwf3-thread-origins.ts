import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

  stamp(viewer: string, backend: string, threadId: string) {
    if (!viewer || !backend || !threadId) throw new Error("Missing created thread identity");
    this.persist(this.key(backend, threadId), viewer);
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
