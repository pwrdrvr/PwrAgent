import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ScriptCursor } from "@pwragent/owner-core/script-runtime";
import type { ScriptRunRecord } from "@pwragent/shared/scripts";
import { scriptDispatch } from "../scripts/script-dispatch";
import type { WorkflowEntry } from "../storage/desktop-workflow-graph-storage";
import { workflowScriptJournal } from "../workflows/workflow-script-journal";
import { scriptSteps } from "../scripts/script-steps";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function fixture() {
  const entries = new Map<string, WorkflowEntry>();
  const files = new Map<string, unknown>();
  const work = { claims: 0, writes: 0, reads: 0, effects: 0, restores: 0, restoredLabels: 0 };
  const parent: WorkflowEntry = {
    actor: { backend: "codex", threadId: "owner", turnId: "turn" },
    seq: 1, version: 1, iteration: 1, itemIndex: 0, stepId: "node", runId: "run", taskId: "guest",
    deadline: 10000, kind: "action", detached: false, status: "dispatching",
  };
  function key(entry: WorkflowEntry) {
    return JSON.stringify([entry.runId, entry.stepId, entry.iteration, entry.itemIndex]);
  }
  const store = {
    scriptClaims(owner: WorkflowEntry) {
      const labels = Array.from(entries.values()).filter(entry => entry.scriptParent === owner.taskId);
      work.restores++;
      work.restoredLabels += labels.length;
      return labels;
    },
    claimTask(entry: WorkflowEntry) {
      work.claims++;
      const id = key(entry);
      if (entries.has(id)) return entries.get(id)!;
      entries.set(id, entry);
      return entry;
    },
    transitionTask(entry: WorkflowEntry, status: WorkflowEntry["status"], patch: Partial<WorkflowEntry>) {
      const next = { ...entry, ...patch, status };
      entries.set(key(entry), next);
      return next;
    },
    write(value: unknown) {
      const name = `test-file-id-for-${++work.writes}` as const;
      files.set(name, value);
      return name;
    },
    read(name: string) {
      work.reads++;
      return files.get(name);
    },
    discardTaskResult: vi.fn(),
  };
  function open(effect: () => Promise<string>, owner = parent, revision = "v1", input = {}) {
    const controller = new AbortController();
    const journal = workflowScriptJournal(store, owner, {
      units: 0, estimatedMicros: 0, measuredMicros: 0, tokens: 0,
    }, {}, controller.signal, vi.fn(), vi.fn(), vi.fn());
    journal.bind(revision, "/project", input);
    const dispatch = scriptSteps({ scripts: true }, {
      project: "/project", workflow: true, tool: vi.fn(), decision: vi.fn(), prompt: vi.fn(),
    }, {
      slug: "test", status: "failed", version: 1, runId: "guest", logs: [], durationMs: 0,
      decisionCallCount: 0, agentPromptCount: 0, toolCallCount: 0,
    }, controller.signal, Infinity, () => { work.effects++; return effect(); }, value => value, journal);
    return {
      call: (label: string, config = {}) => dispatch("step.call", { label, config, kind: "swarmScript" }),
      verify: () => journal.verify(),
      prompt: () => dispatch("step.call", { kind: "rawLlm", label: "review", config: { prompt: "check" } }),
      stop: () => controller.abort(),
    };
  }
  return { open, work, parent, store };
}

it("keeps one external effect across concurrent contenders, owner loss and reordered failure delivery", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), async (scheduler, fail, cancel) => {
    const { open, work } = fixture();
    const effect = async () => {
      await scheduler.schedule(Promise.resolve(), "provider");
      if (fail) throw Error("offline");
      return "ok";
    };
    const first = open(effect);
    const other = open(effect);
    const initial = first.call("run");
    const competing = scheduler.schedule(Promise.resolve(), "contender").then(() => other.call("run"));
    const shutdown = scheduler.schedule(Promise.resolve(), "shutdown").then(() => { if (cancel) first.stop(); });
    let done = false;
    const calls = Promise.allSettled([initial, competing, shutdown]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [original] = await calls;
    const interrupted = original.status === "rejected" && original.reason.name === "AbortError";
    const expected = interrupted ? "STEP_UNCERTAIN" : fail ? "CALL_FAILED" : "ok";
    const replay = () => open(effect).call("run").catch(error => error.code);
    expect(await replay()).toBe(expected);
    expect(await replay()).toBe(expected);
    expect(work.effects).toBe(1);
    expect(work.writes).toBe(Number(!interrupted));
  }), { numRuns: dstRunCount(20) });
});

it("never calls again after a lost terminal write", async () => {
  const { open, work, store } = fixture();
  const effect = async () => "ok";
  vi.spyOn(store, "write").mockImplementationOnce(() => { throw Error("full"); });
  await expect(open(effect).call("lost")).rejects.toThrow();
  await expect(open(effect).call("lost")).rejects.toMatchObject({ code: "STEP_UNCERTAIN" });
  await expect(open(effect).call("other")).rejects.toMatchObject({ code: "STEP_UNCERTAIN" });
  expect(work.effects).toBe(1);
});

it("distinguishes reordered fields from divergent arguments and graph inputs", async () => {
  const { open, work, parent } = fixture();
  const effect = async () => "ok";
  expect(await open(effect).call("existing", { b: 1, a: 2 })).toBe("ok");
  expect(await open(effect).call("existing", { a: 2, b: 1 })).toBe("ok");
  await expect(open(effect).call("existing", { a: 3 })).rejects.toMatchObject({ code: "STEP_CONFLICT" });
  expect(() => open(effect, parent, "v1", { changed: true })).toThrow("STEP_CONFLICT");
  expect(work.effects).toBe(1);
});

it("isolates every occurrence dimension and does one indexed claim per label on each pass", async () => {
  const { open, work, parent } = fixture();
  const effect = async () => "ok";
  for (const patch of [{}, { runId: "other" }, { itemIndex: 1 }, { iteration: 2 }, { seq: 2 }, { stepId: "next" }]) {
    await open(effect, { ...parent, ...patch }).call("same");
  }
  await open(effect, { ...parent }, "v2").call("same");
  expect(work.effects).toBe(7);
  for (const size of [8, 16, 32]) {
    const f = fixture();
    const labels = Array.from({ length: size }, (_, index) => "check/" + index);
    for (const order of [labels, labels.toReversed(), labels]) {
      const owner = f.open(effect);
      await Promise.all(order.map(label => owner.call(label)));
    }
    expect(f.work).toEqual({
      claims: 3 * size, writes: size, reads: size * 2, effects: size, restores: 2, restoredLabels: 2 * size,
    });
  }
});

it("rejects a changed race winner that skips an unresolved paid claim", async () => {
  const { open, work } = fixture();
  const done = async () => "ok";
  const original = open(done);
  await Promise.all([original.call("a"), original.call("b")]);
  const pending = original.prompt();
  original.stop();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  const recovered = open(done);
  await Promise.all([recovered.call("b"), recovered.call("a")]);
  expect(recovered.verify).toThrow("STEP_UNCERTAIN");
  await expect(recovered.call("extra")).rejects.toMatchObject({ code: "STEP_UNCERTAIN" });
  expect(work.effects).toBe(3);
});

it("restores a priced decision to missing history without another spend admission", async () => {
  const { store, parent } = fixture();
  const decision = vi.fn(async () => ({ usage: { estimatedCostUsd: 0.00025, inputTokens: 10, outputTokens: 3 } }));
  const report = vi.fn();
  async function invoke() {
    const signal = new AbortController().signal;
    const journal = workflowScriptJournal(store, parent, {
      units: 0, estimatedMicros: 0, measuredMicros: 0, tokens: 0,
    }, {}, signal, vi.fn(), vi.fn(), vi.fn());
    journal.bind("v1", "/project", {});
    const record: ScriptRunRecord = {
      slug: "test", status: "failed", version: 1, runId: "guest", logs: [], durationMs: 0,
      decisionCallCount: 0, agentPromptCount: 0, toolCallCount: 0,
    };
    const caller = {
      project: "/project", workflow: true, tool: vi.fn(), decision, prompt: vi.fn(),
      reportSpend() { report(); journal.admitted(); },
    };
    const capabilities = { decisions: true };
    const dispatch = scriptSteps(capabilities, caller, record, signal, Infinity,
      scriptDispatch(capabilities, caller, new ScriptCursor("scope"), record, signal, Infinity), value => value, journal);
    await dispatch("step.call", { kind: "decision", label: "classify", config: { decisionId: "a", input: {} } });
    journal.verify();
    return record;
  }
  const first = await invoke();
  expect(first).toMatchObject({ decisionCallCount: 1, decisionSpend: { measuredMicros: 250, tokens: 13 } });
  const admissions = report.mock.calls.length;
  expect(first.steps).toEqual([{ kind: "decision", labelDigest: expect.stringMatching(/^[a-f0-9]{64}$/), outcome: "completed" }]);
  expect(await invoke()).toEqual({ ...first, steps: [{ ...first.steps![0], replayed: true }] });
  expect(decision).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledTimes(admissions);
});
