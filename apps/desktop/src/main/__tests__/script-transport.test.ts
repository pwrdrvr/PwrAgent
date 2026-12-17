import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defineScript } from "@pwragent/owner-core/script-registry";
import { runScript } from "../scripts/script-runner";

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
