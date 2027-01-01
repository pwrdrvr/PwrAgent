import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildForgePrToolDefinitions } from "../agent-tools/pwragent-forge-pr-agent-tools";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import type { ForgePrToolArgs } from "../pr-status/forge-pr-tool-contract";
import { ForgePrToolService } from "../pr-status/forge-pr-tool-service";
import { GithubPrToolClient, type GhRunner } from "../pr-status/github-pr-tool-client";
import { json, pull, repo } from "./github-pr-tool-test-fixture";

// Exercise discovery, including its version probe, without considering installed CLIs.
const preference = vi.hoisted(() => vi.fn<() => string>());
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ resolveGhCommandPreference: preference }),
}));
vi.mock("../settings/command-discovery", async (original) => {
  const actual = await original<typeof import("../settings/command-discovery")>();
  return {
    ...actual,
    discoverCommands: (options: Parameters<typeof actual.discoverCommands>[0]) => actual.discoverCommands({
      ...options, autoCandidates: [], fixedCandidates: options.fixedCandidates.filter((c) => c.source === "config"),
    }),
  };
});

function png(shade: number) {
  function chunk(type: string, bytes: Buffer) {
    const data = Buffer.concat([Buffer.from(type), bytes]);
    const size = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(data));
    return Buffer.concat([size, data, checksum]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(400);
  header.writeUInt32BE(400, 4);
  header[8] = 8;
  const pixels = Buffer.alloc(401 * 400, shade);
  for (let i = 0; i < pixels.length; i += 401) pixels[i] = 0;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 0 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}

let root: string;
let worktree: string;
const url = "https://github.com/fixture/project/pull/44";
const secret = "private body /private/path.png fixture-secret";
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "pr-create-"));
  worktree = path.join(root, "worktree");
  mkdirSync(path.join(worktree, ".local"), { recursive: true });
  preference.mockReturnValue(path.join(root, "fixture-cli"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function fixture(runGh?: GhRunner, readback = () => json(pull(44)), count = 1) {
  const attachments = Array.from({ length: count }, (_, i) => {
    const file = path.join(worktree, ".local", `shot-${i}.png`);
    writeFileSync(file, png(i));
    return { path: file, alt: `Shot ${i}` };
  });
  const body = attachments.map((a) => `![${a.alt}](${a.path})`).join("\n");
  const takeToken = vi.fn(() => true);
  const ci = new ForgeCiClient({
    gitlab: { readApi: vi.fn() }, enabled: () => true, takeToken, githubToken: async () => "fixture-secret",
    fetch: async (input) => String(input).endsWith("/git/ref/heads/topic") ? json({ ref: "refs/heads/topic" }) : readback(),
  });
  const github = new GithubPrToolClient({ ci, runGh, tempRoots: [] });
  const fence = vi.fn();
  const service = new ForgePrToolService({
    enabled: () => true, clients: { github, gitlab: { execute: vi.fn() } },
    defaultMergeMethod: () => "squash", prepareCreate: async () => fence,
  });
  const scope = {
    remotes: [repo, { ...repo, repo: "other" }], attached: [], privateRoots: [],
    directories: [path.join(root, "stale-parent"), worktree],
  };
  const execute = async (args: ForgePrToolArgs, signal?: AbortSignal) => {
    const operation = "create_pull_request";
    const prepared = await service.prepare(operation, args, scope);
    return service.execute(operation, prepared.args, scope, signal);
  };
  const args = { repository: repo, title: "Eight screenshots", head: "topic", base: "main", body, attachments, registerStack: false };
  const tool = buildForgePrToolDefinitions((_operation, input) => execute(input)).find((t) => t.name === "create_pull_request")!;
  const dispatch = () => tool.dispatch(args, { backend: "codex", threadId: "parent", transport: "codex_dynamic_tool" });
  // Exercise the service directly with native paths, including Windows drive letters.
  const create = (overrides: Partial<ForgePrToolArgs> = {}, signal?: AbortSignal) => execute({ ...args, ...overrides }, signal);
  return { create, dispatch, takeToken, fence };
}

it.skipIf(process.platform === "win32").each(["ordinary", "absolute", "relative"])("runs the resolved %s CLI once with eight exact PNGs", async (mode) => {
  if (mode === "ordinary") {
    mkdirSync(path.join(root, "stale-parent"));
  } else {
    // The first checkout is gone. The probed executable is reached through a
    // symlink followed by "..", so lexical normalization would change it.
    mkdirSync(path.join(root, "bin", "nested"), { recursive: true });
    symlinkSync(path.join(root, "bin", "nested"), path.join(root, "link"));
    const base = mode === "absolute" ? root : path.relative(process.cwd(), root);
    preference.mockReturnValue(`${base}/link/../fixture-cli`);
  }
  const log = path.join(root, "published");
  // Feed Node stdin so it cannot normalize the script path a second time.
  writeFileSync(preference(), `#!/bin/sh
exec "${process.execPath}" - "$@" <<'NODE'
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("gh version 2.108.0");
  process.exit(0);
}
const body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
const uploads = args.flatMap((arg, i) => arg === "--attach" ? [args[i + 1].split("#")] : []);
const expected = uploads.map(([file, alt]) => "![" + alt + "](" + file + ")").join("\\n");
const exact = uploads.every(([file, alt], i) => alt === "Shot " + i &&
  file.startsWith(require("node:path").dirname(args[args.indexOf("--body-file") + 1]) + require("node:path").sep) &&
  fs.readFileSync(file).equals(fs.readFileSync(${JSON.stringify(worktree)} + "/.local/shot-" + i + ".png")));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([args.slice(0, 10), uploads.length, body === expected, exact]));
console.log("${url}");
NODE
`, { mode: 0o700 });
  const { dispatch, fence, takeToken } = fixture(undefined, () => json(pull(44)), 8);
  const result = await dispatch();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, data: { created: true, url } });
  expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([
    ["pr", "create", "--head", "topic", "--base", "main", "--title", "Eight screenshots", "-R", "fixture/project"],
    8, true, true,
  ]);
  expect(takeToken).toHaveBeenCalledTimes(3);
  expect(fence).toHaveBeenCalled();
});

it("reports failed local staging before dispatch without private diagnostics", async () => {
  const run = vi.fn<GhRunner>();
  const { create, fence } = fixture(run);
  vi.spyOn(fs, "writeFile").mockRejectedValueOnce(Object.assign(new Error(secret), { code: "ENOSPC" }));
  const result = await create().catch((error: Error) => error.message);
  expect(run).not.toHaveBeenCalled();
  expect(fence).not.toHaveBeenCalled();
  expect(result).toMatch(/before.*dispatch.*space/i);
  expect(JSON.stringify(result)).not.toMatch(/private|fixture-secret/);
});

it.each(["cleanup", "readback", "partial upload"])("keeps the published PR after a %s failure", async (stage) => {
  const run = vi.fn<GhRunner>(async () => ({ stdout: url, stderr: secret, exitCode: stage === "partial upload" ? 1 : 0 }));
  const { create } = fixture(run, () => stage === "readback" ? json({}, 503) : json(pull(44)));
  if (stage === "cleanup") {
    const rm = fs.rm;
    vi.spyOn(fs, "rm").mockImplementationOnce(async (dir, options) => {
      await rm(dir, options);
      throw new Error(secret);
    });
  }
  const result = await create();
  expect(run).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ created: true, url, pullRequest: { number: 44 } });
  expect(result).not.toHaveProperty("stackWarning");
  expect(JSON.stringify(result)).toMatch(/warning|followUpErrors/i);
  expect(JSON.stringify(result)).not.toMatch(/private|fixture-secret/);
});

it("never retries or trusts an unrelated URL when publication is uncertain", async () => {
  const run = vi.fn<GhRunner>(async () => ({ stdout: "https://github.com/other/project/pull/44", stderr: secret, exitCode: 1 }));
  const { create } = fixture(run);
  const result = await create().catch((error: Error) => error.message);
  expect(run).toHaveBeenCalledTimes(1);
  expect(result).toMatch(/check.*before retrying/i);
  expect(JSON.stringify(result)).not.toMatch(/private|fixture-secret/);
});

it("anchors the staging directory before changing cwd with relative temporary storage", async () => {
  const run = vi.fn<GhRunner>(async () => ({ stdout: url, stderr: "", exitCode: 0 }));
  const { create } = fixture(run);
  vi.spyOn(os, "tmpdir").mockReturnValue(".");
  await create();
  const [args, options] = run.mock.calls[0]!;
  expect(path.isAbsolute(options.cwd!)).toBe(true);
  expect(path.dirname(args[args.indexOf("--body-file") + 1]!)).toBe(options.cwd);
  expect(path.dirname(path.dirname(args[args.indexOf("--attach") + 1]!))).toBe(options.cwd);
});

it("explains how to finish stack registration without creating a second PR after readback failure", async () => {
  const run = vi.fn<GhRunner>(async () => ({ stdout: url, stderr: "", exitCode: 0 }));
  const { create } = fixture(run, () => json({}, 503));
  expect(await create({ base: "parent", registerStack: undefined })).toMatchObject({
    created: true, url, stackWarning: expect.stringMatching(/not attempted.*create_pull_request_stack/i),
  });
  expect(run).toHaveBeenCalledTimes(1);
});

it.each([
  ["number", pull(45)],
  ["repository", pull(44, { html_url: "https://github.com/fixture/other/pull/44" })],
] as const)("keeps the CLI receipt when readback disagrees on the PR %s", async (_field, response) => {
  const run = vi.fn<GhRunner>(async () => ({ stdout: url, stderr: "", exitCode: 0 }));
  const { create } = fixture(run, () => json(response));
  const result = await create();
  expect(result).toMatchObject({ created: true, url, pullRequest: { number: 44, url } });
  expect(result).toHaveProperty("followUpErrors");
  expect(run).toHaveBeenCalledTimes(1);
});

it("stops before spawn when cancelled during CLI discovery", async () => {
  const controller = new AbortController();
  const spawn = vi.fn();
  const { create } = fixture(async (_args, options) => {
    controller.abort();
    options.beforeDispatch?.();
    spawn();
    return { stdout: url, stderr: "", exitCode: 0 };
  });
  await expect(create({}, controller.signal)).rejects.toMatchObject({ code: "cancelled" });
  expect(spawn).not.toHaveBeenCalled();
});

it("rewrites overlapping attachment targets once using the complete original path", async () => {
  const first = path.join(worktree, ".local", "shot-0.png");
  const second = first + ").png";
  writeFileSync(second, png(2));
  let staged = "";
  let expected = "";
  const { create } = fixture(async (args) => {
    const index = args.indexOf("--attach");
    staged = readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8");
    expected = `![two](${args[index + 3]}) ![one](${args[index + 1]})`;
    return { stdout: url, stderr: "", exitCode: 0 };
  });
  await create({ attachments: [{ path: first }, { path: second }], body: `![two](${second}) ![one](${first})` });
  expect(staged).toBe(expected);
});

it("scans the Markdown body at most once across eight attachments", async () => {
  const { create } = fixture(async () => ({ stdout: url, stderr: "", exitCode: 0 }), () => json(pull(44)), 8);
  const body = "Body scan fixture".padEnd(16_000, ".");
  const split = vi.spyOn(String.prototype, "split");
  const replace = vi.spyOn(String.prototype, "replace");
  try {
    await create({ body });
    const scans = [...split.mock.contexts, ...replace.mock.contexts].filter((input) => String(input) === body);
    expect(scans.length).toBeLessThanOrEqual(1);
  } finally {
    split.mockRestore();
    replace.mockRestore();
  }
});
