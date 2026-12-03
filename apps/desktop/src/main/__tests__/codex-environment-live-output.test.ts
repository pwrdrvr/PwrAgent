import fc from "fast-check";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { describe, expect, it } from "vitest";
import { CodexEnvironmentLiveOutput } from "../state/codex-environment-live-output";

const THREAD_KEY = "codex:thread-1";

function overlay(runs: Array<{ runId: string; status: "started" | "exited"; output?: string }>): ThreadOverlayState {
  return {
    backend: "codex",
    threadId: "thread-1",
    executionMode: "default",
    extraLinkedDirectories: [],
    codexEnvironmentRuntime: {
      executionTarget: "local",
      actionRuns: runs.map((run) => ({
        ...run, actionId: "dev", actionName: "Dev", command: "pnpm dev", startedAt: 1,
      })),
    },
  };
}

describe("CodexEnvironmentLiveOutput", () => {
  it("keeps reusable revisions scoped to the exact live tails after updates, drops, pruning and clears", () => {
    const operation = fc.record({
      kind: fc.constantFrom("set", "drop", "prune", "clear"), thread: fc.constantFrom("a", "b"),
      run: fc.constantFrom("dev", "test"), output: fc.constantFrom("old", "new", ""),
    });
    fc.assert(fc.property(fc.array(operation, { minLength: 6, maxLength: 40 }), (commands) => {
      const live = new CodexEnvironmentLiveOutput();
      const models = { a: new Map<string, string>(), b: new Map<string, string>() };
      const observed = new Map<string, string>();
      for (const { kind, thread, run, output } of commands) {
        const model = models[thread as keyof typeof models];
        if (kind === "set") {
          live.set(thread, run, output);
          model.set(run, output);
        } else if (kind === "drop") {
          live.drop(thread, run);
          model.delete(run);
        } else if (kind === "prune") {
          live.prune(thread, overlay([{ runId: run, status: "started" }]).codexEnvironmentRuntime);
          for (const key of model.keys()) if (key !== run) model.delete(key);
        } else {
          live.clear();
          models.a.clear();
          models.b.clear();
        }
        for (const [key, entries] of Object.entries(models)) {
          const stamp = `${key}:${live.revisionFor(key)}`;
          const expected = JSON.stringify([...entries].sort());
          if (observed.has(stamp)) expect(observed.get(stamp)).toBe(expected);
          observed.set(stamp, expected);
        }
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5), seed: 5017 });
  });

  it("overlays live output on running runs only", () => {
    const live = new CodexEnvironmentLiveOutput();
    live.set(THREAD_KEY, "running", "live tail");
    live.set(THREAD_KEY, "finished", "stale tail");
    const stored = overlay([
      { runId: "running", status: "started", output: "stored" },
      { runId: "finished", status: "exited", output: "final" },
    ]);

    const merged = live.apply(THREAD_KEY, stored);

    expect(merged?.codexEnvironmentRuntime?.actionRuns?.map((run) => run.output))
      .toEqual(["live tail", "final"]);
    expect(stored.codexEnvironmentRuntime?.actionRuns?.[0]?.output).toBe("stored");
  });

  it("returns the same object when nothing applies", () => {
    const live = new CodexEnvironmentLiveOutput();
    const stored = overlay([{ runId: "running", status: "started", output: "same" }]);
    expect(live.apply(THREAD_KEY, stored)).toBe(stored);
    live.set(THREAD_KEY, "running", "same");
    expect(live.apply(THREAD_KEY, stored)).toBe(stored);
    expect(live.apply("codex:other", stored)).toBe(stored);
  });

  it("prunes runs that are no longer running", () => {
    const live = new CodexEnvironmentLiveOutput();
    live.set(THREAD_KEY, "running", "a");
    live.set(THREAD_KEY, "finished", "b");
    live.set(THREAD_KEY, "evicted", "c");

    live.prune(THREAD_KEY, overlay([
      { runId: "running", status: "started" },
      { runId: "finished", status: "exited" },
    ]).codexEnvironmentRuntime);
    expect(live.threadKeys()).toEqual([THREAD_KEY]);

    live.drop(THREAD_KEY, "running");
    expect(live.threadKeys()).toEqual([]);
  });
});
