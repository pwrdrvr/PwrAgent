import { randomUUID } from "node:crypto";
import { declaredAction, runAction, scriptServiceRequest, validateAction, type ScriptSurface } from "@pwragent/owner-core/script-actions";
import { scriptRevision, type SelectedScript, type ScriptRegistry, type ScriptStorePort } from "@pwragent/owner-core/script-registry";
import { storageKey } from "@pwragent/owner-core/script-selection";
import {
  issueToken, publicEndpoint, ScriptObjectQueue, serviceScope, type ScriptObjectsPort, type StoredEndpoint,
} from "@pwragent/owner-core/script-services";
import type { ScriptServiceRequest, ScriptServiceResponse, ScriptServiceTarget } from "@pwragent/shared/script-services";
import type { AutomationAgentAssignment } from "@pwragent/shared/contracts/automations";
import type { ScriptData, ScriptRunRecord } from "@pwragent/shared/scripts";
import { ScriptApiServer } from "./script-api-server";
import { scriptQuarantine } from "./script-quarantine";

type Actor = AutomationAgentAssignment & { turnId?: string };
type Access = { project: string; access: { author: string; canShare: boolean }; root?: string };
type Call = Extract<ScriptServiceRequest, { op: "call" }>;
export type ActionSession = {
  readonly inferenceUsed: boolean;
  guard: () => void;
  authorize: () => Promise<void>;
  store: Pick<ScriptStorePort, "read" | "finish">;
};
type Run = (script: SelectedScript, project: string, actor: Actor, input: ScriptData,
  signal: AbortSignal | undefined, session: ActionSession) => Promise<ScriptRunRecord>;

export class ScriptServicesController {
  private readonly queue = new ScriptObjectQueue();
  private readonly api: ScriptApiServer;
  private closed = false;
  private pendingCreates = 0;
  private readonly store: ScriptObjectsPort;

  constructor(
    private readonly registry: ScriptRegistry,
    private readonly authorize: (actor: Actor, surface: ScriptSurface, destroying?: boolean) => Promise<Access>,
    private readonly execute: Run,
  ) {
    const store = registry.store.services;
    if (!store) throw new Error("Script services unavailable");
    this.store = store;
    this.api = new ScriptApiServer(store, (endpoint, args, signal) => {
      const { actor, slug, scope, revision, action, key } = endpoint;
      return this.call(actor, { op: "call", slug, scope, revision, action, key, args }, "api", signal, endpoint);
    });
  }

  async start() {
    const port = this.store.port();
    if (port) await this.api.start(port);
  }

  stop() {
    this.closed = true;
    this.api.stop();
  }

  private stopIdleListener() {
    if (!this.closed && !this.pendingCreates && !this.store.port()) this.api.stop();
  }

  private async resolve(actor: Actor, target: ScriptServiceTarget, surface: ScriptSurface, destroying = false) {
    const { project, root, access } = await this.authorize(actor, surface, destroying);
    if (this.closed) throw new Error("Script services stopped");
    const script = this.registry.get(target.slug, root, { scope: target.scope }, access);
    if (script.revision !== target.revision || !script.manifest.publication) throw new Error("Stale script service revision");
    const scope = serviceScope(actor, project, target);
    const publication = storageKey(target.slug, target.scope, access);
    const check = () => {
      if (this.closed) throw new Error("Script services stopped");
      const current = this.registry.store.current(publication);
      if (!current || scriptRevision(current) !== script.revision) throw new Error("Stale script service revision");
    };
    return { scope, script, project, access, check };
  }

  async manage(actor: Actor, input: ScriptServiceRequest, expectedProject?: string): Promise<ScriptServiceResponse> {
    const request = scriptServiceRequest(input);
    const { op } = request;
    if (op === "call") return { op, value: await this.call(actor, request, "owner", undefined, undefined, this.execute, expectedProject) };
    const { scope, script, access, project, check } = await this.resolve(actor, request, "owner");
    if (expectedProject !== undefined && project !== expectedProject) throw new Error("Script workspace changed");
    const { store } = this;
    switch (op) {
      case "list": {
        const page = store.list(scope, request.after ?? "");
        const next = page.length > 50 ? page[49].key : undefined;
        return { op, apis: store.endpoints(scope).map(publicEndpoint), objects: page.slice(0, 50), next };
      }
      case "inspect": return { op, object: store.read(scope, request.key) };
      case "destroy": return this.queue.run(scope, request.key, async () => {
        const live = await this.resolve(actor, request, "owner", true);
        if (live.scope !== scope) throw new Error("Script owner changed");
        store.transaction(() => {
          check();
          store.destroy(scope, request.key, Date.now());
          for (const entry of store.endpoints(scope)) {
            if (entry.key === request.key && entry.digest) store.update(entry.id, null);
          }
        });
        this.stopIdleListener();
        return { op };
      });
      case "create": {
        if (!access.canShare) throw new Error("Local APIs require an unrestricted Full Access Agent");
        declaredAction(script.manifest.services, "api", request);
        if (scriptQuarantine(script.manifest, randomUUID()).blocked()) throw new Error("Script revision quarantined");
        // Keep the socket bound while a new endpoint awaits live owner authorization.
        this.pendingCreates++;
        try {
          const port = await this.api.start(store.port() ?? 0);
          const live = await this.resolve(actor, request, "api");
          if (!live.access.canShare || live.scope !== scope) throw new Error("Script owner changed");
          return store.transaction(() => {
            check();
            if ((store.port() ?? port) !== port || store.endpoints(scope).length >= 64) throw new Error("Script API unavailable");
            const { slug, revision, action, key } = request;
            const entry = {
              id: randomUUID(), actor: { backend: actor.backend, threadId: actor.threadId },
              project, slug, revision, scope: request.scope, action, key, port, createdAt: Date.now(),
            };
            const { token, digest } = issueToken();
            store.insert(scope, entry, digest);
            return { op, api: publicEndpoint({ ...entry, digest }), token };
          });
        } finally {
          this.pendingCreates--;
          this.stopIdleListener();
        }
      }
      default: {
        const result = store.transaction(() => {
          check();
          const entry = store.endpoint(request.id);
          if (!entry || serviceScope(entry.actor, entry.project, entry) !== scope) throw new Error("Unknown script API");
          if (op === "rotate") {
            if (!access.canShare || !entry.digest || entry.revision !== request.revision) throw new Error("Script API inactive");
            const { token, digest } = issueToken();
            store.update(entry.id, digest);
            return { op, api: publicEndpoint(entry), token };
          }
          if (op === "disable") store.update(entry.id, null);
          else store.remove(entry.id);
          return { op };
        });
        this.stopIdleListener();
        return result;
      }
    }
  }

  async call(
    actor: Actor, input: Call, surface: ScriptSurface, signal?: AbortSignal,
    endpoint?: StoredEndpoint, run = this.execute, expectedProject?: string,
  ): Promise<unknown> {
    const request = scriptServiceRequest(input);
    if (request.op !== "call") throw new Error("Expected script action");
    const { key } = request;
    const { script, scope, project, check } = await this.resolve(actor, request, surface);
    if (expectedProject !== undefined && project !== expectedProject) throw new Error("Script workspace changed");
    const services = script.manifest.services;
    if (!services) throw new Error("Missing script services");
    const action = validateAction(services, surface, request);
    const quarantine = scriptQuarantine(script.manifest, randomUUID());
    const { store } = this;
    let lease: string | undefined;
    const guard = () => {
      signal?.throwIfAborted();
      check();
      if (key && lease && !store.owns(scope, key, lease, Date.now())) throw new Error("Script object lease lost");
      if (endpoint && (!endpoint.digest || endpoint.project !== project
        || store.endpoint(endpoint.id)?.digest !== endpoint.digest)) throw new Error("Script API revoked");
      if (quarantine.blocked()) throw new Error("Script revision quarantined");
    };
    const recheck = async () => {
      const live = await this.authorize(actor, surface);
      if (live.project !== project || (surface === "api" && !live.access.canShare)) throw new Error("Script access changed");
      guard();
    };
    // A migration and method are one logical operation. Stage their metadata, never
    // their output. The lease release, receipts and validated state commit together.
    const receipts: { scope: string; record: ScriptRunRecord }[] = [];
    const suppressed = Symbol("skipped workflow action");
    const session: ActionSession = {
      get inferenceUsed() {
        return receipts.some(({ record }) => record.agentPromptCount > 0 || record.decisionCallCount > 0);
      },
      guard,
      authorize: recheck,
      store: {
        read: () => { throw new Error("Service scripts cannot use shared KV"); },
        finish(scope, record, changes) {
          if (changes.size) throw new Error("Unexpected service cursor writes");
          receipts.push({ scope, record });
        },
      },
    };
    const finish = (success: boolean) => {
      // Keep measured spend for every execution. Only the requested method can
      // save a turn, and a paid Agent prompt in either execution rules that out.
      const prompted = receipts.some(({ record }) => record.agentPromptCount > 0);
      for (const [index, { scope, record }] of receipts.entries()) {
        const skipped = record.status === "no_op" && record.prompts?.some(p => p.skipped);
        const rolledBack = !success && !skipped && (record.status === "succeeded" || record.status === "no_op");
        this.registry.store.finish(scope, {
          ...record, status: rolledBack ? "failed" : record.status,
          suppressTurnCredit: prompted || index !== receipts.length - 1,
        }, new Map());
      }
    };
    const execute = async (args: ScriptData) => {
      if (receipts.length) await recheck();
      const record = await run(script, project, actor, args, signal, session);
      if (surface === "workflow" && record.status === "no_op" && record.prompts?.some(p => p.skipped)) {
        throw suppressed;
      }
      if (record.status !== "succeeded" || record.prompts?.some(p => p.skipped)) throw new Error("Script action failed");
      return record.result;
    };
    const invoke = async () => {
      await recheck();
      const claim = randomUUID();
      if (key) {
        const now = Date.now();
        store.claim(scope, key, claim, now, now + 2 * script.manifest.timeoutMs + 10_000);
        lease = claim;
      }
      try {
        const result = await runAction(services, action, request, key ? store.read(scope, key) : undefined, execute);
        await recheck();
        store.transaction(() => {
          guard();
          if (key) {
            if (!result.next) throw new Error("Missing script object state");
            store.commit(scope, key, claim, result.next, Date.now());
          }
          finish(true);
        });
        return result.value;
      } catch (error) {
        store.transaction(() => {
          if (key) store.release(scope, key, claim);
          finish(false);
        });
        if (error === suppressed) return { skipped: true };
        throw error;
      }
    };
    return key ? this.queue.run(scope, key, invoke) : invoke();
  }
}
