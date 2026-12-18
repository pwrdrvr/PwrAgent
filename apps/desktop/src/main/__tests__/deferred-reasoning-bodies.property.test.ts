import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasInlineReasoningBodyText,
  summarizeReasoningPreview,
} from "@pwragent/shared/codex-protocol-items";
import type {
  AppServerBackendKind,
  AppServerReadThreadResponse,
  AppServerThreadReasoningEntry,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { projectThreadDisplay } from "../app-server/thread-display";
import { readThreadForPeer } from "../federation/federation-owner-thread-reads";
import {
  materializeFederationThreadRead,
  projectFederationThreadRead,
} from "../federation/federation-thread-read";
import {
  resetDesktopOverlayStoreForTests,
  setDesktopOverlayStoreForTests,
} from "../storage/desktop-overlay-store";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

let db: StateDb;
let tempDir: string;

beforeEach(() => {
  const fixture = createTempStateDb("deferred-reasoning-mbt-");
  tempDir = fixture.tempDir;
  db = StateDb.open(fixture.dbPath);
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
});

afterEach(() => {
  resetDesktopOverlayStoreForTests();
  vi.restoreAllMocks();
  db.close();
  removeTempStateDbDir(tempDir);
});

type ReasoningSpec = {
  turnIndex: number;
  entryId: string;
  status: "completed" | "in_progress" | undefined;
  turnStatus: "completed" | "in_progress";
  summary: string[];
  content: string[];
  createdAt: number;
  durationMs?: number;
};

type HydrationScenario = {
  backend: "codex" | "claude" | "acp:grok";
  activeTurnIndex: number | undefined;
  codexTurnReadFails: boolean;
  entries: ReasoningSpec[];
};

const nonEmptyLineArb = fc.stringMatching(/^[A-Za-z0-9 .,:/_-]{1,32}$/);
const maybeWhitespaceArb = fc.oneof(
  fc.constant(""),
  fc.constant("   \n\t "),
  nonEmptyLineArb,
  nonEmptyLineArb.map((s) => `${s}\n${"step ".repeat(30)}`),
);

const reasoningSpecArb: fc.Arbitrary<ReasoningSpec> = fc.record({
  turnIndex: fc.integer({ min: 0, max: 3 }),
  // Deliberately small ID pool so cross-turn entry.id collisions occur frequently.
  entryId: fc.constantFrom("reason-a", "reason-b"),
  status: fc.constantFrom("completed" as const, "in_progress" as const, undefined),
  turnStatus: fc.constantFrom("completed" as const, "in_progress" as const),
  summary: fc.array(maybeWhitespaceArb, { minLength: 0, maxLength: 2, size: "max" }),
  content: fc.array(maybeWhitespaceArb, { minLength: 0, maxLength: 2, size: "max" }),
  createdAt: fc.integer({ min: 1_000, max: 9_000 }),
  durationMs: fc.option(fc.integer({ min: 0, max: 60_000 }), { nil: undefined }),
});

const hydrationScenarioArb: fc.Arbitrary<HydrationScenario> = fc.record({
  backend: fc.constantFrom("codex" as const, "claude" as const, "acp:grok" as const),
  activeTurnIndex: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
  codexTurnReadFails: fc.boolean(),
  entries: fc.array(reasoningSpecArb, { minLength: 1, maxLength: 6, size: "max" }),
});

function deduplicatePerTurn(specs: ReasoningSpec[]): ReasoningSpec[] {
  const seen = new Set<string>();
  const out: ReasoningSpec[] = [];
  for (const spec of specs) {
    const key = `${spec.turnIndex}:${spec.entryId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(spec);
  }
  return out;
}

function buildStubCodexClient(overrides: Record<string, unknown> = {}) {
  return {
    close: vi.fn(async () => undefined),
    onNotification: vi.fn(() => () => undefined),
    onServerRequest: vi.fn(() => () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    ...overrides,
  };
}

function toReasoningEntry(spec: ReasoningSpec): AppServerThreadReasoningEntry {
  const turnId = `turn-${spec.turnIndex}`;
  return {
    type: "reasoning",
    id: spec.entryId,
    createdAt: spec.createdAt,
    ...(spec.durationMs !== undefined ? { durationMs: spec.durationMs } : {}),
    ...(spec.status !== undefined ? { status: spec.status } : {}),
    summary: spec.summary,
    content: spec.content,
    turn: { id: turnId, status: spec.turnStatus },
  };
}

async function replayHydrationScenario(scenario: HydrationScenario) {
  const specs = deduplicatePerTurn(scenario.entries);
  const reasoningEntries = specs.map(toReasoningEntry);
  const threadId = scenario.backend === "claude"
    ? "11111111-2222-4333-8444-555555555555"
    : `thread-${scenario.backend}`;
  const activeTurnId = scenario.activeTurnIndex !== undefined
    ? `turn-${scenario.activeTurnIndex}`
    : undefined;

  const replay: AppServerThreadReplay = {
    entries: reasoningEntries,
    messages: [],
    pagination: { supportsPagination: true, hasPreviousPage: false },
    threadStatus: activeTurnId ? "active" : "idle",
  };
  const rawResponse: AppServerReadThreadResponse = {
    backend: scenario.backend,
    threadId,
    fetchedAt: 10_000,
    threadStatus: replay.threadStatus,
    replay,
  };

  // Oracle check 1: projectThreadDisplay with deferReasoningBodies=false preserves exact inline bodies.
  const legacy = projectThreadDisplay(
    rawResponse,
    { backend: scenario.backend, threadId, display: { resource: "transcript" } },
    activeTurnId ? { activeTurnId } : undefined,
  );
  expect(legacy.replay.entries).toHaveLength(reasoningEntries.length);
  for (let i = 0; i < reasoningEntries.length; i += 1) {
    const out = legacy.replay.entries[i] as AppServerThreadReasoningEntry;
    expect(out.summary).toEqual(reasoningEntries[i]!.summary);
    expect(out.content).toEqual(reasoningEntries[i]!.content);
    expect(out.bodyDeferred).toBeUndefined();
    expect(out.bodyRef).toBeUndefined();
  }

  // Oracle check 2: projectThreadDisplay with deferReasoningBodies=true matches deferral rules.
  const projected = projectThreadDisplay(
    rawResponse,
    {
      backend: scenario.backend,
      threadId,
      display: { resource: "transcript", deferReasoningBodies: true },
    },
    activeTurnId ? { activeTurnId } : undefined,
  );
  for (let i = 0; i < reasoningEntries.length; i += 1) {
    const raw = reasoningEntries[i]!;
    const out = projected.replay.entries[i] as AppServerThreadReasoningEntry;
    const shouldDefer =
      raw.status !== "in_progress"
      && raw.turn?.status !== "in_progress"
      && (!activeTurnId || raw.turn?.id !== activeTurnId)
      && hasInlineReasoningBodyText(raw);
    if (shouldDefer) {
      expect(out.bodyDeferred).toBe(true);
      expect(out.summary).toEqual([]);
      expect(out.content).toEqual([]);
      expect(out.preview).toBe(summarizeReasoningPreview(raw));
      expect((out.preview ?? "").length).toBeLessThanOrEqual(96);
      expect(out.bodyRef).toMatchObject({
        backend: scenario.backend,
        threadId,
        turnId: raw.turn?.id,
        entryId: raw.id,
      });
      expect(out.createdAt).toBe(raw.createdAt);
      expect(out.durationMs).toBe(raw.durationMs);
      expect(out.status).toBe(raw.status);
    } else {
      expect(out.bodyDeferred).toBeUndefined();
      expect(out.bodyRef).toBeUndefined();
      expect(out.summary).toEqual(raw.summary);
      expect(out.content).toEqual(raw.content);
    }
  }

  // Oracle check 3: Hydrating each deferred entry through DesktopBackendRegistry + Federation
  // MUST return the exact (summary, content) for that (turnId, entryId) — never another turn's.
  const store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);

  const readThreadTurnSpy = vi.fn(async (params: { turnId: string }) => {
    if (scenario.codexTurnReadFails) {
      throw new Error("simulated turn read miss");
    }
    return {
      entries: reasoningEntries.filter((entry) => entry.turn?.id === params.turnId),
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
    } satisfies AppServerThreadReplay;
  });
  const readThreadSpy = vi.fn(async () => replay);
  const registry = createDesktopBackendRegistry({
    codexClient: buildStubCodexClient({
      readThread: readThreadSpy,
      readThreadTurn: readThreadTurnSpy,
    }) as never,
    overlayStore: store,
    messagingStore: null,
  });
  const internals = registry as unknown as {
    claudeBackend: { readThread: (id: string, options?: unknown) => Promise<AppServerThreadReplay> };
    acpBackend: {
      getSession: (backendId: string, sessionId: string) => unknown;
      readReplay: (backendId: string, sessionId: string) => Promise<AppServerThreadReplay>;
    };
  };
  vi.spyOn(internals.claudeBackend, "readThread").mockResolvedValue(replay);
  vi.spyOn(internals.acpBackend, "getSession").mockReturnValue({
    sessionId: threadId,
    backend: scenario.backend as AppServerBackendKind,
    cwd: "/tmp/workspace",
    createdAt: "2026-04-01T10:00:00.000Z",
    updatedAt: "2026-04-01T10:01:00.000Z",
  });
  vi.spyOn(internals.acpBackend, "readReplay").mockResolvedValue(replay);

  for (let i = 0; i < reasoningEntries.length; i += 1) {
    const raw = reasoningEntries[i]!;
    const out = projected.replay.entries[i] as AppServerThreadReasoningEntry;
    if (!out.bodyDeferred || !out.bodyRef) continue;
    readThreadSpy.mockClear();
    readThreadTurnSpy.mockClear();
    const hydratedOwner = await readThreadForPeer(registry, {
      backend: out.bodyRef.backend,
      threadId: out.bodyRef.threadId,
      display: {
        resource: "reasoning",
        reasoning: {
          ...(out.bodyRef.turnId ? { turnId: out.bodyRef.turnId } : {}),
          entryId: out.bodyRef.entryId,
        },
      },
      viewOnly: true,
    });
    const hydrated = materializeFederationThreadRead(projectFederationThreadRead(hydratedOwner));
    expect(hydrated.replay.entries).toHaveLength(1);
    const hydratedEntry = hydrated.replay.entries[0] as AppServerThreadReasoningEntry;
    expect({
      turnId: out.bodyRef.turnId,
      entryId: out.bodyRef.entryId,
      summary: hydratedEntry.summary,
      content: hydratedEntry.content,
      hasBodyDeferred: "bodyDeferred" in hydratedEntry,
      hasBodyRef: "bodyRef" in hydratedEntry,
    }).toEqual({
      turnId: raw.turn?.id,
      entryId: raw.id,
      summary: raw.summary,
      content: raw.content,
      hasBodyDeferred: false,
      hasBodyRef: false,
    });
    if (scenario.backend === "codex" && !scenario.codexTurnReadFails) {
      expect(readThreadTurnSpy).toHaveBeenCalledTimes(1);
      expect(readThreadSpy).not.toHaveBeenCalled();
    }
  }
}

// Shrunk MBT counterexample: Turn 0 and Turn 1 share entryId "reason-b" on Claude;
// hydrating Turn 1 must never return Turn 0's body on the fallback lookup.
const crossTurnDuplicateIdCounterexample: HydrationScenario = {
  backend: "claude",
  activeTurnIndex: undefined,
  codexTurnReadFails: false,
  entries: [
    {
      turnIndex: 0,
      entryId: "reason-b",
      status: "completed",
      turnStatus: "completed",
      summary: [],
      content: [],
      createdAt: 1_000,
    },
    {
      turnIndex: 1,
      entryId: "reason-b",
      status: "completed",
      turnStatus: "completed",
      summary: [],
      content: ["Turn 1 reasoning trace that must not be shadowed by Turn 0."],
      createdAt: 1_000,
    },
  ],
};

describe("deferred reasoning body model-based properties", () => {
  it("disambiguates duplicate reasoning entry IDs across turns (shrunk counterexample)", () =>
    replayHydrationScenario(crossTurnDuplicateIdCounterexample));

  it("disambiguates identical reasoning entry IDs across turns on Codex fallback, Claude, and ACP", async () => {
    await fc.assert(
      fc.asyncProperty(hydrationScenarioArb, replayHydrationScenario),
      { numRuns: 5 },
    );
  });

  it("produces distinct streaming revisions across summary and content boundary splits", () => {
    const variants: Array<{ summary: string[]; content: string[] }> = [
      { summary: ["a", "b"], content: [] },
      { summary: ["ab"], content: [] },
      { summary: [], content: ["a", "b"] },
      { summary: ["a\0b"], content: [] },
      { summary: ["a"], content: ["b"] },
    ];
    const revisions = variants.map(({ summary, content }) => {
      const projected = projectThreadDisplay(
        {
          backend: "codex",
          threadId: "thread-rev",
          fetchedAt: 1_000,
          replay: {
            entries: [
              {
                type: "reasoning",
                id: "reason-rev",
                createdAt: 1_000,
                status: "completed",
                summary,
                content,
                turn: { id: "turn-1", status: "completed" },
              },
            ],
            messages: [],
            pagination: { supportsPagination: true, hasPreviousPage: false },
          },
        },
        {
          backend: "codex",
          threadId: "thread-rev",
          display: { resource: "transcript", deferReasoningBodies: true },
        },
      );
      const entry = projected.replay.entries[0] as AppServerThreadReasoningEntry;
      return entry.bodyRef?.revision;
    });
    expect(new Set(revisions).size).toBe(variants.length);
  });
});
