import { workflowJournal } from "./helpers/workflow-journal";
import { promptReceipt } from "../saved-prompts/prompt-template-service";
import type { PromptReceipt } from "@pwragent/shared/prompt-template";
import { ProviderConcurrencyScheduler, type ProviderConcurrencyWaitEntry } from "@pwragent/owner-core/provider-concurrency-scheduler";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { WorkflowRun, WorkflowStore } from "@pwragent/owner-core/workflow-graph-engine";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { withConflictWorkerSlot, WorkflowService } from "../workflows/workflow-service";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const caller = { backend: "codex", threadId: "owner", turnId: "parent", transport: "mcp" } as const;

type TurnStore = WorkflowStore & { setup: Pick<WorkflowGraphStore["setup"], "read"> };

type Job = { outcome: "completed" | "cancelled" | "refused"; noise: number };
const clean: Job = { outcome: "completed", noise: 0 };

// The owner can publish the terminal before start returns. Only this launch's
// first local terminal counts, regardless of concurrent completions or replay.
async function replay(jobs: Job[], concurrency: number, scheduler?: fc.Scheduler, forge = false) {
  const provider = forge ? "claude" : "codex";
  const graph = validateWorkflowGraph({
    id: "batch", slug: "batch", version: 1, inputs: { jobs: "array" },
    limits: { maxIterations: 1, maxStepsPerRun: 257 },
    nodes: [{ id: "run", type: "foreach", items: "input.jobs", failure: "collect", concurrency, timeoutMs: 60000,
      action: { type: "agent_turn", template: "job", backend: "codex", model: "test", role: "build", ...(forge ? { selector: "fast-coder" } : {}),
        reasoningEffort: "low", costUsd: 1, vars: { index: "$item" } } }],
    edges: [{ from: "run", port: "ok", exit: "done" }, { from: "run", port: "partial", exit: "partial" }],
  });
  const clock = createSimulatedClock();
  const files: unknown[] = [];
  const exits: string[] = [];
  const admissions: string[] = [];
  const { claimTask, transitionTask } = workflowJournal().store;
  const store: TurnStore & Pick<WorkflowGraphStore, "claimTask" | "transitionTask"> = {
    claimTask, transitionTask,
    setup: {
      read: (_actor, _slug, version) => ({
        version, revision: 1, history: [{ version, revision: 1, at: 0, action: "reset" }],
        values: {}, activeVersion: version,
        priorBinding: false, binding: undefined, nextAt: undefined, delivered: false,
      }),
    },
    admitTurn(_run, step, index) {
      const receipt = step.accounting![index]!;
      expect(receipt.units).toBe(0);
      const itemIndex = Number(receipt.turn!.turnId);
      expect(step.prompts).toContainEqual({ ...promptReceipt(String(itemIndex)), itemIndex });
      expect(receipt.requested).toMatchObject({ model: "test", effective: { backend: provider, model: "routed" } });
      admissions.push(receipt.turn!.turnId);
    },
    get: () => graph,
    write: (data) => String(files.push(data) - 1),
    read: (key) => files[Number(key)],
    save(run: WorkflowRun, ...steps) {
      for (const step of steps) if (step.status === "succeeded") {
        expect(step.prompts?.map(prompt => prompt.itemIndex).sort((a, b) => a! - b!))
          .toEqual(jobs.map((_, index) => index));
      }
      run.revision++;
      if (run.status !== "running") exits.push(run.exit ?? run.status);
    },
  };
  let visits = 0;
  let events = 0;
  const listeners = new Set<(event: AgentEvent) => void>();
  function emit(automationRunId: string, outcome: string, remote = false) {
    events++;
    for (const listener of listeners) {
      visits++;
      listener({
        backend: provider, ...(remote ? { federationTarget: { scope: "remote", instanceId: "peer" } } : {}),
        notification: { method: "thread/turnQueue/updated", params: {
          threadId: "owner", status: "terminal", automationRunId, terminalStatus: "turn/" + outcome,
        } },
      } as AgentEvent);
    }
  }
  const step = <T>(value: T, label: string) => scheduler
    ? scheduler.schedule(Promise.resolve(value), label) : Promise.resolve(value);
  const starts: number[] = [];
  const sources: Parameters<DesktopBackendRegistry["startAutomationHeadlessTurn"]>[0][] = [];
  const subscribers = new Set<(entries: readonly ProviderConcurrencyWaitEntry[]) => void>();
  const slots = new ProviderConcurrencyScheduler({ onAdmitted: entries => {
    for (const notify of subscribers) notify(entries);
  } });
  slots.setCap(provider, 1);
  const occupied: number[] = [];
  const host = {
    turnRouting: { handoff: async () => ({ backend: provider, model: "routed" }) },
    getProviderConcurrencyScheduler: () => slots,
    onProviderConcurrencyAdmitted: (notify: (entries: readonly ProviderConcurrencyWaitEntry[]) => void) => {
      subscribers.add(notify);
      return () => subscribers.delete(notify);
    },
    resolveThreadFileAccessRoots: async () => ["/repo"],
    resolveAgentCallerExecutionMode: () => step("full-access", "mode"),
    getThreadAgentMetadata: () => step({}, "metadata"),
    promptTemplateOwner: () => step({ service: {
      render: async (_: string, { vars, record }: { vars: { index: number }; record: (receipt: PromptReceipt) => void }) => {
        const text = await step(String(vars.index), "render");
        record(promptReceipt(text));
        return text;
      },
    } }, "template"),
    resolveThreadWorkspaceCwd: () => step("cwd", "workspace"),
    interruptTurn: async () => {},
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async startAutomationHeadlessTurn(params: Parameters<DesktopBackendRegistry["startAutomationHeadlessTurn"]>[0]) {
      const { automationRunId, input } = params;
      sources.push(params);
      if (input[0]?.type !== "text") throw new Error("Expected the job index");
      const index = Number(input[0].text);
      starts.push(index);
      if (forge) occupied.push(slots.getState().inFlightByProvider.get(provider)?.size ?? 0);
      const { outcome, noise } = jobs[index]!;
      if (outcome === "refused") {
        await step(null, "refusal");
        throw new Error("Turn refused");
      }
      void step(null, "terminal").then(() => {
        if (scheduler) emit(automationRunId, "cancelled", true);
        emit(automationRunId, outcome);
        for (let i = 0; i < noise; i++) emit("unrelated-" + i, "completed");
        if (scheduler) emit(automationRunId, outcome);
      });
      return step({ headlessThreadId: "worker-" + index, turnId: String(index),
        effectiveModel: { backend: provider, model: "routed" } }, "start response");
    },
  } as unknown as DesktopBackendRegistry;
  const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false,
    (url) => url, store as WorkflowGraphStore, {} as ScriptService);
  try {
    const indexes = jobs.map((_, index) => index);
    const trigger = forge ? (async () => {
      const context = { owner: caller, event: "ci-failure", project: "/repo", prKey: "github.com/test/repo#1",
        repository: { provider: "github", host: "github.com", owner: "test", repo: "repo" } } as const;
      const engine = service["engine"](caller, context);
      await engine.drive(engine.create(graph, { jobs: indexes }, caller, {}, { source: "forge", forge: context }));
      expect(occupied).toEqual(jobs.map(() => 1));
      for (const source of sources) expect(source).toMatchObject({ backend: provider, agentBackend: caller.backend, agentThreadId: caller.threadId });
      expect(subscribers.size).toBe(0);
      expect(slots.getState().inFlightByProvider.get(provider)?.size ?? 0).toBe(0);
    })() : service.handle("workflow_trigger", { slug: graph.slug, input: { jobs: indexes } }, caller);
    if (scheduler) await drainSchedulerUntil(scheduler, () => exits.length > 0 && scheduler.count() === 0);
    await trigger;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(exits).toEqual([jobs.every((job) => job.outcome === "completed") ? "done" : "partial"]);
    expect(admissions.sort()).toEqual(indexes.filter((index) => jobs[index]!.outcome !== "refused").map(String).sort());
    expect(starts.sort((a, b) => a - b)).toEqual(indexes);
    expect(listeners.size).toBe(0);
    return { visits, events };
  } finally {
    service.stop();
    clock.restore();
  }
}

it("charges each Forge child against a cap of one through failures and cancellations", async () => {
  await replay([clean, { ...clean, outcome: "refused" }, { ...clean, outcome: "cancelled" }, clean], 4, undefined, true);
});

it("retains an early completion across 64 unrelated queue updates before the start receipt", async () => {
  await replay([{ ...clean, noise: 64 }], 1);
});

it("releases the first subscriber before a second sequential turn starts", async () => {
  const order = fc.schedulerFor([1, 2, 3, 4, 5, 6, 7, 9, 8, 10, 11, 12, 13, 14, 16, 15]);
  const { visits, events } = await replay([clean, clean], 1, order);
  expect(visits).toBe(events);
});

it.each([8, 16, 32])("routes each event once across %d sequential agent launches", async (count) => {
  const { visits, events } = await replay(Array<Job>(count).fill(clean), 1);
  expect(visits).toBe(events);
});

it("joins overlapping launches once across refusals, early delivery, remote echoes and duplicates", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    outcome: fc.constantFrom("completed" as const, "cancelled" as const, "refused" as const),
    noise: fc.integer({ min: 0, max: 3 }),
  }), { minLength: 1, maxLength: 8, size: "max" }), fc.integer({ min: 1, max: 4 }),
  async (scheduler, jobs, concurrency) => {
    const { visits, events } = await replay(jobs, concurrency, scheduler);
    expect(visits).toBeLessThanOrEqual(events);
  }), { numRuns: dstRunCount(5) });
});

it("cannot create an orphan run when owner shutdown overtakes trigger authorization", async () => {
  const metadata = Promise.withResolvers<object>();
  const checking = Promise.withResolvers<void>();
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => {
      checking.resolve();
      return metadata.promise;
    },
  } as unknown as DesktopBackendRegistry;
  const graph = validateWorkflowGraph({
    id: "pause", slug: "pause", version: 1, inputs: {},
    nodes: [{ type: "wait", id: "timer", when: "timer", delayMs: 1000, timeoutMs: 2000 }],
    edges: [{ from: "timer", port: "ok", exit: "done" }],
    limits: { maxIterations: 1, maxStepsPerRun: 1 },
  });
  const writes: string[] = [];
  const store: TurnStore = {
    setup: { read() { throw new Error("Unexpected setup read after shutdown"); } },
    admitTurn() { writes.push("admission"); },
    get: () => graph,
    write: () => String(writes.push("input")),
    read: () => ({}),
    save: () => { writes.push("checkpoint"); },
  };
  const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false,
    (url) => url, store as WorkflowGraphStore, {} as ScriptService);
  const trigger = service.handle("workflow_trigger", { slug: graph.slug }, caller);
  await checking.promise;
  service.stop();
  metadata.resolve({});
  try {
    await expect(trigger).rejects.toThrow("stopped");
    expect(writes).toEqual([]);
  } finally {
    service.stop();
  }
});

it.each(["starting", "running"])("retains a %s worker slot after an interrupt fails until its terminal event", async phase => {
  const slots = new ProviderConcurrencyScheduler();
  slots.setCap("codex", 1);
  const signal = new AbortController();
  const starting = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<typeof caller>();
  const interrupted = Promise.withResolvers<void>();
  let listener: ((event: AgentEvent) => void) | undefined;
  const host = {
    getProviderConcurrencyScheduler: () => slots,
    onProviderConcurrencyAdmitted: () => () => {},
    onEvent: (receive: typeof listener) => {
      listener = receive;
      return () => { listener = undefined; };
    },
    interruptTurn: async () => { interrupted.resolve(); throw Error("delayed"); },
  } as unknown as DesktopBackendRegistry;
  const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String,
    {} as WorkflowGraphStore, {} as ScriptService);
  const work = withConflictWorkerSlot(host, "codex", "job", signal.signal, () =>
    service["terminal"]("job", signal.signal, "worker", () => {
      starting.resolve();
      return accepted.promise;
    }, () => ({ text: "done" })));
  const outcome = work.catch(error => error);
  await starting.promise;
  if (phase === "starting") signal.abort();
  accepted.resolve(caller);
  await Promise.resolve();
  signal.abort();
  await interrupted.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  const held = slots.getState().inFlightByProvider.get("codex")?.size ?? 0;
  listener?.({ backend: "codex", notification: { method: "thread/turnQueue/updated", params: {
    status: "terminal", automationRunId: "job", threadId: "owner", terminalStatus: "turn/cancelled",
  } } } as AgentEvent);
  expect(await outcome).toBe(signal.signal.reason);
  expect(held).toBe(1);
  expect(slots.getState().inFlightByProvider.get("codex")?.size ?? 0).toBe(0);
  expect(listener).toBeUndefined();
  service.stop();
});
