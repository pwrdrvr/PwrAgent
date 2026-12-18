import fc from "fast-check";
import { SqliteDurableTurnRequestStore } from "../storage/durable-turn-request-store";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalDurableSteerRequest,
  canonicalDurableTurnRequest,
} from "@pwragent/shared/durable-turn-request";
import { type AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { type FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
import {
  type SubmitDurableSteerRequest,
  type SubmitDurableTurnRequest,
} from "@pwragent/shared/contracts/durable-turn-requests";
import { DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";
import {
  additionalFederationBackendCapabilities, durableFederationCallerScope,
  FEDERATION_BACKEND_METHOD_CAPABILITIES, FEDERATION_BACKEND_METHODS,
  registerFederationBackendHandlers, type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import * as registryModule from "../app-server/backend-registry";
import * as federationStorage from "../storage/desktop-federation-storage";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const NOW = 1_800_000_000_000;
const SCOPE = durableFederationCallerScope("gateway", "mobile:device");
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function setup() {
  const { dbPath, tempDir } = createTempStateDb("durable-federation-input-");
  const db = StateDb.open(dbPath);
  cleanups.push(() => { db.close(); removeTempStateDbDir(tempDir); });
  const dispatch = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread", turnId: "turn" }));
  const steer = vi.fn(async (request: SubmitDurableSteerRequest["request"] & { requestId: string }) => ({ ok: true as const, backend: "codex" as const, threadId: "thread", requestId: request.requestId, turnId: "turn", disposition: "steered" as const }));
  const service = new DurableTurnRequestService({ storage: new SqliteDurableTurnRequestStore(db), ownerInstanceId: "owner", now: () => NOW, authorize: async () => {}, dispatch, steer });
  const router = new FederationRouter({ localInstanceId: "owner", trustedRelayPeerId: "relay", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES, additionalRequiredCapabilities: additionalFederationBackendCapabilities });
  // Durable inputs must be checked, not transformed into un-hashed owner paths.
  const resolveTurnInput = vi.fn(async () => { throw new Error("Must not rewrite canonical inputs"); });
  registerFederationBackendHandlers({ router, backend: {} as FederationBackendOperations, durableTurnRequests: service, resolveTurnInput });
  for (const peerId of ["gateway", "relay"]) {
    router.registerConnection({ peerId, capabilities: ["turn_control", "durable_turn_requests_v1", "durable_steer_requests_v1"], sendEnvelope: () => {} });
  }
  return { db, service, router, dispatch, steer, resolveTurnInput };
}

function submission(input: AppServerTurnInputItem[], steering: boolean) {
  const value: SubmitDurableTurnRequest | SubmitDurableSteerRequest = {
    clientRequest: { version: 1, id: randomUUID(), createdAt: NOW, payloadHash: "" },
    request: { backend: "codex", threadId: "thread", input, ...(steering ? { expectedTurnId: "turn" } : {}) },
  };
  value.clientRequest.payloadHash = createHash("sha256").update(steering
    ? canonicalDurableSteerRequest("owner", value as SubmitDurableSteerRequest)
    : canonicalDurableTurnRequest("owner", value as SubmitDurableTurnRequest)).digest("hex");
  return value;
}

const localReferences: AppServerTurnInputItem[] = [
  { type: "localFile", path: "/owner/private.txt" },
  { type: "localImage", path: "/owner/private.png" },
  { type: "image", url: "file:///owner/private.png" },
  { type: "image", url: "FILE:///owner/private.png" },
  { type: "image", url: " \nfile:///owner/private.png" },
];

it("attests durable Federation starts from the authenticated scope before dispatch, independently of the caller label", async () => {
  const { db } = setup();
  vi.spyOn(federationStorage, "createDurableTurnRequestStorage").mockReturnValue(new SqliteDurableTurnRequestStore(db));
  const submitTurn = vi.fn(async (request: { backend: "codex"; threadId: string; queueEntryId: string }) => ({
    status: "started" as const, entry: { ...request, id: request.queueEntryId }, turnId: "turn",
  }));
  const getTurnError = vi.fn<registryModule.DesktopBackendRegistry["getTurnError"]>();
  vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue({
    resolveThread: vi.fn(async () => ({ id: "thread" })), onEvent: vi.fn(),
    assertProjectAcceptsThreadMessage: vi.fn(), submitTurn, getTurnError,
  } as unknown as registryModule.DesktopBackendRegistry);
  const runtime = new DesktopFederationRuntime();
  Object.assign(runtime, { localInstanceId: "owner" });
  const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    additionalRequiredCapabilities: additionalFederationBackendCapabilities });
  router.registerConnection({ peerId: "gateway", capabilities: ["turn_control", "durable_turn_requests_v1"], sendEnvelope: () => {} });
  const owner = runtime as unknown as { durableTurnRequestService(): DurableTurnRequestService };
  registerFederationBackendHandlers({ router, backend: runtime.localBackend(), durableTurnRequests: owner.durableTurnRequestService() });
  const makeSubmission = (messageOrigin?: SubmitDurableTurnRequest["request"]["messageOrigin"]) => {
    const value = submission([{ type: "text", text: "invented durable send" }], false) as SubmitDurableTurnRequest;
    if (messageOrigin) value.request.messageOrigin = messageOrigin;
    value.clientRequest.createdAt = Date.now();
    value.clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", value)).digest("hex");
    return value;
  };
  try {
    const remote = makeSubmission();
    const envelope: FederationRequestEnvelope = {
      id: randomUUID(), kind: "request", protocolVersion: 1, sourceInstanceId: "gateway", targetInstanceId: "owner", createdAt: Date.now(),
      method: FEDERATION_BACKEND_METHODS.submitTurnRequest, params: { ...remote, callerScope: "local-cli" },
    };
    for (let replay = 0; replay < 2; replay++) {
      const result = await router.routeEnvelope({ sourcePeerId: "gateway", envelope: { ...envelope, id: randomUUID() } });
      expect(result).toMatchObject({ status: "handled", response: { result: { state: "dispatched", payloadHash: remote.clientRequest.payloadHash } } });
    }
    expect(submitTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ input: remote.request.input }), "federation");
    expect(getTurnError).toHaveBeenCalledExactlyOnceWith("codex", "thread", "turn");
    const unattributed = makeSubmission({ kind: "automation" });
    expect(await router.routeEnvelope({ sourcePeerId: "gateway", envelope: {
      ...envelope, id: randomUUID(), params: { ...unattributed, callerScope: "local-cli" },
    } })).toMatchObject({ status: "handled", response: { result: { state: "dispatched" } } });
    expect(submitTurn).toHaveBeenLastCalledWith(expect.objectContaining({ messageOrigin: { kind: "automation" } }), "unknown");
    const local = makeSubmission();
    expect(await runtime.submitDurableTurnRequest("local-cli", local)).toMatchObject({ state: "dispatched", payloadHash: local.clientRequest.payloadHash });
    expect(submitTurn).toHaveBeenLastCalledWith(expect.objectContaining({ input: local.request.input }), "unknown");
  } finally { vi.restoreAllMocks(); }
});

describe.each([false, true])("durable Federation input trust (steering=%s)", (steering) => {
  function envelope(value: ReturnType<typeof submission>, relayed: boolean): FederationRequestEnvelope {
    return { id: randomUUID(), kind: "request", protocolVersion: 1, sourceInstanceId: "gateway", targetInstanceId: "owner", createdAt: NOW,
      ...(relayed ? { hopCount: 1 } : {}),
      method: steering ? FEDERATION_BACKEND_METHODS.submitSteerRequest : FEDERATION_BACKEND_METHODS.submitTurnRequest,
      params: { ...value, callerScope: "mobile:device" },
    };
  }

  it.each([false, true])("rejects owner-local paths before admission or dispatch (relayed=%s)", async (relayed) => {
    const fixture = setup();
    for (const input of localReferences) {
      const value = submission([input], steering);
      expect(await fixture.router.routeEnvelope({ sourcePeerId: relayed ? "relay" : "gateway", envelope: envelope(value, relayed) })).toMatchObject({ status: "rejected", code: "request_invalid" });
    }
    expect(fixture.db.raw.prepare("SELECT count(*) AS n FROM durable_turn_requests").get()).toEqual({ n: 0 });
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.steer).not.toHaveBeenCalled();
    expect(fixture.resolveTurnInput).not.toHaveBeenCalled();
  });

  it("preserves safe inline content, its canonical hash, and lost-ACK replay", async () => {
    const fixture = setup();
    const value = submission([
      { type: "text", text: "review these inline attachments" },
      { type: "image", url: "data:image/png;base64,aGVsbG8=" },
      { type: "file", name: "note.txt", mimeType: "text/plain", data: "aGVsbG8=" },
    ], steering);
    const request = envelope(value, true);
    const first = await fixture.router.routeEnvelope({ sourcePeerId: "relay", envelope: request });
    expect(first).toMatchObject({ status: "handled", response: { result: { payloadHash: value.clientRequest.payloadHash, state: "dispatched" } } });
    const repeat = await fixture.router.routeEnvelope({ sourcePeerId: "relay", envelope: { ...request, id: randomUUID() } });
    if (first.status !== "handled" || repeat.status !== "handled") throw new Error("Owner did not accept inline request");
    expect(repeat.response?.result).toEqual(first.response?.result);
    const dispatch = steering ? fixture.steer : fixture.dispatch;
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ input: value.request.input }), SCOPE);
    expect(fixture.resolveTurnInput).not.toHaveBeenCalled();
  });

  it("keeps trusted local owner submission compatible with local references", async () => {
    const fixture = setup();
    const value = submission(localReferences.slice(0, 3), steering);
    const receipt = steering
      ? await fixture.service.submitSteer(SCOPE, value as SubmitDurableSteerRequest)
      : await fixture.service.submit(SCOPE, value as SubmitDurableTurnRequest);
    expect(receipt.state).toBe("dispatched");
    expect(steering ? fixture.steer : fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ input: value.request.input }), SCOPE);
  });
});

it("causal messaging authority is checked before any direct or relayed durable receipt is admitted", async () => {
  const fixture = setup();
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.constantFrom("messaging", "agent"), async (relayed, kind) => {
    const value = submission([{ type: "text", text: "Causal fixture" }], false) as SubmitDurableTurnRequest;
    value.request.messageOrigin = { kind, causalMessagingSource: { ownerId: "source-owner", requestId: randomUUID() } };
    value.clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", value)).digest("hex");
    const envelope: FederationRequestEnvelope = { id: randomUUID(), kind: "request", protocolVersion: 1, createdAt: NOW,
      sourceInstanceId: "gateway", targetInstanceId: "owner", ...(relayed ? { hopCount: 1 } : {}),
      method: FEDERATION_BACKEND_METHODS.submitTurnRequest, params: value };
    expect(await fixture.router.routeEnvelope({ envelope, sourcePeerId: relayed ? "relay" : "gateway" }))
      .toMatchObject({ status: "rejected", code: "capability_denied" });
    expect(fixture.db.raw.prepare("SELECT count(*) AS n FROM durable_turn_requests").get()).toEqual({ n: 0 });
    expect(fixture.dispatch).not.toHaveBeenCalled();
  }), { numRuns: 12 });
});
