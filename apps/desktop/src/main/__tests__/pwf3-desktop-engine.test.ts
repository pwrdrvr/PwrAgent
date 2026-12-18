import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { THREAD_FILE_MIME } from "../app-server/thread-file-delivery";
import { bindDesktopEngine, DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";

type Host = Parameters<typeof bindDesktopEngine>[2];
const thread = { backend: "codex", threadId: "t" } as const;
const target = { kind: "thread", thread } as const;
const bytes = Buffer.from([0, 0xff, 12, 235]);
const signal = new AbortController().signal;

async function network(routed: boolean) {
  const root = mkdtempSync(join(tmpdir(), "pwf3-engine-"));
  const db = StateDb.open(join(root, "db"));
  attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
  const methods: string[] = [];
  const received = vi.fn(async () => true);
  const submitTurn = vi.fn(async (_request: { input: { text: string; data: string }[] }) => ({ status: "started", turnId: "next" }));
  const renameThread = vi.fn();
  const legacy = vi.fn(() => { throw new Error("Unexpected legacy traffic"); });
  const close: (() => void)[] = [];
  onTestFinished(() => {
    for (const dispose of close) dispose();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  function node(local: string) {
    const policy = new ProductionPolicy();
    const carrier = policy.build({
      readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    } as Parameters<typeof policy.build>[0], local, root, [], pin => pin)!;
    const { privateKey } = generateKeyPairSync("ed25519");
    const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
    const identity = { id: local, scopes: 4095n, key, sign: (data: Uint8Array) => sign(null, data, privateKey) };
    const caps: FederationCapability[] = [
      "gateway_relay", "thread_navigation", "thread_detail", "turn_control", "remote_project_management_v1",
      "federated_search", "turn_input_blobs", "messaging_route", "messaging_files", "file_pull", "file_push",
    ];
    const permissions = { filePull: true, filePush: false, portForwarding: false, remoteShells: false };
    const routes = new Map<string, string>();
    type Listener = Parameters<Host["desktop"]["registry"]["onEvent"]>[0];
    const listeners = new Set<Listener>();
    const desktop = {
      inbox: join(root, local, "inbox"), store: new SqliteCommandReceiptStore(db),
      registry: {
        renameThread, submitTurn, onEvent: (fn: Listener) => { listeners.add(fn); return () => listeners.delete(fn); },
        getActiveTurnForThread: () => ({ turnId: "active" }),
        resolveThread: async () => ({ id: "t", source: "codex", linkedDirectories: [{ path: root }] }),
        readThread: async () => ({
          ...thread, replay: { entries: [{ id: "msg", type: "message", text: "needle", role: "assistant", turn: { id: "old" } }],
            messages: [], pagination: { hasPreviousPage: false } },
        }),
      },
      receiveAttachment: received,
    } as unknown as Host["desktop"];
    // The viewer created this thread before switching to a gateway.
    if (local === "owner") {
      mkdirSync(join(root, local));
      const name = createHash("sha256").update(JSON.stringify([thread.backend, thread.threadId])).digest("hex");
      writeFileSync(join(root, local, name), "viewer");
    }
    const engine = bindDesktopEngine(policy, carrier, {
      desktop, originRoot: join(root, local), directory: () => [], resourceCheckoutProtocol: () => undefined,
      full: () => true, capabilities: () => caps, permissions: () => permissions,
      routing: { local, next: peer => routes.get(peer), revoked: () => false,
        source: (peer, via) => routes.get(peer) === via ? caps : undefined },
      callbacks: () => ({ onEnvelope: legacy }), connected() {}, disconnected() {},
      todos: async () => [], dependencies: async () => [], commit: legacy,
      services: () => ({} as ReturnType<Host["services"]>), pty: () => undefined, output: legacy,
    });
    close.push(() => engine.dispose());
    return { identity, engine, carrier, routes, permissions, listeners };
  }

  type Node = ReturnType<typeof node>;
  async function link(a: Node, b: Node) {
    function connect(here: Node, there: Node, remote: () => Session, dial = false) {
      here.routes.set(there.identity.id, there.identity.id);
      return new Session({
        pause() {}, resume() {}, close() {},
        write(data, done) { queueMicrotask(() => { remote().receive(data); done(); }); },
      }, {
        ...here.carrier, identity: here.identity, pins: () => [there.identity], scopes: 4095n, receiveScopes: 4095n,
        async handle(frame, abort, session) {
          if (frame.lane === 3) methods.push(here.identity.id + ":" + frame.frameType);
          if (frame.lane === 2 && frame.frameType === 1) methods.push(String(body(frame.payload).get(1)));
          await here.carrier.handle(frame, abort, session);
        },
        ready(session) {
          if (dial) here.carrier.adaptClient!(session, { onEnvelope: legacy });
          here.carrier.ready!(session);
        },
      }, dial ? there.identity : undefined);
    }
    const server: Session = connect(b, a, () => client);
    const client: Session = connect(a, b, () => server, true);
    await new Promise<void>(resolve => setImmediate(resolve));
    return { server, client, pin: a.identity, send: vi.spyOn(client, "sendStream") };
  }
  const viewer = node("viewer");
  const owner = node("owner");
  const gateway = routed ? node("gateway") : undefined;
  const last = await link(gateway ?? viewer, owner);
  const first = gateway ? await link(viewer, gateway) : last;
  if (gateway) {
    viewer.routes.set("owner", "gateway");
    owner.routes.set("viewer", "gateway");
  }
  const native = () => viewer.engine.client("owner");
  const backend = new DesktopRemoteBackend(native, () => [], new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: legacy,
  }), async response => response);
  resetPwf3Telemetry();
  return { backend, client: native()!, root, first, last, owner, methods, received, submitTurn, renameThread, legacy };
}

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
  expect(telemetry.innerMethods).toEqual({});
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
