import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as wait } from "node:timers/promises";
import type { FederationCapability, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { decodeFederationInvite, encodeFederationInvite } from "../src/federation-enrollment";
import { generateFederationIdentityKeyPair } from "../src/federation-identity";
import { connectFederationClient } from "../src/federation-transport";
import { authorizeOAuth } from "./oauth";

type Status = { boot: string; online: number; frames: number; storage: Record<string, number> };
type OutpostHealth = { instanceId: string; peers: Array<{ id: string; status: string }> };
type Replay = { replay: { messages: unknown[]; pagination: { previousCursor?: string } } };

const protocolVersion = 1;
const capabilities: FederationCapability[] = [
  "thread_navigation", "thread_detail", "gateway_relay", "event_subscriptions", "transport_brotli",
];

function peer(id = randomUUID()) {
  return { peerInstanceId: id, label: id, ...generateFederationIdentityKeyPair() };
}

type Client = Awaited<ReturnType<typeof connectFederationClient>>;

async function connect(invite: string, identity: ReturnType<typeof peer>, mode: "enroll" | "reconnect" = "enroll") {
  const pin = decodeFederationInvite(invite);
  assert.equal(pin.transport, "hosted-wss");
  const inbox: FederationProtocolEnvelope[] = [];
  let close: number | undefined;
  const client = await connectFederationClient({
    ...identity, url: pin.gatewayUrl, gatewayInstanceId: pin.gatewayInstanceId,
    gatewayPublicKeyPem: pin.gatewayPublicKeyPem,
    mode, inviteToken: mode === "enroll" ? pin.token : undefined, capabilities, connectTimeoutMs: 3000,
    onEnvelope: envelope => inbox.push(envelope),
    onClose: info => { close = info?.code ?? 0; },
  });
  return { client, inbox, close: () => close, id: identity.peerInstanceId };
}

function send(client: Client, sourceInstanceId: string, targetInstanceId: string, message: object, id = randomUUID()) {
  client.sendEnvelope({ id, protocolVersion, sourceInstanceId, targetInstanceId, createdAt: Date.now(),
    ...message } as FederationProtocolEnvelope);
  return id;
}

async function until<T>(find: () => T | undefined | false, message: string): Promise<T> {
  const stop = Date.now() + 5000;
  while (Date.now() < stop) {
    const value = find();
    if (value !== undefined && value !== false) return value;
    await wait(10);
  }
  throw new Error(message);
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

test("OAuth grants are scoped to the relay resource, tenant, expiry, and action", async () => {
  const endpoint = "https://relay.example/federation/acme";
  const request = new Request(endpoint, { headers: { Authorization: "Bearer fixture-opaque-token" } });
  const validGrant = { active: true, exp: Math.ceil(Date.now() / 1000) + 60, resource: endpoint,
    federation: "acme", scope: "federation:enroll:read" };
  const auth = (overrides: object = {}, action = "invite", scope: "read" | "owner" = "read") =>
    authorizeOAuth({
      fetch: async (_url: string, options: RequestInit) => {
        assert.equal(new Headers(options.headers).get("Authorization"), "Bearer fixture-opaque-token");
        return Response.json({ ...validGrant, ...overrides });
      },
    } as unknown as Fetcher, request, "acme", endpoint, action, scope);
  assert.equal(await auth(), true);
  assert.equal(await auth({ active: false }), false);
  assert.equal(await auth({ exp: 1 }), false);
  assert.equal(await auth({ federation: "other" }), false);
  assert.equal(await auth({ resource: "https://console.example/mcp" }), false);
  assert.equal(await auth({}, "invite", "owner"), false);
  assert.equal(await auth({}, "revoke"), false);
});

test("native clients authenticate, route scoped reads and events, hibernate and reconnect in workerd", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "pwragent-relay-"));
  const outposts: Array<() => Promise<void>> = [];
  const port = await freePort();
  const gatewayPort = await freePort();
  const echo = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(echo, "listening");
  t.after(() => { for (const socket of echo.clients) socket.terminate(); echo.close(); });
  echo.on("connection", socket => socket.on("message", (data, binary) => socket.send(data, { binary })));
  const echoAddress = echo.address();
  assert.ok(echoAddress && typeof echoAddress !== "string");
  const origin = `https://127.0.0.1:${port}`;
  const cert = path.join(directory, "localhost.pem");
  const key = path.join(directory, "localhost.key");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const defaults = getCACertificates("default");
  setDefaultCACertificates([...defaults, await readFile(cert, "utf8")]);
  t.after(() => setDefaultCACertificates(defaults));
  const admin = randomBytes(32).toString("base64url");
  const otherAdmin = randomBytes(32).toString("base64url");
  const digest = (token: string) => createHash("sha256").update(token).digest("hex");
  const envFile = path.join(directory, "test.env");
  await writeFile(envFile, `RELAY_ORIGIN=${origin}\nRELAY_ADMINS='${JSON.stringify({ alpha: digest(admin), beta: digest(otherAdmin) })}'\n`, { mode: 0o600 });
  const relayConfig = path.join(directory, "wrangler.relay.json");
  const oauthConfig = path.join(directory, "wrangler.oauth.json");
  const oauthFixture = path.join(directory, "oauth-fixture.mjs");
  const checkedInConfig = JSON.parse(await readFile("packages/federation/relay/wrangler.jsonc", "utf8"));
  await writeFile(relayConfig, JSON.stringify({
    ...checkedInConfig, main: path.resolve("packages/federation/relay/worker.ts"),
    vars: { RELAY_TENANTS: "oauth-test", RELAY_NATIVE_ORIGINS: JSON.stringify({
      gateway: `http://127.0.0.1:${gatewayPort}`, echo: `http://127.0.0.1:${echoAddress.port}`,
    }) },
    services: [{ binding: "RELAY_OAUTH", service: "relay-oauth-test" }],
  }));
  await writeFile(oauthConfig, JSON.stringify({ name: "relay-oauth-test", main: oauthFixture,
    compatibility_date: checkedInConfig.compatibility_date }));
  await writeFile(oauthFixture, `export default { fetch(request) {
    return Response.json({ active: request.headers.get("Authorization") === "Bearer fixture-opaque-token",
      exp: Math.ceil(Date.now() / 1000) + 60, resource: ${JSON.stringify(origin + "/federation/oauth-test")},
      federation: "oauth-test", scope: "federation:enroll:read" });
  } };`);
  const wrangler = process.env.RELAY_WRANGLER ?? "wrangler";
  let processLog = "";
  const start = async () => {
    const child = spawn(wrangler, ["dev", "--config", relayConfig, "--config", oauthConfig,
      "--local", "--local-protocol", "https", "--https-key-path", key, "--https-cert-path", cert, "--ip", "127.0.0.1", "--port", String(port), "--persist-to", directory,
      "--env-file", envFile], { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] });
    child.on("error", error => { processLog += error.message; });
    for (const output of [child.stdout, child.stderr]) {
      output.on("data", data => { processLog = (processLog + String(data)).slice(-6000); });
    }
    try {
      await until(() => processLog.includes("Ready on") || undefined, "Wrangler did not start");
      return child;
    } catch {
      child.kill();
      throw new Error(processLog, { cause: "Wrangler startup timeout" });
    }
  };
  const stop = async (child: ReturnType<typeof spawn>) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    child.kill("SIGTERM");
    await done;
  };
  let worker = await start();
  t.after(async () => {
    try { await Promise.all(outposts.map(close => close())); }
    finally { await stop(worker); await rm(directory, { recursive: true, force: true }); }
  });
  const forwardUrl = origin.replace("https:", "wss:") + "/native";
  assert.equal((await fetch(origin + "/native/gateway")).status, 404);
  const unknown = new WebSocket(forwardUrl + "/unknown");
  await assert.rejects(once(unknown, "open", { signal: AbortSignal.timeout(5000) }), /404/);

  const directAddress = `ws://127.0.0.1:${echoAddress.port}`;
  for (const bytes of [1024, 512 * 1024, 4 * 1024 * 1024]) {
    const payload = randomBytes(bytes);
    const measurements = [];
    for (const url of [directAddress, forwardUrl + "/echo"]) {
      const socket = new WebSocket(url);
      try {
        await once(socket, "open", { signal: AbortSignal.timeout(5000) });
        const samples = [];
        // Transfer more than the scoped relay's lifetime cap on each large run.
        for (let count = 0; count < 20; count++) {
          const at = performance.now();
          const echoed = once(socket, "message", { signal: AbortSignal.timeout(5000) });
          socket.send(payload);
          const [response, binary] = await echoed;
          assert.equal(binary, true);
          assert.ok(payload.equals(response));
          samples.push(performance.now() - at);
        }
        samples.sort((a, b) => a - b);
        measurements.push({ p50: samples[9], p95: samples[18] });
      } finally {
        socket.terminate();
      }
    }
    t.diagnostic(JSON.stringify({ scenario: "binary echo RTT (ms)", bytes, direct: measurements[0], forwarded: measurements[1] }));
  }

  let http = 0;
  const request = (action: string, token = admin, tenant = "alpha") => {
    http++;
    return fetch(`${origin}/federation/${tenant}?action=${action}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` },
    });
  };
  const json = async <T>(action: string, token = admin, tenant = "alpha") => {
    const response = await request(action, token, tenant);
    assert.equal(response.status, 200, processLog);
    return await response.json() as T;
  };
  assert.equal((await request("invite", admin, "beta")).status, 403);
  assert.equal((await request("invite", admin, "unknown")).status, 404);
  const oauthToken = "fixture-opaque-token";
  assert.equal((await request("invite&scope=owner", oauthToken, "oauth-test")).status, 403);
  assert.equal((await request("invite", oauthToken, "alpha")).status, 403);
  const oauthInvite = (await json<{ invite: string }>("invite", oauthToken, "oauth-test")).invite;
  const oauthPeer = await connect(oauthInvite, peer());
  oauthPeer.client.close();
  const inviteA = (await json<{ invite: string }>("invite")).invite;
  const inviteB = (await json<{ invite: string }>("invite&scope=browse")).invite;
  const hosted = decodeFederationInvite(inviteA);
  assert.throws(() => decodeFederationInvite(encodeFederationInvite({
    ...hosted, gatewayUrl: hosted.gatewayUrl.replace("wss:", "ws:"),
  })), /pinned WSS/);
  assert.throws(() => decodeFederationInvite(encodeFederationInvite({
    ...hosted, gatewayEndpoints: [hosted.gatewayUrl, "wss://other.example/"],
  })), /pinned WSS/);
  const alice = peer();
  const bob = peer();
  let a = await connect(inviteA, alice);
  let b = await connect(inviteB, bob);
  const reply = async (client: typeof a, id: string) => until(() => client.inbox.find(envelope =>
    (envelope.kind === "response" || envelope.kind === "error") && envelope.requestId === id), "Missing RPC reply");
  const forwarded = (client: typeof a, id: string) => until(() => client.inbox.find(envelope => envelope.id === id), "Missing forward");
  const fromA = (method: string, params: unknown, fields = {}) =>
    send(a.client, a.id, b.id, { kind: "request", method, params, ...fields });

  await until(() => a.inbox.find(e => e.kind === "notification" && e.method === "federation.peerDirectoryPage"
    && JSON.stringify(e.params).includes(b.id)), "Missing peer presence");
  const checkNativeRead = async (method: string, params: object, result: unknown) => {
    const id = fromA(method, params);
    const envelope = await forwarded(b, id);
    assert.equal(envelope.hopCount, 1);
    assert.ok(envelope.deadlineAt! <= Date.now() + 30_000);
    send(b.client, b.id, a.id, { kind: "response", requestId: id, result });
    const response = await reply(a, id);
    assert.equal(response.kind, "response");
    assert.deepEqual(response.result, result);
    return envelope;
  };

  const startAt = performance.now();
  const before = await json<Status>("status");
  await checkNativeRead("backend.getNavigationQueryPage", {}, ["thread-b"]);
  const page = await checkNativeRead("backend.readThread", { threadId: "thread-b", limit: 1 }, { turns: ["last"], next: "page-2" });
  assert.equal(page.kind, "request");
  assert.equal((page.params as { viewOnly: boolean }).viewOnly, true);
  await checkNativeRead("backend.readThread", { threadId: "thread-b", limit: 1, before: "page-2" }, { turns: ["first"] });
  const active = await json<Status>("status");
  t.diagnostic(JSON.stringify({ scenario: "active read batch", workerRequests: 2, objectHttp: 2,
    objectMessages: active.frames - before.frames, elapsedMs: Math.round(performance.now() - startAt), storageBefore: before.storage, storageAfter: active.storage }));

  const denied = async (client: typeof a, id: string, code: string) => {
    const error = await reply(client, id);
    assert.equal(error.kind, "error");
    assert.equal(error.error.code, code);
  };
  await denied(a, fromA("backend.startTurn", {}), "capability_denied");
  await denied(a, fromA("backend.readThread", { threadId: "thread-b" }), "invalid_request");
  await denied(a, fromA("backend.resolveThread", {}, { deadlineAt: Date.now() - 1000 }), "deadline_exceeded");
  await denied(b, send(b.client, b.id, a.id,
    { kind: "request", method: "backend.readThread", params: { threadId: "thread-a", limit: 1 } }), "capability_denied");
  await assert.rejects(connect(inviteA, peer()), /missing_invite/);
  await assert.rejects(connect(inviteA, { ...alice, ...generateFederationIdentityKeyPair() }, "reconnect"), /bad_signature/);
  const other = await connect((await json<{ invite: string }>("invite", otherAdmin, "beta")).invite, peer());
  await denied(other, send(other.client, other.id, b.id,
    { kind: "request", method: "backend.resolveThread", params: {} }), "target_unavailable");

  const sent = a.inbox.length;
  send(b.client, b.id, a.id, { kind: "response", requestId: randomUUID(), result: "unsolicited" });
  const subscription = send(a.client, a.id, b.id, { kind: "notification", method: "federation.eventSubscription",
    params: { eventClasses: ["transcript", "navigation"], threadSelection: { kind: "all" } } });
  const subscribed = await until(() => b.inbox.find(e => e.kind === "notification" && e.method === "federation.eventSubscription"), subscription);
  assert.equal(subscribed.kind, "notification");
  assert.deepEqual((subscribed.params as { eventClasses: string[] }).eventClasses, ["navigation"]);
  const event = () => send(b.client, b.id, a.id, { kind: "notification", method: "backend.event",
    params: { backend: "codex", notification: { method: "navigation/invalidated", params: {} } } });
  await forwarded(a, event());
  assert.ok(a.inbox.slice(sent).every(e => e.kind !== "response"));

  const idle = await json<Status>("status");
  const idleStart = performance.now();
  await wait(16_000); // Cross both the eviction threshold and the native RFC ping interval.
  const wake = await json<Status>("status");
  assert.notEqual(wake.boot, idle.boot, "The object must actually hibernate");
  assert.equal(wake.online, 2);
  assert.equal(wake.frames, 0);
  assert.deepEqual(wake.storage, idle.storage);
  t.diagnostic(JSON.stringify({ scenario: "idle", elapsedMs: Math.round(performance.now() - idleStart),
    workerRequests: 0, objectHttp: 0, objectMessages: 0, storage: wake.storage }));
  await forwarded(a, event());

  const pending = fromA("backend.resolveThread", { threadId: "was-in-flight" });
  await forwarded(b, pending);
  b.client.close();
  await until(() => a.inbox.at(-1)?.kind === "notification" && !JSON.stringify(a.inbox.at(-1)).includes(b.id), "Missing disconnect presence");
  await denied(a, pending, "target_unavailable");
  b = await connect(inviteB, bob, "reconnect");
  await until(() => b.inbox.find(e => e.kind === "notification" && e.method === "federation.eventSubscription"), "Missing subscription after reconnect");
  await forwarded(a, event());

  // The reference model is the last viewer selection. A response sent on the
  // same owner socket after each event is a barrier for forwarded events.
  const specs = ["alpha", "beta", undefined] as const;
  const verifySelection = async (selection: string | undefined, changed: string, label: string) => {
    send(a.client, a.id, b.id, { kind: "notification", method: "federation.eventSubscription",
      params: { eventClasses: selection ? ["navigation"] : [],
        threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: selection }] } } });
    const barrier = fromA("backend.resolveThread", { threadId: "barrier" });
    await forwarded(b, barrier);
    const id = send(b.client, b.id, a.id, { kind: "notification", method: "backend.event",
      params: { backend: "codex", notification: { method: "navigation/invalidated", params: { threadId: changed } } } });
    send(b.client, b.id, a.id, { kind: "response", requestId: barrier, result: true });
    await reply(a, barrier);
    assert.equal(a.inbox.some(envelope => envelope.id === id), selection === changed, label);
  };
  // Reduced counterexample when a relay checks the subscriber but skips its selection.
  await verifySelection("alpha", "beta", "Sparse subscription refused an unrelated thread event");
  let seed = Number(process.env.RELAY_MODEL_SEED ?? 9329);
  const steps = Number(process.env.RELAY_MODEL_STEPS ?? 18);
  for (let step = 0; step < steps; step++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    await verifySelection(specs[seed % specs.length], (seed >>> 12) % 2 === 0 ? "alpha" : "beta",
      `selection oracle at step ${step}, state ${seed}`);
  }

  // Vary topology independently of request and transcript sizes.
  const extras: typeof a[] = [];
  for (const peers of [2, 4, 8]) {
    while (extras.length < peers - 2) {
      extras.push(await connect((await json<{ invite: string }>("invite&scope=owner")).invite, peer()));
    }
    const baseline = await json<Status>("status");
    assert.equal(baseline.online, peers);
    const offsets = extras.map(client => client.inbox.length);
    await checkNativeRead("backend.resolveThread", { threadId: "scaling" }, { threadId: "scaling" });
    const after = await json<Status>("status");
    assert.equal(after.frames - baseline.frames, 2);
    assert.deepEqual(after.storage, baseline.storage);
    assert.ok(extras.every((client, index) => client.inbox.slice(offsets[index])
      .every(envelope => envelope.kind !== "request" && envelope.kind !== "response")));
    t.diagnostic(JSON.stringify({ scenario: "targeted RPC", peers, inboundMessages: 2, forwards: 2, unrelatedForwards: 0 }));
  }
  for (const extra of extras) extra.client.close();
  send(a.client, a.id, b.id, { kind: "request", method: "backend.resolveThread", params: { oversized: "a".repeat(512 * 1024) } });
  await until(() => a.close() === 1009 || undefined, "Oversized frame did not close the sender");

  await stop(worker);
  processLog = "";
  worker = await start();
  a = await connect(inviteA, alice, "reconnect");
  b = await connect(inviteB, bob, "reconnect");
  await checkNativeRead("backend.readThread", { threadId: "thread-b", limit: 1 }, { turns: ["after restart"] });
  await json(`revoke&peer=${b.id}`);
  const { members } = await json<{ members: Array<{ id: string; revoked: boolean; online: boolean }> }>("members");
  assert.deepEqual(members.find(member => member.id === b.id), {
    id: b.id, scope: "browse", revoked: true, contained: false, online: false,
  });
  await until(() => b.close() === 4002 || undefined, "Revocation did not close the socket");
  await assert.rejects(connect(inviteB, bob, "reconnect"), /revoked_peer/);

  send(a.client, b.id, other.id, { kind: "request", method: "backend.resolveThread", params: {} });
  await until(() => a.close() === 1008 || undefined, "Spoofed source was not closed");
  other.client.close();
  t.diagnostic(`Local HTTP admin attempts: ${http}`);

  if (process.env.RELAY_TEST_OUTPOSTS === "1") {
    const owner = await startOutpost(directory, "owner", cert);
    outposts.push(owner.stop);
    const viewer = await startOutpost(directory, "viewer", cert);
    outposts.push(viewer.stop);
    await owner.call("join", (await json<{ invite: string }>("invite&scope=owner")).invite);
    await viewer.call("join", (await json<{ invite: string }>("invite")).invite);
    const ownerId = (await owner.call<OutpostHealth>("status")).instanceId;
    const viewerId = (await viewer.call<OutpostHealth>("status")).instanceId;
    await poll(async () => (await viewer.call<OutpostHealth>("status")).peers
      .some(row => row.id === ownerId && row.status === "connected"));
    await poll(async () => (await owner.call<OutpostHealth>("status")).peers
      .some(row => row.id === viewerId && row.status === "connected"));
    await viewer.call("subscribe", ownerId);
    const thread = await owner.call<{ threadId: string }>("start");
    await poll(async () => (await viewer.call<unknown[]>("events")).some(event =>
      JSON.stringify(event).includes("navigation/invalidated") && JSON.stringify(event).includes(ownerId)));
    await poll(async () => JSON.stringify(await viewer.call("discover", ownerId)).includes(thread.threadId));
    const first = await viewer.call<Replay>("read", { ...thread, owner: ownerId });
    const before = first.replay.pagination.previousCursor;
    assert.ok(before, "Native owner should provide a cursor");
    const second = await viewer.call<Replay>("read", { ...thread, owner: ownerId, before });
    assert.match(JSON.stringify(first.replay.messages), /Fixture result/);
    assert.match(JSON.stringify(second.replay.messages), /Fixture result/);
    assert.notDeepEqual(first.replay.messages, second.replay.messages);
    await assert.rejects(owner.call("read", { ...thread, owner: viewerId }), /capability_denied/i);
    await stop(worker);
    processLog = "";
    worker = await start();
    await poll(async () => (await viewer.call<OutpostHealth>("status")).peers
      .some(row => row.id === ownerId && row.status === "connected"), "Outpost auto-reconnect");
    const recovered = await viewer.call<Replay>("read", { ...thread, owner: ownerId, before });
    assert.deepEqual(recovered.replay.messages, second.replay.messages);
    t.diagnostic("Two actual Outpost owners verified over workerd with an isolated App Server fixture and recovered after restart");
    const nativeGateway = await startOutpost(directory, "native-gateway", cert);
    outposts.push(nativeGateway.stop);
    const nativeViewer = await startOutpost(directory, "native-viewer", cert);
    outposts.push(nativeViewer.stop);
    const nativeInvite = await nativeGateway.call<{ invite: string }>("gatewayInvite", gatewayPort);
    const pin = decodeFederationInvite(nativeInvite.invite);
    await nativeViewer.call("join", encodeFederationInvite({
      ...pin, gatewayUrl: forwardUrl + "/gateway", gatewayEndpoints: [forwardUrl + "/gateway"],
    }));
    await poll(async () => (await nativeViewer.call<OutpostHealth>("status")).peers
      .some(row => row.id === pin.gatewayInstanceId && row.status === "connected"), "native Noise session through Worker");
    const started = await nativeViewer.call<{ threadId: string }>("remoteStart", { owner: pin.gatewayInstanceId, cwd: nativeGateway.workspace });
    assert.ok(started.threadId);
    await poll(async () => JSON.stringify(await nativeViewer.call("discover", pin.gatewayInstanceId)).includes(started.threadId));
    await nativeViewer.call("remoteTurn", { owner: pin.gatewayInstanceId, ...started });
    await poll(async () => JSON.stringify(await nativeViewer.call("read", {
      owner: pin.gatewayInstanceId, ...started,
    })).includes("Returned result"), "native remote turn");
    const payload = randomBytes(9 * 1024 * 1024);
    const file = path.join(nativeViewer.workspace, "relay-fixture.bin");
    const receivingDirectory = path.join(nativeGateway.workspace, "received");
    await writeFile(file, payload);
    const receipt = await nativeViewer.call<{ path: string; sizeBytes: number; sha256: string }>("pushFile", {
      owner: pin.gatewayInstanceId, file,
    });
    assert.equal(receipt.sizeBytes, payload.length);
    assert.equal(receipt.sha256, createHash("sha256").update(payload).digest("hex"));
    assert.equal(path.dirname(receipt.path), receivingDirectory);
    assert.ok(payload.equals(await readFile(receipt.path)));
    const readBefore = await nativeViewer.call<Replay>("read", { owner: pin.gatewayInstanceId, ...started });
    await stop(worker);
    await poll(async () => !(await nativeViewer.call<OutpostHealth>("status")).peers
      .some(row => row.id === pin.gatewayInstanceId && row.status === "connected"), "native Worker disconnect");
    processLog = "";
    worker = await start();
    await poll(async () => (await nativeViewer.call<OutpostHealth>("status")).peers
      .some(row => row.id === pin.gatewayInstanceId && row.status === "connected"), "native pinned reconnect");
    assert.deepEqual((await nativeViewer.call<Replay>("read", {
      owner: pin.gatewayInstanceId, ...started,
    })).replay.messages, readBefore.replay.messages);
    assert.match(await nativeViewer.call<string>("terminalProof", {
      owner: pin.gatewayInstanceId, ...started,
    }), /relay-terminal-ok/);
    await nativeGateway.call("revoke", (await nativeViewer.call<OutpostHealth>("status")).instanceId);
    await poll(async () => !(await nativeViewer.call<OutpostHealth>("status")).peers
      .some(row => row.id === pin.gatewayInstanceId && row.status === "connected"), "native revocation through Worker");
    t.diagnostic("Native Noise enrollment, remote thread creation, turns, discovery, file transfer, reconnect, PTY output and revocation through the forwarding route passed");

  }
});

async function poll(check: () => Promise<boolean>, scenario = "Outpost convergence"): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(50);
  }
  throw new Error(`Timed out waiting for ${scenario}`);
}

async function startOutpost(root: string, name: string, cert: string) {
  const base = path.join(root, name);
  const cwd = path.join(base, "workspace");
  const home = path.join(base, "codex");
  const store = path.join(base, "data");
  await Promise.all([cwd, home, store].map(directory => mkdir(directory, { recursive: true })));
  const child = fork(path.resolve("packages/federation/relay/outpost-fixture.mjs"), [], {
    cwd, silent: true,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      PWRAGENT_HOME: path.join(base, "pwragent"), PWRAGENT_PROFILE: "relay",
      PWRAGENT_OUTPOST_FEDERATION_ROLE: name === "owner" ? "contained" : "full",
      NODE_EXTRA_CA_CERTS: cert, CODEX_HOME: home, PWRAGENT_CODEX_HOME: home,
      PWRAGENT_CODEX_COMMAND: path.resolve("packages/pwragent/test/fixtures/codex.js"),
      PWRAGENT_TEST_DATA: store, PWRAGENT_TEST_RELAY_PAGINATION: "1" },
  });
  let logs = "";
  for (const output of [child.stdout, child.stderr]) {
    output?.on("data", data => { logs = (logs + String(data)).slice(-3500); });
  }
  const exit = once(child, "exit");
  const ready = once(child, "message");
  try {
    await Promise.race([
      ready,
      exit.then(() => { throw new Error(logs); }),
      wait(10_000, undefined, { ref: false }).then(() => { throw new Error(`Outpost startup timed out: ${logs}`); }),
    ]);
  } catch (error) {
    child.kill();
    throw error;
  }

  const call = async <T>(command: string, input?: unknown): Promise<T> => {
    const id = randomUUID();
    const messages = once(child, "message");
    child.send({ id, command, input });
    const [response] = await Promise.race([
      messages,
      exit.then(() => { throw new Error(logs); }),
      wait(15_000, undefined, { ref: false }).then(() => { throw new Error(`Outpost ${command} timed out: ${logs}`); }),
    ]);
    assert.equal(response.id, id);
    if (response.error) throw new Error(`${name} ${command}: ${response.error}`);
    return response.value as T;
  };
  return { call, workspace: await realpath(cwd), stop: async () => {
    if (!child.connected) return;
    try { await call("stop"); } finally { child.kill(); await exit; }
  } };
}
