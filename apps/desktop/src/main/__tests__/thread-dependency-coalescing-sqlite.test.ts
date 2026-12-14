import { describe, expect, it } from "vitest";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import { buildCoalescedMessageOrigin } from "../app-server/thread-dependency-coalescing";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const PARENT = { backend: "acp:antigravity" as const, threadId: "coordinator-1" };

function sampleDependency(id: string): ThreadDependency {
  const condition = {
    backend: "acp:antigravity" as const,
    threadId: `worker-${id}`,
    when: "turn_completed" as const,
    turnId: `turn-${id}`,
    title: `Worker ${id}`,
  };
  return {
    id,
    backend: PARENT.backend,
    threadId: PARENT.threadId,
    conditions: [condition],
    mode: "all",
    onFailure: "notify",
    continuation: `Process result from ${id}.`,
    status: "ready",
    outcome: "success",
    evidence: [{
      condition,
      state: "satisfied",
      reason: `Turn turn-${id} completed`,
      observedAt: 1_000,
    }],
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

describe("ThreadDependencyStore coalesced delivery receipts", () => {
  it("recognizes every member dependency id inside a coalesced message origin", () => {
    const db = openInMemoryStateDb();
    try {
      const store = new ThreadDependencyStore(db.raw);
      const claims = [sampleDependency("dep-a"), sampleDependency("dep-b"), sampleDependency("dep-c")];
      const origin = buildCoalescedMessageOrigin(claims);
      db.raw.prepare(
        "INSERT INTO thread_message_origins(backend, thread_id, message_id, created_at, payload) VALUES (?, ?, ?, ?, ?)",
      ).run(PARENT.backend, PARENT.threadId, "msg-coalesced-1", 1_000, JSON.stringify(origin));
      for (const claim of claims) {
        expect(store.hasDeliveryReceipt(claim)).toBe(true);
      }
      expect(store.hasDeliveryReceipt(sampleDependency("dep-other"))).toBe(false);
    } finally {
      db.close();
    }
  });
});
