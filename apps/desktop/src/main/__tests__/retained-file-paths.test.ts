import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { storeThreadAsset } from "../app-server/thread-assets";
import { withRetainedFilePaths } from "../app-server/retained-file-paths";

const owner = { backend: "claude" as const, threadId: "older-thread" };
let testRoot: string;

beforeEach(async () => {
  testRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-retained-file-paths-"));
  vi.stubEnv("PWRAGENT_HOME", testRoot);
  vi.stubEnv("PWRAGENT_PROFILE", "test");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(testRoot, { recursive: true, force: true });
});

function sent(...parts: NonNullable<Extract<AppServerThreadEntry, { type: "message" }>["parts"]>): AppServerThreadEntry {
  return { type: "message", id: "user:1", role: "user", text: "Read these", parts: [{ type: "text", text: "Read these" }, ...parts] };
}

describe("retained paths for older messages", () => {
  it("fills in the path of the one retained copy with the part's name and size", async () => {
    const resume = await storeThreadAsset(owner, Buffer.from("%PDF-resume"), "Resume.pdf");
    await storeThreadAsset(owner, Buffer.from("%PDF-other"), "Other.pdf");

    const [entry] = await withRetainedFilePaths(
      [sent({ type: "file", name: "Resume.pdf", mimeType: "application/pdf", sizeBytes: 11 })],
      owner,
    );

    expect(entry).toMatchObject({ parts: [
      { type: "text" },
      { type: "file", name: "Resume.pdf", path: resume },
    ] });
  });

  it("leaves a part alone when two retained copies could be it, or none can", async () => {
    await storeThreadAsset(owner, Buffer.from("%PDF-first"), "Draft.pdf");
    await storeThreadAsset(owner, Buffer.from("%PDF-other"), "Draft.pdf");
    const entries = [sent(
      { type: "file", name: "Draft.pdf" },
      { type: "file", name: "Missing.pdf" },
      { type: "file", name: "Draft.pdf", sizeBytes: 999 },
    )];

    expect(await withRetainedFilePaths(entries, owner)).toEqual(entries);
  });

  it("does not touch the asset store when every part already has a path", async () => {
    const entries = [sent({ type: "file", name: "Resume.pdf", path: "/kept/Resume.pdf" })];
    // No assets exist for this owner; an unneeded scan would still return
    // the same entries, so check identity: nothing was rebuilt.
    expect(await withRetainedFilePaths(entries, owner)).toBe(entries);
  });
});
