import fc from "fast-check";
import { expect, it } from "vitest";
import type { WorkflowForgeBinding } from "@pwragent/shared/workflow-setup";
import type { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { WorkflowSetupStore } from "@pwragent/sqlite-storage/workflow-setup-store";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { WorkflowService } from "../workflows/workflow-service";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// Every generated filter can distinguish /a and /b. The third witness represents
// all other paths, including projects created after the last exclusion was saved.
const paths = ["/a", "/b", "/future"];
type Rule = Pick<WorkflowForgeBinding, "scope" | "projects" | "enabled">;
const all: Rule = { scope: "all", projects: [], enabled: true };
const override: Rule = { scope: "only", projects: ["/a"], enabled: true };
const choose = fc.constantFrom<Rule>(
  all, override, { ...override, projects: ["/b"] }, { ...override, projects: ["/b", "/a"] },
  { ...all, scope: "except", projects: ["/a", "/b"] }, { ...all, enabled: false },
);
type Slot = { owner: string; rule: Rule; revision: number };

function assignments(slots: Slot[]) {
  return paths.map(project => {
    const defaults: string[] = [];
    const overrides: string[] = [];
    for (const { owner, rule } of slots) {
      if (!rule.enabled) continue;
      switch (rule.scope) {
        case "only": if (rule.projects.includes(project)) overrides.push(owner); break;
        case "except": if (!rule.projects.includes(project)) defaults.push(owner); break;
        case "all": defaults.push(owner); break;
      }
    }
    return { ambiguous: defaults.length > 1 || overrides.length > 1, owner: overrides[0] ?? defaults[0] };
  });
}

it("serializes competing authorizations as single-owner assignments, even with stale same-Agent edits", async () => {
  const db = openInMemoryStateDb();
  const clock = createSimulatedClock();
  try {
    await fc.assert(fc.asyncProperty(fc.scheduler(), choose, choose, async (scheduler, edit, replacement) => {
      db.raw.exec("DELETE FROM workflow_setup_history; DELETE FROM workflow_bindings; DELETE FROM workflow_forge_bindings");
      const files = new Map<string, unknown>();
      let nextId = 0;
      const setup = new WorkflowSetupStore(db, {
        write(data) {
          const key = String(++nextId);
          files.set(key, structuredClone(data));
          return key;
        },
        read: key => files.get(key),
        remove: key => files.delete(key),
      });
      const store = { setup, get: () => ({ slug: "review", inputs: {}, nodes: [] }), versions: () => [1] } as unknown as WorkflowGraphStore;
      const host = {
        resolveAgentCallerExecutionMode: ({ threadId }: { threadId: string }) =>
          scheduler.schedule(Promise.resolve("full-access"), "mode " + threadId),
        getThreadAgentMetadata: ({ threadId }: { threadId: string }) =>
          scheduler.schedule(Promise.resolve({ name: threadId }), "Agent " + threadId),
      } as unknown as DesktopBackendRegistry;
      const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, {} as ScriptService);
      const saved = new Map<string, Slot>();
      async function race(commands: [string, Rule][]) {
        let settled = 0;
        const pending = commands.map(async ([owner, rule]) => {
          const revision = saved.get(owner)?.revision ?? 0;
          const result = await service.handle("workflow_setup", {
            slug: "review", version: 1, revision, action: "bind",
            binding: { ...rule, kind: "forge", event: "pr-review", input: {} },
          }, { backend: "codex", threadId: owner, transport: "mcp" }).then(() => "saved", (error: Error) => error.message);
          const candidate = { owner, rule, revision: revision + 1 };
          const next = new Map(saved).set(owner, candidate);
          const stale = revision !== (saved.get(owner)?.revision ?? 0);
          if (stale || assignments([...next.values()]).some(slot => slot.ambiguous)) {
            expect(result).toMatch(/conflict/i);
          } else {
            expect(result).toBe("saved");
            saved.set(owner, candidate);
          }
          const expected = assignments([...saved.values()]).map(slot => slot.owner);
          expect(paths.map(key => setup.matchForge("pr-review", key)?.actor.threadId)).toEqual(expected);
          const select = service.forgeRouting().select;
          expect(paths.map(key => select("pr-review", key).match?.actor.threadId)).toEqual(expected);
          expect(files.size).toBe([...saved.values()].reduce((sum, slot) => sum + slot.revision, 0));
        });
        const completed = Promise.allSettled(pending.map(task => task.finally(() => { settled++; })));
        await drainSchedulerUntil(scheduler, () => settled === commands.length);
        for (const result of await completed) if (result.status === "rejected") throw result.reason;
      }
      try {
        await race([["base", all], ["one", override], ["two", override], ["base", all]]);
        expect(saved.size).toBe(2);
        clock.advance(1);
        await race([["base", edit], ["one", replacement], ["two", { ...all, scope: "except", projects: ["/b"] }]]);
      } finally {
        service.stop();
      }
    }), { numRuns: 5 });
  } finally {
    clock.restore();
    db.close();
  }
});
