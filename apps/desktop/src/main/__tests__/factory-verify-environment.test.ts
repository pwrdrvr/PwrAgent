import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as gitExecutable from "../app-server/git-executable";
import { createGitDefaultBranchPolicyReader, effectiveFactoryPolicy } from "../factory/factory-autopilot-runtime";
import { localDeliveryGit, verifyFactoryLocalDelivery } from "../factory/factory-local-delivery";
import { factoryLaunchChecks, prepareVerifySetup, readLaunchPolicy } from "../factory/factory-launch-checks";
import { readVerifyEnvironment } from "../factory/factory-verify-environment";
import { expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";

const parse = (value: string) => parseFactoryPolicy(
  ["---", "verify:", "  commands: [pnpm test]", value, "---", ""].join("\n"),
  { found: true, ref: "refs/heads/main", commitOid: "a".repeat(40) },
);

it("only opts into setup for an exact environment file stem", () => {
  expect(parse("").policy.verify).toEqual({ hasVerifyBlock: true, commands: ["pnpm test"], uiPaths: [] });
  expect(parse("  environment: build-linux").policy.verify.environment).toBe("build-linux");
});

it.each(["../outside", "dir/file", "file.toml", "true", "[]", "null", "''", "'x*'", "'a:b'"])(
  "holds invalid verify.environment %s instead of falling back to owner tools", (value) => {
    const result = parse("  environment: " + value);
    expect(result.policy.verify.environmentError).toBe("invalid");
    expect(result.warnings.join(" ")).toContain("verify.environment");
  },
);

it.each([
  ["120000", 32, "unreadable"], ["100644", 131073, "unreadable"], ["100755", 30, "no_setup"],
] as const)("rejects unsupported definitions (%s, %i) before launch", async (mode, size, error) => {
  const git = vi.fn(async (_cwd: string, argv: string[]) => argv[0] === "ls-tree"
    ? mode + " blob " + "b".repeat(40) + " " + size + "\t.codex/environments/ci.toml\0"
    : "[setup.win32]\nscript='exit 0'");
  expect(await readVerifyEnvironment("/work", "a".repeat(40), "ci", git, "linux")).toEqual({ error });
  expect(git).toHaveBeenCalledTimes(error === "no_setup" ? 2 : 1);
});

it("chooses the platform setup and never exposes actions or cleanup", async () => {
  const definition = await readVerifyEnvironment("/work", "a".repeat(40), "ci", async (_cwd, args) =>
    args[0] === "ls-tree" ? "100644 blob " + "b".repeat(40) + " 80\t.codex/environments/ci.toml\0"
      : "name='Unit'\n[setup]\nscript='unix'\n[setup.win32]\nscript='windows'\n[cleanup]\nscript='unused'", "win32");
  expect(definition).toEqual({ name: "Unit", script: "windows" });
});

it.skipIf(process.platform === "win32")("uses the immutable base setup for both local commands and PR Late tool discovery", async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "verify-env-")));
  const cwd = path.join(home, "work");
  const bin = path.join(home, "tools");
  const file = path.join(cwd, ".codex/environments/ci.toml");
  const git = (args: string[]) => localDeliveryGit(cwd, args);
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(path.join(cwd, ".pwragent"));
    await mkdir(bin);
    await symlink(process.execPath, path.join(bin, "node"));
    await writeFile(path.join(bin, "pnpm"), "#!/bin/sh\nprintf '%s' \"$JAVA_HOME-$NODE_OPTIONS-$GITHUB_TOKEN-$1\"", { mode: 0o755 });
    await git(["init", "-b", "main"]);
    await writeFile(path.join(cwd, ".pwragent/FACTORY.md"), "---\nverify:\n  environment: ci\n---\n");
    await writeFile(file, [
      'name="CI tools"', "[setup]", "script='''",
      'test "${COREPACK_ENABLE_NETWORK:-}" != 0',
      'export JAVA_HOME="$HOME/tools" PATH="$PWD:$HOME/tools:/usr/bin:/bin"',
      'export NODE_OPTIONS=canary GITHUB_TOKEN=canary',
      'echo setup >> "$HOME/count"', "'''", "[cleanup]", "script='exit 1'",
    ].join("\n"));
    const commit = async () => {
      await git(["add", "."]);
      await git(["-c", "user.name=Fixture", "-c", "user.email=test@example.com", "commit", "-m", "fixture"]);
    };
    await commit();
    await git(["checkout", "-b", "work"]);
    await writeFile(file, "[setup]\nscript='exit 1'");
    await commit();
    const reader = createGitDefaultBranchPolicyReader();
    const run = gitExecutable.runGitCommand;
    let fail = true;
    const spy = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (dir, args, options) => {
      if (fail && args[0] === "ls-tree" && args.includes(".codex/environments/ci.toml")) {
        fail = false;
        throw new Error("transient read");
      }
      return run(dir, args, options);
    });
    await expect(reader.readDefaultBranchPolicy(cwd, "refs/heads/main")).rejects.toThrow("transient read");
    const parsed = await reader.readDefaultBranchPolicy(cwd, "refs/heads/main");
    spy.mockClear();
    expect(await reader.readDefaultBranchPolicy(cwd, "refs/heads/main")).toBe(parsed);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    const { verify, source } = effectiveFactoryPolicy(parsed, { autopilotMode: "off" }).policy;
    expect(verify).toMatchObject({ environmentName: "CI tools", environment: "ci", availableEnvironments: ["ci"] });
    expect(JSON.stringify(parsed)).not.toContain("canary");
    vi.stubEnv("HOME", home);
    const setup = await prepareVerifySetup(cwd, source.commitOid, verify);
    if (!setup) throw new Error("Missing setup");
    await verifyFactoryLocalDelivery({
      cwd,
      prepare: async () => ({
        baseRef: "refs/heads/main", setup,
        commands: ['test "$(pnpm lint)" = "$HOME/tools---lint"', 'test "$JAVA_HOME" = "$HOME/tools"'],
      }),
    });
    expect(await readFile(path.join(home, "count"), "utf8")).toBe("setup\n");
    const prepared = await setup();
    expect(prepared.COREPACK_ENABLE_NETWORK).toBe("0");
    expect(prepared.PATH!.split(":")).not.toContain(cwd);
    const check = await factoryLaunchChecks.run(cwd, ["test"], undefined, source.commitOid, undefined, prepared);
    expect(check.stdout).toBe(bin + "---test");
    const revoked = new Error("Factory authority changed");
    await expect(setup(() => { throw revoked; })).rejects.toBe(revoked);
    await writeFile(path.join(cwd, ".nvmrc"), "v1.2.3");
    await expect(setup(() => {})).rejects.toThrow(/configuration/);
    expect(await readFile(path.join(home, "count"), "utf8")).toBe("setup\nsetup\n");
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it.each([
  "  codex_environment: ci", "  enviroment: ci", "  environment: one\n  environment: two",
  "  environment: one\nverify: {environment: two}", "verify.environment: ci",
])("does not silently ignore a misplaced or ambiguous environment selector %s", value => {
  expect(parse(value).policy.verify.environmentError).toBe("invalid");
});

it("stops suggesting environments at 32 without crowding out the policy or losing a later selection", async () => {
  const oid = "a".repeat(40);
  const file = "b".repeat(40);
  const policy = "---\nverify:\n  environment: selected\n---\n";
  const directory = ".codex/environments";
  const row = (name: string) => "100644 blob " + file + " 32\t" + name + "\0";
  let visited = 0;
  const spy = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (_dir, args) => {
    let stdout = oid;
    if (args[0] === "ls-tree") {
      if (args.includes(directory + "/selected.toml")) stdout = row(directory + "/selected.toml");
      else {
        if (args.includes("-r") && args.includes(directory)) throw new Error("stdout maxBuffer exceeded");
        stdout = "040000 tree " + oid + " -\t" + directory + "\0" + row(".pwragent/FACTORY.md");
      }
    }
    if (args[0] === "cat-file") stdout = args.includes("--batch")
      ? file + " blob " + policy.length + "\n" + policy + "\n" : "[setup]\nscript='true'";
    return { stdout, stderr: "" };
  });
  const listing = vi.spyOn(gitExecutable, "streamGitCommand").mockImplementation(async (_dir, args, options) => {
    expect(args).not.toContain("-r");
    for (let i = 0; i < 800; i++) {
      ++visited;
      if (!options.onStdout(row(directory + "/ci" + i + ".toml"))) return { stopped: true };
    }
    return { stopped: false };
  });
  try {
    const reader = createGitDefaultBranchPolicyReader();
    const read = () => reader.readDefaultBranchPolicy("/repo", "refs/heads/main");
    const [a, b] = await Promise.all([read(), read()]);
    expect(b).toBe(a);
    expect(await read()).toBe(a);
    expect(a.policy.verify).toMatchObject({ environment: "selected", environmentName: "selected" });
    expect(a.policy.verify.availableEnvironments).toHaveLength(32);
    expect(visited).toBe(32);
    expect(listing).toHaveBeenCalledTimes(1);
  } finally {
    listing.mockRestore();
    spy.mockRestore();
  }
});

it("keeps leading whitespace significant for both project setup and PR Late", async () => {
  const oid = "a".repeat(40);
  const source = "\n---\nverify:\n  environment: ci\n---\n";
  const ref = "refs/heads/main";
  const spy = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (_dir, args) => ({
    stdout: args[0] === "ls-tree" ? "100644 blob " + oid + " " + source.length + "\t.pwragent/FACTORY.md\0" : source,
    stderr: "",
  }));
  try {
    const launch = await readLaunchPolicy("/work", oid, ref);
    expect(launch.policy.verify).toEqual(parseFactoryPolicy(source, { ref, found: true, commitOid: oid }).policy.verify);
    expect(launch.policy.source.rawMarkdown).toBe(source);
  } finally {
    spy.mockRestore();
  }
});

it.each([false, true])("keeps policy when the suggestion stream fails (selection %s)", async selected => {
  const oid = "a".repeat(40);
  const source = "---\nverify:\n  commands: [pnpm test]\n" + (selected ? "  environment: ci\n" : "") + "---\n";
  const spy = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (_dir, args) => {
    const stdout = args[0] === "rev-parse" ? oid
      : args[0] === "ls-tree" ? args.includes(".codex/environments/ci.toml") ? ""
        : "040000 tree " + oid + " -\t.codex/environments\0" + "100644 blob " + oid + " " + source.length + "\t.pwragent/FACTORY.md\0"
        : oid + " blob " + source.length + "\n" + source + "\n";
    return { stdout, stderr: "" };
  });
  const listing = vi.spyOn(gitExecutable, "streamGitCommand")
    .mockRejectedValueOnce(new Error("stream timed out")).mockResolvedValue({ stopped: false });
  try {
    const reader = createGitDefaultBranchPolicyReader();
    const read = () => reader.readDefaultBranchPolicy("/repo", "refs/heads/main");
    const { verify } = (await read()).policy;
    expect(verify.commands).toEqual(["pnpm test"]);
    expect(verify.environmentError).toBe(selected ? "missing" : undefined);
    expect((await read()).policy.verify.availableEnvironments).toEqual([]);
    expect(listing).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
    listing.mockRestore();
  }
});
