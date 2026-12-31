import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { createFactoryLaunchVerify } from "../factory/factory-launch-verify";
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
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", "/usr/bin:/bin");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  async function corepack() {
    const cli = path.join(bin, "../lib/node_modules/corepack/dist/pnpm.js");
    await mkdir(path.dirname(cli), { recursive: true });
    await writeFile(cli, `#!/usr/bin/env node
console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH,
  leaked: Object.keys(process.env).filter(key => /SECRET|TOKEN|NODE_OPTIONS|BASH_ENV|NPM_CONFIG|^GIT_|MBT_RUNS/i.test(key)) }));
`, { mode: 0o755 });
    await symlink(path.relative(bin, cli), path.join(bin, "pnpm"));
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
