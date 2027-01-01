import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupMessagingRuntimeStores,
  initializeFederationForMessagingTests,
  prepareMessagingRuntimeStore,
} from "./helpers/messaging-runtime-harness";

const harnessMocks = vi.hoisted(() => ({
  evaluatedModuleLoggers: new Set<string>(),
  getMainLoggerCalls: 0,
  profileStateDbMockCalls: 0,
}));

vi.mock("../log", () => ({
  getMainLogger: vi.fn((name: string) => {
    harnessMocks.evaluatedModuleLoggers.add(name);
    harnessMocks.getMainLoggerCalls += 1;
    return {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
  }),
}));

vi.mock("../state/migration", () => ({
  migrateIfNeeded: () => ({ status: "already-migrated" }),
}));

vi.mock("../profile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../profile")>();
  return {
    ...actual,
    resolveActiveProfilePath: (
      relativePath: Parameters<typeof actual.resolveActiveProfilePath>[0],
      options?: Parameters<typeof actual.resolveActiveProfilePath>[1],
    ) => {
      if (relativePath === "state/state.db") {
        harnessMocks.profileStateDbMockCalls += 1;
        return ":memory:";
      }
      return actual.resolveActiveProfilePath(relativePath, options);
    },
  };
});

// Snapshot which real modules finished transforming and evaluating during
// Vitest collection, before any beforeEach/test hook timeout clock starts.
const loggersEvaluatedDuringCollection = new Set(harnessMocks.evaluatedModuleLoggers);

afterEach(cleanupMessagingRuntimeStores);

describe("messaging-runtime-harness", () => {
  it("loads the federation and messaging graphs during collection rather than inside hooks", async () => {
    expect(loggersEvaluatedDuringCollection.has("pwragent:federation-runtime")).toBe(true);
    expect(loggersEvaluatedDuringCollection.has("pwragent:state")).toBe(true);
    expect(loggersEvaluatedDuringCollection.has("pwragent:messaging")).toBe(true);
    // The lazily-loaded controller module is already evaluated during collection,
    // so importing it again triggers no top-level module evaluation.
    const loggerCallsBefore = harnessMocks.getMainLoggerCalls;
    await import("../messaging/core/messaging-controller");
    expect(harnessMocks.getMainLoggerCalls).toBe(loggerCallsBefore);
  });

  it("keeps hoisted log and in-memory profile mocks active when preparing runtime state", async () => {
    const callsBefore = harnessMocks.profileStateDbMockCalls;
    await initializeFederationForMessagingTests();
    await prepareMessagingRuntimeStore("pwragent-harness-check-");
    expect(harnessMocks.profileStateDbMockCalls).toBeGreaterThan(callsBefore);
  });
});
