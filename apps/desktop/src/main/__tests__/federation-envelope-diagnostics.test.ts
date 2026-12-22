import { describe, expect, it } from "vitest";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { describeLargeBackendEvent, describeLargeThreadReadResult, FederationEnvelopeDiagnostics } from "../federation/federation-envelope-diagnostics";
import { compactStructuredLogData } from "../log";

const request = {
  kind: "request", id: "req", sourceInstanceId: "viewer", targetInstanceId: "owner",
  protocolVersion: 1, createdAt: 0,
  method: "backend.getNavigationSnapshot", params: { secret: "do not log" },
} satisfies FederationProtocolEnvelope;
const response = {
  kind: "response", id: "res", requestId: "req",
  sourceInstanceId: "owner", targetInstanceId: "viewer", result: { secret: "do not log" },
  protocolVersion: 1, createdAt: 0,
} satisfies FederationProtocolEnvelope;

describe("federation envelope diagnostics", () => {
  it("distinguishes full accounting notifications from stream patches using sizes only", () => {
    const toolAccounting = { invocations: [{ command: "private command", output: "private output" }] };
    const envelope = { ...request, kind: "notification", method: "backend.event", params: {
      backend: "codex", stream: { epoch: "epoch", sequence: 3 },
      notification: { method: "thread/toolAccounting/updated", params: { threadId: "thread-1", toolAccounting } },
    } } satisfies FederationProtocolEnvelope;
    const fields = describeLargeBackendEvent(envelope);
    expect(fields).toMatchObject({
      toolAccountingBytes: Buffer.byteLength(JSON.stringify(toolAccounting)), pricingBytes: 0, accountingPatchBytes: 0, streamSequence: 3,
    });
    expect(new FederationEnvelopeDiagnostics().describe(envelope)).toMatchObject({
      threadId: "thread-1", notificationMethod: "thread/toolAccounting/updated",
    });
    const accountingPatch = { baseSequence: 3, changes: [{ value: "private replacement" }] };
    const patched = describeLargeBackendEvent({ ...envelope, params: {
      ...envelope.params, accountingPatch,
      notification: { method: "thread/toolAccounting/updated", params: { threadId: "thread-1" } },
    } });
    expect(patched).toMatchObject({ toolAccountingBytes: 0, accountingPatchBytes: Buffer.byteLength(JSON.stringify(accountingPatch)) });
    expect(JSON.stringify([fields, patched])).not.toContain("private");
    expect(describeLargeBackendEvent(response)).toEqual({});
  });
  it("accounts for replay duplication and inline images without logging content", () => {
    const image = "data:image/png;base64," + "eA==".repeat(100);
    const message = { id: "message", text: "private transcript 🦀", parts: [{ type: "image", url: image }] };
    const entries = [{ ...message, type: "message" }];
    const messages = [message];
    const pricing = { lines: [{ private: "accounting", amount: 12 }] };
    const fields = describeLargeThreadReadResult({ ...response, result: {
      replay: { entries, messages, pagination: { hasMore: false } }, pricing,
    } });
    expect(fields).toMatchObject({
      replayEntryCount: 1, replayMessageCount: 1,
      replayEntriesBytes: Buffer.byteLength(JSON.stringify(entries)),
      replayMessagesBytes: Buffer.byteLength(JSON.stringify(messages)),
      pricingBytes: Buffer.byteLength(JSON.stringify(pricing)),
      inlineImageUrlCount: 2, inlineImageUrlBytes: 2 * Buffer.byteLength(image),
    });
    expect(Object.values(fields).every((value) => typeof value === "number")).toBe(true);
    expect(describeLargeThreadReadResult(response)).toEqual({});
    expect(describeLargeThreadReadResult(request)).toEqual({});
  });
  it("attributes large replay responses to their thread and bounded initiating surface", () => {
    const diagnostics = new FederationEnvelopeDiagnostics();
    diagnostics.observe({ ...request, method: "backend.readThread", params: {
      threadId: "thread-1", readReason: "star-map-card", text: "private content",
    } });
    expect(diagnostics.describe(response)).toMatchObject({
      threadId: "thread-1", readReason: "star-map-card", method: "backend.readThread",
    });
    expect(JSON.stringify(diagnostics.describe(response))).not.toContain("private content");
    diagnostics.observe({ ...request, id: "long", method: "backend.readThread", params: {
      threadId: "x".repeat(257), readReason: "private reason",
    } });
    expect(diagnostics.describe({ ...response, requestId: "long" })).toMatchObject({
      threadId: undefined, readReason: undefined,
    });
  });
  it("identifies deferred history and conditional recovery without logging revision or payload text", () => {
    const diagnostics = new FederationEnvelopeDiagnostics();
    const read = { ...request, method: "backend.readThread", params: {
      threadId: "thread", knownRevision: "private revision", display: { resource: "transcript", deferActivityDetails: true },
    } };
    diagnostics.observe(read);
    expect(diagnostics.describe(response)).toMatchObject({ displayResource: "transcript", deferredActivityDetails: "true", conditionalRead: "revalidate" });
    expect(JSON.stringify(diagnostics.describe(response))).not.toContain("private");
    const fields = describeLargeThreadReadResult({ ...response, result: { replay: {
      messages: [], entries: [{ type: "message", text: "private text" }, { type: "activity", details: [], detailsRef: {} }],
    } } });
    expect(fields).toMatchObject({ deferredActivityCount: 1, messageTextBytes: 14, activityDetailsBytes: 2 });
  });

  it("identifies deferred reasoning reads and targeted reasoning hydration without logging payload text", () => {
    const diagnostics = new FederationEnvelopeDiagnostics();
    diagnostics.observe({
      ...request,
      id: "req-transcript",
      method: "backend.readThread",
      params: {
        threadId: "thread-reason",
        display: { resource: "transcript", deferReasoningBodies: true },
      },
    });
    expect(diagnostics.describe({ ...response, requestId: "req-transcript" })).toMatchObject({
      displayResource: "transcript",
      deferredReasoningBodies: "true",
    });

    diagnostics.observe({
      ...request,
      id: "req-hydrate",
      method: "backend.readThread",
      params: {
        threadId: "thread-reason",
        display: { resource: "reasoning", reasoning: { turnId: "turn-1", entryId: "private-entry-id" } },
      },
    });
    const hydrateFields = diagnostics.describe({ ...response, requestId: "req-hydrate" });
    expect(hydrateFields).toMatchObject({ displayResource: "reasoning" });
    expect(JSON.stringify(hydrateFields)).not.toContain("private-entry-id");

    const largeFields = describeLargeThreadReadResult({
      ...response,
      result: {
        replay: {
          messages: [],
          entries: [
            { type: "reasoning", summary: [], content: [], bodyDeferred: true, preview: "private preview" },
            { type: "reasoning", summary: ["inline"], content: ["body"] },
          ],
        },
      },
    });
    expect(largeFields).toMatchObject({
      deferredReasoningCount: 1,
      reasoningBodyBytes: 4 + Buffer.byteLength(JSON.stringify(["inline"])) + Buffer.byteLength(JSON.stringify(["body"])),
    });
    expect(JSON.stringify(largeFields)).not.toContain("private");
  });
  it("correlates search query fingerprints without logging query text", () => {
    const diagnostics = new FederationEnvelopeDiagnostics();
    const search = { ...request, method: "backend.searchNavigationThreads", params: { query: "private search phrase" } };
    diagnostics.observe(search);
    const fields = diagnostics.describe(search);
    expect(fields.queryFingerprint).toMatch(/^[a-f0-9]{12}$/);
    expect(diagnostics.describe(response).queryFingerprint).toBe(fields.queryFingerprint);
    expect(diagnostics.describe({ ...search, params: { query: "other phrase" } }).queryFingerprint).not.toBe(fields.queryFingerprint);
    expect(JSON.stringify(fields)).not.toContain("private search phrase");
  });

  it("breaks out Pricing display bytes and distinguishes expanded gate reads", () => {
    const diagnostics = new FederationEnvelopeDiagnostics();
    diagnostics.observe({ ...request, method: "backend.readThread", params: {
      display: { resource: "pricing", deferPricingGates: true, pricingGateGroup: { usageLineId: "private-id", filter: "small" } },
    } });
    expect(diagnostics.describe(response)).toMatchObject({ displayResource: "pricing", deferredPricingGates: "true", pricingGateFilter: "small" });
    const display = { pricingPage: { rows: [{ gates: [], gatesDeferred: true, private: "hidden text" }, { gates: [{ private: "nested" }] }] } };
    const fields = describeLargeThreadReadResult({ ...response, result: { replay: { entries: [], messages: [] }, display } });
    expect(fields).toMatchObject({ displayBytes: Buffer.byteLength(JSON.stringify(display)),
      pricingDisplayBytes: Buffer.byteLength(JSON.stringify(display.pricingPage)), pricingRowCount: 2,
      pricingNestedRowCount: 1, deferredPricingGroupCount: 1 });
    expect(JSON.stringify([fields, diagnostics.describe(response)])).not.toContain("private");
  });

  it("correlates both relay legs without retaining or logging payloads", () => {
    const diagnostics = new FederationEnvelopeDiagnostics();
    diagnostics.observe(request);
    diagnostics.observe(request);
    diagnostics.observe(response);
    const fields = diagnostics.describe(response, (id) => `Friendly ${id}`);
    expect(fields).toMatchObject({
      method: "backend.getNavigationSnapshot", requestId: "req",
      sourceInstanceLabel: "Friendly owner", targetInstanceLabel: "Friendly viewer",
    });
    expect(diagnostics.describe(response)).toMatchObject({ method: request.method });
    expect(JSON.stringify(fields)).not.toContain("secret");
  });

  it("bounds correlation retention and does not confuse reversed owners", () => {
    let now = 0;
    const diagnostics = new FederationEnvelopeDiagnostics(() => now, 1, 100);
    diagnostics.observe(request);
    expect(diagnostics.describe({ ...response, sourceInstanceId: "other" } as FederationProtocolEnvelope).method).toBe("unknown");
    now = 101;
    expect(diagnostics.describe(response).method).toBe("unknown");
    diagnostics.observe(request);
    diagnostics.observe({ ...request, id: "second" });
    expect(diagnostics.describe(response).method).toBe("unknown");
  });

  it("identifies wrapped notifications and uncorrelated responses", () => {
    const diagnostics = new FederationEnvelopeDiagnostics();
    expect(diagnostics.describe({
      ...request, kind: "notification", method: "backend.event",
      params: { notification: { method: "thread/updated", params: { secret: true } } },
    } as FederationProtocolEnvelope)).toMatchObject({ method: "backend.event", notificationMethod: "thread/updated" });
    expect(diagnostics.describe(response)).toMatchObject({ method: "unknown", requestId: "req" });
  });

  it("correlates error responses and retains their error code", () => {
    const diagnostics = new FederationEnvelopeDiagnostics();
    diagnostics.observe(request);
    expect(diagnostics.describe({
      ...response, kind: "error", error: { code: "method_not_found", message: "private detail" },
    })).toMatchObject({
      method: request.method, requestId: "req", errorCode: "method_not_found",
    });
  });
});

it("records bounded navigation source methods without source payloads", () => {
  const diagnostics = new FederationEnvelopeDiagnostics();
  const envelope = { ...request, kind: "notification" as const, method: "backend.event", params: {
    backend: "codex", notification: { method: "navigation/invalidated", params: {
      sourceMethod: "navigation/providerThreads/refreshed", secret: "private content",
    } },
  } };
  expect(diagnostics.describe(envelope)).toMatchObject({ sourceMethod: "navigation/providerThreads/refreshed" });
  expect(JSON.stringify(diagnostics.describe(envelope))).not.toContain("private content");
  envelope.params.notification.params.sourceMethod = "x".repeat(201);
  expect(diagnostics.describe(envelope).sourceMethod).toBeUndefined();
});

it("counts the bases a read offers and the pages and rows its range reply carries, without payloads", () => {
  const diagnostics = new FederationEnvelopeDiagnostics();
  const read = { ...request, method: "backend.getNavigationQueryPage", params: {
    protocol: 2, consumer: "main-sidebar", readReason: "refresh", query: { kind: "lens", lens: "inbox" }, pageSize: 50,
    ownerRange: [{ pageSize: 50, base: "private-base" }, { pageSize: 50, base: "private-other" }],
  } };
  diagnostics.observe(read);
  expect(diagnostics.describe(read)).toMatchObject({ navigationRangeOffered: "2" });
  const reply = diagnostics.describe({ ...response, result: { entries: [{ id: "private-row" }], ownerRangePages: [
    { entries: [{ id: "private-a" }, { id: "private-b" }] }, { entries: [], directories: [{ path: "private-path" }] }, "private",
  ] } });
  expect(reply).toMatchObject({ navigationRows: "1", navigationRangePages: "3", navigationRangeRows: "3" });
  expect(diagnostics.describe({ ...response, result: { entries: [] } }).navigationRangePages).toBeUndefined();
  expect(JSON.stringify(reply)).not.toContain("private");
});

it("correlates navigation identity, reason, baselines and coverage without payloads", () => {
  const diagnostics = new FederationEnvelopeDiagnostics();
  const read = { ...request, method: "backend.getNavigationQueryPage", params: {
    protocol: 2, consumer: "main-sidebar", readReason: "refresh", inventory: "owner",
    query: { kind: "exact", identities: [{ backend: "codex", threadId: "private-thread" }] },
    completeBaselineRevision: "private-revision", pageSize: 100,
  } };
  diagnostics.observe(read);
  const fields = diagnostics.describe(read);
  expect(fields).toMatchObject({ navigationQuery: "exact", navigationConsumer: "main-sidebar",
    navigationReadReason: "refresh", navigationConditional: "true", navigationCursor: "false" });
  const reply = diagnostics.describe({ ...response, result: { unchanged: true, complete: true,
    countsRevision: "private-revision", entries: [], coverage: { state: "checking" }, secret: "private-payload" } });
  expect(reply).toMatchObject({ navigationQueryFingerprint: fields.navigationQueryFingerprint,
    navigationBaseline: fields.navigationBaseline, navigationRevision: fields.navigationBaseline,
    navigationUnchanged: "true", navigationRows: "0", navigationCoverage: "checking" });
  expect(reply.navigationPendingProviders).toBeUndefined();
  expect(JSON.stringify([fields, reply])).not.toContain("private");
  expect(diagnostics.describe({ ...read, params: { ...read.params, completeBaselineRevision: "new" } }).navigationQueryFingerprint)
    .toBe(fields.navigationQueryFingerprint);
  expect(diagnostics.describe({ ...read, params: { ...read.params, query: { kind: "directory-index" } } }).navigationQueryFingerprint)
    .not.toBe(fields.navigationQueryFingerprint);
});

it("preserves replay entry-type breakdown and delta counts in compact large-frame logs", () => {
  const diagnostics = new FederationEnvelopeDiagnostics();
  diagnostics.observe({
    ...request,
    method: "backend.readThread",
    params: {
      threadId: "ag-thread",
      readReason: "thread-view",
      knownRevision: "rev-1",
      display: { resource: "transcript", deferActivityDetails: true, deferReasoningBodies: true },
    },
  });
  const replyEnvelope = {
    ...response,
    result: {
      display: { revision: "d1", pricing: {} },
      replayDelta: { preservedPrefixCount: 540, prefixHash: "a".repeat(64) },
      replay: {
        messages: [],
        entries: [
          { type: "message", text: "private message" },
          { type: "activity", details: [{ label: "cmd" }], detailsRef: { entryId: "call_1" } },
          { type: "reasoning", summary: [], content: [], bodyDeferred: true },
        ],
      },
    },
  } satisfies FederationProtocolEnvelope;
  const breakdown = describeLargeThreadReadResult(replyEnvelope);
  expect(breakdown).toMatchObject({
    replayEntryCount: 3,
    replayDeltaPreservedPrefixCount: 540,
    deferredActivityCount: 1,
    deferredReasoningCount: 1,
  });
  const [line] = compactStructuredLogData([
    "large federation frame received",
    {
      byteCount: 300_000,
      dataByteCount: 1_500_000,
      ...diagnostics.describe(replyEnvelope, (id) => `Label-${id}`),
      peerId: "relay-1",
      peerLabel: "Relay",
      ...breakdown,
    },
  ]) as [string];
  expect(line).toContain("activityDetailsBytes=");
  expect(line).toContain("deferredActivityCount=1");
  expect(line).toContain("messageTextBytes=");
  expect(line).toContain("reasoningBodyBytes=");
  expect(line).toContain("deferredReasoningCount=1");
  expect(line).toContain("replayDeltaPreservedPrefixCount=540");
  expect(line).not.toContain("private message");
});
