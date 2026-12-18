import { beforeEach, expect, it, vi } from "vitest";
import { runGitCommand } from "../app-server/git-executable";
import { runRemoteProjectClone } from "../federation/remote-project-git";
import { OwnedCommandCleanupError } from "../owned-text-command";

vi.mock("../app-server/git-executable", () => ({ runGitCommand: vi.fn() }));
const run = vi.mocked(runGitCommand);
const cwd = "/workspace/new-project";
const url = "https://github.com/example/repository.git";
const options = { cwd, url, branch: "feature/blue", signal: new AbortController().signal, beforeSpawn: async () => {} };

beforeEach(() => { run.mockReset().mockResolvedValue({ stdout: "", stderr: "" }); });

it("uses only bundled Git, keeps inputs after their delimiters, and isolates checkout filters", async () => {
  const readGithubToken = vi.fn();
  await runRemoteProjectClone({ ...options, readGithubToken });
  const [fetch, checkout] = run.mock.calls;
  expect(fetch?.[0]).toBe(cwd);
  expect(fetch?.[1].slice(-5)).toEqual(["--branch", "feature/blue", "--", url, "."]);
  expect(fetch?.[2]).toMatchObject({ bundledOnly: true, useProcessCwd: true, ownProcessTree: true, env: { GIT_ALLOW_PROTOCOL: "https" } });
  expect(checkout?.[1].slice(-3)).toEqual(["reset", "--hard", "--"]);
  expect(checkout?.[2]?.env).toMatchObject({ GIT_CONFIG_NOSYSTEM: "1" });
  expect(readGithubToken).not.toHaveBeenCalled();
});

it("uses owner GitHub credentials only after auth failure and keeps them out of arguments", async () => {
  const readGithubToken = vi.fn(async () => "contrived_secret");
  run.mockRejectedValueOnce(Object.assign(new Error("private helper output"), { stderr: "fatal: Authentication failed" }));
  await runRemoteProjectClone({ ...options, readGithubToken });
  expect(readGithubToken).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[1]?.[1].join(" ")).not.toContain("contrived_secret");
  expect(run.mock.calls[1]?.[2]?.env).toMatchObject({ GIT_CONFIG_KEY_0: `http.${url}.extraHeader`, GIT_CONFIG_VALUE_0: expect.stringMatching(/^Authorization: Basic /) });
  expect(run.mock.calls[2]?.[2]?.env?.GIT_CONFIG_VALUE_0).toBeUndefined();
});

it("refuses to apply GitHub credentials to another origin and reports no subprocess output", async () => {
  const readGithubToken = vi.fn(async () => "contrived_secret");
  run.mockRejectedValueOnce(Object.assign(new Error("private helper output"), { stderr: "fatal: Authentication failed with contrived_secret" }));
  await expect(runRemoteProjectClone({ ...options, url: "https://git.example.org/team/repo", readGithubToken }))
    .rejects.toMatchObject({ message: "The repository could not be accessed. Check the URL and Git credentials on the owning instance." });
  expect(readGithubToken).not.toHaveBeenCalled();
});

it("preserves the owner's cleanup fence when Git cannot prove its process tree exited", async () => {
  run.mockRejectedValueOnce(new OwnedCommandCleanupError("private helper output"));
  await expect(runRemoteProjectClone(options)).rejects.toThrow(OwnedCommandCleanupError);
});
