import { historyTraffic } from "./pwf3-history-cost";
import { memoryActionReceipts } from "./connect-receipts";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { DurableTurnReceipt } from "@pwragent/shared/contracts/durable-turn-requests";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FederationPtyService } from "../../federation/federation-pty-service";
import type { ConnectActionsPort } from "../../federation/connect-actions";
import { ThreadTodoError } from "../../thread-todos/thread-todo-service";
import type { ConnectThreadOwner } from "../../federation/connect-threads";
import { startsFor } from "../../federation/connect-start-admission";
import { ConnectReads } from "../../federation/connect-reads";
import { bindApplication } from "../../federation/pwf3-application";
import { ProductionPolicy } from "../../federation/pwf3-production-policy";

import { bindDesktopEngine, DesktopThreadServices } from "../../federation/pwf3-desktop-engine";
import { attachSqliteWriteMetrics } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";

const summaries = ["gateway_relay", "thread_navigation", "thread_detail"];
const capabilities: Record<0 | 3 | 7, string[]> = {
  0: ["thread_navigation"], 3: summaries, 7: [...summaries, "turn_control"],
};
export const thread = { id: "same", backend: "codex" };
export const review: PrSummary = {
  provider: "github", org: "acme", repo: "app", number: 7, title: "Review", url: "https://github.com/acme/app/pull/7",
} as PrSummary;
export const observedAt = 1_800_000_000_000;
export type Grant = 0 | 3 | 7;

function profile() {
  return { root: mkdtempSync(join(tmpdir(), "connect-threads-")), keys: generateKeyPairSync("ed25519"), paired: new Set<string>() };
}

/** A real encrypted computer. The desktop fixture also has a real SQLite command store. */
export async function computer(id: string, extend: Partial<ConnectThreadOwner & ConnectActionsPort> = {}, preview = false,
  saved?: ReturnType<typeof profile>) {
  const { root, keys, paired } = saved ?? profile();
  const policy = new ProductionPolicy();
  const carrier = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    getOrCreateFederationIdentityKeyPair: async () => ({
      privateKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    }),
  }, id, root, [], pin => pin)!;
  const grants = new Map<string, Grant>();
  const connectBridge = new ConnectBridge();
  const routes = new Map<string, { via: string; version: number; revision: string }>();
  const phoneGrants = new Map<string, number>();
  const receipts = new Map<string, DurableTurnReceipt>();
  const submitted: string[] = [];
  const created: string[] = [], dismissed: string[] = [];
  // Answering another computer's requests is a permission of its own on a link.
  const state = { terminals: undefined as FederationPtyService | undefined, text: "Hello from " + id, listed: true, decides: true,
    launch: false, files: false, git: false, search: false, changed: () => {}, indexed: async () => {} };
  const owner: ConnectThreadOwner & ConnectActionsPort = {
    async index() {
      await state.indexed();
      return { directories: [{ key: "/work/" + id, label: "Project " + id, path: "/work/" + id, kind: "directory" }],
        threads: state.listed ? [{
          id: thread.id, source: "codex", title: id, linkedDirectories: [], inbox: { inInbox: false }, prs: [review],
        }] : [] } as unknown as NavigationQueryIndex;
    },
    canonicalReview: async pr => pr,
    verify: async (_thread, pr) => ({ pr, fetchedAt: observedAt }),
    backends: () => [{ id: "codex", label: "Codex" }],
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: async ({ title }) => async () => {
      created.push(title ?? "");
      return { backend: "codex", threadId: "new-" + created.length, executionMode: "default" };
    },
    todos: {
      list: () => [{ id: "card", backend: "codex", threadId: thread.id, title: "Card on " + id, kind: "reminder",
        status: "open", updatedAt: 1 } as ThreadTodo],
      async resolve({ revision }) {
        if (revision !== 1) throw new ThreadTodoError("conflict", "This to-do changed. Refresh and try again.");
        dismissed.push(id);
        return { updatedAt: 2 };
      },
      check: async () => ({ updatedAt: 2 }),
      approveCi: async () => ({ updatedAt: 2 }),
      runAction: async () => ({ updatedAt: 2 }),
    },
    read: async () => ({ replay: {
      entries: [], messages: [{ id: "m", role: "assistant", text: state.text }], pagination: { hasPreviousPage: false },
    } }) as unknown as Awaited<ReturnType<ConnectThreadOwner["read"]>>,
    replies: {
      ownerId: () => id,
      async submit(scope, { request, clientRequest }, digest) {
        const key = scope + "/" + clientRequest.id;
        const saved = receipts.get(key);
        if (saved) return saved;
        const [input] = request.input;
        submitted.push(input?.type === "text" ? input.text : "");
        const receipt = {
          version: 1, id: clientRequest.id, ownerInstanceId: id, backend: "codex", threadId: thread.id,
          payloadHash: clientRequest.payloadHash, nativePayloadHash: digest, state: "dispatched",
          acceptedAt: 1, updatedAt: 2, expiresAt: 3, result: { turnId: "turn" },
        } as unknown as DurableTurnReceipt;
        receipts.set(key, receipt);
        return receipt;
      },
      get: async (scope, lookup) => receipts.get(scope + "/" + lookup.id) ?? null,
    },
    ...extend,
  };
  const permissions = { remoteShells: false, portForwarding: preview, filePull: false, filePush: false, filePullOutsideThreadDirectories: false };
  const namedPorts = new Set<number>();
  const namesPort = vi.fn(async (_thread: { threadId: string; backend: string }, port: number) => namedPorts.has(port));
  const services = preview ? new DesktopThreadServices({ instanceId: id,
    allowForwarding: () => permissions.portForwarding,
    threadExists: async ({ threadId }) => threadId === thread.id,
    threadNamesPort: namesPort,
    scheduleReap: () => () => {},
  }) : undefined;
  const db = preview ? StateDb.open(join(root, "preview.db")) : undefined;
  if (db) attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
  const host = {
    connectBridge, originRoot: join(root, "thread-origins"), full: () => true, directory: () => [],
    capabilities: (peer: string) => {
      const grant = grants.get(peer) ?? 0;
      return [...(grant === 7 && state.decides ? [...capabilities[7], "pending_request_control"] : capabilities[grant]),
        ...(grant === 7 && state.launch ? ["launchpad_metadata", "remote_project_management_v1"] : []),
        ...(grant === 7 && state.files ? ["turn_input_blobs"] : []),
        ...(grant === 7 && state.git ? ["thread_git_actions_v1", "thread_pull_request_merge_v1"] : []),
        ...(grant >= 3 && state.search ? ["federated_search"] : []),
        ...(grant === 7 && permissions.remoteShells ? ["remote_pty"] : []),
        ...(preview && grant === 7 ? ["service_forward_v1", "service_forward_v2"] : [])];
    },
    permissions: () => permissions,
    services: () => services, pty: () => state.terminals, resourceCheckoutProtocol: () => undefined,
    connected() {}, disconnected() {}, callbacks: () => ({ onEnvelope() {} }),
    connectThreads: { threads: owner, onChanged(listener: () => void) { state.changed = listener; return () => {}; } },
    routedThreadsVersion: (peer: string) => routes.has(peer) ? 21 : undefined,
    routing: {
      local: id, next: (peer: string) => routes.get(peer)?.via ?? peer,
      source: (peer: string, via: string) => routes.get(peer)?.via === via
        ? [...capabilities[grants.get(peer) ?? 0], ...(state.launch && grants.get(peer) === 7
          ? ["launchpad_metadata", "remote_project_management_v1"] : [])] : undefined,
      revoked: () => false,
    },
    phoneRoute: (peer: string) => routes.get(peer),
    phoneGrant: (gateway: string, device: string) => phoneGrants.get(gateway + "/" + device) ?? 0,
  } as unknown as Parameters<typeof bindApplication>[2];
  const backend = { applicationWorkspaceExists: async () => state.launch };
  const events = new Set<(event: AgentEvent) => void>();
  const registry = {
    onEvent(fn: (event: AgentEvent) => void) {
      events.add(fn);
      return () => events.delete(fn);
    },
    resolveThread: async () => ({ id: thread.id, source: thread.backend, linkedDirectories: [] }),
  };
  const changedWorkspace = (worktreePath: string) => {
    for (const fn of events) fn({ backend: "codex", notification: {
      method: "navigation/threadGitWorkingState/updated", params: { worktreePath, gitWorkingState: null, fetchedAt: Date.now() },
    } });
  };
  const app = preview ? bindDesktopEngine(policy, carrier, { ...host, desktop: {
    store: new SqliteCommandReceiptStore(db!), backend, overlay: {}, registry,
  } } as unknown as Parameters<typeof bindDesktopEngine>[2]) : bindApplication(policy, carrier, host);
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    app.dispose();
    await state.terminals?.disposeAll();
    services?.dispose();
    db?.close();
  }
  onTestFinished(async () => {
    await stop();
    if (!saved) rmSync(root, { recursive: true, force: true });
  });
  return { id, app, carrier, routes, phoneGrants, preview, db, permissions, services, namedPorts, namesPort, paired, connectBridge, grants, owner, receipts, submitted, created, dismissed, state, backend, registry, changedWorkspace,
    identity: await carrier.keys.loadOrCreate(), stop, profile: { root, keys, paired } };
}
export type Computer = Awaited<ReturnType<typeof computer>>;

function port(remote: () => Session, traffic: ReturnType<typeof historyTraffic>, direction: "up" | "down") {
  return {
    close() {}, pause() {}, resume() {},
    write(bytes: Buffer, done: () => void) {
      traffic.count(direction, bytes);
      queueMicrotask(() => { remote().receive(bytes); done(); });
    },
  };
}

export async function link(gateway: Computer, owner: Computer, version: number) {
  const scopes = (gateway.preview && owner.preview ? 135n : 7n) | (gateway.state.files && owner.state.files ? 512n : 0n)
    | (gateway.state.launch && owner.state.launch ? 8n : 0n)
    | (gateway.state.git && owner.state.git ? 48n : 0n)
    | (gateway.permissions.remoteShells && owner.permissions.remoteShells ? 64n : 0n);
  const pin = ({ identity }: Computer) => ({ ...identity, name: identity.id, scopes });
  // A pairing outlives its connection.
  if (!gateway.paired.has(owner.id)) {
    await gateway.carrier.pairing.enroll(pin(owner));
    await owner.carrier.pairing.enroll(pin(gateway));
    gateway.paired.add(owner.id);
  }
  const ready = Promise.withResolvers<void>();
  const traffic = historyTraffic();
  const server: Session = new Session(port(() => client, traffic, "down"), {
    ...owner.carrier, identity: owner.identity, profiles: new Map(owner.carrier.profiles).set(13, version),
  });
  const client: Session = new Session(port(() => server, traffic, "up"), {
    ...gateway.carrier, identity: gateway.identity, scopes,
    ready(session) {
      gateway.carrier.adaptClient!(session, { onEnvelope() {} });
      ready.resolve();
    },
  }, pin(owner));
  await ready.promise;
  return { client, server, traffic, close() { client.close(); server.close(); } };
}

export const gatewayId = "00000000-0000-4000-8000-000000000000";
export const ownerIds = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"] as const;

export async function topology(id = gatewayId, ids: readonly string[] = ownerIds,
  extend?: (id: string) => Partial<ConnectThreadOwner & ConnectActionsPort>,
  extra?: Partial<ConstructorParameters<typeof ConnectReads>[0]>, names?: readonly string[], preview: boolean | "launch" = false,
  saved?: ReadonlyMap<string, ReturnType<typeof profile>>) {
  const gateway = await computer(id, extend?.(id), !!preview, saved?.get(id));
  const owners = await Promise.all(ids.map((owner, index) => computer(owner, extend?.(owner), preview === "launch" || preview && index === 0, saved?.get(owner))));
  const { connectBridge: bridge } = gateway;
  const candidates = new Map(owners.map(({ id: owner }, i) => [owner, names?.[i]]));
  const reads = new ConnectReads({
    ...gateway.owner, starts: startsFor(bridge),
    resources: () => gateway.app.resources, operations: () => gateway.app.operations,
    gateway: {
      dashboard: active => bridge.dashboard(active),
      candidates: () => new Map(candidates),
      summaryReader: (active, owner) => bridge.summaryReader(active, owner),
      listed: (active, owner) => bridge.listed(active, owner),
      discover: (active, owner, incomplete, picker) => bridge.discover(active, owner, incomplete, picker),
      local: () => gateway.id, owners: active => bridge.summaryOwners(active),
      access: (active, siblings) => bridge.threadAccess(active, siblings), threads: (active, owner) => bridge.ownerThreads(active, owner),
      version: (active, owner) => bridge.ownerVersion(active, owner),
      ...(names ? { labels: () => new Map(owners.map(({ id: owner }, i) => [owner, names[i]!])) } : {}),
    },
    ...extra,
  });
  onTestFinished(() => reads.dispose());
  return { gateway, owners, reads, candidates,
    // The runtime calls these when any policy or link changes.
    refresh() {
      for (const { app, connectBridge } of [gateway, ...owners]) {
        app.refreshNative();
        connectBridge.refresh();
      }
      reads.refreshDashboard();
    },
  };
}
