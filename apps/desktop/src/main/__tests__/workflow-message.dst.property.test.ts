import fc from "fast-check";
import { expect, it } from "vitest";
import type { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { WorkflowRun } from "@pwragent/owner-core/workflow-graph-engine";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { WorkflowService } from "../workflows/workflow-service";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const message = { platform: "slack", conversationId: "local", actorId: "actor", text: "hit", id: "m" };
const rule = { ...message, kind: "inbound_message", enabled: true, input: {} };
const row = { scope: '["codex","worker"]', slug: "run", revision: 1, version: 1, file: "setup" };

// The storage fixture models only the single, synchronous claim, exercised
// against real SQLite in workflow-parity.integration.test.ts.
it("rechecks policy at admission even when an overlap arrives during an authorization await", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 16 }), fc.boolean(),
    async (scheduler, overlaps, revoke) => {
      let enabled = true;
      let reads = 0;
      let admissions = 0;
      let started = 0;
      let afterRevocation = 0;
      const store = {
        recover: () => [],
        pendingTasks: () => [],
        read: () => {
          reads++;
          return { triggers: Array(overlaps).fill(rule), values: {} };
        },
        get: () => ({ version: 1, slug: "run", inputs: {}, nodes: [{ id: "test" }] }),
        write: () => "key",
        save: () => {
          if (!enabled) afterRevocation++;
          admissions++;
        },
        setup: {
          eventCandidates: () => [row],
          admitEvent: (...args: unknown[]) => {
            started++;
            if (!admissions) (args.at(-1) as () => WorkflowRun | undefined)();
          },
        },
      } as unknown as WorkflowGraphStore;
      const host = {
        resolveAgentCallerExecutionMode: () => scheduler.schedule(Promise.resolve("full-access"), "mode"),
        getThreadAgentMetadata: () => scheduler.schedule(Promise.resolve({}), "agent"),
      } as unknown as DesktopBackendRegistry;
      const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, {} as ScriptService);
      service.start({ available: () => false, changed: () => {}, inboundEnabled: () => true });
      try {
        let finished = false;
        const deliver = () => service.schedules.inbound(message, () => enabled, () => 100);
        const pending = Promise.all([deliver(), deliver(),
          scheduler.schedule(Promise.resolve(), "policy").then(() => { enabled = !revoke; }),
        ]).finally(() => { finished = true; });
        await drainSchedulerUntil(scheduler, () => finished);
        await pending;
        expect(reads).toBe(2);
        expect(started).toBe(2);
        expect(afterRevocation).toBe(0);
        expect(admissions).toBeLessThanOrEqual(1);
        if (!revoke) expect(admissions).toBe(1);
      } finally {
        service.stop();
      }
    }), {
      numRuns: dstRunCount(5),
      // Revoke before both asynchronous Agent checks finish.
      examples: [[fc.schedulerFor([3, 1, 4, 2, 5]), 1, true]],
    });
});
