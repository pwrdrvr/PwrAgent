import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DormerLinkFinder, dormerPaths, linkGreeting, linkVersion, probeEnvironment, type LinkGreeting } from "../federation/dormer-link";

let folder = "";
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "dormer-link-")); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

const hello = { type: "hello", v: 1, version: "0.2.0", features: ["streams", "exporter"] };
const helloWithVpn = { ...hello, features: ["streams", "exporter", "vpn-preference"] };

it("looks only where Dormer installs", () => {
  expect(dormerPaths("darwin", "/Users/someone")).toEqual([
    "/Applications/Dormer.app/Contents/MacOS/dormer", "/Users/someone/Applications/Dormer.app/Contents/MacOS/dormer",
  ]);
  expect(dormerPaths("linux", "/home/someone")).toEqual(["/usr/bin/dormer"]);
  const windows = "C:\\Users\\someone\\AppData\\Local\\Dormer\\current\\dormer.exe";
  expect(dormerPaths("win32", "C:\\Users\\someone", "")).toEqual([windows]);
  expect(dormerPaths("win32", "C:\\Users\\someone", "D:\\Local")).toEqual(["D:\\Local\\Dormer\\current\\dormer.exe"]);
  expect(dormerPaths("freebsd", "/home/someone")).toEqual([]);
});

it("keeps the one variable that Windows sockets need", () => {
  vi.stubEnv("SystemRoot", "C:\\Windows");
  try {
    expect(probeEnvironment("win32")).toEqual({ TMPDIR: tmpdir(), SystemRoot: "C:\\Windows" });
    expect(probeEnvironment("darwin")).toEqual({ TMPDIR: tmpdir() });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("accepts only a greeting that offers what QUIC links need and reports vpn-preference", () => {
  expect(linkVersion(JSON.stringify(hello))).toBe("0.2.0");
  expect(linkGreeting(JSON.stringify(hello))).toEqual({ version: "0.2.0", vpnPreference: false });
  expect(linkGreeting(JSON.stringify(helloWithVpn))).toEqual({ version: "0.2.0", vpnPreference: true });
  for (const change of [{ type: "error" }, { v: 2 }, { features: ["streams"] }, { features: undefined }, { version: "0.2 <b>" }]) {
    expect(linkVersion(JSON.stringify({ ...hello, ...change }))).toBeUndefined();
    expect(linkGreeting(JSON.stringify({ ...hello, ...change }))).toBeUndefined();
  }
  for (const line of ["", "null", "[]", "error: unrecognized subcommand 'pwr-link'"]) {
    expect(linkVersion(line)).toBeUndefined();
    expect(linkGreeting(line)).toBeUndefined();
  }
});

it("starts Dormer again only after it changed", async () => {
  const file = join(folder, "dormer");
  const probe = vi.fn(async (): Promise<LinkGreeting | undefined> => undefined);
  const finder = new DormerLinkFinder([join(folder, "missing"), file], probe);
  expect(await finder.find()).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
  writeFileSync(file, "old");
  expect(await finder.find()).toEqual({ state: "outdated", path: file });
  await finder.find();
  expect(probe).toHaveBeenCalledTimes(1);
  writeFileSync(file, "newer version");
  probe.mockResolvedValue({ version: "0.2.0", vpnPreference: true });
  expect(await finder.find()).toEqual({ state: "ready", command: [file, "pwr-link"], version: "0.2.0", vpnPreference: true });
  rmSync(file);
  expect(await finder.find()).toBeUndefined();
});

it("asks an unusable Dormer again when the operator does", async () => {
  // The first start after an install can outlast the probe while the system checks the new app.
  const file = join(folder, "dormer");
  writeFileSync(file, "new");
  const probe = vi.fn(async (): Promise<LinkGreeting | undefined> => undefined);
  const finder = new DormerLinkFinder([file], probe);
  expect(await finder.find()).toMatchObject({ state: "outdated" });
  probe.mockResolvedValue({ version: "0.2.0", vpnPreference: false });
  expect(await finder.find()).toMatchObject({ state: "outdated" });
  expect(await finder.find(true)).toMatchObject({ state: "ready", vpnPreference: false });
  await finder.find(true);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("prefers a usable Dormer over an old one that comes first", async () => {
  const old = join(folder, "old");
  const current = join(folder, "current");
  writeFileSync(old, "old");
  writeFileSync(current, "current");
  const probe = vi.fn(async (file: string) => file === current ? { version: "0.2.0", vpnPreference: true } : undefined);
  const finder = new DormerLinkFinder([old, current], probe);
  expect(await finder.find()).toMatchObject({ state: "ready", command: [current, "pwr-link"], vpnPreference: true });
  await finder.find();
  expect(probe).toHaveBeenCalledTimes(2);
  rmSync(current);
  expect(await finder.find()).toEqual({ state: "outdated", path: old });
  expect(probe).toHaveBeenCalledTimes(2);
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
      expect(found).toMatchObject({ state: "ready", version: "0.2.0", vpnPreference: false });
      const withVpn = await program(`[ "$1" = pwr-link ] && echo '${JSON.stringify(helloWithVpn)}'`);
      expect(withVpn).toMatchObject({ state: "ready", version: "0.2.0", vpnPreference: true });
    } finally {
      delete process.env.PWRAGENT_DORMER_PROBE_SECRET;
    }
  });

  it("calls a Dormer without the shared program outdated", async () => {
    expect(await program("echo \"error: unrecognized subcommand 'pwr-link'\" >&2; exit 2")).toMatchObject({ state: "outdated" });
  });

  it("calls a Dormer that the system cannot run outdated", async () => {
    // Node throws from spawn for this one, where a missing file only emits an error.
    const file = join(folder, "dormer");
    writeFileSync(file, Buffer.from([0x7f, 0x00, 0x01, 0x02]));
    chmodSync(file, 0o755);
    const finder = new DormerLinkFinder([file]);
    expect(await finder.find()).toEqual({ state: "outdated", path: file });
    expect(await finder.find(true)).toEqual({ state: "outdated", path: file });
  });
});
