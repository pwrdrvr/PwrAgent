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

  it("recognizes every member dependency id even when ThreadTurnQueue combines two coalesced batches", () => {
    const db = openInMemoryStateDb();
    try {
      const store = new ThreadDependencyStore(db.raw);
      const batch1 = [sampleDependency("dep-1a"), sampleDependency("dep-1b")];
      const batch2 = [sampleDependency("dep-2a"), sampleDependency("dep-2b")];
      const combined = {
        kind: "pwragent" as const,
        deliveredMessages: [
          { origin: buildCoalescedMessageOrigin(batch1), receivedAt: 1_000, inputItemCount: 1 },
          { origin: buildCoalescedMessageOrigin(batch2), receivedAt: 2_000, inputItemCount: 1 },
        ],
      };
      db.raw.prepare(
        "INSERT INTO thread_message_origins(backend, thread_id, message_id, created_at, payload) VALUES (?, ?, ?, ?, ?)",
      ).run(PARENT.backend, PARENT.threadId, "msg-nested-coalesced-1", 2_000, JSON.stringify(combined));
      for (const claim of [...batch1, ...batch2]) {
        expect(store.hasDeliveryReceipt(claim), `missing receipt for ${claim.id}`).toBe(true);
      }
      expect(store.hasDeliveryReceipt(sampleDependency("dep-missing"))).toBe(false);
    } finally {
      db.close();
    }
  });
});
