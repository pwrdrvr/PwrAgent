import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defineScript, scriptRevision } from "@pwragent/owner-core/script-registry";
import { resolveActiveProfilePath } from "../profile";
import { runScript, runScriptFixture } from "../scripts/script-runner";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const { start } = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("node:worker_threads", async (original) => ({
  ...await original<typeof import("node:worker_threads")>(),
  Worker: class {
    constructor() { return start(); }
  },
}));

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "script-transport-"));
  vi.stubEnv("PWRAGENT_HOME", home);
  start.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { force: true, recursive: true });
});

const script = defineScript({ slug: "transport", capabilities: { tools: ["inspect"] } },
  "export default function(ctx) { return ctx.tools.inspect({}); }");
const request = JSON.stringify([1, 1, "tools.call", { name: "inspect", args: {} }]);

it.each([
  request,
  JSON.stringify([1, 2, "messaging.guessed", {}]),
  JSON.stringify([1, 2, "result", "early"]),
  JSON.stringify([1, 2, "tools.call", {}, "forged"]),
  JSON.stringify({ kind: "tool", name: "inspect", args: {}, id: 2 }),
  "x".repeat(65537),
])("aborts pending work and rejects replay after a protocol violation %#", async (invalid) => {
  const worker = Object.assign(new EventEmitter(), { postMessage: vi.fn(), terminate: vi.fn() });
  start.mockReturnValue(worker);
  const aborted = vi.fn();
  const tool = vi.fn((_name: string, _args: unknown, signal: AbortSignal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      aborted(runScript(script, {}, { project: "fixture", tool: vi.fn(), decision: vi.fn(), prompt: vi.fn() }));
      resolve("late");
    });
  }));
  const caller = { project: "fixture", tool, decision: vi.fn(), prompt: vi.fn() };
  const run = runScript(script, {}, caller);
  worker.emit("message", request);
  worker.emit("message", invalid);
  worker.emit("message", JSON.stringify([1, 3, "tools.call", { name: "inspect", args: {} }]));
  expect(await run).toMatchObject({ status: "failed" });
  expect(aborted).toHaveBeenCalledOnce();
  expect(await aborted.mock.calls[0]![0]).toMatchObject({ error: "Script revision quarantined" });
  expect(tool).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(worker.postMessage).not.toHaveBeenCalled();
  expect((await runScript(script, {}, caller)).error).toContain("quarantined");
  expect(start).toHaveBeenCalledOnce();
});

it("fails closed on a missing executor and never retries using host execution", async () => {
  start.mockImplementation(() => { throw Error("private install path"); });
  const tool = vi.fn();
  const result = await runScript(script, {}, { project: "fixture", tool, decision: vi.fn(), prompt: vi.fn() });
  expect(result).toMatchObject({ status: "failed", error: "Script executor unavailable" });
  expect(start).toHaveBeenCalledOnce();
  expect(tool).not.toHaveBeenCalled();
});

it("bounds concurrent engines until the terminating worker actually exits", async () => {
  const exited = Promise.withResolvers<void>();
  start.mockImplementation(() => Object.assign(new EventEmitter(), {
    postMessage: vi.fn(), terminate: () => exited.promise,
  }));
  const caller = { project: "fixture", tool: vi.fn(), decision: vi.fn(), prompt: vi.fn() };
  const controller = new AbortController();
  const runs = Array.from({ length: 8 }, () => runScript(script, {}, caller, undefined, controller.signal));
  controller.abort();
  try {
    expect((await runScript(script, {}, caller)).error).toBe("Script concurrency limit");
    expect(start).toHaveBeenCalledTimes(8);
  } finally {
    exited.resolve();
    await Promise.all(runs);
  }
});

it("quarantine aborts other pending calls of exactly that live revision", async () => {
  const newer = defineScript(script.manifest, script.source, 2);
  const workers = Array.from({ length: 4 }, () => Object.assign(new EventEmitter(), {
    postMessage: vi.fn(), terminate: vi.fn(),
  }));
  for (const worker of workers) start.mockReturnValueOnce(worker);
  const tool = vi.fn((_name: string, _args: unknown, _signal: AbortSignal) => new Promise<never>(() => {}));
  const caller = { project: "fixture", tool, decision: vi.fn(), prompt: vi.fn() };
  const stop = new AbortController();
  const runs = [
    runScript(script, {}, caller, undefined, stop.signal),
    runScript(newer, {}, caller, undefined, stop.signal),
    runScriptFixture(script, {}, caller, stop.signal),
    runScript(script, {}, caller, undefined, stop.signal),
  ];
  try {
    for (const worker of workers.slice(0, 3)) worker.emit("message", request);
    workers[3].emit("message", "invalid");
    expect(tool.mock.calls.map(([, , signal]) => signal.aborted)).toEqual([true, false, false]);
  } finally {
    stop.abort();
    await Promise.all(runs);
  }
  expect((await runs[0]).error).toBe("Script revision quarantined");
  expect((await runs[3]).error).toContain("INVALID_FRAME");
});

it("checks another owner's marker before handing a pending reply back to the guest", async () => {
  const worker = Object.assign(new EventEmitter(), { postMessage: vi.fn(), terminate: vi.fn() });
  start.mockReturnValue(worker);
  const response = Promise.withResolvers<string>();
  const run = runScript(script, {}, {
    project: "fixture", tool: () => response.promise, decision: vi.fn(), prompt: vi.fn(),
  });
  worker.emit("message", request);
  const active = path.join(resolveActiveProfilePath("state"), "script-quarantine", scriptRevision(script.manifest), "active");
  mkdirSync(active, { recursive: true });
  writeFileSync(path.join(active, "external.json"), "");
  response.resolve("late");
  await new Promise<void>(resolve => setImmediate(resolve));
  worker.emit("exit");
  expect((await run).error).toBe("Script revision quarantined");
  expect(worker.postMessage).not.toHaveBeenCalled();
});

type Stop = "cancel" | "expire" | "disconnect";

// Use the fixture runner for in-memory schedules. Only the worker port and the
// tool are simulated. The owner executes its normal dispatch and wire codec.
async function replay(scheduler: fc.Scheduler, stop: Stop, rows: number, columns: number) {
  const clock = createSimulatedClock();
  const time = vi.spyOn(performance, "now").mockImplementation(clock.now);
  const controller = new AbortController();
  let reads = 0;
  const text = ".".repeat(4096);
  const cell = { get value() { reads++; return text; } };
  const table = Array(rows).fill(Array(columns).fill(cell));
  const events: string[] = [];
  const worker = Object.assign(new EventEmitter(), {
    terminate: vi.fn(),
    postMessage: vi.fn((wire: string): void => {
      worker.emit("message", JSON.stringify([1, 2, "result", JSON.parse(wire)[2]]));
    }),
  });
  start.mockReturnValueOnce(worker);
  const run = runScriptFixture(script, {}, {
    project: "fixture", decision: vi.fn(), prompt: vi.fn(),
    tool: () => scheduler.schedule(Promise.resolve(), "host reply").then(() => {
      events.push("reply");
      return table;
    }),
  }, controller.signal);
  try {
    worker.emit("message", request);
    const terminal = scheduler.schedule(Promise.resolve(), stop).then(() => {
      events.push(stop);
      if (stop === "cancel") controller.abort();
      if (stop === "expire") clock.advance(script.manifest.timeoutMs);
      if (stop === "disconnect") worker.emit("exit");
    });
    await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
    await terminal;
    const result = await run;
    const accepted = events[0] === "reply";
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(worker.postMessage).toHaveBeenCalledTimes(accepted ? 1 : 0);
    if (!accepted) {
      expect(result.status).toBe(stop === "expire" ? "timed_out" : "failed");
      expect(reads).toBe(0);
    } else {
      // Each cell costs at least 4096 bytes. No more than 64 fit in a reply.
      expect(result.result).toBe(rows * columns >= 64 ? "OUTPUT_LIMIT" : "ok");
      if (rows * columns < 64) expect(reads).toBe(rows * columns);
      expect(reads).toBeLessThanOrEqual(64);
    }
  } finally {
    controller.abort();
    await run;
    time.mockRestore();
    clock.restore();
  }
}

it("skips serialization when the deadline expires before the timer callback", () =>
  replay(fc.schedulerFor([2, 1]), "expire", 1, 1));

it("stops reading repeated rows once a reply exceeds its wire budget", () =>
  replay(fc.schedulerFor([1, 2]), "cancel", 13, 5));

it("fences late host replies and bounds serialization across schedules", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.constantFrom<Stop>("cancel", "expire", "disconnect"),
    fc.integer({ min: 1, max: 16 }), fc.integer({ min: 1, max: 8 }), replay,
  ), { numRuns: dstRunCount(5) });
});
