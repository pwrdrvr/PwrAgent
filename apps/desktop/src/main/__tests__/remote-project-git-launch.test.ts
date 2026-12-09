import path from "node:path";
import { expect, it, vi } from "vitest";
import { runRemoteProjectClone } from "../federation/remote-project-git";
import { resolveRuntimeGitExecutable } from "../git-runtime";
import { runOwnedTextCommand } from "../owned-text-command";

const fixture = vi.hoisted(() => ({
  bundled: "fixture-bundled-git",
  ownerSelected: "fixture-owner-selected-git",
}));

vi.mock("../bundled-git", async (importOriginal) => ({
  ...await importOriginal<typeof import("../bundled-git")>(),
  bundledGitEnvironment: (env: NodeJS.ProcessEnv) => ({ ...env, GIT_EXEC_PATH: "fixture-bundled-helpers" }),
  validateBundledGit: async () => fixture.bundled,
}));
vi.mock("../git-runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../git-runtime")>(),
  resolveRuntimeGitExecutable: vi.fn(async () => fixture.ownerSelected),
}));
vi.mock("../owned-text-command", async (importOriginal) => ({
  ...await importOriginal<typeof import("../owned-text-command")>(),
  runOwnedTextCommand: vi.fn(async () => ({ stdout: "", stderr: "" })),
}));
vi.mock("../windows-job-wrapper", async (importOriginal) => ({
  ...await importOriginal<typeof import("../windows-job-wrapper")>(),
  wrapCommandInWindowsJob: vi.fn((launch) => ({ ...launch, cleanup: () => {} })),
}));

it("launches both phases through bundled Git even when the owner selected another executable", async () => {
  const cwd = path.resolve("fixture-workspace");
  const url = "https://github.com/example/repository.git";
  await runRemoteProjectClone({ cwd, url, signal: new AbortController().signal, beforeSpawn: async () => {} });
  expect(resolveRuntimeGitExecutable).not.toHaveBeenCalled();
  const launches = vi.mocked(runOwnedTextCommand).mock.calls.map(([command]) => command.launch);
  expect(launches).toHaveLength(2);
  for (const launch of launches) {
    expect(launch.command).toBe(fixture.bundled);
    expect(launch.env).toMatchObject({ GIT_EXEC_PATH: "fixture-bundled-helpers", GIT_ALLOW_PROTOCOL: "https", GIT_TERMINAL_PROMPT: "0" });
  }
  expect(launches[0]?.args.slice(-3)).toEqual(["--", url, "."]);
  expect(launches[1]?.env.GIT_CONFIG_NOSYSTEM).toBe("1");
});
