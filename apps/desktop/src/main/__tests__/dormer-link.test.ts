import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DormerLinkFinder, dormerPaths, linkVersion } from "../federation/dormer-link";

let folder = "";
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "dormer-link-")); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

const hello = { type: "hello", v: 1, version: "0.2.0", features: ["streams", "exporter"] };

it("looks only where Dormer installs", () => {
  expect(dormerPaths("darwin", "/Users/someone")).toEqual([
    "/Applications/Dormer.app/Contents/MacOS/dormer", "/Users/someone/Applications/Dormer.app/Contents/MacOS/dormer",
  ]);
  expect(dormerPaths("linux", "/home/someone")).toEqual(["/usr/bin/dormer"]);
  expect(dormerPaths("win32", "C:\\Users\\someone")).toEqual([]);
});

it("accepts only a greeting that offers what QUIC links need", () => {
  expect(linkVersion(JSON.stringify(hello))).toBe("0.2.0");
  for (const change of [{ type: "error" }, { v: 2 }, { features: ["streams"] }, { features: undefined }, { version: "0.2 <b>" }]) {
    expect(linkVersion(JSON.stringify({ ...hello, ...change }))).toBeUndefined();
  }
  for (const line of ["", "null", "[]", "error: unrecognized subcommand 'pwr-link'"]) expect(linkVersion(line)).toBeUndefined();
});

it("starts Dormer again only after it changed", async () => {
  const file = join(folder, "dormer");
  const probe = vi.fn(async (): Promise<string | undefined> => undefined);
  const finder = new DormerLinkFinder([join(folder, "missing"), file], probe);
  expect(await finder.find()).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
  writeFileSync(file, "old");
  expect(await finder.find()).toEqual({ state: "outdated", path: file });
  await finder.find();
  expect(probe).toHaveBeenCalledTimes(1);
  writeFileSync(file, "newer version");
  probe.mockResolvedValue("0.2.0");
  expect(await finder.find()).toEqual({ state: "ready", command: [file, "pwr-link"], version: "0.2.0" });
  rmSync(file);
  expect(await finder.find()).toBeUndefined();
});

// The stand-ins are shell scripts.
describe.skipIf(process.platform === "win32")("a program that is started for real", () => {
  const program = (body: string) => {
    const file = join(folder, "dormer");
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return new DormerLinkFinder([file]).find();
  };

  it("reads the greeting and passes no other environment", async () => {
    process.env.PWRAGENT_DORMER_PROBE_SECRET = "leaked";
    try {
      const found = await program(`[ "$1" = pwr-link ] && [ -z "$PWRAGENT_DORMER_PROBE_SECRET" ] && echo '${JSON.stringify(hello)}'`);
      expect(found).toMatchObject({ state: "ready", version: "0.2.0" });
    } finally {
      delete process.env.PWRAGENT_DORMER_PROBE_SECRET;
    }
  });

  it("calls a Dormer without the shared program outdated", async () => {
    expect(await program("echo \"error: unrecognized subcommand 'pwr-link'\" >&2; exit 2")).toMatchObject({ state: "outdated" });
  });
});
