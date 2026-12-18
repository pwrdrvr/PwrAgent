import fc from "fast-check";
import { realpathSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { storeThreadAsset } from "../app-server/thread-assets";
import { sanitizeTurnAttachmentName } from "../app-server/turn-input-attachment-files";
import { clearRetainedFileListings, withRetainedFilePaths } from "../app-server/retained-file-paths";

const owner = { backend: "claude" as const, threadId: "older-thread" };
let testRoot: string;

beforeEach(async () => {
  testRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-retained-file-paths-"));
  vi.stubEnv("PWRAGENT_HOME", testRoot);
  vi.stubEnv("PWRAGENT_PROFILE", "test");
});

afterEach(async () => {
  clearRetainedFileListings();
  vi.unstubAllEnvs();
  await rm(testRoot, { recursive: true, force: true });
});

function sent(...parts: NonNullable<Extract<AppServerThreadEntry, { type: "message" }>["parts"]>): AppServerThreadEntry {
  return { type: "message", id: "user:1", role: "user", text: "Read these", parts: [{ type: "text", text: "Read these" }, ...parts] };
}

describe("retained paths for older messages", () => {
  it("never resolves an opaque audio ID by a coincidental retained filename", async () => {
    await storeThreadAsset(owner, Buffer.from("unrelated clip"), "Audio.wav");
    const entries = [sent({ type: "file", name: "Audio.wav", audio: { fileId: "file-opaque" } })];
    expect(await withRetainedFilePaths(entries, owner)).toEqual(entries);
  });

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

type Send = { name: string; body: string };

/**
 * Store each send the way turn ownership does (under the sanitized name),
 * then check that every older part gets a path exactly when one file on disk
 * is the copy it names.
 */
async function replayBackfill(sends: Send[], withSize: boolean): Promise<void> {
  const run = { backend: "claude" as const, threadId: `generated-${Math.random().toString(36).slice(2)}` };
  const stored: Array<{ name: string; size: number; path: string }> = [];
  for (const { name, body } of sends) {
    stored.push({
      name,
      size: Buffer.byteLength(body),
      path: await storeThreadAsset(run, Buffer.from(body), sanitizeTurnAttachmentName(name)),
    });
  }
  const [entry] = await withRetainedFilePaths([{
    type: "message", id: "user:1", role: "user", text: "",
    parts: stored.map(({ name, size }) => ({ type: "file" as const, name, ...(withSize ? { sizeBytes: size } : {}) })),
  }], run);

  const parts = entry!.type === "message" ? entry!.parts ?? [] : [];
  // Compare files, not spellings: a case-insensitive disk stores two names
  // that differ only by case as one file, under the first spelling.
  const inode = async (filePath: string | undefined) =>
    filePath === undefined ? undefined : (await stat(filePath)).ino;
  for (const [index, part] of parts.entries()) {
    // The exact stored name identifies the file; case is only a fallback for
    // a disk that kept another spelling. Match the name the disk stores, as
    // the lookup can only see that.
    const named = (fold: boolean) => stored.filter((candidate) => {
      const onDisk = path.basename(realpathSync.native(candidate.path));
      const sentName = sanitizeTurnAttachmentName(stored[index]!.name);
      return (fold ? onDisk.toLowerCase() === sentName.toLowerCase() : onDisk === sentName)
        && (!withSize || candidate.size === stored[index]!.size);
    });
    const exactlyNamed = named(false);
    const candidates = exactlyNamed.length ? exactlyNamed : named(true);
    const files = [...new Set(await Promise.all(candidates.map((candidate) => inode(candidate.path))))];
    expect({ part: stored[index]!.name, file: await inode(part.type === "file" ? part.path : undefined) })
      .toEqual({ part: stored[index]!.name, file: files.length === 1 ? files[0] : undefined });
  }
}

describe("retained paths for older messages, generated", () => {
  // Rule: an older part gets a path exactly when one retained copy is the
  // file it names. Sending stores the copy under the sanitized name, so a part
  // that kept the operator's own name (accents, apostrophes) still matches.
  it("fills a path exactly when one retained copy matches the sent name and size", async () => {
    const names = fc.constantFrom("Résumé.pdf", "Harold's CV.pdf", "plan.pdf", "Plan.pdf", "a:b.pdf");
    const sends = fc.array(fc.record({ name: names, body: fc.constantFrom("%PDF-a", "%PDF-bb", "%PDF-ccc") }), {
      minLength: 1, maxLength: 4,
    });
    await fc.assert(fc.asyncProperty(sends, fc.boolean(), replayBackfill), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });

  // Shrunk counterexamples. Each failed on the version noted.
  it("matches an accented name to its sanitized retained copy", async () => {
    // Exact-name lookup missed R_sum_.pdf.
    await replayBackfill([{ name: "Résumé.pdf", body: "%PDF-a" }], false);
  });

  it("finds a copy a case-insensitive disk stored under another spelling", async () => {
    // macOS keeps one file, plan.pdf, for both sends; exact lookup missed Plan.pdf.
    await replayBackfill([{ name: "plan.pdf", body: "%PDF-a" }, { name: "Plan.pdf", body: "%PDF-a" }], false);
  });

  it("falls back to another spelling when the exact name only has the wrong size", async () => {
    // Choosing the exact-name list before the size filter left Plan.pdf (6 bytes) unmatched.
    await replayBackfill([
      { name: "plan.pdf", body: "%PDF-a" },
      { name: "Plan.pdf", body: "%PDF-a" },
      { name: "Plan.pdf", body: "%PDF-ccc" },
    ], true);
  });
});

describe("retained path lookup cost", () => {
  // Returning to an older thread must not list every retained copy again: the
  // asset directory only changes when a new copy is added.
  it("lists the asset directory once across repeated reads of an unchanged thread", async () => {
    for (let index = 0; index < 8; index += 1) {
      await storeThreadAsset(owner, Buffer.from(`%PDF-${index}`), `file-${index}.pdf`);
    }
    let directoryListings = 0;
    const counting = {
      readdir: async (directory: string) => {
        directoryListings += 1;
        return await readdir(directory);
      },
      stat,
    };
    const entries = [sent({ type: "file", name: "file-3.pdf" })];

    const first = await withRetainedFilePaths(entries, owner, counting);
    const afterFirst = directoryListings;
    for (let read = 0; read < 5; read += 1) {
      expect(await withRetainedFilePaths(entries, owner, counting)).toEqual(first);
    }

    expect(afterFirst).toBe(9);
    expect(directoryListings).toBe(afterFirst);

    // A new copy changes the directory, so the next read sees it.
    await storeThreadAsset(owner, Buffer.from("%PDF-new"), "file-new.pdf");
    const [entry] = await withRetainedFilePaths([sent({ type: "file", name: "file-new.pdf" })], owner, counting);
    expect(entry).toMatchObject({ parts: [{ type: "text" }, { type: "file", path: expect.stringMatching(/file-new\.pdf$/) }] });
  });
});
