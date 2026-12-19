import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { openResearchHarnessProcess } from "../research/research-harness-process";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn }));
vi.mock("../process-tree", () => ({ terminateOwnedProcessTree: async () => {} }));

it("charges only new UTF-8 bytes when responses arrive fragmented and out of order", async () => {
  const stdout = new PassThrough();
  spawn.mockReturnValueOnce(Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough(), stdin: new PassThrough() }));
  const bridge = openResearchHarnessProcess({ command: process.execPath, args: [] }, process.cwd(), async () => null, vi.fn());
  try {
    const first = bridge.request("hello", {});
    const second = bridge.request("status", {});
    const text = "🐈".repeat(32);
    const bytes = Buffer.from([2, 1].map(id => JSON.stringify({ jsonrpc: "2.0", id, result: text + id }) + "\n").join(""));
    const measure = vi.spyOn(Buffer, "byteLength");
    let charged = 0;
    try {
      for (let at = 0; at < bytes.length; at += 13) stdout.write(bytes.subarray(at, at + 13));
      charged = measure.mock.results.reduce((sum, result) => sum + result.value, 0);
    } finally {
      measure.mockRestore();
    }
    expect(await Promise.all([first, second])).toEqual([text + 1, text + 2]);
    expect(charged).toBeLessThanOrEqual(bytes.length);
  } finally {
    await bridge.close();
  }
});
