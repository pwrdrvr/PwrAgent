import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AcpAgentClient } from "../acp/acp-client";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

/**
 * Promises, for a session whose local history is read asynchronously before
 * `session/load`:
 *
 * - At most one `session/load` for the session is in flight at a time. Two
 *   would replay the transcript into one normalizer.
 * - Every open of a session that is not deleted returns the provider's
 *   transcript exactly once: never part of it, and never twice.
 * - No `session/load` starts after a delete of the session has finished.
 *
 * Opens (unsuppressed `loadSession`), a prompt's suppressed `ensureSession`,
 * idle closes, and deletes overlap in generated orders. The rollout read and
 * the provider's load are held at gates the scenario releases, so the
 * interleavings the event loop allows are all reachable.
 *
 * Scope: a session loaded with its replay suppressed (by a prompt) holds no
 * messages, so at this layer an open may also return none until a reload
 * replays them; the adapter then reads the rollout instead. That is allowed here.
 * A partial or doubled transcript never is.
 *
 * Scope: no delete follows a prompt's suppressed reopen. A reopen whose
 * `session/load` straddles a delete marks the session loaded again when it
 * finishes, so a later open reloads it. That happens on main too, and is
 * tracked separately.
 */

type Operation =
  | { kind: "open" }
  | { kind: "openTwice" }
  | { kind: "ensure" }
  | { kind: "ensureSuppressed" }
  | { kind: "idleClose" }
  | { kind: "delete" }
  | { kind: "releaseRead" }
  | { kind: "releaseLoad" }
  | { kind: "yield" };
type Scenario = {
  backendId: "acp:antigravity" | "acp:grok";
  /**
   * How the session was first loaded, if at all. An open of an idle-closed
   * session shows the transcript already in memory; a prompt's suppressed
   * load leaves none, so the next open reloads it through the overlay. A
   * cold session loads through the overlay on its first open.
   */
  primedBy: "open" | "prompt" | "cold";
  assistantChunks: number;
  operations: Operation[];
};

const operation: fc.Arbitrary<Operation> = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ kind: "open" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "openTwice" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "ensure" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "ensureSuppressed" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "idleClose" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "delete" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "releaseRead" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "releaseLoad" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "yield" as const }) },
);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  backendId: fc.constantFrom("acp:antigravity" as const, "acp:grok" as const),
  primedBy: fc.constantFrom("open" as const, "prompt" as const, "cold" as const),
  assistantChunks: fc.integer({ min: 1, max: 3 }),
  operations: fc.array(operation, { minLength: 1, maxLength: 16, size: "max" }),
});

const sessionId = "idle-reopen-model";

async function yieldOnce(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

class Gate {
  private readonly waiting: Array<() => void> = [];
  async pass(): Promise<void> {
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }
  releaseOne(): void {
    this.waiting.shift()?.();
  }
  releaseAll(): void {
    while (this.waiting.length > 0) this.releaseOne();
  }
  get size(): number {
    return this.waiting.length;
  }
}

async function replay({ backendId, primedBy, assistantChunks, operations }: Scenario): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-idle-model-"));
  const stateDb = openInMemoryStateDb();
  const sessionStore = new AcpSessionStore(stateDb);
  const store = new AcpRolloutStore(root);
  let now = 1_795_600_000_000;
  store.appendUpdate({
    backendId,
    sessionId,
    receivedAt: now,
    update: { kind: "pwragent_user_prompt", prompt: "question", turnId: "turn-1" },
  });
  sessionStore.upsertSession({
    backendId,
    sessionId,
    title: "Idle reopen model",
    cwd: root,
    executionMode: "default",
    status: "idle",
    hasConversationHistory: true,
    createdAt: now,
    updatedAt: now,
  });

  const reads = new Gate();
  const loads = new Gate();
  let gated = false;
  const rolloutStore = {
    appendUpdate: store.appendUpdate.bind(store),
    readUpdates: store.readUpdates.bind(store),
    readUpdatesAsync: async (params: Parameters<AcpRolloutStore["readUpdatesAsync"]>[0]) => {
      if (gated) await reads.pass();
      return await store.readUpdatesAsync(params);
    },
  };
  const transport = new FakeAcpAgentTransport({
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, session: { close: true } } },
  });
  let loadsInFlight = 0;
  let maxLoadsInFlight = 0;
  let deleteFinished = false;
  let loadsAfterDelete = 0;
  const baseRequest = transport.request.bind(transport);
  transport.request = async (method, params, timeoutMs) => {
    if (method === "session/close" || method.endsWith("session/delete")) return {};
    if (method !== "session/load") return await baseRequest(method, params, timeoutMs);
    if (deleteFinished) loadsAfterDelete += 1;
    loadsInFlight += 1;
    maxLoadsInFlight = Math.max(maxLoadsInFlight, loadsInFlight);
    try {
      if (gated) await loads.pass();
      const timestamp = 1_795_700_000_000;
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "question" },
        timestamp,
      });
      for (let chunk = 0; chunk < assistantChunks; chunk += 1) {
        await yieldOnce();
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `answer${chunk}.` },
          timestamp: timestamp + 1 + chunk,
        });
      }
      return {};
    } finally {
      loadsInFlight -= 1;
    }
  };
  const client = new AcpAgentClient({ backendId, store: sessionStore, rolloutStore, transport, now: () => now });
  const expected = [
    "user:question",
    `assistant:${Array.from({ length: assistantChunks }, (_, chunk) => `answer${chunk}.`).join("")}`,
  ];
  type Open = { step: number; deleteIssued: boolean; result: Promise<string[] | Error> };
  const opens: Open[] = [];
  const pending: Array<Promise<unknown>> = [];
  let deleteIssued = false;
  let suppressedIssued = false;
  let idleClosedOnce = false;
  let suppressedLoad = primedBy === "prompt";

  async function settleOperations(): Promise<void> {
    // After the scheduled interleavings, let current and future reads and
    // loads pass. A released read may still be waiting for file I/O.
    gated = false;
    reads.releaseAll();
    loads.releaseAll();
    await Promise.allSettled(pending);
  }

  try {
    await client.initialize();
    const metadata = () => sessionStore.getSession(backendId, sessionId)!;
    // Start loaded, as a thread the operator opened or prompted earlier.
    if (primedBy === "open") await client.loadSession(metadata());
    else if (primedBy === "prompt") await client.ensureSession(metadata(), { suppressTranscriptReplay: true });
    gated = true;

    for (const [step, op] of operations.entries()) {
      // After a delete the adapter has removed the session, so nothing opens
      // or ensures it again; only work already started can race the delete.
      if (deleteIssued && op.kind !== "releaseRead" && op.kind !== "releaseLoad" && op.kind !== "yield") continue;
      if (op.kind === "open" || op.kind === "openTwice") {
        // Two opens in one tick both pass the reader's wait before either
        // registers its load.
        for (let copy = 0; copy < (op.kind === "openTwice" ? 2 : 1); copy += 1) {
          const result = client.loadSession(metadata()).then(
            (replay) => replay.messages.map((message) => `${message.role}:${message.text}`),
            (error: unknown) => error instanceof Error ? error : new Error(String(error)),
          );
          opens.push({ step, deleteIssued, result });
          pending.push(result);
        }
      } else if (op.kind === "ensure") {
        // The adapter's plain ensure. On an idle-closed session it reopens
        // with the replay suppressed, which is out of scope with a delete.
        if (idleClosedOnce) {
          suppressedIssued = true;
          suppressedLoad = true;
        }
        pending.push(client.ensureSession(metadata()).catch(() => undefined));
      } else if (op.kind === "ensureSuppressed") {
        suppressedIssued = true;
        suppressedLoad = true;
        pending.push(client.ensureSession(metadata(), { suppressTranscriptReplay: true }).catch(() => undefined));
      } else if (op.kind === "idleClose") {
        idleClosedOnce = true;
        now += 600_000;
        pending.push(client.closeIdleSessions({ idleMs: 60_000 }).catch(() => undefined));
      } else if (op.kind === "delete") {
        // Grok deletes through its own RPC; Antigravity here has no delete.
        if (backendId !== "acp:grok" || deleteIssued || suppressedIssued) continue;
        deleteIssued = true;
        pending.push(client.deleteSession(sessionId).then(
          (deleted) => { deleteFinished = deleted; },
          () => undefined,
        ));
      } else if (op.kind === "releaseRead") {
        reads.releaseOne();
      } else if (op.kind === "releaseLoad") {
        loads.releaseOne();
      }
      await yieldOnce();
    }

    await settleOperations();

    const results = await Promise.all(opens.map(async (open) => ({ step: open.step, open, value: await open.result })));
    const allowed = (value: string[] | Error): string[] | string =>
      value instanceof Error
        ? value.message
        : suppressedLoad && value.length === 0 ? expected : value;
    expect({
      atMostOneLoadInFlight: maxLoadsInFlight <= 1,
      deleteFinished,
      loadsAfterDelete,
      opens: results
        .filter(({ open }) => !open.deleteIssued && !deleteIssued)
        .map(({ step, value }) => ({ step, value: allowed(value) })),
    }).toEqual({
      atMostOneLoadInFlight: true,
      deleteFinished: deleteIssued,
      loadsAfterDelete: 0,
      opens: results
        .filter(({ open }) => !open.deleteIssued && !deleteIssued)
        .map(({ step }) => ({ step, value: expected })),
    });
    if (!deleteIssued) {
      const final = await client.loadSession(metadata());
      expect(allowed(final.messages.map((message) => `${message.role}:${message.text}`))).toEqual(expected);
    }
  } finally {
    if (gated) await settleOperations();
    await client.dispose();
    stateDb.close();
    await rm(root, { recursive: true, force: true });
  }
}

describe("ACP idle-closed session reopen under overlapping work", () => {
  // Shrunk counterexample: a suppressed reopen finished while an open read
  // local history, and the open then joined nothing and returned only the
  // user's prompt, without the reply.
  it("replays into an open whose reopen finished during its history read", async () => {
    await replay({
      backendId: "acp:antigravity",
      primedBy: "prompt",
      assistantChunks: 1,
      operations: [{ kind: "idleClose" }, { kind: "ensureSuppressed" }, { kind: "openTwice" }],
    });
  });

  // Shrunk counterexample: two opens of an idle-closed session in one tick
  // both read history and ran overlays: two loads at once, and one open
  // returned the prompt without its reply.
  it("lets a second open in the same tick wait for the first one's reopen", async () => {
    await replay({
      backendId: "acp:antigravity",
      primedBy: "prompt",
      assistantChunks: 1,
      operations: [{ kind: "idleClose" }, { kind: "openTwice" }, { kind: "ensure" }],
    });
  });

  // Shrunk counterexample: a delete during a cold open's history read was
  // followed by that open's session/load.
  it("does not load a session deleted while its history was read", async () => {
    await replay({
      backendId: "acp:grok",
      primedBy: "cold",
      assistantChunks: 1,
      operations: [{ kind: "openTwice" }, { kind: "delete" }, { kind: "releaseLoad" }],
    });
  });

  // Shrunk counterexample: an open waiting on another open's load re-ran
  // after a delete and loaded the deleted session.
  it("does not load a session deleted while an open waited on another load", async () => {
    await replay({
      backendId: "acp:grok",
      primedBy: "cold",
      assistantChunks: 1,
      operations: [{ kind: "open" }, { kind: "open" }, { kind: "delete" }],
    });
  });

  // Shrunk counterexample: the second of two same-tick opens waited inside
  // ensureSession, re-ran after a delete, and loaded the deleted session.
  it("does not load a session deleted while an ensure waited on a load", async () => {
    await replay({
      backendId: "acp:grok",
      primedBy: "cold",
      assistantChunks: 1,
      operations: [{ kind: "openTwice" }, { kind: "delete" }, { kind: "yield" }],
    });
  });

  it("keeps one load in flight and an exact transcript across generated overlaps", async () => {
    // Searched locally at 4,000 runs; raise this to search again.
    await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
  });
});
