import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ctx, harness } from "./github-pr-tool-test-fixture";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: run }),
}));
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ resolveGhCommandPreference: () => "fixture" }),
}));
vi.mock("../settings/gh-discovery", () => ({
  discoverGhCommands: async () => ({ selectedCommand: "fixture" }),
}));

it.each([false, true])("recovers only a complete PR URL on cancellation, complete=%s", async (complete) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gh-cancel-"));
  try {
    const file = path.join(dir, "shot.png");
    writeFileSync(file, "fixture");
    const controller = new AbortController();
    const url = "https://github.com/fixture/project/pull/44";
    // execFile retains stdout on AbortError. An unterminated number may be truncated.
    run.mockReset().mockImplementationOnce(async () => {
      controller.abort();
      throw Object.assign(new Error("cancelled"), { code: "ABORT_ERR", stdout: complete ? url + "\n" : url });
    });
    const { client, calls } = harness(vi.fn());
    const result = client.execute("create_pull_request", {
      title: "Fixture", base: "main", attachments: [{ path: file }], addLabels: ["bug"],
    }, ctx({ signal: controller.signal }));
    if (complete) await expect(result).resolves.toMatchObject({ created: true, url, pullRequest: { number: 44 } });
    else await expect(result).rejects.toMatchObject({ code: "cancelled" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
