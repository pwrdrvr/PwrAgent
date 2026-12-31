import { declareNativeThreadService, leaseNativeThreadService, listNativeThreadServices } from "../federation/pwf3-desktop-remote-services";
import { entrySegments, installImages } from "../federation/pwf3-history-entry";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { localEngine, ownerCapabilities } from "../app-server/owner-capabilities";
import { readThreadForPeer } from "../federation/federation-owner-thread-reads";
import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import * as navigation from "../app-server/navigation-query-source";
import { Pwf3GrantScope, Pwf3ProfileId, pwf3ProfileOffers, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { canonicalDurableSteerRequest, canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import { THREAD_FILE_MIME } from "../app-server/thread-file-delivery";
import { DesktopRemoteBackend, DesktopThreadServices } from "../federation/pwf3-desktop-engine";
import { FederationRemoteBackendClient } from "../federation/federation-backend-bridge";
import { START_TURN_TIMEOUT_MS } from "../federation/start-turn-timeout";
import { RemoteProjectService } from "../federation/remote-project-service";
import { pushFederationFile } from "../federation/federation-file-push";
import { pullDesktopMarkdown } from "../federation/federation-file-pull";
import { snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { ThreadOrigins } from "../federation/pwf3-thread-origins";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { revision } from "../federation/pwf3-desktop-domain-adapter";
import { captureVisualizations } from "../visualization-snapshots";
import { network, legacyClient } from "./helpers/pwf3-desktop-network";
import * as factoryStorage from "../storage/factory-admission-storage";
import * as events from "../federation/pwf3-desktop-event-publisher";

const thread = { backend: "codex", threadId: "t" } as const;
const target = { kind: "thread", thread } as const;
const bytes = Buffer.from([0, 0xff, 12, 235]);
const signal = new AbortController().signal;

it.each([false, true])("pins the command payload at dispatch across hashing and replay (gateway %s)", async routed => {
  const { backend, renameThread, legacy } = await network(routed);
  const command = {
    tag: "thread.rename" as const, target: { ...thread }, requestId: "edit", createdAtMs: BigInt(Date.now()),
    typedInput: { title: "original" },
  };
  const retry = structuredClone(command);
  const pending = backend.dispatchDesktop(command);
  command.typedInput.title = "later";
  const receipt = await pending;
  expect(receipt.outcome).toBe("completed");
  expect(await backend.dispatchDesktop(retry)).toEqual(receipt);
  expect(renameThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "original" }));
  expect(legacy).not.toHaveBeenCalled();
});

function serviceFixture() {
  let now = 0;
  const services = new DesktopThreadServices({
    instanceId: "owner", allowForwarding: () => true, threadExists: async () => true, now: () => now,
  });
  onTestFinished(() => services.dispose());
  return { services, expire: () => { now += 60001; } };
}

const declaration = { name: "docs", port: 8000, protocol: "http", ttlSeconds: 60 } as const;

it.each(["remove", "expire", "dispose"])("does not resurrect a superseded TCP declaration after %s", async action => {
  const { services, expire } = serviceFixture();
  // Both membership probes settle before either advertisement returns to
  // the desktop index. Only the second protocol can own this endpoint.
  const [, current] = await Promise.all([
    services.advertise(thread, declaration),
    services.advertise(thread, { ...declaration, protocol: "https" }),
  ]);
  expect(await services.list(thread)).toEqual([current]);
  expect([...services.threads()]).toEqual([thread]);
  if (action === "remove") services.remove(thread, current.serviceId);
  if (action === "expire") expire();
  if (action === "dispose") {
    const pending = services.advertise(thread, { ...declaration, port: 8001 });
    // Run disposal as the membership probe settles.
    await Promise.resolve();
    services.dispose();
    await pending;
  }
  expect(await services.list(thread)).toEqual([]);
  expect({ threads: [...services.threads()], present: services.hasThread(thread) }).toEqual({ threads: [], present: false });
});

it("bounds TCP membership work per lease independently of unrelated declarations", async () => {
  for (const count of [8, 16, 32]) {
    const { services } = serviceFixture();
    let probes = 0;
    const keys = Array.from({ length: count }, (_, i) => ({
      backend: thread.backend, get threadId() { probes++; return String(i); },
    }));
    for (const key of keys) await services.advertise(key, declaration);
    probes = 0;
    expect(keys.every(key => services.hasThread(key))).toBe(true);
    expect(probes).toBeLessThanOrEqual(count * 2);
  }
});

it.each([false, true])("negotiates checkout discovery using the configured gateway grant %s", async granted => {
  const { backend, first } = await network(false, false, granted);
  expect(Boolean(first.client.receiveScopes & Pwf3GrantScope.SCOPE_FACTORY_OPERATE)).toBe(granted);
  expect(Boolean(first.client.peerReceiveScopes & Pwf3GrantScope.SCOPE_FACTORY_OPERATE)).toBe(granted);
  const result = backend.readDesktop({ tag: "checkout.discovery", selector: {} });
  if (granted) await expect(result).resolves.toMatchObject({ items: [{ id: "viewer0" }, { id: "viewer1" }] });
  else await expect(result).rejects.toThrow();
});

it("leases a port that a link declared, as it does one the agent advertised", async () => {
  const { owner, backend } = await network(false);
  owner.caps.push("service_forward_v2");
  owner.permissions.portForwarding = true;
  const server = createServer().listen(0, "127.0.0.1");
  onTestFinished(() => { server.close(); });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const { serviceId } = await owner.services.declareLink({ ...thread, protocol: "http", host: "localhost", port });
  const createdAtMs = BigInt(Date.now());
  const lease = await backend.dispatchDesktop({ tag: "tcp.lease", target: { serviceId }, requestId: "link-lease",
    createdAtMs, typedInput: { port, requestedExpiry: createdAtMs + 10000n } });
  expect(lease.outcome).toBe("completed");
  owner.services.remove(thread, serviceId);
  expect(owner.services.hasThread(thread)).toBe(false);
});

it("bounds owner inventory probes for actual TCP lease dispatches", async () => {
  const { owner, backend } = await network(false);
  owner.caps.push("service_forward_v2");
  owner.permissions.portForwarding = true;
  for (let i = 1; i <= 32; i++) {
    const { serviceId, port } = await owner.services.advertise({ ...thread, threadId: String(i) }, declaration);
    if (![8, 16, 32].includes(i)) continue;
    owner.threadExists.mockClear();
    const createdAtMs = BigInt(Date.now());
    const lease = await backend.dispatchDesktop({ tag: "tcp.lease", target: { serviceId }, requestId: "lease-" + i,
      createdAtMs, typedInput: { port, requestedExpiry: createdAtMs + 10000n } });
    expect(lease.outcome).toBe("completed");
    expect.soft(owner.threadExists.mock.calls.length, "declarations " + i).toBeLessThanOrEqual(2);
  }

  // A sweep during the last dispatch used to charge all 32 threads to that lease.
  // Run the same sweep in its own measurement window.
  owner.threadExists.mockClear();
  await owner.reapServices();
  expect(owner.threadExists).toHaveBeenCalledTimes(32);
});

it.each([false, true])("returns the registered clone and cancels only the caller's active clone (gateway %s)", async routed => {
  const { backend, owner, gateway, root, legacy } = await network(routed);
  owner.caps.push("thread_git_actions_v1");
  gateway?.caps.push("thread_git_actions_v1");
  const dir = realpathSync(root);
  const started = Promise.withResolvers<void>();
  const register = vi.fn(async () => {});
  const clone = vi.fn(async ({ cwd, branch, signal }: { cwd: string; branch?: string; signal: AbortSignal }) => {
    if (branch === "slow") {
      started.resolve();
      await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    writeFileSync(join(cwd, "marker"), "checkout");
  });
  const projects = new RemoteProjectService({ roots: () => [dir], register, clone, canManageProjects: id => id === "viewer" });
  owner.desktop.projects!.handle = projects.handle.bind(projects);
  const request = { action: "clone" as const, root: dir, url: "https://example.org/org/demo.git",
    branch: "main", folderName: "custom", requestId: "copy-1" };
  const response = await backend.remoteProject(request);
  expect(response).toMatchObject({ action: "clone", project: { directoryPath: canonicalizeNavigationPath(join(dir, "custom")), directoryLabel: "custom" } });
  expect(readFileSync(join(dir, "custom", "marker"), "utf8")).toBe("checkout");
  await expect(backend.remoteProject(request)).resolves.toEqual(response);
  expect(clone).toHaveBeenCalledTimes(1);
  const cancel = (requestId: string) => backend.remoteProject({ action: "cancelClone", requestId });
  await expect(cancel("copy-1")).resolves.toEqual({ action: "cancelClone", requested: false });
  const pending = backend.remoteProject({ ...request, folderName: "other", requestId: "copy-2", branch: "slow" });
  const cancelled = expect(pending).rejects.toThrow("Cloning was cancelled.");
  await started.promise;
  await expect(cancel("copy-2")).resolves.toEqual({ action: "cancelClone", requested: true });
  await cancelled;
  expect(register).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("filters before the folder limit and preserves partial results (gateway %s)", async routed => {
  const { backend, root, owner, legacy } = await network(routed);
  const dir = join(realpathSync(root), "projects");
  mkdirSync(dir);
  const names = Array.from({ length: 101 }, (_, i) => "folder-" + String(i).padStart(3, "0"));
  for (const name of names) mkdirSync(join(dir, name));
  const projects = new RemoteProjectService({ roots: () => [dir], register: async () => {}, canManageProjects: () => true });
  owner.desktop.projects!.handle = projects.handle.bind(projects);
  const location = { root: dir, segments: [] };
  const page = await backend.remoteProject({ action: "browse", location });
  if (page.action !== "browse") throw new Error("Missing browse page");
  expect(page.truncated).toBe(true);
  expect(page.folders).toHaveLength(100);
  const missing = names.find(name => !page.folders.includes(name))!;
  await expect(backend.remoteProject({ action: "browse", location, filter: missing.toUpperCase() }))
    .resolves.toEqual({ action: "browse", folders: [missing], truncated: false });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("registers a 4096-byte owner path and returns the full key (gateway %s)", async routed => {
  const { backend, root, owner, legacy } = await network(routed);
  const segments = Array<string>(16).fill("a".repeat(239));
  segments.push("b".repeat(4096 - Buffer.byteLength(join(root, ...segments)) - 1));
  const directoryKey = "directory:" + join(root, ...segments).replaceAll("\\", "/");
  vi.spyOn(owner.desktop.projects!, "handle").mockImplementation(async (_, action) => action === "listRoots"
    ? { action, roots: [root] }
    : { action: "register", project: { directoryKey, directoryPath: join(root, ...segments), directoryLabel: segments.at(-1)! } });
  await expect(backend.remoteProject({ action: "register", location: { root, segments } }))
    .resolves.toMatchObject({ project: { directoryKey } });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("admits only enabled native file pushes and persists verified bytes (gateway %s)", async routed => {
  const { client, owner, methods, legacy } = await network(routed);
  await expect(pushFederationFile(client, bytes, "test.bin")).rejects.toThrow();
  expect(methods).not.toContain("resource.open");
  owner.permissions.filePush = true;
  const result = await pushFederationFile(client, bytes, "test.bin");
  expect(readFileSync(result.path)).toEqual(bytes);
  expect(owner.desktop.push!.onCompleted).toHaveBeenCalledExactlyOnceWith("viewer", result);
  expect(legacy).not.toHaveBeenCalled();
});

it("releases a routed messaging attachment when dispatch rejects before claiming it", async () => {
  const { owner, client, legacy } = await network(true);
  owner.permissions.filePush = true;
  const commit = vi.spyOn(client.resources, "commit");
  vi.spyOn(client, "command").mockRejectedValueOnce(new Error("dispatch rejected"));
  const destination = { platform: "original", channelId: "r", bindingId: "a" };
  await expect(client.sendAttachment(destination, bytes, "application/octet-stream", new AbortController().signal))
    .rejects.toThrow("dispatch rejected");
  expect(commit).toHaveBeenCalledOnce();
  expect(await client.resources.status(commit.mock.calls[0][0])).toEqual({ state: "aborted", verifiedOffset: 0n });
  expect(legacy).not.toHaveBeenCalled();
});

async function terminalFixture(routed = false) {
  const { viewer, owner, client, gateway, legacy, first } = await network(routed);
  if (gateway) {
    gateway.permissions.remoteShells = true;
    gateway.caps.push("remote_pty");
  }
  owner.permissions.remoteShells = true;
  owner.caps.push("remote_pty");
  const control = viewer.engine.remotePty("owner", () => ({
    open: legacy,
    resize: legacy, input: legacy, close: legacy, ack: legacy,
  }));
  const opened = await control.open({ ...thread, cols: 80, rows: 24 });
  expect(opened).toMatchObject({ sessionId: "term", shell: "sh", snapshot: owner.screen });
  expect(legacy).not.toHaveBeenCalled();
  await expect(control.snapshot!({ sessionId: opened.sessionId })).resolves.toEqual(opened);
  await expect(control.list!(thread)).resolves.toEqual([{
    sessionId: "term", threadKey: "codex:t", cwd: opened.cwd, shell: "sh", status: "running", panelHidden: false, createdAt: 1234,
  }]);
  const list = () => client.read({ tag: "pty.list", selector: {} });
  const { sessionId, lease } = (await list()).items[0];
  return { owner, viewer, client, control, list, first, scope: { sessionId, lease } };
}

it.each([false, true])("credits ordered live PTY output only on its original binding (gateway %s)", async routed => {
  const { owner, control, scope, first } = await terminalFixture(routed);
  const { sessionId } = scope;
  owner.writers[0](sessionId, 2, Buffer.from("abc"));
  owner.writers[0](sessionId, 3, Buffer.from("de"));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(owner.ack.mock.calls).toEqual([
    ["viewer", { sessionId, bytes: 3 }], ["viewer", { sessionId, bytes: 2 }],
  ]);
  const receive = first.server.receive.bind(first.server);
  const held: Buffer[] = [];
  const pause = vi.spyOn(first.server, "receive").mockImplementation(data => { held.push(Buffer.from(data)); });
  owner.writers[0](sessionId, 4, Buffer.from("late"));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(held.length).toBeGreaterThan(0);
  // Retire before the return credit reaches the owner.
  owner.engine.terminalExited("viewer", sessionId, "owner", 0);
  pause.mockRestore();
  for (const data of held) receive(data);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(owner.ack).toHaveBeenCalledTimes(2);
  await control.ack({ sessionId, bytes: 4 });
  expect(owner.ack).toHaveBeenCalledTimes(2);
});

it.each([false, true])("keeps an admitted PTY command when only thread access narrows (gateway %s)", async routed => {
  const { owner, control, scope } = await terminalFixture(routed);
  const store = owner.desktop.store!;
  const write = store.write.bind(store);
  const accepted = vi.spyOn(store, "write").mockImplementationOnce((key, saved) => {
    write(key, saved);
    owner.caps.splice(owner.caps.indexOf("turn_control"), 1);
  });
  await control.rename!({ sessionId: scope.sessionId, name: "retained" });
  expect(accepted.mock.calls[0][1].receipt.state).toBe("accepted");
  expect(owner.pty.rename).toHaveBeenCalledOnce();
});

it("lists live terminal output and Lane 4 geometry", async () => {
  const { owner, client, control, list, scope } = await terminalFixture();
  await control.resize({ sessionId: scope.sessionId, cols: 99, rows: 40 });
  await new Promise<void>(resolve => setImmediate(resolve));
  owner.screen.seq++;
  const { session } = await client.read({ tag: "pty.snapshot", selector: { ...scope, lastOutputSeq: 0n } });
  expect(session).toMatchObject({ columns: 99, rows: 40, outputSeq: 2n });
  expect((await list()).items).toEqual([session]);
});

it("keeps terminal exit replayable after stream teardown", async () => {
  const { owner, client, control, list, scope } = await terminalFixture();
  const changed = vi.fn();
  const failed = vi.fn();
  const sub = client.subscribeTerminal(scope, changed, failed);
  await sub.resume();
  owner.engine.terminalExited("viewer", scope.sessionId, "owner", 7);
  await new Promise<void>(resolve => setImmediate(resolve));
  const exit = { sessionId: scope.sessionId, state: "exit", exitCode: 7 };
  expect(changed).toHaveBeenCalledExactlyOnceWith(exit);
  expect(failed).not.toHaveBeenCalled();
  expect((await list()).items).toEqual([]);
  await expect(client.read({ tag: "pty.state", selector: scope })).resolves.toMatchObject({ typedState: exit });
  await control.list!(thread);
  await control.rename!({ sessionId: scope.sessionId, name: "archived" });
  expect(owner.pty.rename).toHaveBeenCalledOnce();
  sub.suspend();
  owner.permissions.remoteShells = false;
  await expect(client.read({ tag: "pty.state", selector: scope })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("uses the 1.6.x project RPC on a standalone connection", async () => {
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "legacy", sendEnvelope: vi.fn() });
  const response = { action: "listRoots", roots: ["/repo"] };
  const sent = vi.spyOn(rpc, "request").mockResolvedValue(response);
  const backend = new DesktopRemoteBackend(() => undefined, () => [], rpc);
  await expect(backend.remoteProject({ action: "listRoots" })).resolves.toEqual(response);
  expect(sent).toHaveBeenCalledOnce();
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ params: { action: "listRoots" } }));
});

it.each([false, true])("routes desktop project reads without a compatibility RPC (gateway %s)", async routed => {
  const { backend, root, owner, methods, legacy } = await network(routed);
  await expect(backend.remoteProject({ action: "listRoots" })).resolves.toEqual({ action: "listRoots", roots: [root] });
  await expect(backend.remoteProject({ action: "browse", location: { root, segments: [] } })).resolves.toMatchObject({
    action: "browse", folders: ["src", "test"],
  });
  expect(methods.filter(method => method === "domain.read")).toHaveLength(routed ? 4 : 2);
  await expect(backend.remoteProject({ action: "register", location: { root, segments: ["src"] } })).resolves.toEqual({
    action: "register", project: { directoryKey: "persisted", directoryLabel: "src",
      directoryPath: join(root, "src").replaceAll("\\", "/") },
  });
  owner.caps.splice(owner.caps.indexOf("remote_project_management_v1"), 1);
  await expect(backend.remoteProject({ action: "listRoots" })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves typed desktop projections and lease identity (gateway %s)", async routed => {
  const { backend, root, owner, gateway, legacy } = await network(routed);
  owner.caps.push("thread_mcp_connections", "agent_notifications", "operator_requests", "pending_request_control",
    "thread_todos", "thread_research", "factory_federation_v2", "service_forward_v2", "peer_roles_v1");
  owner.permissions.portForwarding = true;
  if (gateway) {
    await expect(backend.readDesktop({ tag: "factory.projects", selector: {} })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    gateway.caps.push("factory_federation_v2", "service_forward_v2");
    gateway.permissions.portForwarding = true;
  }
  const path = join(root, "example.txt");
  writeFileSync(path, bytes);
  await expect(backend.readDesktop({ tag: "files.browse", selector: { thread, path: root } }))
    .resolves.toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ path, length: 4n })]) });
  await expect(backend.readDesktop({ tag: "files.recent", selector: { thread } }))
    .resolves.toMatchObject({ items: [{ path, length: 4n }] });
  await expect(backend.readDesktop({ tag: "mcp.describe", selector: { thread } }))
    .resolves.toEqual({ items: [{ id: "conn", name: "Local" }] });
  await expect(backend.readDesktop({ tag: "agent.memory", selector: thread })).resolves.toMatchObject({ text: "memory" });
  await expect(backend.readDesktop({ tag: "todo.review", selector: target }))
    .resolves.toMatchObject({ items: [{ reviewId: "r", thread }] });
  await expect(backend.readDesktop({ tag: "operator.requests", selector: { thread, filter: "all" } }))
    .resolves.toMatchObject({ items: [{ requestId: "q", text: "Continue?" }] });
  await expect(backend.readDesktop({ tag: "notifications.snapshot", selector: { thread } }))
    .resolves.toMatchObject({ items: [{ requestId: "n", text: "Ready" }] });
  await expect(backend.readDesktop({ tag: "research.listMathosSwarms", selector: {} }))
    .resolves.toEqual({ items: [{ id: "s", name: "alpha" }] });
  await expect(backend.readDesktop({ tag: "factory.projects", selector: {} }))
    .resolves.toEqual({ items: [{ id: "pr", name: "Example" }] });
  await expect(backend.readDesktop({ tag: "checkout.discovery", selector: {} }))
    .resolves.toEqual({ items: [{ id: "viewer0", name: "CPU" }, { id: "viewer1", name: "CPU" }] });
  await expect(backend.readDesktop({ tag: "usage.pricing", selector: thread }))
    .resolves.toEqual({ inputTokens: 10n, outputTokens: 12n, costMicros: 14n });
  await expect(backend.readDesktop({ tag: "messaging.platforms", selector: {} }))
    .resolves.toMatchObject({ items: [{ id: "slack", status: "connected" }] });
  await expect(backend.readDesktop({ tag: "admin.load", selector: {} })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  const { serviceId, port } = await owner.services.advertise(thread, { name: "docs", protocol: "http", port: 8000 });
  await expect(backend.readDesktop({ tag: "tcp.services", selector: {} }))
    .resolves.toEqual({ items: [{ serviceId, name: "docs", port }] });
  const createdAtMs = BigInt(Date.now());
  const lease = await backend.dispatchDesktop({ tag: "tcp.lease", target: { serviceId }, requestId: "lease", createdAtMs,
    typedInput: { port, requestedExpiry: createdAtMs + 10000n } });
  if (lease.tag !== "tcp.lease" || !lease.result) throw new Error("Missing native lease");
  expect(owner.services.ownsLease("viewer", lease.result.lease, serviceId, port)).toBe(true);
  await expect(backend.desktopReceipt({ tag: "tcp.lease", target: { serviceId }, owner: "owner", requestId: "lease" }))
    .resolves.toEqual(lease);
  await expect(backend.dispatchDesktop({ tag: "tcp.release", target: { serviceId }, requestId: "release", createdAtMs,
    typedInput: lease.result })).resolves.toMatchObject({ outcome: "completed" });
  expect(owner.services.ownsLease("viewer", lease.result.lease, serviceId, port)).toBe(false);
  owner.permissions.filePull = false;
  await expect(backend.readDesktop({ tag: "files.recent", selector: { thread } })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(legacy).not.toHaveBeenCalled();
  const { emissions } = snapshotPwf3Telemetry();
  for (const method of ["federation.envelope", "backend.readThread", "blob_chunk"]) expect(emissions[method]).toBeUndefined();
});

it.each([false, true])("replays changes from production atomic owner reads (gateway %s)", async routed => {
  const { owner, gateway, client, legacy } = await network(routed);
  owner.caps.push("agent_notifications", "operator_requests", "pending_request_control", "factory_federation_v2");
  gateway?.caps.push("factory_federation_v2");
  const { publisher } = owner.engine;
  const changes = vi.fn();
  const failed = vi.fn();
  const install = vi.fn();
  const inventory = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({ threads: [] } as never);
  onTestFinished(() => inventory.mockRestore());
  const interests = [{ topic: "operator" }, { topic: "notifications" },
    { topic: "factory", projectKey: "pr" }, { topic: "checkout", resourceId: "viewer0" }] as const;
  const race = vi.spyOn(owner.desktop, "notices");
  const original = owner.desktop.notices;
  race.mockImplementationOnce(async (...args) => {
    publisher.notificationsChanged(undefined, thread);
    return original(...args);
  });
  await expect(client.read({ tag: "notifications.state", selector: { owner: "owner" } }))
    .rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  const subscriptions = interests.map(interest =>
    client.subscribeChanges(interest, install, changes, failed));
  await Promise.all(subscriptions.map(sub => sub.resume()));
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await flush();
  expect(install).toHaveBeenCalledTimes(4);
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ items: [expect.objectContaining({ requestId: "q" })] }));
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ items: [expect.objectContaining({ requestId: "n" })] }));
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ resource: { id: "viewer0", name: "CPU" } }));
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ items: [expect.objectContaining({ step: "review" })] }));
  publisher.operatorChanged(undefined, "seen", thread);
  publisher.notificationsChanged(undefined, thread);
  publisher.factoryChanged(undefined, "other", "policies");
  publisher.factoryChanged(undefined, "pr", "items");
  publisher.checkoutRevision();
  await flush();
  expect(changes.mock.calls.map(([event]) => event.kind).sort()).toEqual(["items", "seen", "status", "updated"]);
  expect(failed).not.toHaveBeenCalled();
  owner.caps.splice(owner.caps.indexOf("agent_notifications"), 1);
  publisher.notificationsChanged(undefined, thread);
  await flush();
  expect(changes).toHaveBeenCalledTimes(4);
  for (const sub of subscriptions) sub.suspend();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps reads, receipts and binary transfers native (gateway %s)", async routed => {
  const { client, backend, root, owner, first, last, methods, received, submitTurn, renameThread, legacy } = await network(routed);
  expect(await backend.resolveActiveTurn(thread)).toEqual({ ...thread, turnId: "active" });
  const lookup = { tag: "thread.rename", target: thread, owner: "owner", requestId: "same" } as const;
  const command = { ...lookup, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), typedInput: { title: "renamed" } };
  const { result, writes } = await measureSqliteWrites(() => client.command(command));
  expect(result.outcome).toBe("completed");
  expect(writes.commits).toBe(3);
  const duplicate = await measureSqliteWrites(async () => {
    expect(await client.command(command)).toEqual(result);
    expect(await client.domain.receipt(lookup, 5000, signal)).toEqual({ ok: true, value: result });
  });
  expect(duplicate.writes.commits).toBe(0);
  expect(renameThread).toHaveBeenCalledOnce();
  expect((await backend.readThread(thread)).replay.messages[0]?.text).toBe("needle");
  expect(await backend.readTurnAssistantReply({ ...thread, turnId: "old", text: "needle" })).toMatchObject({ message: { id: "msg" } });
  const changed = vi.fn();
  const failed = vi.fn();
  const subscription = client.subscribeThread(thread, changed, failed);
  await subscription.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  const update = { turnId: "live", items: [{ itemId: "i", content: "delta", origin: "message", role: "assistant" as const, offset: 0 }] };
  owner.engine.publisher.agent("viewer", { backend: "codex", notification: {
    method: "turn/started", params: { threadId: thread.threadId, turn: { id: "live" } },
  } });
  owner.engine.publisher.agent("viewer", { backend: "codex", notification: {
    method: "item/agentMessage/delta", params: { threadId: thread.threadId, turnId: "live", itemId: "i", delta: "delta" },
  } });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failed).not.toHaveBeenCalled();
  expect(changed).toHaveBeenCalledWith(update);
  expect(methods).toContain("viewer:1");
  subscription.suspend();
  const hits = vi.fn();
  expect(await client.history.callStream({ scope: target, query: "needle", limit: 1 }, 5000, signal, hits))
    .toMatchObject({ ok: true, value: { count: 1 } });
  expect(hits).toHaveBeenCalledWith(expect.objectContaining({ thread, itemId: "msg" }));

  const file = join(root, "file.txt");
  writeFileSync(file, bytes);
  expect(Buffer.from((await client.transfers.download({ purpose: "filePull", target, selector: { path: file } })).bytes)).toEqual(bytes);
  const destination = { platform: "original", channelId: "r", bindingId: "a" };
  await expect(client.sendAttachment(destination, bytes, "application/octet-stream", signal)).rejects.toThrow();
  await expect(client.transfers.upload({ purpose: "filePush", target, name: "x", mediaType: "text/plain" }, bytes)).rejects.toThrow();
  const turn = await backend.startTurn({
    ...thread, queueEntryId: "submit", input: [
      { type: "text", text: "review" },
      { type: "localFile", name: "turn.txt", path: file, mimeType: "text/plain", sizeBytes: bytes.length },
      { type: "localFile", name: "inbox.txt", path: file, mimeType: THREAD_FILE_MIME, sizeBytes: bytes.length },
    ],
  });
  expect(owner.turnViewers.viewers({ ...thread, turnId: "next" })).toEqual(["viewer"]);
  expect(turn).toMatchObject({ queueStatus: "started", turnId: "next" });
  const progress = vi.fn();
  const commandFeed = client.subscribeCommand({ ...lookup, tag: "turn.start", requestId: "submit" }, progress, failed);
  await commandFeed.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(commandFeed.current?.state).toMatchObject({ state: "dispatched" });
  for (const listener of owner.listeners) {
    await listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
      threadId: thread.threadId, origin: "manual", queueEntryId: turn.queueEntryId!, status: "terminal",
      turnId: "next", terminalStatus: "turn/completed",
    } } });
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failed).not.toHaveBeenCalled();
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
  commandFeed.suspend();
  expect(submitTurn).toHaveBeenCalledOnce();
  const [prompt, attachment] = submitTurn.mock.calls[0]![0].input;
  expect(readFileSync(JSON.parse(prompt!.text.split("\n").at(-1)!).path)).toEqual(bytes);
  expect(Buffer.from(attachment!.data, "base64")).toEqual(bytes);
  owner.permissions.filePush = true;
  await client.sendAttachment(destination, bytes, "application/octet-stream", signal);
  expect(received).toHaveBeenCalledWith("viewer", destination, bytes);
  expect(first.send).toHaveBeenCalled();
  expect(last.send).toHaveBeenCalled();
  expect(methods).toEqual(expect.arrayContaining(["domain.read", "command.dispatch", "command.receipt",
    "thread.history", "search.content", "resource.prepare", "resource.open", "resource.commit"]));
  expect(legacy).not.toHaveBeenCalled();
  const telemetry = snapshotPwf3Telemetry();
  expect(telemetry.sentBytes.lane5).toBeGreaterThan(bytes.length);
  expect(telemetry.receivedBytes.lane5).toBeGreaterThan(bytes.length);
  expect(telemetry.emissions["federation.envelope"]).toBeUndefined();
  expect(telemetry.emissions["backend.readThread"]).toBeUndefined();
  expect(telemetry.emissions.blob_chunk).toBeUndefined();

  const narrow = last.server.receiveScopes & ~(Pwf3GrantScope.SCOPE_BLOB_READ | Pwf3GrantScope.SCOPE_BLOB_WRITE
    | Pwf3GrantScope.SCOPE_THREAD_MANAGE | Pwf3GrantScope.SCOPE_THREAD_OPERATE);
  last.pin.scopes = narrow;
  last.server.refresh();
  await expect(backend.renameThread({ ...thread, name: "denied" })).rejects.toThrow();
  expect(renameThread).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
  await expect(client.transfers.threadFile(thread, "lost", bytes)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(client.transfers.download({ purpose: "filePull", target, selector: { path: file } })).rejects.toThrow();
});

// Each window can ask the runtime for a new backend. Count physical requests
// at every hop, including the return to idle between bursts.
it.each([false, true])("shares concurrent hydration only within a route and window (gateway %s)", async routed => {
  const { openBackend, methods, legacy } = await network(routed);
  const count = () => methods.filter(method => method === "thread.history").length;
  const hops = routed ? 2 : 1;
  const costs: number[] = [];
  for (const size of [2, 4, 8]) {
    const start = count();
    const responses = await Promise.all(Array.from({ length: size }, () => openBackend().readThread(thread)));
    expect(responses.map(r => r.replay.lastAssistantMessage)).toEqual(Array(size).fill("needle"));
    costs.push(count() - start);
  }
  const start = count();
  await Promise.all([1, 2, 1].map(limit => openBackend().readThread({ ...thread, limit })));
  expect(legacy).not.toHaveBeenCalled();
  expect({ costs, mixed: count() - start }).toEqual({ costs: [hops, hops, hops], mixed: 2 * hops });
});

// Exercise both delivery schedules with the same SQLite transitions. The
// observer must see each committed state once, in order, even if the owner
// finishes before the transport gets another turn of the event loop.
it.each([false, true])("publishes each queued receipt transition once (yield between events %s)", async drain => {
  const { backend, client, owner, submitTurn } = await network(true, true);
  const admission = await backend.startTurn({ ...thread, queueEntryId: "queued", input: [{ type: "text", text: "hold" }] });
  expect(admission.queueStatus).toBe("queued");
  const observed: string[] = [];
  const failed = vi.fn();
  const subscription = client.subscribeCommand({ tag: "turn.start", owner: "owner", target: thread, requestId: "queued" },
    receipt => observed.push(receipt.state), failed);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await subscription.resume();
  await flush();
  expect(subscription.current?.state.state).toBe("accepted");
  const expected: string[] = [];
  const pending = [];
  for (const status of ["started", "started", "terminal", "terminal"] as const) {
    const state = status === "started" ? "dispatched" : "completed";
    if (!expected.includes(state)) expected.push(state);
    for (const listener of owner.listeners) {
      pending.push(listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
        threadId: thread.threadId, origin: "manual", queueEntryId: admission.queueEntryId!, status, turnId: "queued-turn",
        ...(status === "terminal" && { terminalStatus: "turn/completed" }),
      } } }));
    }
    if (drain) {
      await flush();
      expect(observed).toEqual(expected);
    }
  }
  await Promise.all(pending);
  expect(owner.turnViewers.viewers({ ...thread, turnId: "queued-turn" })).toEqual(["viewer"]);
  await flush();
  subscription.suspend();
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(observed).toEqual(expected);
  expect(failed).not.toHaveBeenCalled();
});

it.each([false, true])("keeps a queued receipt live only while its own grants hold (gateway %s)", async routed => {
  const { owner, client, backend } = await network(routed, true);
  const admission = await backend.startTurn({ ...thread, queueEntryId: "watch", input: [{ type: "text", text: "hold" }] });
  const observed: string[] = [];
  const failed = vi.fn();
  const sub = client.subscribeCommand({ owner: "owner", tag: "turn.start", target: thread, requestId: "watch" },
    receipt => observed.push(receipt.state), failed);
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const advance = async (status: "started" | "terminal") => {
    for (const listener of owner.listeners) {
      await listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
        threadId: "t", origin: "manual", queueEntryId: admission.queueEntryId!, status, turnId: "watch-turn",
        ...(status === "terminal" && { terminalStatus: "turn/completed" }),
      } } });
    }
    await flush();
  };
  await sub.resume();
  await flush();
  expect(sub.current?.state.state).toBe("accepted");
  owner.permissions.filePull = false;
  await advance("started");
  expect(observed).toEqual(["dispatched"]);
  expect(failed).not.toHaveBeenCalled();
  owner.caps.splice(owner.caps.indexOf("turn_control"), 1);
  await advance("terminal");
  expect(observed).toEqual(["dispatched"]);
  sub.suspend();
});

it("starts a fresh feed after visibility loss detached its producer on the same session", async () => {
  const { owner, client } = await network(true);
  const snapshot = async () => {
    const result = await client.history.read({ thread, limit: 1 }, 5000, signal);
    if (!result.ok) throw new Error("history failed " + result.error.code);
    return result.value.snapshot;
  };
  const initial = await snapshot();
  expect(await snapshot()).toEqual(initial);
  const event = (id: string) => owner.engine.publisher.agent("viewer", { backend: "codex", notification: {
    method: "turn/started", params: { threadId: thread.threadId, turn: { id } },
  } });
  owner.caps.splice(owner.caps.indexOf("thread_detail"), 1);
  event("hidden");
  owner.caps.push("thread_detail");
  const restored = await snapshot();
  expect(restored.epoch).not.toBe(initial.epoch);
  const changed = vi.fn();
  const failed = vi.fn();
  const subscription = client.subscribeThread(thread, changed, failed);
  await subscription.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  event("visible");
  await new Promise<void>(resolve => setImmediate(resolve));
  subscription.suspend();
  expect(failed).not.toHaveBeenCalled();
  expect(changed.mock.calls.map(([turn]) => turn.turnId)).toEqual(["visible"]);
});

it("does not join a retiring read after the same gateway route is restored", async () => {
  const { backend, viewer, legacy } = await network(true);
  // The in-memory carrier delivers on the next microtask. Withdraw and
  // restore the route while the first call is still waiting for that turn.
  const old = backend.readThread(thread);
  viewer.routes.delete("owner");
  viewer.engine.refreshNative();
  viewer.routes.set("owner", "gateway");
  viewer.engine.refreshNative();
  const [retired, fresh] = await Promise.allSettled([old, backend.readThread(thread)]);
  expect(retired.status).toBe("rejected");
  expect(fresh).toMatchObject({ status: "fulfilled", value: { replay: { lastAssistantMessage: "needle" } } });
  expect(legacy).not.toHaveBeenCalled();
});

// Pricing and accounting reads execute natively over PWF3 without legacy fallback.
it.each([
  ["readThread", { ...thread, display: { resource: "pricing" } }],
  ["readThread", { ...thread, includeEvaluation: true, includeAccounting: true }],
] as const)("serves rich %s %j natively over PWF3 without legacy fallback", async (method, request) => {
  const { backend, methods, owner } = await network(true);
  const operation = vi.spyOn(FederationRemoteBackendClient.prototype, method);
  onTestFinished(() => operation.mockRestore());
  const result = await backend[method](request as never);
  expect(result).toMatchObject({
    ...thread,
    pricing: await owner.desktop.overlay.readThreadPricing(thread),
    ...("includeAccounting" in request && { toolAccounting: await owner.desktop.overlay.readThreadToolAccounting(thread) }),
  });
  expect(operation).not.toHaveBeenCalled();
  expect(methods).not.toContain("command.dispatch");
});

it.each([false, true])("preserves composer settings, attribution and mount opt-out (gateway %s)", async routed => {
  const { backend, owner, submitTurn, legacy } = await network(routed);
  const settings = { fastMode: false, executionMode: "auto", model: "x", reasoningEffort: "high",
    delivery: "new_turn", acpRuntime: { configValues: { project: "x" }, currentModeId: "mode", updatedAt: 10 } } as const;
  await backend.startTurn({ ...thread, input: [{ type: "text", text: "review" }], ...settings,
    messageOrigin: { kind: "agent", sourceThread: { ...thread, instanceId: "spoof" } }, mountCreatedThreads: false });
  expect(submitTurn.mock.calls[0][0]).toMatchObject({ ...settings, messageOrigin: {
    kind: "agent", sourceThread: { ...thread, instanceId: "viewer" },
  } });
  expect(owner.turnViewers.viewers({ ...thread, turnId: "next" })).toEqual([]);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("returns owner placement and checkout results without a second read (gateway %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  await expect(backend.setThreadPin({ ...thread, pinned: true })).resolves.toEqual({ ...thread, pinnedRank: "rank" });
  await expect(backend.setThreadReaction({ ...thread, emoji: "👍", present: true }))
    .resolves.toEqual({ ...thread, reactions: ["👍"] });
  await expect(backend.setThreadCheckoutHibernation({ ...thread, keepAwake: true, restore: true }))
    .resolves.toEqual({ ...thread, keepAwake: true, hibernated: false });
  expect(owner.desktop.registry.setThreadCheckoutHibernation).toHaveBeenCalledWith({ ...thread, keepAwake: true, restore: true });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps full-peer create and fork unfenced across reload (gateway %s)", async routed => {
  const { owner, backend, legacy, root } = await network(routed);
  const reads = vi.spyOn(owner.engine.origins, "get");
  const createdAtMs = BigInt(Date.now());
  await expect(backend.dispatchDesktop({ tag: "thread.create", target: { owner: "owner" },
    requestId: "create", createdAtMs, typedInput: { backend: "codex" } })).resolves.toMatchObject({ outcome: "completed" });
  await expect(backend.dispatchDesktop({ tag: "thread.fork", target: thread,
    requestId: "fork", createdAtMs, typedInput: { turnId: "old" } })).resolves.toMatchObject({ outcome: "completed" });
  expect(reads).not.toHaveBeenCalled();
  const recovered = new ThreadOrigins(join(root, "owner"));
  // Full desktop creation must leave no fencing record. Existing origins survive.
  for (const origins of [owner.engine.origins, recovered]) {
    expect(["created", "fork", "t"].map(id => origins.get("codex", id))).toEqual([undefined, undefined, "viewer"]);
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("fences full-peer creations after the originating grant narrows (gateway %s)", async routed => {
  const { owner, backend, first, last, renameThread, submitTurn, legacy } = await network(routed);
  const created = { ...thread, threadId: "created" };
  await backend.startThread({ backend: "codex" });
  await backend.renameThread({ ...created, name: "before" });
  const turn = { ...created, input: [{ type: "text" as const, text: "go" }] };
  await backend.startTurn(turn);
  // Narrow only the viewer-to-owner direction, on the first hop. A gateway
  // still has its own operate grant and cannot lend that grant to the viewer.
  first.pin.scopes = first.server.receiveScopes & ~Pwf3GrantScope.SCOPE_THREAD_OPERATE;
  first.server.refresh();
  expect(first.server.peerReceiveScopes & Pwf3GrantScope.SCOPE_THREAD_OPERATE).not.toBe(0n);
  if (routed) expect(last.server.receiveScopes & Pwf3GrantScope.SCOPE_THREAD_OPERATE).not.toBe(0n);
  const fenced = { code: E.ERR_LINK_ORIGIN_FENCED };
  await expect(backend.renameThread({ ...created, name: "after" })).rejects.toMatchObject(fenced);
  await expect(backend.startTurn(turn)).rejects.toThrow();
  expect(renameThread).toHaveBeenCalledOnce();
  expect(submitTurn).toHaveBeenCalledOnce();
  const base = { createdAtMs: BigInt(Date.now()), tag: "thread.fork" as const };
  await expect(backend.dispatchDesktop({ ...base, tag: "thread.create", target: { owner: "owner" }, requestId: "child",
    typedInput: { backend: "codex", parentThreadId: "created" } })).rejects.toMatchObject(fenced);
  expect(owner.desktop.registry.startThread).toHaveBeenCalledOnce();
  await expect(backend.dispatchDesktop({ ...base, target: created, requestId: "source", typedInput: {} }))
    .rejects.toMatchObject(fenced);
  await expect(backend.dispatchDesktop({ ...base, target: thread, requestId: "parent",
    typedInput: { parentThreadId: "created" } })).rejects.toMatchObject(fenced);
  expect(owner.desktop.registry.forkThread).not.toHaveBeenCalled();
  const fork = { ...base, target: thread, requestId: "own", typedInput: { parentThreadId: "t" } };
  for (let i = 0; i < 2; i++) await expect(backend.dispatchDesktop(fork)).resolves.toMatchObject({ outcome: "completed" });
  expect(owner.desktop.registry.forkThread).toHaveBeenCalledOnce();
  expect(owner.engine.origins.get("codex", "fork")).toBe("viewer");
  await backend.renameThread({ ...thread, threadId: "fork", name: "own" });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("persists native creation with verified inheritance %s", async inherited => {
  const { owner, backend, legacy, root } = await network(true);
  if (inherited) owner.inheritedOrigin.mockImplementation((actor, via) => via === "gateway" ? actor : undefined);
  await backend.startThread({ backend: "codex" });
  const recovered = new ThreadOrigins(join(root, "owner"));
  expect(recovered.get("codex", "created")).toBe(inherited ? "viewer" : undefined);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps conditional rename and inherited Token Miser native (gateway %s)", async routed => {
  const { backend, owner, renameThread, legacy } = await network(routed);
  const rename = { ...thread, name: "previous", expectedName: "current" };
  await backend.renameThread(rename);
  expect(renameThread).toHaveBeenCalledWith(rename);
  await expect(backend.setThreadTokenMiser({ ...thread, enabled: null })).resolves.toEqual(thread);
  expect(owner.desktop.registry.setThreadTokenMiser).toHaveBeenCalledWith({ ...thread, enabled: null });
  expect(legacy).not.toHaveBeenCalled();
});

it("never projects reasoning as an assistant reply", async () => {
  const { owner, backend } = await network(false);
  owner.entries.push({ id: "r", type: "reasoning", summary: ["private"], content: [], turn: { id: "old" } });
  const replay = (await backend.readThread(thread)).replay;
  expect(replay.lastAssistantMessage).toBe("needle");
  expect(replay.entries?.at(-1)?.type).toBe("reasoning");
});

it("keeps pending captures and a followed thread across idle producer eviction", async () => {
  const { owner, client, backend } = await network(true);
  const changed = vi.fn();
  const failed = vi.fn();
  const subscription = client.subscribeThread(thread, changed, failed);
  await subscription.resume();
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  await flush();
  const held = Promise.withResolvers<void>();
  owner.reads.set("slow", held.promise);
  const pending = backend.readThread({ ...thread, threadId: "slow" });
  await flush();
  try {
    for (let i = 0; i < 5; i++) await backend.readThread({ ...thread, threadId: String(i) });
  } finally {
    held.resolve();
  }
  await expect(pending).resolves.toMatchObject({ threadId: "slow" });
  owner.engine.publisher.agent("viewer", { backend: "codex", notification: {
    method: "turn/started", params: { threadId: thread.threadId, turn: { id: "after" } },
  } });
  await flush();
  subscription.suspend();
  expect(failed).not.toHaveBeenCalled();
  expect(changed.mock.calls.map(([turn]) => turn.turnId)).toEqual(["after"]);
});

it("validates all turn files before reserving owner resources", async () => {
  const { root, backend, methods } = await network(false);
  const path = join(root, "file.txt");
  writeFileSync(path, bytes);
  const file = { type: "localFile" as const, path, name: "a.txt", sizeBytes: bytes.length };
  for (const files of [Array(9).fill(file), [file, { ...file, path: join(root, "missing") }]]) {
    await expect(backend.startTurn({ ...thread, input: files })).rejects.toThrow();
    expect(methods).not.toContain("resource.prepare");
  }
});

it("retries by attachment content across windows and rejects changed bytes", async () => {
  const { root, openBackend, methods, submitTurn } = await network(true);
  const path = join(root, "file.txt");
  writeFileSync(path, bytes);
  const request = { ...thread, queueEntryId: "stable", input: [
    { type: "localFile" as const, path, name: "a.txt", sizeBytes: bytes.length },
  ] };
  const [first, concurrent] = await Promise.all([openBackend().startTurn(request), openBackend().startTurn(request)]);
  expect(concurrent).toEqual(first);
  expect(methods.filter(m => m === "resource.prepare")).toHaveLength(2); // one per hop
  methods.length = 0;
  await expect(openBackend().startTurn(request)).resolves.toEqual(first);
  writeFileSync(path, Buffer.alloc(bytes.length));
  await expect(openBackend().startTurn(request)).rejects.toThrow();
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(methods).not.toContain("resource.prepare");
});

it.each([false, true])("retains only the assistant's saved HTML over native preview (gateway %s)", async (routed) => {
  const { root, client } = await network(routed);
  vi.stubEnv("PWRAGENT_HOME", join(root, "profile"));
  try {
    const path = join(root, "chart.html");
    writeFileSync(path, "saved");
    const request = { path, thread, inlineVisualization: true, visualizationMessageId: "message", visualizationTurnId: "turn" };
    const { writes } = await measureSqliteWrites(() => captureVisualizations({
      owner: thread, messageId: "message", turnId: "turn", text: "::visualize" + JSON.stringify({ path }),
    }, async () => ({ source: thread.backend, id: thread.threadId, projectKey: root, linkedDirectories: [] } as never), {}));
    expect(writes.commits).toBe(0);
    writeFileSync(path, "live");
    await expect(pullDesktopMarkdown(client.transfers, request)).resolves.toMatchObject({
      content: "saved", visualizationSource: "saved",
    });
    await expect(pullDesktopMarkdown(client.transfers, { ...request, visualizationMessageId: "other" }))
      .resolves.toMatchObject({ content: "live", visualizationSource: "current" });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("uses the owner's project-only preview resolver and enforces 2 MiB before streaming", async () => {
  const { root, client, methods } = await network(false);
  const path = join(root, "file.md");
  writeFileSync(path, "project only");
  const request = { path, thread: { ...thread, threadId: "archived" } };
  await expect(pullDesktopMarkdown(client.transfers, request)).resolves.toMatchObject({ content: "project only" });
  methods.length = 0;
  const chart = { ...request, path: join(root, "chart.html"), inlineVisualization: true };
  writeFileSync(chart.path, "<p>chart</p>");
  await expect(pullDesktopMarkdown(client.transfers, chart)).resolves.toMatchObject({ content: "<p>chart</p>" });
  methods.length = 0;
  writeFileSync(chart.path, Buffer.alloc(1048577));
  await expect(pullDesktopMarkdown(client.transfers, chart).then((result) => result.content?.length)).rejects.toThrow();
  expect(methods).not.toContain("resource.open");
  writeFileSync(path, Buffer.alloc(2097153));
  await expect(pullDesktopMarkdown(client.transfers, { ...request, thread })).rejects.toThrow();
  expect(methods).not.toContain("resource.open");
});

it("aborts the whole batch when the second Lane 5 upload fails", async () => {
  const { root, backend, client, methods } = await network(false);
  const path = join(root, "file.txt");
  writeFileSync(path, bytes);
  const file = { type: "localFile" as const, path, name: "a.txt", sizeBytes: bytes.length };
  const upload = client.resources.upload.bind(client.resources);
  const fault = vi.spyOn(client.resources, "upload").mockImplementationOnce(upload).mockRejectedValueOnce(new Error("disconnect"));
  await expect(backend.startTurn({ ...thread, input: [file, file] })).rejects.toThrow("disconnect");
  fault.mockRestore();
  expect(methods.filter(m => m === "resource.abort")).toHaveLength(2);
  expect(methods).not.toContain("resource.commit");
  await expect(backend.startTurn({ ...thread, input: Array(8).fill(file) })).resolves.toMatchObject({ turnId: "next" });
});

it.each([false, true])("releases a partially committed batch and recovers a lost commit reply (gateway %s)", async routed => {
  const { root, backend, client, submitTurn } = await network(routed);
  const path = join(root, "file.txt");
  writeFileSync(path, bytes);
  const file = { type: "localFile" as const, path, name: "a.txt", sizeBytes: bytes.length };
  const commit = client.resources.commit.bind(client.resources);
  const fault = vi.spyOn(client.resources, "commit").mockImplementationOnce(commit)
    .mockRejectedValueOnce(new Error("commit failed"));
  await expect(backend.startTurn({ ...thread, input: [file, file] })).rejects.toThrow("commit failed");
  expect(submitTurn).not.toHaveBeenCalled();
  fault.mockImplementationOnce(async (...args) => {
    await commit(...args);
    throw new Error("reply lost");
  });
  // All eight per-caller reservations must be available immediately.
  await expect(backend.startTurn({ ...thread, input: Array(8).fill(file) })).resolves.toMatchObject({ turnId: "next" });
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(fault).toHaveBeenCalledTimes(10);
});

it.each([false, true])("filters project candidates before counting distinct threads (gateway %s)", async routed => {
  // Owners keep serving search.content for 1.6.x viewers that walk it.
  const { client, owner, legacy } = await network(routed);
  const inventory = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({
    threads: [{ source: "claude", id: "other", projectKey: "p" },
      ...["first", "second"].map(id => ({ source: "codex", id, projectKey: "p" }))],
  } as never);
  onTestFinished(() => inventory.mockRestore());
  owner.entries.push({ id: "again", type: "message", role: "user", text: "needle", turn: { id: "old" } });
  const threads: string[] = [];
  const result = await client.history.callStream({
    scope: { kind: "project", projectKey: "p", backend: "codex" }, query: "needle", limit: 2,
  }, 30_000, new AbortController().signal, hit => { threads.push(hit.thread.threadId); });
  expect(result).toEqual({ ok: true, value: { count: 2 } });
  expect(threads).toEqual(["first", "second"]);
  expect(legacy).not.toHaveBeenCalled();
});

it("recovers both steer digests and mounts children on the authenticated sender", async () => {
  const { backend, owner, openBackend } = await network(true);
  const clientRequest = { id: "61d449db-b067-4e51-a408-a5a9763767db", createdAt: Date.now(), version: 1 as const, payloadHash: "" };
  const request = { ...thread, expectedTurnId: "active", input: [{ type: "text" as const, text: "hello" }] };
  const submission = { clientRequest, request };
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableSteerRequest("owner", submission)).digest("hex");
  const initial = await backend.submitSteerRequest(submission);
  expect(initial.payloadHash).toBe(clientRequest.payloadHash);
  expect(initial.nativePayloadHash).toMatch(/^[0-9a-f]{64}$/);
  await expect(openBackend().getSteerRequest({ ...thread, id: clientRequest.id })).resolves.toMatchObject({
    payloadHash: clientRequest.payloadHash, nativePayloadHash: initial.nativePayloadHash,
  });
  expect(owner.turnViewers.viewers({ ...thread, turnId: "active" })).toEqual(["viewer"]);
});

it.each([false, true])("admits isolated Factory work once at the owner and recovers its receipt (gateway %s)", async routed => {
  const environment = await network(routed, false, true);
  const { backend, submitTurn, legacy, openBackend } = environment;
  const clientRequest = { id: "61d449db-b067-4e51-a408-a5a9763767db", createdAt: Date.now(), version: 1 as const, payloadHash: "" };
  const request = {
    ...thread, input: [{ type: "text" as const, text: "build" }], delivery: "new_turn" as const,
    boundedStart: { before: clientRequest.createdAt + 60000, worktreePath: "/project", repository: "org/repo" },
    factoryBuilderIsolation: "local-only-v1" as const, executionMode: "auto" as const,
    approvalPolicy: "never" as const, sandbox: "workspace-write",
  };
  const submission = { request, clientRequest, callerScope: "factory-admission-v1" };
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", submission)).digest("hex");
  const initial = await backend.submitTurnRequest(submission);
  expect(initial.result?.turnId).toBe("next");
  await openBackend().submitTurnRequest(submission);
  expect(submitTurn).toHaveBeenCalledTimes(1);
  expect(submitTurn.mock.calls[0][0]).toMatchObject({ ...request, origin: "manual" });
  await expect(openBackend().getTurnRequest({ ...thread, id: clientRequest.id, callerScope: "factory-admission-v1" }))
    .resolves.toMatchObject({ payloadHash: clientRequest.payloadHash, nativePayloadHash: initial.nativePayloadHash });
  const key = { ...thread, id: clientRequest.id, callerScope: "factory-admission-v1" };
  const { owner } = environment;
  const index = owner.caps.indexOf("factory_federation_v2");
  owner.caps.splice(index, 1);
  await expect(openBackend().getTurnRequest(key)).rejects.toThrow();
  owner.caps.push("factory_federation_v2");
  request.sandbox = "danger-full-access";
  clientRequest.id = "61d449db-b067-4e51-a408-a5a9763767dc";
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", submission)).digest("hex");
  await expect(backend.submitTurnRequest(submission)).rejects.toThrow();
  expect(submitTurn).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("routes desktop create and fork through native receipts (gateway %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const acpRuntime = { currentModelId: "model", configValues: { mode: "custom" } };
  await expect(backend.startThread({ backend: "codex", executionMode: "auto", acpRuntime }))
    .resolves.toEqual({ backend: "codex", threadId: "created", executionMode: "default" });
  expect(owner.desktop.registry.startThread).toHaveBeenCalledWith(expect.objectContaining({ acpRuntime, executionMode: "auto" }));
  await expect(backend.forkThread({ backend: "codex", sourceThreadId: "created", lastTurnId: "old" }))
    .resolves.toEqual({ backend: "codex", sourceThreadId: "created", threadId: "fork", executionMode: "default", workMode: "local" });
  expect(owner.desktop.registry.forkThread).toHaveBeenCalledWith(expect.objectContaining({ sourceThreadId: "created", lastTurnId: "old" }));
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("binds native handoff import to the verified sender without fencing a full peer (gateway %s)", async routed => {
  const { owner, gateway, client, legacy } = await network(routed);
  for (const node of [owner, gateway]) node?.caps.push("thread_handoff", "environment_actions");
  const handoffId = "61d449db-b067-4e51-a408-a5a9763767db";
  const imported = {
    handoffId, sourceThreadId: "t", instanceId: "owner", backend: "codex", threadId: "copy",
    directoryPath: "/new", sourceArchived: false, warnings: [],
  };
  const receive = vi.fn(async () => imported);
  const prepare = vi.fn(async () => ({ version: 2, platform: "linux" }));
  Object.assign(owner.desktop, { handoff: () => ({ receive, prepare }) });
  const target = { owner: client.peer };
  const base = { ...target, target, requestId: handoffId, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
  const preflight = { ...base, tag: "handoff.prepare", typedInput: {} } as const;
  await expect(client.command(preflight)).rejects.toThrow();
  expect(prepare).not.toHaveBeenCalled();
  owner.permissions.filePush = true;
  await expect(client.command(preflight)).resolves.toMatchObject({ result: { version: 2, platform: "linux" } });
  const file = await pushFederationFile(client, bytes, "test.pwragent-handoff");
  const command = { ...base, requestId: "import", tag: "handoff.import", typedInput: { handoffId, file } } as const;
  await expect(client.command(command)).resolves.toMatchObject({ result: imported });
  await expect(client.command(command)).resolves.toMatchObject({ result: imported });
  expect(receive).toHaveBeenCalledExactlyOnceWith("viewer", { handoffId, file });
  expect(owner.engine.origins.get("codex", "copy")).toBeUndefined();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("recovers one owner-held follow-up for a stale steer (gateway %s)", async routed => {
  const { backend, owner, gateway, legacy, openBackend } = await network(routed);
  const fallback = { displayText: "retry", turn: { input: [{ type: "text" as const, text: "next" }], model: "m" } };
  const request = { ...thread, expectedTurnId: "stale", requestId: "fallback", fallback, input: [{ type: "text" as const, text: "now" }] };
  const action = {
    ...thread, ...fallback, id: "held", status: "held", manualReleaseRequired: true, kind: "turn", origin: "desktop",
    createdAt: 20, updatedAt: 20, scheduledFor: 20,
  };
  const steer = vi.fn(async () => ({ ...thread, turnId: "stale", disposition: "held", scheduledAction: action, holdReason: "stale" }));
  Object.assign(owner.desktop.backend, { steerTurn: steer });
  await expect(backend.steerTurn(request)).rejects.toThrow();
  expect(steer).not.toHaveBeenCalled();
  for (const node of [owner, gateway]) node?.caps.push("scheduled_actions");
  for (const viewer of [backend, openBackend()]) {
    await expect(viewer.steerTurn(request)).resolves.toMatchObject({ disposition: "held", holdReason: "stale", scheduledAction: action });
  }
  expect(steer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fallback, expectedTurnId: "stale" }), "federation");
  expect(owner.turnViewers.viewers({ ...thread, turnId: "stale" })).toEqual([]);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("replaces the sender's queued input with a verified file (gateway %s)", async routed => {
  const { owner, backend, legacy, root } = await network(routed);
  const file = join(root, "replacement.txt");
  writeFileSync(file, "replacement body");
  const response = { ...thread, queueStatus: "queued", queueEntryId: "new", turnId: "new", position: 3 };
  const replace = vi.fn(async (_input: { input: { text: string }[] }) => response);
  Object.assign(owner.desktop.backend, { replaceQueuedMessage: replace });
  await expect(backend.replaceQueuedMessage({
    ...thread, queueEntryId: "old", messageOrigin: { kind: "agent", sourceThread: { ...thread, instanceId: "spoof" } },
    input: [{ type: "text", text: "change" }, { type: "localFile", path: file, mimeType: THREAD_FILE_MIME, name: "replacement.txt" }],
  })).resolves.toEqual(response);
  expect(replace.mock.calls[0][0]).toMatchObject({ queueEntryId: "old", messageOrigin: {
    kind: "agent", sourceThread: { ...thread, instanceId: "viewer" },
  } });
  const received = JSON.parse(replace.mock.calls[0][0].input[0].text.split("\n").at(-1)!);
  expect(readFileSync(received.path, "utf8")).toBe("replacement body");
  expect(legacy).not.toHaveBeenCalled();
});

it("requires turn control for hibernation and fences other origins after full access is revoked", async () => {
  const { backend, owner, last } = await network(false);
  const toggle = () => backend.setThreadCheckoutHibernation({ ...thread, keepAwake: true });
  owner.caps.splice(owner.caps.indexOf("turn_control"), 1);
  await expect(toggle()).rejects.toThrow();
  expect(owner.desktop.registry.setThreadCheckoutHibernation).not.toHaveBeenCalled();
  owner.caps.push("turn_control");
  const local = { ...thread, threadId: "local", keepAwake: true };
  await expect(backend.setThreadCheckoutHibernation(local)).resolves.toMatchObject(local);
  last.pin.scopes = last.server.receiveScopes & ~(Pwf3GrantScope.SCOPE_THREAD_OPERATE | Pwf3GrantScope.SCOPE_PEER_ADMIN);
  last.server.refresh();
  owner.engine.origins.created(decideThreadAuthority({
    actor: "another-viewer", directAdmin: false, fullThreadAccess: false, canOperate: true,
  }), thread.backend, "foreign");
  for (const threadId of ["local", "foreign"]) {
    await expect(backend.setThreadCheckoutHibernation({ ...local, threadId })).rejects.toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
  }
  expect(owner.desktop.registry.setThreadCheckoutHibernation).toHaveBeenCalledOnce();
  await expect(toggle()).resolves.toMatchObject(thread);
});

it("refreshes an outstanding change subscription through a replacement route", async () => {
  const { first, reconnect, owner, client } = await network(false);
  owner.caps.push("agent_notifications");
  const installed = vi.fn();
  const sub = client.subscribeChanges({ topic: "notifications" }, installed, vi.fn(), vi.fn());
  first.client.close();
  first.server.close();
  await reconnect();
  await sub.resume();
  expect(installed).toHaveBeenCalledOnce();
  sub.suspend();
});

it("lists terminals without acquiring their output or serializing scrollback", async () => {
  const { owner, control, list } = await terminalFixture();
  vi.mocked(owner.pty.snapshot).mockClear();
  await control.list!(thread);
  await list();
  expect(owner.pty.snapshot).not.toHaveBeenCalled();
});

it("keeps large terminal snapshots usable and bounded", async () => {
  const { owner, client, scope } = await terminalFixture();
  owner.screen.data = "\x1b[32m" + "界".repeat(50000) + "tail";
  const snapshot = await client.read({ tag: "pty.snapshot", selector: { ...scope, lastOutputSeq: 0n } });
  expect(snapshot.truncated).toBe(true);
  expect(snapshot.screen.length).toBeLessThanOrEqual(131072);
  expect(Buffer.from(snapshot.screen).toString()).toMatch(/tail$/);
});

it("uses the long dispatch budget for checkout restoration", async () => {
  const { client } = await network(false);
  const dispatch = vi.spyOn(client.domain, "dispatch");
  await client.dispatch({ tag: "thread.hibernate", target: thread, typedInput: { restore: true },
    requestId: "restore", createdAtMs: BigInt(Date.now()) }, AbortSignal.timeout(600000));
  expect(dispatch.mock.calls[0][1]).toBe(600000);
});

it("gives a turn start the owner's full launch budget", async () => {
  const { client } = await network(false);
  const dispatch = vi.spyOn(client.domain, "dispatch");
  await client.dispatch({ tag: "turn.start", target: thread, typedInput: { input: "Go", queuePolicy: "queue" },
    requestId: "launch", createdAtMs: BigInt(Date.now()) }).catch(() => undefined);
  expect(dispatch.mock.calls[0][1]).toBe(START_TURN_TIMEOUT_MS);
});

it("allows corrections after refused preparation and replays a receipt after a caller rename", async () => {
  const { owner, backend } = await network(false);
  owner.caps.push("launchpad_metadata");
  const create = vi.fn(async () => ({ ...thread, threadId: "new", executionMode: "default", workMode: "local" }));
  Object.assign(owner.desktop.backend, { materializeDirectoryLaunchpad: create });
  const request = { directoryKey: "dir", operationId: "create-instance-thread:retry" };
  const onDispatch = vi.fn();
  const submit = (text: string, title: string, beforeDispatch?: () => Promise<void>) =>
    backend.materializeDirectoryLaunchpad({ ...request, input: [{ type: "text", text }] }, {
      messageOrigin: { kind: "agent", sourceThread: { ...thread, title } }, beforeDispatch, onDispatch,
    });
  await expect(submit("original", "Source", async () => { throw new Error("Revoked"); })).rejects.toThrow("Revoked");
  expect(onDispatch).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  const result = await submit("corrected", "Source");
  expect(result.threadId).toBe("new");
  await expect(submit("corrected", "Renamed", async () => { throw new Error("Revoked"); })).rejects.toThrow("Revoked");
  expect(await submit("corrected", "Renamed")).toEqual(result);
  await expect(submit("changed", "Renamed")).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(onDispatch).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledOnce();
});

it("returns only schedule metadata for a deferred launchpad", async () => {
  const { owner, backend, last } = await network(false);
  owner.caps.push("launchpad_metadata", "scheduled_actions");
  const scheduledFor = Date.now() + 60000;
  const scheduledAction = { ...thread, id: "deferred", kind: "turn", status: "scheduled", origin: "desktop",
    scheduledFor, createdAt: 1, updatedAt: 1, displayText: "private prompt", turn: { input: [] } };
  Object.assign(owner.desktop.backend, { materializeDirectoryLaunchpad: async () => ({
    ...thread, threadId: "scheduled", executionMode: "auto", workMode: "local", scheduledAction,
  }) });
  const result = await backend.materializeDirectoryLaunchpad({ directoryKey: "dir", operationId: "op", scheduledFor });
  expect(result.scheduledAction).toMatchObject({ id: "deferred", scheduledFor });
  expect(JSON.stringify(result)).not.toContain("private prompt");
  expect(owner.engine.origins.get("codex", "scheduled")).toBeUndefined();
  last.pin.scopes = last.server.receiveScopes & ~Pwf3GrantScope.SCOPE_THREAD_OPERATE;
  last.server.refresh();
  await expect(backend.dispatchDesktop({
    tag: "launchpad.materialize", requestId: "nested", createdAtMs: BigInt(Date.now()), target: { dirId: "dir" },
    typedInput: { parentThreadId: "t", launchpad: {
      backend: "codex", parentThreadId: "scheduled", directoryKind: "directory", directoryLabel: "repo",
      createdAt: 1, updatedAt: 1, workMode: "local", executionMode: "auto",
    } },
  })).rejects.toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
});

it.each(["queue", "launchpad"])("releases unclaimed uploads when the owner refuses %s", async kind => {
  const { client, backend, root } = await network(false);
  const path = join(root, "image.txt");
  writeFileSync(path, "secret");
  const input = [{ type: "localFile" as const, path, name: "image.txt", mimeType: "text/plain" }];
  const commit = vi.spyOn(client.resources, "commit");
  const send = kind === "queue"
    ? backend.replaceQueuedMessage({ ...thread, queueEntryId: "old", input,
      messageOrigin: { kind: "agent", sourceThread: { ...thread, instanceId: "viewer" } } })
    : backend.materializeDirectoryLaunchpad({ directoryKey: "dir", operationId: "bad", input });
  await expect(send).rejects.toThrow();
  expect(commit).toHaveBeenCalledOnce();
  expect(await client.resources.status(commit.mock.calls[0][0])).toMatchObject({ state: "aborted" });
});

it("reattaches raw PTY output on a reconnect snapshot before any user input", async () => {
  const { viewer, owner, first, reconnect, legacy } = await network(false);
  owner.permissions.remoteShells = true;
  owner.caps.push("remote_pty");
  const control = viewer.engine.remotePty("owner", legacy);
  const { sessionId } = await control.open({ ...thread, cols: 80, rows: 24 });
  first.client.close();
  first.server.close();
  await reconnect();
  await viewer.engine.recoverTerminal("owner", sessionId);
  expect(owner.writers).toHaveLength(2);
  owner.writers[1](sessionId, 2, Buffer.from("new"));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(owner.ack).toHaveBeenCalledExactlyOnceWith("viewer", { sessionId, bytes: 3 });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("binds a new stream when the owner dropped one the viewer still holds (gateway %s)", async routed => {
  const { owner, viewer, scope: { sessionId } } = await terminalFixture(routed);
  const list = vi.mocked(owner.pty.describe).mockClear();
  // A late route notice clears the owner's writer without resetting the
  // stream. Its snapshot notice is all the viewer learns.
  await viewer.engine.recoverTerminal("owner", sessionId);
  expect(owner.writers).toHaveLength(2);
  owner.writers[1](sessionId, 2, Buffer.from("new"));
  await new Promise<void>(resolve => setImmediate(resolve));
  // Output returns credit only on a bound stream. Without it the shell pauses.
  expect(owner.ack).toHaveBeenCalledExactlyOnceWith("viewer", { sessionId, bytes: 3 });
  // A reattach must not list the viewer's other terminals.
  expect(list).not.toHaveBeenCalled();
});

it("publishes Factory changes from owner workflow writes and config revisions", async () => {
  const { db, owner, client } = await network(false);
  owner.caps.push("factory_federation_v2");
  const changed = vi.fn();
  const inventory = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({ threads: [] } as never);
  onTestFinished(() => inventory.mockRestore());
  const installed = vi.fn();
  const failed = vi.fn();
  const sub = client.subscribeChanges({ topic: "factory", projectKey: "pr" }, installed, changed, failed);
  await sub.resume();
  expect(failed).not.toHaveBeenCalled();
  expect(installed).toHaveBeenCalledOnce();
  let notify = () => {};
  const stop = events.observeFactoryRevisions(factoryStorage.onFactoryWorkflowRevision, listener => {
    notify = listener;
    return () => { notify = () => {}; };
  }, kind => owner.engine.publisher.factoryRevision(kind));
  onTestFinished(stop);
  const store = factoryStorage.createFactoryWorkflowRunStorage(db);
  const run = { ...thread, workflowId: "w", done: [], resumedGates: [], updatedAt: 100 };
  store.upsert(run);
  store.upsert(run);
  notify();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(changed.mock.calls.map(([event]) => event.kind).sort()).toEqual(["items", "policies"]);
  sub.suspend();
});

it.each([false, true])("allows role: full peers to operate on locally created threads without an origin file (gateway %s)", async routed => {
  const { backend, renameThread, submitTurn, legacy } = await network(routed);
  const localThread = { backend: "codex" as const, threadId: "local_only_thread" };
  await expect(backend.renameThread({ ...localThread, name: "Renamed remotely" })).resolves.toMatchObject(localThread);
  await expect(backend.startTurn({
    ...localThread, input: [{ type: "text", text: "Hello locally created thread" }],
  })).resolves.toMatchObject({ ...localThread, queueStatus: "started", turnId: "next" });
  expect(renameThread).toHaveBeenCalledWith(expect.objectContaining({ ...localThread, name: "Renamed remotely" }));
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

function durableFile(data = bytes, name = "a.bin") {
  const clientRequest = { id: "61d449db-b067-4e51-a408-a5a9763767df", createdAt: Date.now(), version: 1 as const, payloadHash: "" };
  const request = { ...thread, input: [
    { type: "file" as const, name, mimeType: "application/octet-stream", data: data.toString("base64") },
    { type: "text" as const, text: "Inspect" },
  ] };
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", { clientRequest, request })).digest("hex");
  return { clientRequest, request };
}

it("resumes an unclaimed file admission after reconnect and dispatches only once", async () => {
  const { backend, owner, submitTurn, reconnect, openBackend } = await network(true);
  const submission = durableFile();
  const key = { ...thread, id: submission.clientRequest.id };
  // Roll back the claim transaction after the admission itself has committed.
  vi.spyOn(owner.turnStore, "write").mockImplementationOnce(() => { throw new Error("lost claim"); });
  // The transport recovers the committed admission by lookup after the error.
  expect((await backend.submitTurnRequest(submission)).state).toBe("accepted");
  expect(submitTurn).not.toHaveBeenCalled();
  await reconnect();
  const before = await openBackend().getTurnRequest(key);
  expect(before?.state).toBe("accepted");
  expect(before?.result).toBeUndefined();
  const resumed = await openBackend().submitTurnRequest(submission);
  expect(resumed).toMatchObject({ state: "dispatched", queueEntryId: before!.queueEntryId, result: { turnId: "next" } });
  expect(await backend.submitTurnRequest(submission)).toEqual(resumed);
  expect(submitTurn).toHaveBeenCalledOnce();
});

it.each([false, true])("attributes the started turn when start beats a queued ACK (durable file %s)", async file => {
  const { backend, owner, submitTurn } = await network(true, true);
  const accepted = vi.spyOn(owner.turnViewers, "accepted");
  submitTurn.mockImplementationOnce(async ({ queueEntryId }) => {
    for (const listener of owner.listeners) {
      await listener({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
        threadId: thread.threadId, origin: "manual", queueEntryId: queueEntryId!, status: "started", turnId: "early",
      } } });
    }
    return { status: "queued", entry: { ...thread, id: queueEntryId } };
  });
  const submission = durableFile();
  const send = () => file ? backend.submitTurnRequest(submission)
    : backend.startTurn({ ...thread, queueEntryId: "early-request", input: [{ type: "text", text: "start" }] });
  await send();
  await send();
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(accepted).toHaveBeenCalledOnce();
  expect(owner.turnViewers.viewers({ ...thread, turnId: "early" })).toEqual(["viewer"]);
});

it.each(["résumé.pdf", "a".repeat(161)])("preserves display name %s independently of native staging paths", async name => {
  const graph = await network(false);
  const { rpc, capabilities } = legacyClient(graph);
  capabilities.push("durable_turn_requests_v1", "turn_input_blobs");
  const backend = new DesktopRemoteBackend(() => graph.viewer.engine.client("owner"), () => [], rpc);
  const submission = durableFile(bytes, name);
  const receipt = await backend.submitTurnRequest(submission);
  expect(receipt.payloadHash).toBe(submission.clientRequest.payloadHash);
  expect(await backend.getTurnRequest({ ...thread, id: receipt.id })).toEqual(receipt);
  expect(graph.methods).toContain("resource.prepare");
  expect(graph.submitTurn).toHaveBeenCalledOnce();
  expect(graph.submitTurn.mock.calls[0]![0].input).toEqual(submission.request.input);
});

it.each([false, true])("a conflicting submission cannot shadow the original receipt (file first %s)", async fileFirst => {
  const { backend, reconnect, openBackend, submitTurn, methods } = await network(false);
  const file = durableFile();
  const text = { clientRequest: { ...file.clientRequest }, request: { ...thread, input: [{ type: "text" as const, text: "first" }] } };
  text.clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", text)).digest("hex");
  const original = await backend.submitTurnRequest(fileFirst ? file : text);
  await expect(backend.submitTurnRequest(fileFirst ? text : file)).rejects.toThrow();
  await reconnect();
  expect(await openBackend().getTurnRequest({ ...thread, id: original.id })).toEqual(original);
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(methods.filter(method => method === "resource.prepare")).toHaveLength(Number(fileFirst));
});

it.each([false, true])("shares one durable attachment upload, claim and receipt through reconnect (gateway %s)", async routed => {
  const { backend, openBackend, methods, submitTurn, legacy, reconnect, owner } = await network(routed);
  const submission = durableFile(Buffer.alloc(33001, 42));
  const key = { ...thread, id: submission.clientRequest.id };
  const published = vi.spyOn(owner.turnViewers, "accepted");
  const queue = new ThreadTurnQueue({
    startTurn: async () => ({ ...thread, turnId: "next" }),
    onLifecycle: async event => {
      if (event.type !== "started") return;
      for (const listener of owner.listeners) {
        await listener({ backend: event.entry.backend, notification: { method: "thread/turnQueue/updated", params: {
          threadId: event.entry.threadId, origin: "manual", queueEntryId: event.entry.id, status: event.type, turnId: event.turnId,
        } } });
      }
    },
  });
  onTestFinished(() => queue.close());
  submitTurn.mockImplementation(async ({ queueEntryId }) => {
    const result = await queue.submit({ ...thread, id: queueEntryId, origin: "manual", input: submission.request.input });
    if (result.status !== "started") throw new Error("Expected immediate queue start");
    return { ...result, entry: { ...thread, id: result.entry.id } };
  });
  const { writes, result } = await measureSqliteWrites(() => Promise.all([
    backend.submitTurnRequest(submission), openBackend().submitTurnRequest(submission),
  ]));
  expect(result[0]).toEqual(result[1]);
  expect(result[0]).toMatchObject({ state: "dispatched", payloadHash: submission.clientRequest.payloadHash, result: { turnId: "next" } });
  expectSqliteWriteBudget({
    scenario: "durable-turn-file", note: "Concurrent native durable file submissions, one owner admission, claim and result", writes,
  });
  await reconnect();
  const replay = await measureSqliteWrites(async () => {
    expect(await openBackend().getTurnRequest(key)).toEqual(result[0]);
    expect(await backend.submitTurnRequest(submission)).toEqual(result[0]);
  });
  expect(replay.writes.commits).toBe(0);
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(submitTurn.mock.calls[0]![0].input).toEqual(submission.request.input);
  expect(published).toHaveBeenCalledOnce();
  for (const method of ["resource.prepare", "resource.commit", "command.dispatch"]) {
    expect(methods.filter(value => value === method)).toHaveLength(routed ? 2 : 1);
  }
  expect(legacy).not.toHaveBeenCalled();
});

it("preserves V1 inline identity across standalone and native retries", async () => {
  const graph = await network(false);
  const { engine, capabilities } = legacyClient(graph);
  capabilities.push("durable_turn_requests_v1", "turn_input_blobs");
  const submission = durableFile();
  const receipt = await engine.submitTurnRequest(submission);
  expect(receipt.payloadHash).toBe(submission.clientRequest.payloadHash);
  const retry = await graph.backend.submitTurnRequest(submission);
  expect(retry.queueEntryId).toBe(receipt.queueEntryId);
  expect(graph.submitTurn).toHaveBeenCalledOnce();
  expect(graph.submitTurn.mock.calls[0]![0].input).toEqual(submission.request.input);
  capabilities.splice(1, 1);
  await expect(engine.getTurnRequest({ ...thread, id: receipt.id })).rejects.toThrow();
});

it("requires live grants on each hop for a durable attachment receipt and never downgrades a denial", async () => {
  const { owner, gateway, backend, submitTurn, legacy, methods } = await network(true);
  const submission = durableFile();
  const receipt = await backend.submitTurnRequest(submission);
  const lookup = { ...thread, id: receipt.id };
  for (const peer of [owner, gateway!]) {
    for (const cap of ["durable_turn_requests_v1", "turn_control", "turn_input_blobs"] as const) {
      const index = peer.caps.indexOf(cap);
      peer.caps.splice(index, 1);
      await expect(backend.getTurnRequest(lookup)).rejects.toThrow();
      await expect(backend.submitTurnRequest(submission)).rejects.toThrow();
      peer.caps.splice(index, 0, cap);
    }
  }
  expect(await backend.getTurnRequest(lookup)).toEqual(receipt);
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(methods.filter(m => m === "command.dispatch")).toHaveLength(2);
  expect(legacy).not.toHaveBeenCalled();
});

it("rejects a changed durable file, wrong target, expired and oversized requests before a second upload", async () => {
  const { backend, methods, submitTurn, legacy } = await network(false);
  const original = durableFile();
  const receipt = await backend.submitTurnRequest(original);
  await expect(backend.getTurnRequest({ ...thread, id: receipt.id, threadId: "different" })).rejects.toThrow();
  const expired = durableFile();
  expired.clientRequest.createdAt -= 8 * 86400000;
  expired.clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", expired)).digest("hex");
  await expect(backend.submitTurnRequest(expired)).rejects.toMatchObject({ code: "request_expired" });
  await expect(backend.submitTurnRequest(durableFile(Buffer.alloc(50000)))).rejects.toMatchObject({ code: "request_too_large" });
  await expect(backend.submitTurnRequest(durableFile(Buffer.from("changed")))).rejects.toMatchObject({ code: "request_conflict" });
  expect(methods.filter(m => m === "resource.prepare")).toHaveLength(1);
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it("releases a failed durable attachment batch before restaging the same immutable payload", async () => {
  const { backend, client, submitTurn, legacy } = await network(true);
  const release = vi.spyOn(client.resources, "releaseUpload");
  vi.spyOn(client.resources, "commit").mockRejectedValueOnce(new Error("not committed"));
  const submission = durableFile();
  await expect(backend.submitTurnRequest(submission)).rejects.toThrow("not committed");
  expect(release).toHaveBeenCalledOnce();
  expect(submitTurn).not.toHaveBeenCalled();
  expect(await backend.submitTurnRequest(submission)).toMatchObject({ state: "dispatched" });
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it("keeps a durable attachment queued until the owner confirms start and publishes each change once", async () => {
  const { backend, owner, client, submitTurn, methods } = await network(true, true);
  const request = durableFile();
  const receipt = await backend.submitTurnRequest(request);
  expect(receipt).toMatchObject({ state: "accepted", result: { queueStatus: "queued" } });
  const uploads = methods.filter(method => method === "resource.prepare").length;
  expect(await backend.submitTurnRequest(request)).toEqual(receipt);
  expect(methods.filter(method => method === "resource.prepare")).toHaveLength(uploads);
  const observed: string[] = [];
  const failed = vi.fn();
  const watch = client.subscribeCommand({ tag: "turn.start", requestId: receipt.id, owner: "owner",
    target: { ...thread, durableFiles: true } }, item => observed.push(item.state), failed);
  await watch.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(watch.current?.state.state).toBe("accepted");
  for (const status of ["started", "started", "terminal", "terminal"]) {
    owner.desktop.durableTurns!.observeQueueEvent({ ...thread, queueEntryId: receipt.queueEntryId,
      status, turnId: "active", terminalStatus: "turn/completed" });
  }
  const key = { ...thread, id: receipt.id };
  expect(await backend.getTurnRequest(key)).toMatchObject({ state: "completed", outcome: "completed" });
  await backend.getTurnRequest(key);
  await new Promise<void>(resolve => setImmediate(resolve));
  watch.suspend();
  expect(observed).toEqual(["dispatched", "completed"]);
  expect(failed).not.toHaveBeenCalled();
  expect(submitTurn).toHaveBeenCalledOnce();
});

it("recovers an admitted durable file after the viewer link drops without resubmitting work", async () => {
  const { backend, submitTurn, first, reconnect, methods, legacy } = await network(true);
  const request = durableFile();
  const admitted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  submitTurn.mockImplementationOnce(async input => {
    admitted.resolve();
    await finish.promise;
    return { status: "started", turnId: "confirmed", entry: { ...thread, id: input.queueEntryId } };
  });
  const attempt = backend.submitTurnRequest(request).catch(error => error);
  await admitted.promise;
  first.client.close();
  finish.resolve();
  await reconnect();
  expect(await attempt).toBeInstanceOf(Error);
  const recovered = await backend.getTurnRequest({ ...thread, id: request.clientRequest.id });
  expect(recovered).toMatchObject({ state: "dispatched", result: { turnId: "confirmed" } });
  expect(await backend.submitTurnRequest(request)).toEqual(recovered);
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(methods.filter(m => m === "command.dispatch")).toHaveLength(2);
  expect(legacy).not.toHaveBeenCalled();
});

it("refuses an older direct link before staging a durable attachment", async () => {
  const { backend, methods, legacy, submitTurn } = await network(false, false, undefined, undefined, 2);
  await expect(backend.submitTurnRequest(durableFile())).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(methods).not.toContain("resource.prepare");
  expect(submitTurn).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it("refuses an older downstream link before staging on a v3 gateway", async () => {
  const { backend, methods, legacy, submitTurn } = await network(true, false, undefined, undefined, 2);
  await expect(backend.submitTurnRequest(durableFile())).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(methods).not.toContain("resource.prepare");
  expect(submitTurn).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it("reconstructs an ordered durable image and file batch with no synthetic text", async () => {
  const { backend, submitTurn, legacy } = await network(true);
  const url = "data:image/png;base64,aGVsbG8=";
  const input = [
    { type: "image" as const, url }, { type: "image" as const, url, name: "named.png" },
    { type: "file" as const, name: "note.txt", data: "aGVsbG8=", mimeType: "text/plain", sizeBytes: 5 },
  ];
  const { clientRequest } = durableFile();
  const value = { clientRequest, request: { ...thread, input } };
  clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", value)).digest("hex");
  const receipt = await backend.submitTurnRequest(value);
  expect(receipt.payloadHash).toBe(clientRequest.payloadHash);
  expect(submitTurn.mock.calls[0]![0].input).toEqual(input);
  expect(legacy).not.toHaveBeenCalled();
});

it("does not publish ordinary turn acceptance again on an idempotent native start replay", async () => {
  const { owner, backend, submitTurn } = await network(false);
  const publish = vi.spyOn(owner.turnViewers, "accepted");
  const request = { ...thread, queueEntryId: "ordinary", input: [{ type: "text" as const, text: "once" }] };
  const result = await backend.startTurn(request);
  expect(await backend.startTurn(request)).toEqual(result);
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledOnce();
});

it("cancels a durable attachment before admission when its session is replaced during upload", async () => {
  const { backend, client, reconnect, submitTurn, methods, legacy } = await network(false);
  const commit = client.resources.commit.bind(client.resources);
  vi.spyOn(client.resources, "commit").mockImplementationOnce(async (...args) => {
    const ref = await commit(...args);
    await reconnect();
    return ref;
  });
  const request = durableFile();
  await expect(backend.submitTurnRequest(request)).rejects.toThrow();
  expect(methods).not.toContain("command.dispatch");
  expect(submitTurn).not.toHaveBeenCalled();
  expect(await backend.submitTurnRequest(request)).toMatchObject({ state: "dispatched" });
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it("rechecks the routed durable grant after an asynchronous owner admission check", async () => {
  const { owner, backend, submitTurn, legacy } = await network(true);
  const resolve = owner.desktop.registry.resolveThread.bind(owner.desktop.registry);
  vi.spyOn(owner.desktop.registry, "resolveThread").mockImplementationOnce(async (...args) => {
    const thread = await resolve(...args);
    owner.sourceCapabilities.set("viewer", owner.caps.filter(cap => cap !== "durable_turn_requests_v1"));
    return thread;
  });
  const request = durableFile();
  await expect(backend.submitTurnRequest(request)).rejects.toThrow();
  expect(submitTurn).not.toHaveBeenCalled();
  owner.sourceCapabilities.clear();
  expect(await backend.submitTurnRequest(request)).toMatchObject({ state: "dispatched" });
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("reads rich and turnless history once, retaining parent identities across gaps (gateway %s)", async routed => {
  const { backend, owner, methods, legacy } = await network(routed);
  const turn = { id: "old", rootTurnId: "root" };
  owner.entries.unshift({ type: "message", id: "orphan", role: "user", text: "outside", createdAt: 7 });
  owner.entries.push(
    { type: "activity", id: "tools", summary: "ran", turn, itemIds: ["cmd"], details: [
      { id: "cmd", kind: "command", label: "test", markdown: "🙂".repeat(80000), status: "completed" },
    ] },
    { type: "reasoning", id: "r", summary: ["thinking"], content: ["body"], turn },
  );
  const read = vi.spyOn(owner.desktop.registry, "readThread");
  const replay = (await backend.readThread(thread)).replay;
  expect(replay.entries).toEqual(owner.entries);
  expect(replay.messages.map(message => message.id)).toEqual(["orphan", "msg"]);
  expect(methods.filter(method => method === "thread.history").length).toBeGreaterThan(1);
  expect(read).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it.each(["claude", "acp:test"] as const)("hydrates %s inline images from native raw resources after one owner read", async backend => {
  const graph = await network(false);
  const { owner, methods } = graph;
  const request = { ...thread, backend };
  const turn = { id: "old" };
  const dataBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV0AAAAASUVORK5CYII=";
  const image = { type: "image" as const, url: "data:image/png;base64," + dataBase64 };
  const message = { type: "message" as const, id: "q", role: "user" as const, text: "", parts: [image], turn };
  const entries = [message, { type: "activity" as const, id: "tool", summary: "work", turn, details: [] }];
  const read = vi.spyOn(owner.desktop.registry, "readThread").mockResolvedValue({
    ...request, fetchedAt: 0, replay: { entries, messages: [message], pagination: { supportsPagination: false, hasPreviousPage: false } },
  });
  Object.assign(owner.desktop.backend, { readThread: (input: typeof request) => readThreadForPeer(owner.desktop.registry, input) });
  const { rpc, capabilities } = legacyClient(graph);
  capabilities.push("thread_detail");
  const viewer = new DesktopRemoteBackend(() => graph.client, () => [], rpc);
  const page = await viewer.readThread(request);
  expect(page.replay.entries).toMatchObject([{ ...message, parts: [{ type: "image", width: 1, height: 1 }] }, entries[1]]);
  const part = page.replay.messages[0]?.parts?.[0];
  if (part?.type !== "image") throw new Error("Missing image");
  expect(part.url).toBe(image.url);
  expect(read).toHaveBeenCalledOnce();
  expect(methods.filter(method => method === "thread.history")).toHaveLength(1);
  expect(methods).toContain("resource.prepare");
  expect(methods).not.toContain("federation.envelope");
});

it("refuses rich history on a portable-only owner before dispatch", async () => {
  const { backend, methods } = await network(false, false, undefined, undefined, 3);
  const compat = vi.spyOn(FederationRemoteBackendClient.prototype, "readThread").mockResolvedValue({} as never);
  onTestFinished(() => compat.mockRestore());
  await expect(backend.readThread(thread)).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  await expect(backend.protocolEngine().history(thread)).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(methods).not.toContain("thread.history");
  expect(compat).not.toHaveBeenCalled();
});

it("matches owner, standalone and native history through viewer conversion", async () => {
  const graph = await network(false);
  const { owner } = graph;
  const { registry } = owner.desktop;
  const entries = [
    { type: "message" as const, role: "user" as const, id: "q", text: "prompt", turn: { id: "old" } },
    { type: "activity" as const, id: "a", summary: "work", turn: { id: "old" }, details: [
      { id: "q", kind: "command" as const, label: "tool", command: { displayCommand: "test", output: "done" } },
    ] },
    { type: "message" as const, id: "m", role: "assistant" as const, text: "done", turn: { id: "old" },
      origin: { kind: "agent" as const, sourceThread: { ...thread, threadId: "source" } }, parts: [{ type: "text" as const, text: "done" }] },
  ];
  const read = vi.spyOn(registry, "readThread").mockResolvedValue({
    ...thread, fetchedAt: 0,
    replay: { entries, messages: entries.filter(entry => entry.type === "message"), pagination: { supportsPagination: true, hasPreviousPage: false } },
  });
  Object.assign(owner.desktop.backend, { readThread: (request: typeof thread) => readThreadForPeer(registry, request) });
  const hydrateOrigins = (response: AppServerReadThreadResponse) => {
    const result = structuredClone(response);
    for (const entry of result.replay.entries) {
      if (entry.type === "message" && entry.origin?.sourceThread) entry.origin.sourceThread.instanceId = "owner";
    }
    return result;
  };
  const hydrate = vi.fn(hydrateOrigins);
  const { engine, capabilities, rpc } = legacyClient(graph, hydrate);
  const backend = new DesktopRemoteBackend(() => graph.client, () => [], rpc, hydrate);
  capabilities.push("thread_detail");
  const request = { ...thread, limit: 20 };
  const local = await localEngine("owner", ownerCapabilities(registry)).history(request);
  const compatibility = await engine.readThread(request);
  const native = await backend.readThread(request);
  expect(local.replay.entries.at(-1)).toMatchObject({ origin: { sourceThread: { threadId: "source" } } });
  expect(compatibility.replay.entries.at(-1)).toMatchObject({ origin: { sourceThread: { instanceId: "owner" } } });
  expect(compatibility.replay.entries).toEqual(hydrateOrigins(local).replay.entries);
  expect(native.replay.entries).toEqual(compatibility.replay.entries);
  expect(hydrate).toHaveBeenCalledTimes(2);
  expect(read.mock.calls.map(([input]) => input.limit)).toEqual([20, 20, 21]);
  expect(graph.methods).not.toContain("thread.subscribe");
});

it.each([false, true])("fills the requested window past an oversized earlier turn and keeps a stable anchor (gateway %s)", async routed => {
  const { backend, owner, legacy } = await network(routed);
  const entries = Array.from({ length: 8 }, (_, i) => ({
    type: "message" as const, id: "m" + i, role: "assistant" as const, turn: { id: "t" + i },
    text: i === 6 ? "a".repeat(550000) : String(i),
  }));
  const read = vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async ({ limit, before }) => {
    const end = Number(before ?? entries.length);
    const start = Math.max(0, end - limit!);
    return { ...thread, fetchedAt: 0, replay: {
      entries: entries.slice(start, end), messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: start > 0, previousCursor: String(start) },
    } };
  });
  const first = await backend.readThread({ ...thread, limit: 3 });
  expect(first.replay.entries).toEqual(entries.slice(5));
  expect(read).toHaveBeenCalledOnce();
  const second = await backend.readThread({ ...thread, limit: 3, before: first.replay.pagination.previousCursor });
  expect(second.replay.entries).toEqual(entries.slice(2, 5));
  expect(read.mock.calls.map(([input]) => input.before)).toEqual([undefined, "4"]);
  expect(legacy).not.toHaveBeenCalled();
});

it("matches an attributed assistant message ahead of identical reasoning", async () => {
  const { backend, owner, legacy, methods } = await network(true);
  const turn = { id: "old" };
  owner.entries.push(
    { type: "message", turn, id: "actual", role: "assistant", text: "answer", origin: { kind: "agent" } },
    { type: "reasoning", id: "thought", turn, summary: ["answer"], content: [] },
  );
  expect(await backend.readTurnAssistantReply({ ...thread, turnId: "old", text: "answer" }))
    .toMatchObject({ message: { id: "actual", text: "answer" } });
  // One request across two hops.
  expect(methods.filter(method => method === "thread.history")).toHaveLength(2);
  expect(legacy).not.toHaveBeenCalled();
});

it("preserves a 480-operation review across cold and cached desktop history pages", async () => {
  const { backend, owner, methods, legacy } = await network(false);
  const activity = {
    type: "activity", id: "review", turn: { id: "review-child", rootTurnId: "parent" },
    summary: "Ran 479 commands · Used 1 tool",
    details: Array.from({ length: 480 }, (_, i) => ({
      id: "exec-" + i, kind: "command", label: "Run " + i + " " + "界".repeat(75),
      command: {
        displayCommand: "display " + i + " " + "a".repeat(200),
        rawCommand: "command " + i + " " + "b".repeat(200),
        source: i === 479 ? "tool" : "shell",
        output: "result " + i + " " + "🙂".repeat(1000),
      },
    })),
  };
  owner.entries.unshift(activity, { type: "activity", id: "setup", summary: "Environment setup", details: [] });
  vi.spyOn(owner.desktop.registry, "getActiveTurnForThread").mockReturnValue(undefined);
  const read = vi.spyOn(owner.desktop.registry, "readThread");
  // Both the initial window and its continuation must agree with the local replay.
  const full = await backend.readThread({ ...thread, limit: 3 });
  expect(full.replay.entries).toEqual(owner.entries);
  const latest = await backend.readThread({ ...thread, limit: 2 });
  expect(latest.replay.pagination.previousCursor).toBe("pwf3:turn:setup");
  const earlier = await backend.readThread({ ...thread, limit: 1, before: latest.replay.pagination.previousCursor });
  expect([...earlier.replay.entries, ...latest.replay.entries]).toEqual(owner.entries);
  expect(earlier.replay.pagination.hasPreviousPage).toBe(false);
  expect(methods.filter(method => method === "thread.history").length).toBeGreaterThan(3);
  expect(read).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it.each(["sequence", "capture", "header"])("rejects native %s failures without a compatibility read", async mode => {
  const { client, legacy, owner } = await network(true);
  const backend = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: legacy,
  }));
  const compat = vi.spyOn(FederationRemoteBackendClient.prototype, "readThread").mockRejectedValue(new Error("unexpected retry"));
  onTestFinished(() => compat.mockRestore());
  const read = client.history.read.bind(client.history);
  const continuation = vi.fn();
  vi.spyOn(client.history, "read").mockImplementation(async (...args) => {
    const result = await read(...args);
    if (result.ok && args[0].beforeTurnId && !args[0].gapCursor) {
      continuation();
      result.value.snapshot.seq++;
    }
    return result;
  });
  // Each turn fits alone, so a gap-fill check cannot mask a missing
  // snapshot check between two ordinary pages.
  if (mode === "sequence") owner.entries[0] = {
    type: "message", id: "newest", turn: { id: "old" }, role: "assistant", text: "y".repeat(140000),
  };
  owner.entries.unshift(mode === "header" ? {
    type: "activity", id: "tool", turn: { id: "prior" }, summary: "tool",
    // Even with all useful strings out of line, the structure alone exceeds 256 KiB.
    details: Array.from({ length: 12000 }, (_, i) => ({
      id: "exec-" + i, kind: "command", label: "test", status: "completed",
    })),
  } : {
    type: "message", id: "large", turn: { id: "prior" }, role: "assistant",
    text: "x".repeat(mode === "capture" ? 17 * 1024 * 1024 : 140000),
  });
  await expect(backend.readThread({ ...thread, limit: 2 })).rejects.toMatchObject({
    code: mode === "sequence" ? E.ERR_CURSOR_EXPIRED : E.ERR_ITEM_TOO_LARGE,
    ...(mode !== "sequence" && { message: expect.stringContaining("owning machine") }),
  });
  expect(continuation).toHaveBeenCalledTimes(mode === "sequence" ? 4 : 0);
  expect(compat).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([[0], [3], [1, 1], [1], [1, 2]].map(offsets => ({ offsets })))(
  "validates screenshot occurrences before fetching shared media at $offsets", async ({ offsets }) => {
    const { client, legacy } = await network(false);
    const backend = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
      localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: legacy,
    }));
    const url = "file:///shot.png";
    const pieces = entrySegments({
      type: "activity", id: "a", summary: "work", turn: { id: "old" },
      details: [{ kind: "command", id: "d", label: "tool", images: [{ type: "image", url }] }],
      browserUse: { title: "browser", surfaceLabel: "web", screenshotUrl: url, stepCount: 1 },
    });
    const ref = { owner: "owner", purpose: "transcriptMedia" as const, transferId: "shared", length: 17n * 1024n * 1024n,
      mediaType: "image/png", digest: new Uint8Array(32), lifetime: 100n, name: "shot" };
    const download = vi.spyOn(client.transfers, "transcriptMedia").mockResolvedValue({ ref, bytes: Buffer.from("x") });
    vi.spyOn(client.history, "read").mockResolvedValue({ ok: true, value: {
      snapshot: { epoch: 1n, seq: 1n }, turns: [{ turnId: "old", items: [...pieces, ...offsets.map(offset =>
        ({ itemId: "a", role: "tool" as const, origin: "activity", offset, content: ref }))] }],
    } });
    const result = backend.readThread(thread);
    if (offsets[0] === 1 && offsets[1] !== 1) {
      const expected = "data:image/png;base64,eA==";
      expect((await result).replay.entries).toMatchObject([{ browserUse: { screenshotUrl: offsets.length === 2 ? expected : undefined },
        details: [{ images: [{ url: expected }] }] }]);
      expect(download).toHaveBeenCalledOnce();
    } else {
      await expect(result).rejects.toMatchObject({ code: E.ERR_PROTOCOL_VIOLATION });
      expect(download).not.toHaveBeenCalled();
    }
  },
);

it.each([
  { routed: false, version: undefined }, { routed: true, version: undefined }, { routed: false, version: 22 }, { routed: true, version: 22 },
])("asks for usage times only where the owner can send them (gateway $routed, owner version $version)", async ({ routed, version }) => {
  const { openBackend, owner } = await network(routed, false, undefined, undefined, version);
  const row = { title: "Long turn", updatedAt: 200, line: {
    usageLineId: "line", backend: "codex", threadId: "t", turnId: "u", provider: "openai", currency: "USD", source: "live" as const,
    scope: "turn" as const, status: "pending" as const, priceStatus: "priced" as const, createdAt: 100, inputTokens: 10, cachedInputTokens: 4,
    uncachedInputTokens: 6, outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 12, cachedInputCostMicros: 4,
    uncachedInputCostMicros: 1, outputCostMicros: 2, totalCostMicros: 7,
  } };
  const timeline = { running: true as const, checkpoints: [{ previousAt: 110, at: 190, uncachedInputTokens: 1, cachedInputTokens: 2,
    cacheWriteInputTokens: 0, outputTokens: 1, totalCostMicros: 3 }] };
  const readUsageActivity = vi.fn(async (request: { includeTimeline?: boolean }) => ({
    rows: [{ ...row, ...(request.includeTimeline && timeline) }], truncated: false, readAt: 300, rateLimits: [],
  }));
  Object.assign(owner.desktop.backend, { readUsageActivity });
  const asked = await openBackend().readUsageActivity({ from: 1, to: 301, includeTimeline: true });
  expect(asked.rows).toEqual([version === undefined ? { ...row, ...timeline } : row]);
  expect((await openBackend().readUsageActivity({ from: 1, to: 301 })).rows).toEqual([row]);
  expect(readUsageActivity.mock.calls.map(([request]) => request.includeTimeline)).toEqual([version === undefined ? true : undefined, undefined]);
});

// The owner, its journal and the wire are real here, and each read makes its
// own backend and client, as the runtime does.
it.each([
  { routed: false, version: undefined }, { routed: true, version: undefined }, { routed: false, version: 15 }, { routed: true, version: 15 },
])("rereads one turn mid-turn and still shows a late edit to a settled one (gateway $routed, owner version $version)", async ({ routed, version }) => {
  const { openBackend, owner, client } = await network(routed, false, undefined, undefined, version);
  expect(client.threadsVersion).toBe(version ?? pwf3ProfileOffers("desktop").get(Pwf3ProfileId.THREADS_CORE));
  const row = (turnId: string, id: string, label: string, status: "completed" | "in_progress") => ({
    type: "activity", id, summary: "work", status: "completed", turn: { id: turnId, status },
    details: [{ kind: "command", id, label, status: "completed" }],
  });
  const completed = (turnId: string) => {
    for (const listener of owner.listeners) {
      listener({ backend: "codex", notification: { method: "item/completed",
        params: { threadId: "t", turnId, item: { id: turnId, type: "commandExecution" } } } } as AgentEvent);
    }
  };
  // The owner reads one turn more than it sends, to find the boundary.
  const snapshot = vi.spyOn(ownerCapabilities(owner.desktop.registry).history, "snapshot");
  const read = async () => {
    snapshot.mockClear();
    const { replay } = await openBackend().readThread({ ...thread, limit: 20 });
    return { labels: replay.entries.flatMap(entry => entry.type === "activity" ? entry.details.map(detail => detail.label) : []),
      turns: snapshot.mock.calls.map(([{ limit }]) => limit! - 1) };
  };
  owner.entries.splice(0, owner.entries.length, row("one", "a", "first", "completed"), row("active", "b", "tool 1", "in_progress"));
  expect(await read()).toEqual({ labels: ["first", "tool 1"], turns: [20] });

  owner.entries.push(row("active", "c", "tool 2", "in_progress"));
  completed("active");
  expect(await read()).toEqual({ labels: ["first", "tool 1", "tool 2"], turns: [version ? 20 : 1] });

  owner.entries[0] = row("one", "a", "first, with files", "completed");
  completed("one");
  expect(await read()).toEqual({ labels: ["first, with files", "tool 1", "tool 2"], turns: version ? [20] : [1, 20] });
  completed("active");
  expect(await read()).toEqual({ labels: ["first, with files", "tool 1", "tool 2"], turns: [version ? 20 : 1] });
});

// A read can move to a route through an older gateway after the client was made.
it("rereads the page without a revision when the route refuses one", async () => {
  const { backend, owner, client } = await network(false);
  owner.entries.splice(0, owner.entries.length,
    { type: "message", id: "a", role: "assistant", text: "done", turn: { id: "one", status: "completed" } },
    { type: "message", id: "b", role: "user", text: "go", turn: { id: "active", status: "in_progress" } });
  const send = client.history.read;
  const read = vi.spyOn(client.history, "read").mockImplementation(async (request, ...rest) => request.earlierRevision
    ? { ok: false, error: { code: E.ERR_PROFILE_UNSUPPORTED } } as Awaited<ReturnType<typeof send>> : send(request, ...rest));
  const fallback = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: vi.fn(),
  }));
  expect((await fallback.readThread(thread)).replay.entries.map(entry => entry.id)).toEqual(["a", "b"]);
  expect(read).toHaveBeenCalledTimes(2);
  expect((await backend.readThread(thread)).replay.entries).toHaveLength(2);
});

it("downloads each image of a turn once when that turn ends", async () => {
  const { client, legacy } = await network(false);
  const backend = new DesktopRemoteBackend(() => client, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: legacy,
  }));
  const ref = { owner: "owner", purpose: "transcriptMedia" as const, transferId: "shot", length: 1n,
    mediaType: "image/png", digest: new Uint8Array(32), lifetime: 100n, name: "shot" };
  const download = vi.spyOn(client.transfers, "transcriptMedia").mockResolvedValue({ ref, bytes: Buffer.from("x") });
  let status: "in_progress" | "completed" = "in_progress";
  vi.spyOn(client.history, "read").mockImplementation(async ({ limit }) => {
    const earlier = { turnId: "one", items: entrySegments({
      type: "message", id: "ask", role: "user", text: "ask", turn: { id: "one", status: "completed" },
    }) };
    const latest = { turnId: "two", items: [...entrySegments({
      type: "activity", id: "a", summary: "work", turn: { id: "two", status },
      details: [{ kind: "command", id: "d", label: "tool", images: [{ type: "image", url: "file:///shot.png" }] }],
    }), { itemId: "a", role: "tool" as const, origin: "activity", offset: 1, content: ref }] };
    return { ok: true, value: {
      snapshot: { epoch: 1n, seq: 1n },
      ...(limit === 1 ? { turns: [latest], earlierTurnId: "two" } : { turns: [earlier, latest] }),
    } };
  });
  expect((await backend.readThread(thread)).threadStatus).toBe("active");
  download.mockClear();
  status = "completed";
  const ended = await backend.readThread(thread);
  expect(ended.threadStatus).toBe("idle");
  expect(ended.replay.entries.at(-1)).toMatchObject({ details: [{ images: [{ url: "data:image/png;base64,eA==" }] }] });
  expect(download).toHaveBeenCalledOnce();
});

it("rejects noncanonical slot names even when they coerce to an existing index", () => {
  expect(() => installImages({ id: "m", type: "message", text: "", role: "assistant",
    parts: [{ type: "image", url: "00" }] }, new Map([[0, "data:image/png;base64,eA=="]])))
    .toThrow(expect.objectContaining({ code: E.ERR_PROTOCOL_VIOLATION }));
});

it.each([false, true])("declares a thread link through the owner before leasing it (routed %s)", async routed => {
  const { owner, client, legacy, viewer, gateway } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("service_forward_v2");
  const server = createServer().listen(0, "127.0.0.1");
  onTestFinished(() => { server.close(); });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const declare = vi.spyOn(owner.services, "declareLink");
  const input = { ...thread, port, protocol: "http", host: "localhost" } as const;
  await expect(declareNativeThreadService(client, input, 5000)).rejects.toThrow();
  expect(declare).not.toHaveBeenCalled();
  owner.permissions.portForwarding = true;
  if (gateway) {
    await expect(declareNativeThreadService(client, input, 5000)).rejects.toThrow();
    expect(declare).not.toHaveBeenCalled();
    gateway.permissions.portForwarding = true;
  }
  const service = await declareNativeThreadService(client, input, 5000);
  expect(await listNativeThreadServices(client, thread)).toEqual([service]);
  expect(declare).toHaveBeenCalledWith(input, expect.any(Function));
  expect(service).toEqual((await owner.services.list(thread))[0]);
  const lease = await leaseNativeThreadService(client, service.serviceId, port);
  expect(lease.port).toBe(port);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("captures shutdown and update before following native lifecycle changes (routed %s)", async routed => {
  const { client, owner, legacy } = await network(routed, false, undefined, undefined, undefined, true);
  const publisher = owner.engine.publisher;
  const initial = { state: "running", progress: 0 } as const;
  owner.desktop.adminHost = { shutdownState: async () => initial, updateState: async () => initial };
  const install = vi.fn();
  const failed = vi.fn();
  const changed = vi.fn();
  const subscriptions = (["shutdown", "update"] as const).map(topic =>
    client.subscribeLifecycle(topic, install, changed, failed));
  await Promise.all(subscriptions.map(sub => sub.resume()));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(install).toHaveBeenCalledTimes(2);
  expect(install).toHaveBeenCalledWith(initial);
  publisher.lifecycleChanged("shutdown", { state: "draining", progress: 0 });
  publisher.lifecycleChanged("update", { state: "completed", progress: 100 });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(changed).toHaveBeenCalledWith({ state: "draining", progress: 0 });
  expect(changed).toHaveBeenCalledWith({ state: "completed", progress: 100 });
  expect(failed).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
  for (const sub of subscriptions) sub.suspend();
});

it.each([false, true])("accepts only a direct pinned peer's own role declaration and assignment (routed %s)", async routed => {
  const { viewer, owner, legacy, client, last } = await network(routed, false, undefined, undefined, undefined, true);
  const membership = vi.fn(async () => "contained" as const);
  const peerPolicy = vi.fn(async () => true);
  owner.desktop.adminHost = { membership, peerPolicy };
  const direct = viewer.engine.peerRoles("owner");
  if (routed) {
    expect(direct).toBeUndefined();
  } else {
    expect(direct).toBeDefined();
    const measured = await measureSqliteWrites(async () => {
      expect(await direct!.declare("full")).toBe("contained");
      await direct!.assign("contained");
    });
    expectSqliteWriteBudget({
      scenario: "native-peer-role-exchange",
      note: "One direct native membership declaration and one assignment with owner receipts",
      writes: measured.writes,
    });
    expect(membership).toHaveBeenCalledWith({ peerId: "viewer", member: true, declaredRole: "full" }, "viewer");
    expect(peerPolicy).toHaveBeenCalledWith(expect.objectContaining({ peerId: "viewer", assignedRole: "contained" }), "viewer");
  }
  await expect(client.command({
    owner: "owner", tag: "admin.membership", target: { owner: "owner" }, requestId: "invalid-declaration",
    createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
    typedInput: { peerId: routed ? "viewer" : "another", member: true, declaredRole: "full" },
  })).rejects.toThrow();
  if (direct) {
    // A different request ID cannot reuse the same sequence to undo a
    // newer assignment, or transfer an assignment from another session.
    for (const [sequence, binding] of [[1, last.client.sessionBindingId!], [2, Buffer.alloc(32)]] as const) {
      const accepted = await client.dispatch({
        tag: "admin.peerPolicy", target: { owner: "owner" }, requestId: "stale-" + sequence, createdAtMs: BigInt(Date.now()),
        typedInput: { peerId: "viewer", role: last.client.role, sequence, assignedRole: "full",
          revision: revision([binding, sequence, "full"]) },
      }).then(receipt => receipt.outcome === "completed", () => false);
      expect(accepted).toBe(false);
    }
    viewer.routes.set("owner", "gateway");
    expect(viewer.engine.peerRoles("owner")).toBeUndefined();
    await expect(direct.assign("full")).rejects.toThrow();
    viewer.routes.set("owner", "owner");
    last.disconnect();
    await expect(direct.assign("full")).rejects.toThrow();
    expect(peerPolicy).toHaveBeenCalledTimes(1);
  }
  expect(membership).toHaveBeenCalledTimes(routed ? 0 : 1);
  expect(legacy).not.toHaveBeenCalled();
});

it("ignores a delayed role declaration reply after a direct peer reconnects", async () => {
  const { viewer, owner, first, reconnect, legacy } = await network(false, false, undefined, undefined, undefined, true);
  const membership = vi.fn().mockResolvedValueOnce("full").mockResolvedValueOnce("contained");
  owner.desktop.adminHost = { membership };
  const installed: string[] = [];
  const declare = async () => {
    const role = await viewer.engine.peerRoles("owner")!.declare("full");
    if (role) installed.push(role);
  };
  const held = first.holdReply();
  const pending = declare().catch(() => undefined);
  const deliver = await held;
  await reconnect();
  await declare();
  deliver();
  await pending;
  expect(installed).toEqual(["contained"]);
  expect(membership).toHaveBeenCalledTimes(2);
  expect(legacy).not.toHaveBeenCalled();
});

it("reports threadStatus on native PWF3 latest reads from the trailing turn lifecycle", async () => {
  const { backend, owner } = await network(false);
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("in_progress" as const, "completed" as const, "failed" as const, "interrupted" as const, "cancelled" as const, undefined),
    fc.boolean(),
    async (trailingStatus, trailingOverlay) => {
      const turn = trailingStatus ? { id: "latest", status: trailingStatus } : { id: "latest" };
      owner.entries.splice(0, owner.entries.length,
        { type: "message", id: "earlier", role: "assistant", text: "done", turn: { id: "earlier", status: "completed" } },
        { type: "message", id: "user-latest", role: "user", text: "go", turn },
        { type: "message", id: "msg-latest", role: "assistant", text: "reply", turn },
        ...(trailingOverlay ? [{ type: "message" as const, id: "note", role: "user" as const, text: "correspondence" }] : []),
      );
      const latest = await backend.readThread({ ...thread, limit: trailingOverlay ? 2 : 1 });
      const expected = trailingStatus === "in_progress" ? "active" : trailingStatus ? "idle" : undefined;
      expect(latest.threadStatus).toBe(expected);
      expect(latest.replay.threadStatus).toBe(expected);

      // Paging older history must not report current thread status from an older turn.
      if (latest.replay.pagination.previousCursor) {
        const older = await backend.readThread({ ...thread, limit: 1, before: latest.replay.pagination.previousCursor });
        expect(older.threadStatus).toBeUndefined();
        expect(older.replay.threadStatus).toBeUndefined();
      }
    },
  ), { numRuns: 24 });
});

it.each([false, true])("carries migrated SCOPE_GIT_WRITE bidirectionally on full-peer gateway pins via desktopGatewayGrants (routed %s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed, false, true, undefined, undefined, false, true);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_pull_request_merge_v1");

  // Reverse backend: owner (or gateway->viewer) targeting the dialing client peer.
  const reverse = new DesktopRemoteBackend(
    () => owner.engine.client("viewer"),
    () => [],
    new FederationRpcEndpoint({ localInstanceId: "owner", remoteInstanceId: "viewer", sendEnvelope: legacy }),
    async (response) => response,
  );
  const switched = { ok: true as const, branch: "feat/bidirectional", switched: true };
  const ownerSwitch = vi.fn(async () => switched);
  const viewerSwitch = vi.fn(async () => switched);
  const ownerMerge = vi.fn(async () => ({ ok: true as const, summary: "Rebased and merged #9" }));
  const viewerMerge = vi.fn(async () => ({ ok: true as const, summary: "Merged #10" }));
  const pr = {
    provider: "github.com", org: "p", repo: "r", number: 9, headSha: "a", baseSha: "b", headRefName: "work", baseRefName: "main",
    viewerCanMerge: true, checkState: "passing", mergeState: "mergeable", lifecycleState: "open",
    allowedMergeMethods: ["squash", "merge", "rebase"],
  };
  Object.assign(owner.desktop.backend, {
    switchThreadBranch: ownerSwitch,
    readThreadPullRequestMergeV1: async () => ({ fallback: "squash" }),
    refreshThreadPullRequests: async () => ({ ...thread, provider: "github.com", prs: [pr], ghAvailable: true }),
    mergeThreadPullRequestV1: ownerMerge,
  });
  Object.assign(viewer.desktop.backend, {
    switchThreadBranch: viewerSwitch,
    readThreadPullRequestMergeV1: async () => ({ fallback: "merge" }),
    refreshThreadPullRequests: async () => ({ ...thread, provider: "github.com", prs: [{ ...pr, number: 10 }], ghAvailable: true }),
    mergeThreadPullRequestV1: viewerMerge,
  });

  // Both directions have SCOPE_GIT_WRITE on their negotiated PWF3 session.
  expect(viewer.engine.client("owner")?.hasScope(Pwf3GrantScope.SCOPE_GIT_WRITE)).toBe(true);
  expect(owner.engine.client("viewer")?.hasScope(Pwf3GrantScope.SCOPE_GIT_WRITE)).toBe(true);

  // Outbound (client -> gateway/owner) and reverse (owner/gateway -> client) git writes succeed.
  expect(await backend.switchThreadBranch({ ...thread, branch: "feat/bidirectional" })).toEqual(switched);
  expect(await reverse.switchThreadBranch({ ...thread, branch: "feat/bidirectional" })).toEqual(switched);
  expect(await backend.mergeThreadPullRequestV1({
    ...thread, url: "https://github.com/p/r/pull/9", method: "rebase",
  })).toEqual({ ok: true, summary: "Rebased and merged #9" });
  expect(await reverse.mergeThreadPullRequestV1({
    ...thread, url: "https://github.com/p/r/pull/10", method: "merge",
  })).toEqual({ ok: true, summary: "Merged #10" });

  expect(ownerSwitch).toHaveBeenCalledOnce();
  expect(viewerSwitch).toHaveBeenCalledOnce();
  expect(ownerMerge).toHaveBeenCalledWith(expect.objectContaining({ method: "rebase" }), expect.objectContaining({ expectedHeadSha: "a" }));
  expect(viewerMerge).toHaveBeenCalledWith(expect.objectContaining({ method: "merge" }), expect.objectContaining({ expectedHeadSha: "a" }));
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps SCOPE_GIT_WRITE fail-closed in both directions via desktopGatewayGrants when thread_git_actions_v1 is absent (routed %s)", async routed => {
  const { backend, owner, viewer, legacy } = await network(routed, false, true, undefined, undefined, false, false);
  const reverse = new DesktopRemoteBackend(
    () => owner.engine.client("viewer"),
    () => [],
    new FederationRpcEndpoint({ localInstanceId: "owner", remoteInstanceId: "viewer", sendEnvelope: legacy }),
    async (response) => response,
  );
  const ownerSwitch = vi.fn(async () => ({ ...thread, branch: "feat/denied", previousBranch: "main" }));
  const viewerSwitch = vi.fn(async () => ({ ...thread, branch: "feat/denied", previousBranch: "main" }));
  Object.assign(owner.desktop.backend, { switchThreadBranch: ownerSwitch });
  Object.assign(viewer.desktop.backend, { switchThreadBranch: viewerSwitch });

  expect(viewer.engine.client("owner")?.hasScope(Pwf3GrantScope.SCOPE_GIT_WRITE)).toBe(false);
  expect(owner.engine.client("viewer")?.hasScope(Pwf3GrantScope.SCOPE_GIT_WRITE)).toBe(false);

  await expect(backend.switchThreadBranch({ ...thread, branch: "feat/denied" })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(reverse.switchThreadBranch({ ...thread, branch: "feat/denied" })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(ownerSwitch).not.toHaveBeenCalled();
  expect(viewerSwitch).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("freezes the delivery and original target before staging a message (gateway %s)", async routed => {
  const { backend, submitTurn, legacy } = await network(routed);
  const request = { ...thread, input: [{ type: "text" as const, text: "first" }], model: "initial" };
  const sent = backend.startTurn(request);
  request.model = "late";
  request.input[0]!.text = "later";
  await sent;
  expect(submitTurn.mock.calls[0]![0]).toMatchObject({ model: "initial", input: [{ type: "text", text: "first" }] });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("joins at admission without selecting a particular turn (gateway %s)", async routed => {
  const { backend, submitTurn, legacy } = await network(routed);
  const message = { ...thread, input: [{ type: "text" as const, text: "join or start" }], delivery: "steer" as const };
  await expect(backend.startTurn(message)).resolves.toMatchObject({ queueStatus: "started", turnId: "next" });
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(submitTurn.mock.calls[0]![0]).toMatchObject({ delivery: "steer", input: message.input });
  await expect(backend.startTurn({ ...message, model: "not-a-join" })).rejects.toThrow();
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("does not downgrade a join into a new message on a previous owner (gateway %s)", async routed => {
  const { backend, submitTurn, legacy } = await network(routed, false, undefined, undefined, undefined, false, false,
    undefined, undefined, undefined, undefined, 0x1fffn);
  await expect(backend.startTurn({ ...thread, input: [{ type: "text", text: "join" }], delivery: "steer" })).rejects.toThrow();
  expect(submitTurn).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("reports one queued fallback when the exact turn expires during the steer (gateway %s)", async routed => {
  const { owner, client, submitTurn, legacy } = await network(routed, true);
  const steer = vi.spyOn(owner.desktop.registry, "steerTurn").mockRejectedValue(new Error("no active turn to steer"));
  const command = {
    tag: "turn.steer", owner: "owner", requestId: "fallback", createdAtMs: BigInt(Date.now()),
    target: thread, payloadHash: new Uint8Array(32),
    typedInput: { input: "only once", fallback: "queue", expectedTurnId: "active" },
  } as const;
  const receipt = await client.command(command);
  const entryId = submitTurn.mock.calls[0]?.[0].queueEntryId;
  expect(entryId).toBeTruthy();
  expect(receipt).toMatchObject({ state: "accepted", queueEntryId: entryId,
    result: { disposition: "queued", turnId: entryId, queueEntryId: entryId } });
  expect(await client.command(command)).toEqual(receipt);
  expect(steer).toHaveBeenCalledOnce();
  expect(submitTurn).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});
