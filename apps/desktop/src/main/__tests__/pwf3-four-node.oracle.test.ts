import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FEDERATION_CAPABILITIES, type FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import { Pwf3CollectionId, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { DurableTurnReceipt, SubmitDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { buildOwnerFixture } from "./helpers/built-owner-fixture";
import { connectOwnerDriver } from "./helpers/owner-driver";

const names = ["A", "B", "C", "D"] as const;
type Name = typeof names[number];
type Driver = Awaited<ReturnType<typeof connectOwnerDriver>>;
type NodeState = {
  instanceId: string;
  listenUrl?: string;
  upstream?: string;
  pwf3?: string;
  error?: string;
  endpoint?: string;
  direct: Record<string, { capabilities: string[]; checkout?: number; barrier?: boolean }>;
  peers: Array<{ instanceId: string; status: string; capabilities: string[] }>;
  paths: string[];
  migrations: string[];
  outbound: string[];
  directoryFrames: number;
  peerStatusListeners: number;
};

const topologyTest = it.skipIf(process.platform === "win32");

// Share only the compiled code. Every case owns its processes, profiles and ports.
let bundle: string;
let guard: string;
beforeAll(async () => {
  bundle = realpathSync(mkdtempSync(join(tmpdir(), "pwf3-bundle-")));
  guard = await buildOwnerFixture(bundle, "headless", `
    import { DesktopBackendRegistry } from "../app-server/backend-registry";
    import { createHash } from "node:crypto";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    // Compare bytes at the owner admission boundary. Native transfers no
    // longer create a legacy federation-turn-inputs directory.
    const submit = DesktopBackendRegistry.prototype.submitTurn;
    DesktopBackendRegistry.prototype.submitTurn = function(request, ...args) {
      for (const item of request.input) {
        if (item.type === "file") {
          const digest = createHash("sha256").update(Buffer.from(item.data, "base64")).digest("hex");
          writeFileSync(join(process.env.PWRAGENT_TEST_DATA, "received-" + request.threadId), digest);
        }
      }
      return submit.call(this, request, ...args);
    };
    export { getAppOverlayStore } from "../state/app-state";
    export { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
    export { readRemoteCollectionIpc } from "../app-server/pwf3-collection-ipc";
    export { Session } from "@pwragent/federation/pwf3-transport/session";
    export { requestMap, body } from "@pwragent/federation/pwf3-navigation/wire";
    export { encodeCbor } from "@pwragent/federation/pwf3/cbor";
    export { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
  `);
});
afterAll(() => {
  if (bundle) rmSync(bundle, { recursive: true, force: true });
});

const initRepository = (cwd: string) => execFileSync("git", ["init", "--quiet"], { cwd });
const wait = (assertion: () => Promise<void>) => vi.waitFor(assertion, { timeout: 6000, interval: 25 });

// Each round has disjoint endpoints so no two operations own the same
// viewer event queue, provider fixture or workspace at the same time.
const rounds = [
  [["B", "A"], ["D", "C"]], [["A", "B"], ["C", "D"]],
  [["C", "A"], ["B", "D"]], [["A", "C"], ["D", "B"]],
  [["D", "A"], ["B", "C"]], [["A", "D"], ["C", "B"]],
] as const;

async function exerciseRoutes<T>(exercise: (viewer: Name, owner: Name) => Promise<T>) {
  const results = new Map<string, T>();
  for (const round of rounds) {
    const settled = await Promise.allSettled(round.map(async ([viewer, owner]) => {
      results.set(viewer + owner, await exercise(viewer, owner));
    }));
    for (const result of settled) {
      if (result.status === "rejected") throw result.reason;
    }
  }
  return results;
}

async function pairTopology(protocol: "legacy" | "auto") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pwf3-four-node-")));
  const owners = new Map<Name, Driver>();
  onTestFinished(async () => {
    try {
      for (const result of await Promise.allSettled([...owners.values()].map(owner => owner.close()))) {
        if (result.status === "rejected") throw result.reason;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const work = (name: Name) => join(root, name, "workspace");
  const pwrHome = (name: Name) => join(root, name, "pwragent");
  const profileConfig = (name: Name) => join(pwrHome(name), "profiles/t/config.toml");
  for (const name of names) {
    const home = join(root, name);
    for (const dir of ["workspace", "fixture", "codex", "pwragent/profiles/t", "downloads"]) mkdirSync(join(home, dir), { recursive: true });
    initRepository(work(name));
    writeFileSync(join(home, "fixture-shell"), '#!/bin/sh\nif [ "$1" = "-ilc" ]; then exec /bin/sh -c "$2"; fi\nexec /bin/sh\n', { mode: 0o700 });
    writeFileSync(profileConfig(name), `[onboarding]
completed = false

[outpost]
federation_role = "full"

[federation]
mode = "${name === "A" ? "gateway" : name === "C" ? "dual" : "client"}"
protocol_mode = "${protocol}"
listen_host = "127.0.0.1"
listen_port = 0
instance_label = "${name}"
cloudflare_gateway_enabled = false
allow_remote_shells = true
allow_port_forwarding = true
allow_file_push = true
allow_file_pull = true
file_push_directory = ${JSON.stringify(join(home, "downloads"))}
`);
  }
  async function start(name: Name) {
    const home = join(root, name);
    const child = fork(join(import.meta.dirname, "fixtures/pwf3-topology-driver.cjs"), [bundle], {
      cwd: work(name),
      env: { ...process.env, PWRAGENT_HOME: pwrHome(name), PWRAGENT_PROFILE: "t", PWRAGENT_CODEX_COMMAND: process.execPath,
        PWRAGENT_TEST_DATA: join(home, "fixture"), PWRAGENT_CODEX_HOME: join(home, "codex"), CODEX_HOME: join(home, "codex"),
        CLAUDE_CONFIG_DIR: join(home, "claude"), PWRAGENT_OUTPOST_FEDERATION_ROLE: "full",
        XDG_CONFIG_HOME: join(home, "xdg/config"), XDG_STATE_HOME: join(home, "xdg/state"), SHELL: join(home, "fixture-shell") },
      execArgv: ["--expose-gc", "--require", guard], stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const owner = await connectOwnerDriver(child);
    owners.set(name, owner);
  }
  const call = <T>(name: Name, method: string, params?: unknown) => owners.get(name)!.call<T>(method, params);
  const state = (name: Name) => call<NodeState>(name, "state");
  async function replace(name: Name, port?: string, protocol?: "auto" | "force_legacy") {
    await owners.get(name)!.close();
    const file = profileConfig(name);
    let config = readFileSync(file, "utf8");
    if (port) config = config.replace(/^listen_port = \d+$/m, `listen_port = ${port}`);
    if (protocol) config = config.replace(/^protocol_mode = "[^"]+"$/m, `protocol_mode = "${protocol}"`);
    writeFileSync(file, config);
    await start(name);
  }
  await Promise.all(names.map(start));
  const ids = Object.fromEntries(await Promise.all(names.map(async name => [name, (await state(name)).instanceId]))) as Record<Name, string>;
  const upstream = { B: "A", C: "A", D: "C" } as const;
  await wait(async () => {
    for (const name of ["A", "C"] as const) expect((await state(name)).listenUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
  });
  const { invite: clientInvite } = await call<{ invite: string }>("A", "invite");
  await call("B", "pair", clientInvite);
  const { invite: relayInvite } = await call<{ invite: string }>("A", "invite");
  await call("C", "pair", relayInvite);
  const { invite: edgeInvite } = await call<{ invite: string }>("C", "invite");
  await call("D", "pair", edgeInvite);
  const ports = {
    A: new URL((await state("A")).listenUrl!).port,
    C: new URL((await state("C")).listenUrl!).port,
  };
  async function converges(phase: string, standaloneEdge = false) {
    await wait(async () => {
      for (const name of names) {
        const { peers, direct, outbound, upstream: currentUpstream } = await state(name);
        expect(outbound).toEqual([]);
        expect(peers.filter(peer => peer.status === "connected").map(peer => names.find(other => ids[other] === peer.instanceId)).sort(), `${phase}: ${name}`)
          .toEqual(names.filter(other => other !== name && (!standaloneEdge
            || name === "C" || other === "C" || (name !== "D" && other !== "D"))));
        const adjacent = { A: [ids.B, ids.C], B: [ids.A], C: [ids.A, ids.D], D: [ids.C] };
        expect(Object.keys(direct).sort(), name).toEqual(adjacent[name].sort());
        expect(currentUpstream, name).toBe(name === "A" ? undefined : ids[upstream[name]]);
      }
    });
  }
  const directoryCapabilities = async () => Object.fromEntries(await Promise.all(names.map(async name => [name,
    Object.fromEntries((await state(name)).peers.map(peer => [peer.instanceId,
      peer.capabilities.filter(capability => capability !== "pwf3_ready_v1").sort()])),
  ])));
  const backend = <T>(viewer: Name, owner: Name, method: string, params: unknown) =>
    call<T>(viewer, "backend", { id: ids[owner], method, params });
  const path = [["B", "A"], ["A", "C"], ["C", "D"]] as const;
  const counters = () => Promise.all(path.map(([, to]) => call<Record<string, number>>(to, "frames")));
  const assertHops = async (before: Awaited<ReturnType<typeof counters>>, keys: string[], absent: string[] = []) => {
    const after = await counters();
    path.forEach(([from, to], i) => {
      for (const key of absent) {
        const field = ids[from] + "/" + key;
        expect(after[i][field] ?? 0, from + " → " + to + " " + key).toBe(before[i][field] ?? 0);
      }
      for (const key of keys) {
        const field = ids[from] + "/" + key;
        expect((after[i][field] ?? 0) - (before[i][field] ?? 0), from + " → " + to + " " + key).toBeGreaterThan(0);
      }
    });
  };

  const directoryRead = () => call("B", "readCollection", { id: ids.D,
    request: { collection_id: Pwf3CollectionId.PEER_DIRECTORY, scope_params: null, page_limit: 25 } });
  async function expectPwf3() {
    for (const name of ["B", "C", "D"] as const) {
      await wait(async () => {
        const { pwf3, error, endpoint } = await state(name);
        const gateway = await state(upstream[name]);
        expect(pwf3, `${name} ${endpoint}: ${error ?? "no connection error"} (listener ${gateway.listenUrl}, ${gateway.paths.join(", ")}, ${gateway.migrations.length} migrations)`).toBe(ids[upstream[name]]);
      });
    }
    await converges("PWF3");
  }
  if (protocol === "auto") await expectPwf3();
  return {
    root, work, pwrHome, owners, start, replace, ids, ports, upstream, state, call, backend,
    converges, expectPwf3, directoryCapabilities, directoryRead, counters, assertHops,
  };
}

topologyTest("projects thread features across every directed PWF3 route", async () => {
  const { backend, ids, work, call } = await pairTopology("auto");

  async function exerciseThreadFeatures(viewer: Name, owner: Name) {
    const remote = <T>(method: string, params: unknown) => backend<T>(viewer, owner, method, params);
    const id = ids[owner];
    const folder = join(work(owner), `workspace-${viewer}`);
    mkdirSync(folder);
    initRepository(folder);
    const { threadId } = await remote<{ threadId: string }>("startThread", { backend: "codex", cwd: work(owner), executionMode: "auto" });
    const ref = { threadId, backend: "codex" };
    const nativeCollection = async (collection_id: Pwf3CollectionId, count: number) => {
      const result = await call<{ seq: number }>(viewer, "readCollection", { id, ref, request: { collection_id, page_limit: 25 } });
      expect(result, `collection ${collection_id} on ${viewer} → ${owner}`).toMatchObject({ ok: true, count });
      return result.seq;
    };
    await call(owner, "seedDetail", ref);
    await expect(remote("readDesktop", { tag: "git.pullRequests", selector: { thread: ref } }))
      .resolves.toMatchObject({ items: [expect.objectContaining({ number: 27, title: "Fixture pull request" })] });
    await expect(remote("attachDirectoryToThread", { ...ref, path: folder })).resolves.toMatchObject({ ok: true });
    await wait(async () => {
      const detail = await remote<{ workspaceDirectories?: Array<{ path: string }> }>("getNavigationSelectedDetail", {
        protocol: 2, ref, includeWorkspaceConfiguration: true,
      });
      expect(detail.workspaceDirectories?.map(dir => dir.path)).toEqual(expect.arrayContaining([work(owner), folder]));
    });
    for (const [collection, item] of [["prs", { title: "Fixture pull request", number: 27 }],
      ["subAgents", { monitorId: "fixture-monitor", status: "success" }],
      ["permissionTransitionLog", { id: "fixture-transition", status: "applied" }]] as const) {
      await expect(remote("getNavigationSelectedDetail", { protocol: 2, ref, collection: { name: collection } }))
        .resolves.toMatchObject({ collectionPage: { complete: true, values: { [collection]: [expect.objectContaining(item)] } } });
    }
    const title = `PWF3 fixture ${viewer} ${owner}`;
    await remote("renameThread", { ...ref, name: title });
    await wait(async () => {
      const search = await remote<{ threads: Array<{ id: string }> }>("searchFederatedThreads", { query: title, limit: 20 });
      expect(search.threads.map(thread => thread.id)).toContain(threadId);
    });

    await call(viewer, "subscribe", { id, ref });
    await wait(async () => expect(await call(viewer, "subscribed", id), `${viewer} → ${owner}`).toBe(true));
    const { turnId } = await remote<{ turnId: string }>("startTurn", { ...ref, input: [{ type: "text", text: "pwf3-stream-hold" }] });
    const seen: unknown[] = [];
    // The owner reports the provider's start after some work of its own. The
    // text comes with the guidance, once that start has crossed the route.
    await wait(async () => {
      seen.push(...await call<unknown[]>(viewer, "events"));
      expect(seen).toContainEqual(expect.objectContaining({ notification: expect.objectContaining({
        method: "turn/started", params: expect.objectContaining({ threadId, turnId }),
      }) }));
    });
    await expect(remote("steerTurn", { ...ref, expectedTurnId: turnId, requestId: `steer-${threadId}`,
      input: [{ type: "text", text: "fixture guidance" }] })).resolves.toMatchObject({ turnId });
    await wait(async () => {
      seen.push(...await call<unknown[]>(viewer, "events"));
      expect(seen).toContainEqual(expect.objectContaining({ notification: expect.objectContaining({
        method: "item/agentMessage/delta", params: expect.objectContaining({ threadId, delta: "Fixture streaming delta" }),
      }) }));
    });
    // Native commands use the caller ID for idempotence. The durable
    // receipt assigns the queue identity used by projections and replay.
    const queued = { ...ref, queueEntryId: `queue-${threadId}`, input: [{ type: "text", text: "queued fixture" }] };
    const admission = await remote<{ queueEntryId: string; queueStatus: string }>("startTurn", queued);
    expect(admission.queueStatus).toBe("queued");
    const { queueEntryId } = admission;
    expect(queueEntryId).toBeTruthy();
    await expect(remote("startTurn", queued)).resolves.toMatchObject({ queueStatus: "queued", queueEntryId });
    await expect(remote("getNavigationQueueProjection", { protocol: 2, ref }))
      .resolves.toMatchObject({ entries: [expect.objectContaining({ queueEntryId })] });
    await nativeCollection(Pwf3CollectionId.THREAD_QUEUE, 1);
    const attention = await remote<{ entries: Array<{ row: { ref: { threadId: string } } }> }>("getNavigationQueryPage", {
      protocol: 2, consumer: "remote-window", query: { kind: "lens", lens: "attention" },
    });
    expect(attention.entries.map(entry => entry.row.ref.threadId)).toContain(threadId);
    await expect(remote("interruptTurn", { ...ref, turnId })).resolves.toMatchObject({ turnId });
    await wait(async () => {
      seen.push(...await call<unknown[]>(viewer, "events"));
      expect(seen).toContainEqual(expect.objectContaining({ notification: expect.objectContaining({
        method: "turn/completed", params: expect.objectContaining({ threadId, turn: expect.objectContaining({ id: turnId, status: "interrupted" }) }),
      }) }));
      expect(seen).toContainEqual(expect.objectContaining({ notification: expect.objectContaining({
        method: "turn/completed", params: expect.objectContaining({ threadId, turn: expect.objectContaining({ status: "completed" }) }),
      }) }));
    });
    await call(viewer, "unsubscribe");

    const action = await remote<{ action: { id: string } }>("createScheduledThreadAction", { ...ref, kind: "turn",
      scheduledFor: Date.now() + 60 * 60_000, displayText: "Scheduled fixture", manualReleaseRequired: true,
      turn: { input: [{ type: "text", text: "Scheduled fixture" }] } });
    await expect(remote("listScheduledThreadActions", { ...ref, projectionProtocol: 2 })).resolves.toMatchObject({ actions: [action.action] });
    await nativeCollection(Pwf3CollectionId.SCHEDULED_ACTIONS, 1);
    await remote("cancelScheduledThreadAction", { id: action.action.id });

    const todo = (operation: string, params: unknown) => call(viewer, "todo", { id, operation, params });
    const initialSeq = await nativeCollection(Pwf3CollectionId.THREAD_TODOS, 0);
    await todo("raisePlan", { ...ref, title: "Fixture to-do", items: ["Verify owner projection"] });
    await expect(todo("listTodos", { ...ref, status: "all" })).resolves.toMatchObject({
      todos: [expect.objectContaining({ title: "Plan: Fixture to-do" })],
    });
    const changedSeq = await nativeCollection(Pwf3CollectionId.THREAD_TODOS, 1);
    expect.soft(changedSeq, viewer + " → " + owner).toBeGreaterThan(initialSeq);
    expect(await nativeCollection(Pwf3CollectionId.THREAD_TODOS, 1)).toBe(changedSeq);
    const parent = await remote<{ threadId: string }>("startThread", { backend: "codex", cwd: work(owner) });
    await expect(remote("setThreadParent", { ...ref, parentThreadId: parent.threadId, parentThreadBackend: "codex" }))
      .resolves.toMatchObject({ parentThreadId: parent.threadId });
    await remote("manageThreadDependencies", { ...ref, action: "create", conditions: [
      { backend: "codex", threadId: parent.threadId, when: "marked_done" },
    ], continuation: "Read the completed fixture prerequisite", deliver: "operator", mode: "all" });
    await expect(remote("manageThreadDependencies", { ...ref, action: "list" })).resolves.toMatchObject({
      dependencies: [expect.objectContaining({ mode: "all" })],
    });
    for (const [collection_id, count] of [[Pwf3CollectionId.WORKSPACE_DIRS, 2], [Pwf3CollectionId.THREAD_TODOS, 1],
      [Pwf3CollectionId.THREAD_DEPENDENCIES, 1], [Pwf3CollectionId.THREAD_SUBAGENTS, 1], [Pwf3CollectionId.THREAD_PRS, 1],
      [Pwf3CollectionId.THREAD_AUDIT_LOGS, 1]] as const) {
      await nativeCollection(collection_id, count);
    }
    await remote("markThreadSeen", ref);
    await wait(async () => expect((await remote<{ turnId?: string }>("resolveActiveTurn", ref)).turnId).toBeUndefined());
    await remote("archiveThread", ref);
    await wait(async () => {
      await expect(remote("getNavigationSelectedDetail", { protocol: 2, ref })).resolves.toMatchObject({ identity: "archived" });
    });
    return ref;
  }

  await exerciseRoutes(exerciseThreadFeatures);
}, 45_000);

topologyTest("relays binary traffic on every PWF3 route and retains terminals across reconnects", async () => {
  const { ids, work, root, call, backend, counters, assertHops, state, converges, directoryRead } = await pairTopology("auto");

  async function exerciseBinary(viewer: Name, owner: Name) {
    const id = ids[owner];
    const { threadId } = await backend<{ threadId: string }>(viewer, owner, "startThread", {
      backend: "codex", cwd: work(owner), executionMode: "auto",
    });
    const ref = { threadId, backend: "codex" };
    const before = viewer === "B" && owner === "D" ? await counters() : undefined;
    const terminal = <T>(operation: string, params: unknown) => call<T>(viewer, "pty", { id, operation, params });
    const { sessionId } = await terminal<{ sessionId: string }>("open", { ...ref, cols: 80, rows: 25 });
    try {
      await terminal("resize", { sessionId, cols: 71, rows: 19 });
      await terminal("input", { sessionId, dataBase64: Buffer.from("printf 'fixture-%s\\n' '雪'; stty size\r").toString("base64") });
      let output = "";
      await wait(async () => {
        for (const event of await call<Array<{ kind: string; params: { sessionId: string; dataBase64?: string } }>>(viewer, "terminalEvents")) {
          if (event.kind === "output" && event.params.sessionId === sessionId && event.params.dataBase64) {
            output += Buffer.from(event.params.dataBase64, "base64").toString("utf8");
          }
        }
        expect(output).toContain("fixture-雪");
        expect(output).toContain("19 71");
      });
    } finally {
      if (before) expect.soft(await call(owner, "resetTerminal", { id: ids[viewer], sessionId })).toBe(false);
      await terminal("close", { sessionId });
    }
    const service = await call<{
      serviceId: string; port: number; name: string; protocol: string; address: string;
      ownerInstanceId: string; backend: string; threadId: string;
    }>(owner, "echo", ref);
    const tcpBefore = before && await counters();
    const view = { ...ref, instanceId: id, viewId: "fixture-view" };
    await expect(call(viewer, "service", { ...view, action: "watch" })).resolves.toMatchObject({
      services: [expect.objectContaining({
        serviceId: service.serviceId,
        name: service.name,
        port: service.port,
        protocol: service.protocol,
        address: service.address,
        ownerInstanceId: service.ownerInstanceId,
        backend: service.backend,
        threadId: service.threadId,
      })],
    });
    try {
      const forwarded = await call<{ forwards: Array<{ localPort: number }> }>(viewer, "service", {
        ...view, action: "connect", serviceId: service.serviceId,
      });
      const bytes = Buffer.from([0, 1, 0x80, 0xff]);
      const socket = createConnection(forwarded.forwards[0].localPort, "127.0.0.1");
      try {
        await expect(new Promise<Buffer>((resolve, reject) => {
          const data: Buffer[] = [];
          socket.on("data", chunk => {
            data.push(chunk);
            const total = Buffer.concat(data);
            if (total.length >= bytes.length) resolve(total);
          });
          socket.once("error", reject);
          socket.setTimeout(4000, () => reject(new Error("Forwarded TCP echo timed out")));
          socket.write(bytes);
        })).resolves.toEqual(bytes);
      } finally {
        socket.destroy();
      }
    } finally {
      await call(viewer, "service", { ...view, action: "leave" });
    }

    if (tcpBefore) await assertHops(tcpBefore, ["2/relay.tcp/plain", "4/3/relay", "4/4/relay"]);
    const markdown = join(work(owner), `read-${viewer}.md`);
    writeFileSync(markdown, "# Fixture file from the owner\n");
    await expect(call(viewer, "pull", { id, params: { path: markdown, thread: ref } })).resolves.toMatchObject({
      content: "# Fixture file from the owner\n",
    });
    const name = `payload-${viewer}-${owner}.bin`;
    const source = join(work(viewer), name);
    const disconnectAtCheckpoint = viewer === "B" && owner === "A";
    // The driver disconnects on the first data ACK. A full frame includes
    // the 16-byte header and 8-byte offset before the acknowledged data.
    const firstAck = 256 * 1024 - 16 - 8;
    const bytes = Buffer.alloc(disconnectAtCheckpoint ? 2_300_000 : 300_000, 0xa5);
    writeFileSync(source, bytes);
    const listenersBefore = (await state(viewer)).peerStatusListeners;
    const transfer = await call<{ path: string; sha256: string; sizeBytes: number; dropped: boolean; resumedFromBytes?: number }>(viewer, "push", {
      id, source, name, disconnectAtCheckpoint,
    });
    expect(transfer).toMatchObject({ sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length });
    if (disconnectAtCheckpoint) expect(transfer).toMatchObject({ dropped: true, resumedFromBytes: firstAck });
    expect((await state(viewer)).peerStatusListeners).toBe(listenersBefore);
    expect(readFileSync(transfer.path).equals(bytes)).toBe(true);
    const { turnId } = await backend<{ turnId: string }>(viewer, owner, "startTurn", { ...ref,
      input: [{ type: "text", text: "Fixture attachment" }, { type: "localFile", path: source, name }] });
    expect(turnId).toBeTruthy();
    const delivered = readFileSync(join(root, owner, "fixture", "received-" + threadId), "utf8");
    expect(delivered).toBe(transfer.sha256);
    const audit = await call<{ events: unknown[] }>(owner, "audit");
    expect(audit.events).toContainEqual(expect.objectContaining({ peerId: ids[viewer], sessionId }));
    if (before) await assertHops(before, ["2/relay.pty/plain", "4/1/relay", "4/2/relay",
      "2/resource.prepare/plain", "2/resource.open/plain", "2/resource.commit/plain",
      "5/2/plain", "5/4/plain"], ["5/1/plain"]);
    return ref;
  }

  const binaryRefs = await exerciseRoutes(exerciseBinary);
  const ptyRef = binaryRefs.get("BA")!;
  const pty = <T>(operation: string, params: unknown) => call<T>("B", "pty", { id: ids.A, operation, params });
  const geometry = { ...ptyRef, cols: 80, rows: 25 };
  const { sessionId: graceSession } = await pty<{ sessionId: string }>("open", geometry);
  const before = (await state("A")).paths.length;
  await call("B", "disconnect");
  await wait(async () => expect((await state("B")).pwf3).toBeUndefined());
  await call("B", "retry", ids.A);
  await wait(async () => expect((await state("A")).paths.slice(before)).toEqual(["/v3/fed/ws"]));
  await converges("B reconnect");
  await expect(pty("snapshot", { sessionId: graceSession })).resolves.toMatchObject({ sessionId: graceSession, status: "running" });
  await pty("input", { sessionId: graceSession, dataBase64: Buffer.from("printf 'after-%s\\n' 'reconnect'\r").toString("base64") });
  let graceOutput = "";
  await wait(async () => {
    for (const event of await call<Array<{ kind: string; params: { sessionId: string; dataBase64?: string } }>>("B", "terminalEvents")) {
      if (event.kind === "output" && event.params.sessionId === graceSession && event.params.dataBase64) {
        graceOutput += Buffer.from(event.params.dataBase64, "base64").toString("utf8");
      }
    }
    expect(graceOutput).toContain("after-reconnect");
  });
  const beforeClose = await counters();
  await pty("close", { sessionId: graceSession });
  const afterClose = await counters();
  for (const method of ["domain.read", "command.dispatch"]) {
    const key = ids.B + "/2/" + method + "/plain";
    expect((afterClose[0][key] ?? 0) - (beforeClose[0][key] ?? 0), method).toBeGreaterThan(0);
  }
  expect((await state("A")).migrations.sort()).toEqual([ids.B, ids.C].sort());

  const usage = () => call<{ heap: number; listeners: number; abort: number }>("B", "usage");
  const baseline = await usage();
  const remote = <T>(operation: string, params: unknown) => call<T>("B", "pty", { id: ids.D, operation, params });
  const { sessionId } = await remote<{ sessionId: string }>("open", { ...binaryRefs.get("BD"), cols: 80, rows: 25 });
  for (let cycle = 0; cycle < 3; cycle++) {
    await call("C", "disconnect");
    await wait(async () => expect((await state("C")).pwf3).toBeUndefined());
    // Recovery must restore the output writer without user input or a manual snapshot.
    const previous = await counters();
    await call("C", "retry", ids.A);
    await converges("relay reconnect " + cycle);
    // The hop counters include rejected requests. A manual snapshot or
    // input can repair a failed rebind, so require its result first.
    await wait(async () => {
      await assertHops(previous, ["2/relay.pty/plain"]);
      expect(await call("B", "terminalEvents")).toContainEqual(expect.objectContaining({
        reattached: true, peerId: ids.D, params: expect.objectContaining({ sessionId }),
      }));
    });
    await remote("input", { sessionId, dataBase64: Buffer.from("echo relay" + cycle + "\r").toString("base64") });
    await wait(() => assertHops(previous, ["2/relay.pty/plain", "4/1/relay"]));
    await expect(remote("snapshot", { sessionId })).resolves.toMatchObject({ sessionId, status: "running" });
    await expect(directoryRead()).resolves.toMatchObject({ ok: true });
  }
  await remote("close", { sessionId });
  // The gateway returns credit only as B does, so D's exit follows the output.
  const last = await remote<{ sessionId: string }>("open", { ...binaryRefs.get("BD"), cols: 80, rows: 25 });
  // The command takes the shell's place, so its last byte is the shell's.
  await remote("input", { sessionId: last.sessionId, dataBase64: Buffer.from("exec head -c 900000 /dev/zero\r").toString("base64") });
  let printed = 0;
  let exited = false;
  // Each wait ends with the next output, however long the whole takes.
  while (!exited) await wait(async () => {
    const before = printed;
    for (const event of await call<Array<{ kind: string; params: { sessionId: string; dataBase64?: string } }>>("B", "terminalEvents")) {
      if (event.params.sessionId !== last.sessionId) continue;
      if (event.kind === "exit") exited = true;
      else if (!exited && event.params.dataBase64) printed += Buffer.from(event.params.dataBase64, "base64").filter(byte => byte === 0).length;
    }
    expect(exited || printed > before).toBe(true);
  });
  expect(printed).toBe(900_000);
  const final = await usage();
  expect(final.listeners).toBe(baseline.listeners);
  expect(final.abort).toBeLessThanOrEqual(baseline.abort + 1);
  expect(final.heap - baseline.heap).toBeLessThan(16 * 1024 * 1024);
  await call("D", "denyWorkspace");
  await expect(call("B", "readCollection", { id: ids.D, ref: binaryRefs.get("BD"),
    request: { collection_id: Pwf3CollectionId.WORKSPACE_DIRS, page_limit: 25 } }))
    .resolves.toMatchObject({ ok: false, error: { code: WireErrorCode.ERR_SCOPE_DENIED } });
}, 45_000);

topologyTest("keeps the paired four-node topology on PWF3 through migration, process replacement and rollback", async () => {
  const {
    root, work, owners, start, replace, ids, ports, upstream, state, call, backend,
    converges, expectPwf3, directoryCapabilities, directoryRead, counters, assertHops,
  } = await pairTopology("legacy");
  await converges("legacy pairing");
  // A loopback invite names the listener's root. Other legacy deployments
  // advertise a custom WebSocket path. Later assertions allow only v3.
  expect(new Set((await state("A")).paths)).toEqual(new Set(["/"]));
  expect(new Set((await state("C")).paths)).toEqual(new Set(["/"]));
  const legacyCapabilities = await directoryCapabilities();

  async function exerciseTurns(phase: string) {
    await exerciseRoutes(async (viewer, owner) => {
      const { threadId } = await backend<{ threadId: string }>(viewer, owner, "startThread", {
        backend: "codex", cwd: work(owner), executionMode: "auto",
      });
      const ref = { threadId, backend: "codex" };
      const suffix = `${phase}-${viewer}-${owner}`;
      const { turnId } = await backend<{ turnId: string }>(viewer, owner, "startTurn", {
        ...ref, queueEntryId: suffix, input: [{ type: "text", text: suffix }],
      });
      expect(turnId).toBeTruthy();
      // Use the provider fixture's saved turn as the completion oracle. Each
      // remote read then has a completed transcript to fetch from its owner.
      await wait(async () => {
        const file = join(root, owner, "fixture", "fixture-threads.json");
        const threads = JSON.parse(readFileSync(file, "utf8")) as Record<string, { turns: Array<{ id: string; status: string }> }>;
        expect(threads[threadId]?.turns.find(turn => turn.id === turnId)?.status, suffix).toBe("completed");
      });
      const read = await backend<{ replay: { lastAssistantMessage?: string } }>(viewer, owner, "readThread", ref);
      expect(read.replay.lastAssistantMessage, suffix).toBe("Fixture result");
      if (phase === "restarted") {
        const matches = await backend<{ results: Array<{ threadId: string }> }>(viewer, owner, "searchThreadContent", {
          searchId: suffix, request: { query: "Fixture result", limit: 100 },
        });
        expect(matches.results.map(row => row.threadId), suffix).toContain(threadId);
      }
      const detail = await backend<{ thread?: { id: string } }>(viewer, owner, "getNavigationSelectedDetail", { protocol: 2, ref });
      expect(detail.thread?.id, suffix).toBe(threadId);
      const projects = await backend<{ directories: Array<{ path: string; key: string }> }>(viewer, owner, "getProjectPage", {});
      const directory = projects.directories.find(directory => directory.path === work(owner));
      expect(directory, suffix).toBeDefined();
      const page = await backend<{ entries: Array<{ row: { ref: { threadId: string } } }> }>(viewer, owner, "getNavigationQueryPage", {
        protocol: 2, consumer: "remote-window", query: { kind: "directory", directoryKey: directory!.key },
      });
      expect(page.entries.map(entry => entry.row.ref.threadId), suffix).toContain(threadId);
    });
  }
  await exerciseTurns("legacy");

  // B and D are upgraded before their gateways. C remains a legacy client
  // when A is upgraded, covering both mixed-mode directions.
  await call("B", "upgrade");
  await call("D", "upgrade");
  expect((await state("B")).pwf3).toBeUndefined();
  expect((await state("D")).pwf3).toBeUndefined();
  await replace("A", ports.A, "auto");
  await wait(async () => expect((await state("A")).listenUrl).toBe(`ws://127.0.0.1:${ports.A}`));
  await call("B", "retry", ids.A);
  await wait(async () => expect((await state("B")).pwf3).toBe(ids.A));
  expect((await state("C")).pwf3).toBeUndefined();
  await replace("C", ports.C, "auto");
  await wait(async () => expect((await state("C")).listenUrl).toBe(`ws://127.0.0.1:${ports.C}`));
  await call("D", "retry", ids.C);
  await expectPwf3();
  await wait(async () => expect(await directoryCapabilities()).toEqual(legacyCapabilities));
  expect((await state("A")).migrations.sort()).toEqual([ids.B, ids.C].sort());
  expect((await state("C")).migrations).toEqual([ids.D]);
  await exerciseTurns("pwf3");
  for (const name of ["B", "C", "D"] as const) {
    await expect(call(name, "readCollection", { id: ids[upstream[name]],
      request: { collection_id: Pwf3CollectionId.PEER_DIRECTORY, scope_params: null, page_limit: 25 } }))
      .resolves.toMatchObject({ ok: true });
  }
  // Reverse the stored grant order. The owner should visit it once at
  // admission and once after projection, independent of advertising order.
  const advertised = FEDERATION_CAPABILITIES.slice(0, 32);
  await call("D", "measureCapabilities", { source: ids.B, advertised, granted: [...advertised].reverse() });
  try {
    await expect(directoryRead()).resolves.toMatchObject({ ok: true });
  } finally {
    const reads = await call<number>("D", "capabilityReads");
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(2 * advertised.length);
  }
  const beforeRead = await counters();
  // B → A → C → D has no end-to-end version for desktop directory metadata.
  await expect(directoryRead()).resolves.toMatchObject({ ok: true, firstKeys: [1, 2, 3, 4, 5] });
  await assertHops(beforeRead, ["2/collection.read/plain"]);
  await call("D", "holdRead", ids.B);
  const pending = call("B", "cancellableRead", { id: ids.D,
    request: { collection_id: Pwf3CollectionId.PEER_DIRECTORY, scope_params: null, page_limit: 25 } });
  await wait(async () => expect(await call("D", "blocked")).toBe("started"));
  await call("B", "cancel");
  await expect(pending).resolves.toMatchObject({ ok: false, error: { code: WireErrorCode.ERR_CANCELLED } });
  await wait(async () => expect(await call("D", "blocked")).toBe("cancelled"));
  await assertHops(beforeRead, ["2/4/plain"]);

  const { threadId: durableThreadId } = await backend<{ threadId: string }>("D", "A", "startThread", {
    backend: "codex", cwd: work("A"), executionMode: "auto",
  });
  const submission: SubmitDurableTurnRequest = {
    clientRequest: { version: 1, id: "61d449db-b067-4e51-a408-a5a9763767db", createdAt: Date.now(), payloadHash: "" },
    request: { backend: "codex", threadId: durableThreadId, input: [{ type: "text", text: "Durable fixture" }] },
  };
  submission.clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest(ids.A, submission)).digest("hex");
  const receipt = await backend<DurableTurnReceipt>("D", "A", "submitTurnRequest", submission);
  expect(receipt.nativePayloadHash).toMatch(/^[a-f0-9]{64}$/);
  expect(receipt.payloadHash).toBe(submission.clientRequest.payloadHash);
  const receiptKey = { id: receipt.id, threadId: durableThreadId, backend: "codex" };
  await wait(async () => {
    await expect(backend("D", "A", "getTurnRequest", receiptKey)).resolves.toMatchObject({ state: "completed" });
  });


  // Replace C while D stays online, then replace A while B and C stay online.
  // This also exercises restoration of D's route across each failure boundary.
  await replace("C", ports.C);
  await wait(async () => expect((await state("C")).listenUrl).toBe(`ws://127.0.0.1:${ports.C}`));
  await call("D", "retry", ids.C);
  await converges("C replacement");
  await expect(directoryRead()).resolves.toMatchObject({ ok: true });
  expect((await state("C")).paths).toEqual(["/v3/fed/ws"]);
  const cBeforeA = (await state("C")).paths.length;
  await replace("A", ports.A);
  await wait(async () => expect((await state("A")).listenUrl).toBe(`ws://127.0.0.1:${ports.A}`));
  await call("B", "retry", ids.A);
  await call("C", "retry", ids.A);
  await converges("A replacement");
  expect((await state("A")).paths).toEqual(["/v3/fed/ws", "/v3/fed/ws"]);
  expect((await state("C")).paths).toHaveLength(cBeforeA);

  await Promise.all(names.map(name => owners.get(name)!.close()));
  await start("A");
  await start("C");
  await Promise.all([start("B"), start("D")]);
  await converges("full process replacement");
  await wait(async () => expect(await directoryCapabilities()).toEqual(legacyCapabilities));
  for (const name of ["B", "C", "D"] as const) expect((await state(name)).pwf3).toBe(ids[upstream[name]]);
  for (const [gateway, peerCount] of [["A", 2], ["C", 1]] as const) {
    const snapshot = await state(gateway);
    expect(snapshot.paths).toEqual(Array.from({ length: peerCount }, () => "/v3/fed/ws"));
    expect(snapshot.migrations).toEqual([]);
    for (const direct of Object.values(snapshot.direct)) expect(direct).toMatchObject({ checkout: 2, barrier: true });
  }
  await expect(backend("D", "A", "getTurnRequest", receiptKey)).resolves.toMatchObject({
    payloadHash: receipt.payloadHash, nativePayloadHash: receipt.nativePayloadHash,
  });
  await expect(backend("D", "A", "submitTurnRequest", submission)).resolves.toMatchObject({
    state: "completed", queueEntryId: receipt.queueEntryId, acceptedAt: receipt.acceptedAt, nativePayloadHash: receipt.nativePayloadHash,
  });
  const quiet = await Promise.all(names.map(async name => (await state(name)).directoryFrames));
  await exerciseTurns("restarted");
  expect(await Promise.all(names.map(async name => (await state(name)).directoryFrames))).toEqual(quiet);

  const beforeRollback = (await state("C")).paths.length;
  await replace("D", undefined, "force_legacy");
  // C can serve both listeners. D can still use C on /, and B reaches C
  // via A on v3. Neither side can relay through C across the two protocols.
  await converges("explicit rollback", true);
  for (const viewer of ["D", "B"] as const) {
    await expect(backend(viewer, "C", "getProjectPage", {})).resolves.toHaveProperty("directories");
  }
  await expect(backend("D", "A", "getTurnRequest", receiptKey)).rejects.toThrow();
  await expect(backend("B", "D", "getProjectPage", {})).rejects.toThrow();
  expect((await state("D")).pwf3).toBeUndefined();
  expect((await state("C")).paths.slice(beforeRollback)).toEqual(["/"]);
  await replace("D", undefined, "auto");
  await converges("return to auto after rollback");
  expect((await state("D")).pwf3).toBe(ids.C);
  expect((await state("C")).paths.slice(beforeRollback)).toEqual(["/", "/v3/fed/ws"]);
  expect((await state("C")).migrations).toEqual([]);
}, 45_000);

topologyTest("requires explicit Settings recovery after an independent gateway rollback", async () => {
  const { call, replace, state, ports, ids, backend } = await pairTopology("auto");
  const health = (name: Name) => call<FederationHealthStatus>(name, "health");
  const configure = (protocolMode: "legacy" | "auto") => call("B", "configure", { protocolMode });
  expect(await call("B", "shells")).toBe(true);
  await replace("A", ports.A, "force_legacy");
  await wait(async () => {
    expect((await state("A")).paths).toContain("/v3/fed/ws");
    expect((await health("B")).gatewayProtocol).toEqual({
      state: "native_unavailable", refusal: "migration_pinned",
    });
  });
  expect((await state("A")).paths).not.toContain("/");
  await configure("legacy");
  const recovered = { state: "explicit_legacy_override", negotiated: "legacy" };
  await wait(async () => expect((await health("B")).gatewayProtocol).toEqual(recovered));
  await replace("B");
  await wait(async () => expect((await health("B")).gatewayProtocol).toEqual(recovered));
  expect((await state("A")).paths.filter(path => path === "/")).toHaveLength(2);
  await expect(backend("B", "A", "getProjectPage", {})).resolves.toHaveProperty("directories");
  await configure("auto");
  await wait(async () => expect((await health("B")).gatewayProtocol?.state).toBe("native_unavailable"));
  await call("A", "configure", { allowRemoteShells: false });
  await replace("A", ports.A, "auto");
  await wait(async () => expect((await health("B")).gatewayProtocol).toEqual({
    state: "native_required", negotiated: "pwf3",
  }));
  expect((await state("B")).pwf3).toBe(ids.A);
  expect(await call("B", "shells")).toBe(false);
  expect((await state("A")).paths).not.toContain("/");
  await expect(backend("B", "A", "getProjectPage", {})).resolves.toHaveProperty("directories");
}, 30_000);

topologyTest("keeps authenticated links visible across telemetry loss and reconnect", async () => {
  const { call, ids, state, replace, ports } = await pairTopology("auto");
  const health = (name: Name) => call<FederationHealthStatus>(name, "health");
  for (const name of ["A", "B"] as const) await call(name, "noObserver", name === "A");
  const check = async () => {
    for (const [name, id, direction] of [["A", ids.B, "incoming"], ["B", ids.A, "outgoing"]] as const) {
      const snapshot = await health(name);
      expect(snapshot.activeConnections?.filter(c => c.peerId === id)).toMatchObject([{ direction, protocol: "pwf3" }]);
      expect(snapshot.peers.find(p => p.id === id)).toMatchObject({ protocolVersion: 3, transportProtocol: "pwf3" });
      const telemetry = await call<{ peers: { peerId: string }[] }>(name, "telemetry");
      expect(telemetry.peers.find(p => p.peerId === id)).toMatchObject({ protocol: "pwf3", direction });
    }
  };
  await check();
  await call("B", "disconnect");
  await wait(async () => expect((await state("B")).pwf3).toBe(ids.A));
  await wait(check);
  expect((await health("B")).peers.find(p => p.id === ids.C)?.transportProtocol).toBeUndefined();
  // The directory that says who relays arrives after the link itself.
  await wait(async () => expect((await health("B")).peers.find(p => p.id === ids.C)?.viaPeerId).toBe(ids.A));
  // A named relay is always a direct connection, and a direct peer names none.
  for (const name of ["A", "B"] as const) {
    const { activeConnections, peers } = await health(name);
    const linked = new Set(activeConnections?.map(c => c.peerId));
    for (const peer of peers) if (peer.viaPeerId) expect([linked.has(peer.viaPeerId), linked.has(peer.id)]).toEqual([true, false]);
  }
  await replace("C", ports.C, "force_legacy");
  await wait(async () => {
    const links = (await health("A")).activeConnections;
    expect(links?.find(c => c.peerId === ids.C)).toMatchObject({ protocol: "legacy" });
    expect(links?.find(c => c.peerId === ids.B)).toMatchObject({ protocol: "pwf3" });
  });
}, 30_000);
