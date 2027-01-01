import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import * as runtime from "../app-server/codex-environment-runtime";
import * as definitions from "../factory/factory-verify-environment";
import { prepareVerifySetup } from "../factory/factory-launch-checks";

const offline = vi.hoisted(() => ({ path: "", expire: () => {} }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    realpath(file: string) {
      if (file !== offline.path) return fs.realpath(file);
      offline.expire();
      return new Promise<string>(() => {});
    },
  };
});

afterEach(() => {
  offline.path = "";
  offline.expire = () => {};
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const verify = { environment: "ci", commands: ["pnpm test"], uiPaths: [] };

it.skipIf(process.platform === "win32")("preserves a failing final AND list before capturing setup", async () => {
  await expect(runtime.captureVerificationSetup("(exit 23) && true", { PATH: "/usr/bin:/bin" }, async launch => {
    await promisify(execFile)(launch.command, launch.args, { env: launch.env });
  })).rejects.toMatchObject({ code: 23 });
});

it.each(["initial", "captured", "tool home"])("bounds %s setup discovery without a caller signal", async phase => {
  vi.spyOn(definitions, "trustedVerifyScript").mockResolvedValue("true");
  const bin = path.dirname(process.execPath);
  offline.path = path.join(tmpdir(), "unavailable-drive");
  vi.stubEnv("COREPACK_HOME", phase === "initial" ? offline.path : undefined);
  const capture = vi.spyOn(runtime, "captureVerificationSetup").mockResolvedValue({
    PATH: phase === "captured" ? offline.path : bin,
    JAVA_HOME: offline.path,
  });
  const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const controller = new AbortController();
    offline.expire = () => controller.abort();
    return controller.signal;
  });
  const attempt = async () => {
    const setup = await prepareVerifySetup(process.cwd(), "a".repeat(40), verify);
    await setup!();
  };
  await expect(attempt()).rejects.toThrow(/discovery timed out/i);
  expect(deadline).toHaveBeenLastCalledWith(10_000);
  expect(capture).toHaveBeenCalledTimes(phase === "initial" ? 0 : 1);
});

it("keeps the validated Windows nvm junction live until setup selects a version", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "verify-nvm-")));
  const cwd = path.join(root, "work");
  const home = path.join(root, "nvm");
  const old = path.join(home, "old");
  const next = path.join(home, "next");
  const link = path.join(root, "nodejs");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    await mkdir(cwd);
    await mkdir(old, { recursive: true });
    await mkdir(next);
    await symlink(old, link, "junction");
    vi.stubEnv("NVM_HOME", home);
    vi.stubEnv("NVM_SYMLINK", link);
    vi.stubEnv("PATH", link);
    vi.spyOn(definitions, "trustedVerifyScript").mockResolvedValue("nvm use");
    const capture = vi.spyOn(runtime, "captureVerificationSetup").mockImplementation(async (_script, env) => {
      await unlink(link);
      await symlink(next, link, "junction");
      return { Path: env.PATH! };
    });
    Object.defineProperty(process, "platform", { value: "win32" });
    const setup = await prepareVerifySetup(cwd, "a".repeat(40), verify);
    const prepared = await setup!();
    expect(capture.mock.calls[0]![1]).toMatchObject({ NVM_HOME: home, NVM_SYMLINK: link, PATH: link });
    expect(prepared.PATH).toBe(next);
    expect(prepared.NVM_SYMLINK).toBeUndefined();
  } finally {
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});
