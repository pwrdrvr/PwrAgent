import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { createFactoryLaunchVerify, runFactoryChecks } from "../factory/factory-launch-verify";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { factoryLaunchChecks } from "../factory/factory-launch-checks";
import { runOwnedTextCommand } from "../owned-text-command";

// Let owner discovery enumerate the fixture NVM versions. No executable on
// the machine's system PATH should fill in for a missing fixture tool.
vi.mock("../settings/command-discovery", async (importOriginal) => {
  const discovery = await importOriginal<typeof import("../settings/command-discovery")>();
  return {
    ...discovery,
    pathIsExecutable: async (file: string) =>
      file.startsWith(process.env.HOME + "/") && await discovery.pathIsExecutable(file),
  };
});

vi.mock("../factory/factory-local-delivery", () => ({
  localDeliveryGit: async (_cwd: string, args: string[]) => {
    if (args[0] === "ls-tree" && args[3] === ".nvmrc") return "tracked";
    if (args[0] === "show" && args[1] === "b".repeat(40) + ":.nvmrc") return "v24.24.0";
    throw new Error("Unexpected Git read");
  },
}));

describe.skipIf(process.platform === "win32")("Factory Verify in a GUI owner", () => {
  let home: string;
  let cwd: string;
  let bin: string;
  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(tmpdir(), "factory owner-")));
    cwd = path.join(home, "candidate");
    bin = path.join(home, ".nvm/versions/node/v24.24.0/bin");
    await mkdir(bin, { recursive: true });
    await mkdir(cwd);
    vi.stubEnv("COREPACK_HOME", undefined);
    vi.stubEnv("XDG_CACHE_HOME", undefined);
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", "/usr/bin:/bin");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  async function corepack(dir = bin) {
    const cli = path.join(dir, "../lib/node_modules/corepack/dist/pnpm.js");
    await mkdir(path.dirname(cli), { recursive: true });
    await writeFile(cli, `#!/usr/bin/env node
console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH,
  cache: process.env.COREPACK_HOME, xdg: process.env.XDG_CACHE_HOME, network: process.env.COREPACK_ENABLE_NETWORK,
  leaked: Object.keys(process.env).filter(key => /SECRET|TOKEN|NODE_OPTIONS|BASH_ENV|NPM_CONFIG|^GIT_|MBT_RUNS/i.test(key)) }));
`, { mode: 0o755 });
    await symlink(path.relative(dir, cli), path.join(dir, "pnpm"));
  }

  it("runs the installed Corepack shim with its Node from a Finder PATH and only approved environment keys", async () => {
    await corepack();
    await symlink(process.execPath, path.join(bin, "node"));
    for (const key of ["OWNER_SECRET", "GITHUB_TOKEN", "NODE_OPTIONS", "BASH_ENV", "NPM_CONFIG_PREFIX", "GIT_DIR", "MBT_RUNS"]) {
      vi.stubEnv(key, "private");
    }
    const args = ["test", "src/example.test.ts"];
    const output = await factoryLaunchChecks.run(cwd, args);
    expect(output).toMatchObject({ exitCode: 0, stderr: "" });
    const data = JSON.parse(output.stdout);
    expect(data).toMatchObject({ args, cwd, leaked: [] });
    expect(data.path.split(":")[0]).toBe(bin);
  });

  it("prefers the trusted base's installed version over PATH and the candidate's .nvmrc", async () => {
    await corepack();
    await symlink(process.execPath, path.join(bin, "node"));
    const other = path.join(home, ".nvm/versions/node/v25.0.0/bin");
    await mkdir(other, { recursive: true });
    await symlink(process.execPath, path.join(other, "node"));
    await writeFile(path.join(other, "pnpm"), "#!/bin/sh\necho wrong\n", { mode: 0o755 });
    await writeFile(path.join(cwd, ".nvmrc"), "v25.0.0");
    vi.stubEnv("PATH", other + ":/usr/bin:/bin");
    const output = await factoryLaunchChecks.run(cwd, ["lint"], undefined, "b".repeat(40));
    expect(JSON.parse(output.stdout).path.split(":")[0]).toBe(bin);
  });

  it("uses the first prepared Node even when pnpm has a different sibling Node", async () => {
    await symlink(process.execPath, path.join(bin, "node"));
    const other = path.join(home, "other/bin");
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, "node"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
    await corepack(other);
    const PATH = bin + ":" + other;
    const output = await factoryLaunchChecks.run(cwd, ["test"], undefined, undefined, undefined, { PATH });
    expect(output.exitCode).toBe(0);
    expect(JSON.parse(output.stdout).path).toBe(PATH);
  });

  it("keeps the base Node when only a different NVM version has Corepack", async () => {
    await symlink(process.execPath, path.join(bin, "node"));
    const other = path.join(home, ".nvm/versions/node/v22.0.0/bin");
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, "node"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
    await corepack(other);
    vi.stubEnv("PATH", other + ":/usr/bin:/bin");
    const output = await factoryLaunchChecks.run(cwd, ["test"], undefined, "b".repeat(40));
    expect(output.exitCode).toBe(0);
    expect(JSON.parse(output.stdout).path.split(":").slice(0, 2)).toEqual([bin, other]);
  });

  it.each(["Library/pnpm", ".local/share/pnpm"])("finds standalone pnpm in ~/%s", async (location) => {
    const dir = path.join(home, location);
    await mkdir(dir, { recursive: true });
    await symlink(process.execPath, path.join(bin, "node"));
    await writeFile(path.join(dir, "pnpm"), "#!/usr/bin/env node\nconsole.log(process.argv[2])\n", { mode: 0o755 });
    vi.stubEnv("PATH", dir + ":/usr/bin:/bin");
    expect(await factoryLaunchChecks.run(cwd, ["lint"])).toMatchObject({ exitCode: 0, stdout: "lint\n" });
  });

  it("rejects a standalone pnpm directory pointing into the worktree", async () => {
    await mkdir(path.join(home, "Library"));
    await symlink(cwd, path.join(home, "Library/pnpm"));
    await symlink(process.execPath, path.join(bin, "node"));
    await writeFile(path.join(cwd, "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await expect(factoryLaunchChecks.run(cwd, ["test"])).rejects.toThrow(/pnpm.*owner/i);
  });

  it.each(["COREPACK_HOME", "XDG_CACHE_HOME"])("uses only the validated Corepack cache from %s", async (key) => {
    await corepack();
    await symlink(process.execPath, path.join(bin, "node"));
    const cache = path.join(home, "owner cache");
    const expected = key === "COREPACK_HOME" ? cache : path.join(cache, "node/corepack");
    await mkdir(expected, { recursive: true });
    vi.stubEnv("XDG_CACHE_HOME", home);
    vi.stubEnv(key, cache);
    const output = await factoryLaunchChecks.run(cwd, ["test"]);
    expect(JSON.parse(output.stdout)).toMatchObject({ cache: expected, network: "0", leaked: [] });
    expect(JSON.parse(output.stdout)).not.toHaveProperty("xdg");
  });

  it("rejects a cache symlink into the checkout even below an external XDG root", async () => {
    await corepack();
    await symlink(process.execPath, path.join(bin, "node"));
    await mkdir(path.join(home, "node"));
    await symlink(cwd, path.join(home, "node/corepack"));
    vi.stubEnv("XDG_CACHE_HOME", home);
    const output = await factoryLaunchChecks.run(cwd, ["test"]);
    const data = JSON.parse(output.stdout);
    expect(data).not.toHaveProperty("cache");
    expect(data).not.toHaveProperty("xdg");
  });

  it("does not select checkout tools directly, through PATH aliases or through owner bin symlinks", async () => {
    const alias = path.join(home, "alias");
    await symlink(cwd, alias);
    vi.stubEnv("PATH", `.:bin:${cwd}:${alias}:/usr/bin:/bin`);
    await writeFile(path.join(cwd, "pnpm"), "#!/bin/sh\necho wrong\n", { mode: 0o755 });
    await symlink(path.join(cwd, "pnpm"), path.join(bin, "pnpm"));
    await symlink(process.execPath, path.join(bin, "node"));
    await expect(factoryLaunchChecks.run(cwd, ["test"])).rejects.toThrow(/pnpm.*owner/i);
  });

  it("reports a missing Node before running an env-node shim", async () => {
    await corepack();
    await expect(factoryLaunchChecks.run(cwd, ["test"])).rejects.toThrow(/Node.*owner/i);
  });

  it("rejects a split installation if the Node bin would put a checkout pnpm first on PATH", async () => {
    await corepack();
    const other = path.join(home, ".local/bin");
    await mkdir(other, { recursive: true });
    await symlink(process.execPath, path.join(other, "node"));
    await writeFile(path.join(cwd, "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await symlink(path.join(cwd, "pnpm"), path.join(other, "pnpm"));
    await expect(factoryLaunchChecks.run(cwd, ["test"])).rejects.toThrow(/pnpm.*owner/i);
  });

  it("distinguishes the two ENOENT cases even though spawn reports the same code", async () => {
    const missing = path.join(home, "removed");
    const spawn = (dir: string, command: string) => runOwnedTextCommand({
      jobName: "fixture", cwd: dir, launch: { command, args: [], env: { PATH: bin } },
      timeout: 2000, maxBuffer: 1024,
    });
    await expect(spawn(cwd, "pnpm")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(spawn(missing, process.execPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(factoryLaunchChecks.run(missing, ["test"])).rejects.toThrow(/worktree/i);
    await expect(factoryLaunchChecks.run(cwd, ["test"])).rejects.toThrow(/pnpm.*owner/i);
  });

  it("does not dispatch if the scheduler revokes the claim during tool discovery", async () => {
    await corepack();
    await symlink(process.execPath, path.join(bin, "node"));
    let live = true;
    const record = vi.fn();
    await expect(runFactoryChecks({
      worktreePath: cwd, headOid: "a".repeat(40), baseBranch: "main", baseOid: "b".repeat(40),
      authorize: async () => {},
      assertClaim() {
        if (!live) throw new Error("Claim revoked");
        queueMicrotask(() => { live = false; });
      },
    }, {
      ...factoryLaunchChecks, prepare: async () => ({ commands: [["test"]], confirm: async () => {} }),
    }, record)).rejects.toThrow(/claim/i);
    expect(record).not.toHaveBeenCalled();
  });

  it("carries a safe toolchain failure through the signed receipt, Factory and read_factory_state", async () => {
    const { ports, item, checkout, projectKey, errors } = automaticFixture();
    checkout.worktreePath = cwd;
    const verify = createFactoryLaunchVerify({
      evidenceDir: path.join(home, "evidence"),
      checks: { ...factoryLaunchChecks, prepare: async () => ({ commands: [["test"]], confirm: async () => {} }) },
    });
    const complete = ports.owner.advance;
    ports.owner.advance = input => input.step.kind === "verify" ? verify.advance(input) : complete(input);
    const scheduler = createFactoryAutomaticScheduler(ports);
    scheduler.request();
    await scheduler.drain();
    scheduler.dispose();
    expect(errors).toEqual([]);
    const { reasonLine: reason, nextStep } = item().disposition;
    expect(nextStep).toMatchObject({ step: { id: "verify" }, status: "blocked", blockedReason: reason });
    expect(reason).toMatch(/pnpm.*Node.*owner.*retry Verify.*See verification/i);
    expect(reason).not.toContain(home);

    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [{ key: projectKey, path: cwd, label: "Fixture" }],
      readProject: vi.fn(), readLocalItems: async () => [item()],
      readPolicy: async () => defaultFactoryPolicy({ ref: "main", commitOid: "b".repeat(40), found: true }),
      readFocus: () => undefined, sendUiCommand: vi.fn(), readGuards: vi.fn(), resolveDecisionAuthority: vi.fn(),
      invokeFactoryAssessment: vi.fn(), dispatchFollowUp: vi.fn(), mergePullRequest: vi.fn(),
    });
    const response = await handler({ operation: "read_factory_state", args: { projectKey }, context: { now: 100 } });
    expect(response).toMatchObject({ ok: true, data: {
      lanes: { "Needs you": [{ reason }] }, queue: { needsYou: [{ reason, tag: "blocked" }] },
    } });
  });
});
