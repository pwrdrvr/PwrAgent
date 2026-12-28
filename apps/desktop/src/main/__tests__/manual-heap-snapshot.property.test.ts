import { EventEmitter } from "node:events";
import { promises as fs, writeFileSync } from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import type { WebContents } from "electron";
import { expect, it, onTestFinished, vi } from "vitest";
import { HEAP_CAPTURE_COMPLETION_FILE } from "../diagnostics/diagnostic-capture-retention";
import { captureHeapSnapshot } from "../shell/diagnostics/manual-heap-snapshot";
import { createTemporaryTestDirectory } from "../shell/testing/test-harness";

const metrics = vi.hoisted(() => vi.fn());
vi.mock("../shell/diagnostics/app-metrics", () => ({ readAppMetrics: metrics }));

const limitKiB = 2 * 1024 * 1024;

async function fixture(workingSetSize = 1024) {
  const temp = await createTemporaryTestDirectory();
  onTestFinished(temp.cleanup);
  // Never snapshot the test runner. Only synthetic bytes reach the fixture.
  const main = vi.spyOn(v8, "writeHeapSnapshot").mockImplementation((filename) => {
    writeFileSync(filename!, "synthetic main");
    return filename!;
  });
  onTestFinished(() => { main.mockRestore(); });
  metrics.mockReturnValue({ metrics: [
    { pid: 7, memory: { workingSetSize: limitKiB * 2 } },
    { pid: 8, memory: { workingSetSize } },
  ] });
  const renderer = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isCrashed: () => false,
    getOSProcessId: () => 8,
    takeHeapSnapshot: vi.fn((filename: string) => fs.writeFile(filename, "synthetic renderer")),
  });
  const capture = () => captureHeapSnapshot({
    outputRoot: temp.path,
    webContents: renderer as unknown as WebContents,
  });
  return { capture, renderer, main };
}

it.each(["render-process-gone", "destroyed", "late reply", "empty", "missing", "rejected"] as const)(
  "preserves only confirmed artifacts when renderer capture ends with %s",
  async (outcome) => {
    const { capture, renderer } = await fixture();
    renderer.takeHeapSnapshot.mockImplementation(async (filename) => {
      if (outcome === "missing") return;
      await fs.writeFile(filename, outcome === "empty" ? "" : "incomplete");
      if (outcome === "empty") return;
      if (outcome === "rejected") throw new Error("capture failed");
      renderer.emit(outcome === "late reply" ? "render-process-gone" : outcome, {}, { reason: "crashed", exitCode: 5 });
      if (outcome === "late reply") return;
      // A lost Electron reply must not strand the capture.
      return new Promise<void>(() => {});
    });
    const result = await capture();
    expect(result.artifacts.map((file) => file.process)).toEqual(["main"]);
    expect(result.errors).toEqual([expect.stringMatching(/^renderer:/)]);
    if (outcome === "render-process-gone") expect(result.errors[0]).toMatch(/crashed.*5/);
    expect(await fs.readdir(result.sessionDirectory)).toEqual(["main.heapsnapshot"]);
    expect(await fs.readFile(result.artifacts[0]!.path, "utf8")).toBe("synthetic main");
    expect(renderer.eventNames()).toEqual([]);
  },
);

it.each([limitKiB, limitKiB + 1])("skips the risky renderer at %i KiB without losing main", async (size) => {
  const { capture, renderer } = await fixture(size);
  const result = await capture();
  expect(renderer.takeHeapSnapshot).not.toHaveBeenCalled();
  expect(result.errors).toEqual([expect.stringMatching(/renderer:.*memory/i)]);
  expect(await fs.readdir(result.sessionDirectory)).toEqual(["main.heapsnapshot"]);
});

it("publishes both snapshots below the limit even if another process is large", async () => {
  const { capture, renderer } = await fixture(limitKiB - 1);
  const result = await capture();
  expect(result.errors).toEqual([]);
  expect(result.artifacts.map((file) => file.process)).toEqual(["main", "renderer"]);
  expect(await fs.readdir(result.sessionDirectory)).toContain(HEAP_CAPTURE_COMPLETION_FILE);
  expect(await fs.readFile(path.join(result.sessionDirectory, "renderer.heapsnapshot"), "utf8"))
    .toBe("synthetic renderer");
  expect(renderer.eventNames()).toEqual([]);
});

it("keeps the renderer snapshot when main reports success without writing bytes", async () => {
  const { capture, main } = await fixture();
  main.mockImplementationOnce((filename) => filename!);
  const result = await capture();
  expect(result.artifacts.map((file) => file.process)).toEqual(["renderer"]);
  expect(result.errors).toEqual([expect.stringMatching(/^main:/)]);
  expect(await fs.readdir(result.sessionDirectory)).toEqual(["renderer.heapsnapshot"]);
});
