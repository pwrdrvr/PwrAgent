import { expect, it, onTestFinished, vi } from "vitest";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { FederationCapability, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { operatorQuestionItemKey, operatorServerRequestItemKey, projectOperatorItemKey,
  type OperatorRequestThread } from "@pwragent/shared/contracts/operator-requests";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { FEDERATION_OPERATOR_QUESTION_CAPABILITIES, registerFederationOperatorQuestionHandlers } from "../federation/federation-operator-questions";
import { FederatedOperatorRequestService } from "../federation/federation-operator-requests";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { Pwf3OtlpExporter } from "../federation/pwf3-otlp-exporter";
import { disposeOperatorRequestService, installOperatorRequestService, localOperatorQuestionOperations } from "../operator-requests/operator-request-runtime";
import { OperatorRequestService } from "../operator-requests/operator-request-service";
import { OperatorRequestStore } from "../storage/operator-request-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { migrationProof, restoreGatewayMigration } from "../federation/pwf3-migration";
import { network } from "./helpers/pwf3-desktop-network";

const target = { scope: "remote" as const, instanceId: "owner" };
const grants: FederationCapability[] = ["thread_detail", "pending_request_control", "operator_requests"];
const threads: OperatorRequestThread[] = [
  { backend: "codex", threadId: "same" },
  { backend: "claude", threadId: "same" },
];

function fixture(rows: OperatorRequestThread[], routed = false, command = "λ".repeat(1500)) {
  const db = openInMemoryStateDb();
  const store = new OperatorRequestStore(db);
  const pending = [...rows, { backend: "codex" as const, threadId: "unmounted" }];
  for (const { backend, threadId } of pending) {
    store.insertQuestion({ backend, threadId, messageId: "q", questions: [{ title: "Deploy?", options: null }], now: 1 });
    store.markSeen([operatorQuestionItemKey(backend, threadId, "q"), operatorServerRequestItemKey(backend, threadId, "ask")], 1);
  }
  installOperatorRequestService(new OperatorRequestService({ store,
    registry: { getThreadInfo: () => undefined, onEvent: () => () => {},
      listPendingServerRequests: () => pending.map(({ backend, threadId }) => ({ backend, notification: {
        method: "item/commandExecution/requestApproval" as const, params: { threadId, requestId: "ask", command },
      } })),
    }, broadcast: vi.fn(),
  }));
  onTestFinished(() => { disposeOperatorRequestService(); db.close(); });
  const owner = new FederationRouter({ localInstanceId: "owner", trustedRelayPeerId: routed ? "gateway" : undefined,
    methodCapabilities: FEDERATION_OPERATOR_QUESTION_CAPABILITIES });
  registerFederationOperatorQuestionHandlers(owner);
  const runtime = new DesktopFederationRuntime();
  const router = new FederationRouter({ localInstanceId: "viewer" });
  const relay = routed ? new FederationRouter({ localInstanceId: "gateway" }) : undefined;
  const sent: FederationProtocolEnvelope[] = [];
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope(envelope) {
    sent.push(envelope);
    void (relay ?? owner).routeEnvelope({ envelope, sourcePeerId: "viewer" });
  } });
  const receive = (envelope: FederationProtocolEnvelope) => { rpc.receiveEnvelope(envelope); };
  if (relay) {
    const capabilities: FederationCapability[] = [...grants, "gateway_relay"];
    relay.registerConnection({ peerId: "viewer", capabilities, sendEnvelope: receive });
    relay.registerConnection({ peerId: "owner", capabilities, sendEnvelope(envelope) {
      void owner.routeEnvelope({ envelope, sourcePeerId: "gateway" });
    } });
    owner.registerConnection({ peerId: "gateway", capabilities, sendEnvelope(envelope) {
      void relay.routeEnvelope({ envelope, sourcePeerId: "owner" });
    } });
  } else {
    owner.registerConnection({ peerId: "viewer", capabilities: grants, sendEnvelope: receive });
    router.registerConnection({ peerId: "owner", wireVersion: 3, capabilities: grants, sendEnvelope() {} });
  }
  const remotePeerDirectory = new Map([["owner", { id: "owner", status: "connected",
    capabilities: [...grants, "operator_request_batch_v1"] }]]);
  Object.assign(runtime, { router, localInstanceId: "viewer", rpcFor: () => rpc, remotePeerDirectory,
    store: () => ({ getPeer: () => undefined }) });
  const queue = new FederatedOperatorRequestService({
    localList: () => ({ questions: [], serverRequests: [], seenKeys: [] }), localMarkSeen: vi.fn(),
    mountedThreads: async () => [...rows, rows[0]!].map(row => ({ ...row, target })),
    remote: (peer, op, request) => runtime.requestOperatorQuestionOperation(peer, op, request),
  });
  return { queue, owner, sent, rpc, router, runtime };
}

function checkCoverage(result: Awaited<ReturnType<FederatedOperatorRequestService["list"]>>, rows: OperatorRequestThread[]) {
  expect(result.errors).toBeUndefined();
  expect(result.questions.map(q => [q.backend, q.threadId])).toEqual(rows.map(row => [row.backend, row.threadId]));
  expect(result.serverRequests.map(q => [q.backend, q.notification.params.threadId]).sort())
    .toEqual(rows.map(row => [row.backend, row.threadId]).sort());
  expect(result.seenKeys.sort()).toEqual(rows.flatMap(({ backend, threadId }) => [
    operatorQuestionItemKey(backend, threadId, "q"), operatorServerRequestItemKey(backend, threadId, "ask"),
  ]).map(key => projectOperatorItemKey(key, target)).sort());
}

it("covers exactly 129 mounted pairs with 128+1 reads, despite duplicates and a backend collision", async () => {
  const rows = [...threads, ...Array.from({ length: 127 }, (_, i) => ({ backend: "codex" as const, threadId: String(i) }))];
  const { queue, sent } = fixture(rows);
  checkCoverage(await queue.list(), rows);
  for (const method of ["operatorRequests.list", "operatorRequests.listPending"]) {
    const requests = sent.filter(row => row.kind === "request" && row.method === method);
    expect(requests.map(row => row.kind === "request" && 1 + ((row.params as { batchThreads?: unknown[] }).batchThreads?.length ?? 0)))
      .toEqual([128, 1]);
  }
});

it.each([false, true])("uses live owner acknowledgements across rollback and upgrade with stale metadata (routed %s)", async routed => {
  const { queue, sent, owner, router } = fixture(threads, routed);
  if (!routed) {
    const { owner: { identity, pem } } = await network(false);
    const saved = JSON.stringify({ capabilities: grants, sessionId: "original", checkoutV2: true,
      proof: migrationProof(identity, "viewer", "original", identity.scopes) });
    const restored = restoreGatewayMigration(saved, identity, pem, "viewer");
    router.registerConnection({ peerId: "owner", wireVersion: 3, capabilities: restored.capabilities, sendEnvelope() {} });
  }
  checkCoverage(await queue.list(), threads);
  expect(sent).toHaveLength(2);
  // Replacement owner knows only the original fields.
  for (const op of ["list", "listPending"] as const) {
    owner.registerHandler("operatorRequests." + op, envelope => {
      const { backend, threadId } = envelope.params as OperatorRequestThread;
      return localOperatorQuestionOperations[op]({ backend, threadId });
    });
  }
  sent.length = 0;
  checkCoverage(await queue.list(), threads);
  expect(sent).toHaveLength(4);
  registerFederationOperatorQuestionHandlers(owner);
  sent.length = 0;
  checkCoverage(await queue.list(), threads);
  expect(sent).toHaveLength(2);
});

it("accounts once per shared capture and distinguishes routed fallback from acknowledged batches", async () => {
  const { queue, owner, sent } = fixture(threads, true);
  const exporter = new Pwf3OtlpExporter({ endpoint: "http://127.0.0.1:4318", intervalMs: 300_000 });
  exporter.start();
  onTestFinished(() => exporter.stop());
  await queue.list({ refreshOwners: [] });
  expect(sent).toHaveLength(0);
  const refresh = () => queue.list({ refreshOwners: [target.instanceId] });
  const results = await Promise.all([refresh(), refresh()]);
  checkCoverage(results[0]!, threads);
  expect(sent).toHaveLength(2);
  owner.registerHandler("operatorRequests.list", envelope => {
    const { backend, threadId } = envelope.params as OperatorRequestThread;
    return localOperatorQuestionOperations.list({ backend, threadId });
  });
  checkCoverage(await refresh(), threads);
  expect(sent).toHaveLength(5);
  const metrics = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics;
  function summary(suffix: string) {
    const metric = metrics.find(item => item.name === "pwragent.operator.queue." + suffix);
    if (!metric || !("sum" in metric)) throw new Error("Missing queue counters");
    return Object.fromEntries(metric.sum.dataPoints.map(point => {
      const fields = Object.fromEntries(point.attributes.map(({ key, value }) =>
        [key, "stringValue" in value ? value.stringValue : ""]));
      return [fields.operation + "/" + fields.mode, Number(point.asInt)];
    }));
  }
  expect(summary("operations")).toEqual({ "refresh/local": 1, "refresh/scoped": 2,
    "list/complete": 1, "listPending/complete": 2, "list/fallback": 1, "list/thread": 1 });
  expect(summary("scopes")).toEqual({ "refresh/local": 0, "refresh/scoped": 4,
    "list/complete": 2, "listPending/complete": 4, "list/fallback": 2, "list/thread": 1 });
});

it.each(["fallback", "split"])("keeps successful mounted reads across a failed %s sibling", async mode => {
  const rows = [...threads, { backend: "codex" as const, threadId: "last" }];
  const { queue, owner, sent } = fixture(rows, true);
  for (const op of ["list", "listPending"] as const) {
    owner.registerHandler("operatorRequests." + op, envelope => {
      const { backend, threadId, batchThreads } = envelope.params as OperatorRequestThread & { batchThreads?: OperatorRequestThread[] };
      if (mode === "split" && batchThreads) return { batch: "split" };
      if (op === "list" && backend === "claude") throw new Error("question timeout");
      if (op === "listPending" && threadId === "last") throw new Error("approval timeout");
      return localOperatorQuestionOperations[op]({ backend, threadId });
    });
  }
  const result = await queue.list();
  // A failed read removes only that operation's contribution to the union.
  const listed = [rows[0]!, rows[2]!];
  expect(result.questions.map(q => [q.backend, q.threadId])).toEqual(listed.map(row => [row.backend, row.threadId]));
  expect(result.serverRequests.map(q => [q.backend, q.notification.params.threadId]))
    .toEqual(threads.map(row => [row.backend, row.threadId]));
  expect(result.seenKeys.sort()).toEqual(listed.flatMap(({ backend, threadId }) => [
    operatorQuestionItemKey(backend, threadId, "q"), operatorServerRequestItemKey(backend, threadId, "ask"),
  ]).map(key => projectOperatorItemKey(key, target)).sort());
  expect(result.errors).toHaveLength(2);
  expect(sent).toHaveLength(mode === "split" ? 10 : 6);
});

it("preserves both scopes and records batch mode for preview viewers that still send additionalThreads", async () => {
  const { rpc, owner } = fixture(threads);
  const exporter = new Pwf3OtlpExporter({ endpoint: "http://127.0.0.1:4318" });
  const route = owner.routeEnvelope.bind(owner);
  const requests: Promise<unknown>[] = [];
  vi.spyOn(owner, "routeEnvelope").mockImplementation(input => {
    if (input.envelope.kind !== "request") return route(input);
    const request = exporter.traceRequest("viewer", input.envelope, () => route(input));
    requests.push(request);
    return request;
  });
  const params = { ...threads[0], additionalThreads: [threads[1]] };
  const result = await rpc.request<{ questions: unknown[] }>({ method: "operatorRequests.list", params });
  expect(result.questions).toHaveLength(2);
  const pending = await rpc.request<unknown[]>({ method: "operatorRequests.listPending", params });
  expect(pending).toHaveLength(2);
  await Promise.all(requests);
  const counters = (await exporter.collectMetricsPayload()).resourceMetrics[0].scopeMetrics[0].metrics
    .find(metric => metric.name === "pwragent.federation.requests");
  if (!counters || !("sum" in counters)) throw new Error("Missing request counters");
  expect(counters.sum.dataPoints).toHaveLength(2);
  for (const point of counters.sum.dataPoints) {
    expect(point.attributes).toContainEqual({ key: "mode", value: { stringValue: "batch" } });
  }
});

it.each([false, true])("streams oversized native pending replies in one call and reuses the session (routed %s)", async routed => {
  // Two UTF-8 commands exceed the 256 KiB single-frame RPC lane, so DomainCommandRpc streams them in Lane 2 chunks.
  const command = "λ".repeat(70_000);
  const { queue, runtime, sent } = fixture(threads, routed, command);
  const graph = await network(routed);
  graph.owner.caps.push(...grants);
  const list = vi.fn(localOperatorQuestionOperations.list);
  const listPending = vi.fn(localOperatorQuestionOperations.listPending);
  Object.assign(graph.owner.desktop.questions, { list, listPending });
  Object.assign(runtime, { application: graph.viewer.engine });

  const result = await queue.list();
  checkCoverage(result, threads);
  expect(result.serverRequests.map(row => row.notification.params)).toMatchObject([{ command }, { command }]);
  expect(list).toHaveBeenCalledTimes(1);
  expect(listPending).toHaveBeenCalledTimes(1);
  checkCoverage(await queue.list(), threads);
  expect(sent).toHaveLength(0);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("splits only native pending replies that return ERR_ITEM_TOO_LARGE and reuses the session (routed %s)", async routed => {
  const { queue, runtime, sent } = fixture(threads, routed);
  const graph = await network(routed);
  graph.owner.caps.push(...grants);
  const list = vi.fn(localOperatorQuestionOperations.list);
  const listPending = vi.fn((request: Parameters<typeof localOperatorQuestionOperations.listPending>[0]) => {
    if ("additionalThreads" in request && Array.isArray(request.additionalThreads) && request.additionalThreads.length > 0) {
      throw new CommandError(WireErrorCode.ERR_ITEM_TOO_LARGE);
    }
    return localOperatorQuestionOperations.listPending(request);
  });
  Object.assign(graph.owner.desktop.questions, { list, listPending });
  Object.assign(runtime, { application: graph.viewer.engine });

  const result = await queue.list();
  checkCoverage(result, threads);
  expect(list).toHaveBeenCalledTimes(1);
  expect(listPending).toHaveBeenCalledTimes(3);
  checkCoverage(await queue.list(), threads);
  expect(sent).toHaveLength(0);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("splits only oversized pending replies before the legacy carrier and keeps the session usable", async () => {
  const { queue, owner, rpc } = fixture(threads);
  // Each pending row fits the test budget but their UTF-8 bytes together do not.
  registerFederationOperatorQuestionHandlers(owner, 4096);
  const methods: string[] = [];
  const deliver = (envelope: FederationProtocolEnvelope) => {
    if (envelope.kind === "request") methods.push(envelope.method);
    void owner.routeEnvelope({ envelope, sourcePeerId: "viewer" });
  };
  const wire = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
    sendEnvelope: envelope => client.sendEnvelope(envelope) });
  vi.spyOn(rpc, "request").mockImplementation(wire.request.bind(wire));
  const sizes: number[] = [];
  function respond(envelope: FederationProtocolEnvelope) {
    if (envelope.kind === "response") sizes.push(Buffer.byteLength(JSON.stringify(envelope.result)));
    wire.receiveEnvelope(envelope);
  }
  const { FederationGatewayWebSocketServer, connectFederationClient } = await import("../federation/federation-transport");
  const { generateFederationIdentityKeyPair } = await import("../federation/federation-identity");
  const { createFederationEnrollmentInvite } = await import("../federation/federation-enrollment");
  const { FederationStore } = await import("../storage/federation-store");
  const db = openInMemoryStateDb();
  const store = new FederationStore(db);
  const keys = generateFederationIdentityKeyPair();
  const viewer = generateFederationIdentityKeyPair();
  const invite = createFederationEnrollmentInvite({ store, token: "operator-queue-fixture", gatewayInstanceId: "owner",
    generatedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  const server = new FederationGatewayWebSocketServer({ host: "127.0.0.1", port: 0, store, gatewayInstanceId: "owner",
    gatewayPrivateKeyPem: keys.privateKeyPem, gatewayPublicKeyPem: keys.publicKeyPem,
    onConnection: connection => owner.registerConnection(connection), onEnvelope: deliver });
  const { url } = await server.start();
  onTestFinished(async () => { await server.stop(); db.close(); });
  const client = await connectFederationClient({ url, mode: "enroll", gatewayInstanceId: "owner",
    gatewayPublicKeyPem: keys.publicKeyPem, peerInstanceId: "viewer", privateKeyPem: viewer.privateKeyPem,
    publicKeyPem: viewer.publicKeyPem, capabilities: grants, inviteToken: invite.token, role: "client", label: "Viewer",
    onEnvelope: respond });
  onTestFinished(() => client.close());
  checkCoverage(await queue.list(), threads);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(4096);
  expect(methods.filter(method => method === "operatorRequests.list")).toHaveLength(1);
  expect(methods.filter(method => method === "operatorRequests.listPending")).toHaveLength(3);
  checkCoverage(await queue.list(), threads);
});
