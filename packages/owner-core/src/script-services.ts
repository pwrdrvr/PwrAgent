import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AutomationAgentAssignment } from "@pwragent/shared/contracts/automations";
import type { ScriptApi, ScriptObjectSummary, ScriptServiceTarget } from "@pwragent/shared/script-services";
import type { ScriptObjectState } from "./script-actions";

export type ScriptEndpoint = ScriptServiceTarget & {
  id: string;
  actor: AutomationAgentAssignment;
  project: string;
  action: string;
  key?: string;
  port: number;
  createdAt: number;
};

export type StoredEndpoint = ScriptEndpoint & { digest: string | null };
export type ScriptObjectsPort = {
  transaction<T>(fn: () => T): T;
  port(): number | undefined;
  endpoints(scope: string): StoredEndpoint[];
  endpoint(id: string): StoredEndpoint | undefined;
  insert(scope: string, entry: ScriptEndpoint, digest: string): void;
  update(id: string, digest: string | null): void;
  remove(id: string): void;
  list(scope: string, after: string): ScriptObjectSummary[];
  read(scope: string, key: string): (ScriptObjectSummary & ScriptObjectState) | undefined;
  claim(scope: string, key: string, lease: string, now: number, until: number): void;
  owns(scope: string, key: string, lease: string, now: number): boolean;
  release(scope: string, key: string, lease: string): void;
  commit(scope: string, key: string, lease: string, next: ScriptObjectState, now: number): void;
  destroy(scope: string, key: string, now: number): void;
};

export function serviceScope(actor: AutomationAgentAssignment, project: string, target: ScriptServiceTarget): string {
  return JSON.stringify([actor.backend, actor.threadId, project, target.scope, target.slug]);
}

export function publicEndpoint(entry: StoredEndpoint): ScriptApi {
  const { id, port, action, revision, key, createdAt } = entry;
  return {
    id, url: "http://127.0.0.1:" + port + "/script-apis/" + id, action, revision,
    ...(key ? { key } : {}), enabled: !!entry.digest, createdAt,
  };
}

function digest(token: string) {
  return createHash("sha256").update(token).digest();
}

export function issueToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, digest: digest(token).toString("hex") };
}

export function verifyToken(entry: StoredEndpoint | undefined, token: string): entry is StoredEndpoint & { digest: string } {
  return !!entry?.digest && /^[A-Za-z0-9_-]{43}$/.test(token)
    && timingSafeEqual(digest(token), Buffer.from(entry.digest, "hex"));
}

/** Same-key calls wait in order in this owner. SQLite fences other owners sharing the profile. */
export class ScriptObjectQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private pending = 0;

  async run<T>(scope: string, key: string, fn: () => Promise<T>): Promise<T> {
    if (this.pending >= 128) throw new Error("Script object queue full");
    const id = JSON.stringify([scope, key]);
    const prior = this.tails.get(id);
    let done!: () => void;
    const tail = new Promise<void>(resolve => { done = resolve; });
    this.tails.set(id, tail);
    this.pending++;
    try {
      if (prior) await prior;
      return await fn();
    } finally {
      if (this.tails.get(id) === tail) this.tails.delete(id);
      this.pending--;
      done();
    }
  }
}
