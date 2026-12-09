import os from "node:os";
import path from "node:path";
import { runGitCommand } from "../app-server/git-executable";
import { OwnedCommandCleanupError } from "../owned-text-command";

export const REMOTE_PROJECT_CLONE_TIMEOUT_MS = 290_000;

type CloneOptions = {
  cwd: string; url: string; branch?: string; beforeSpawn: () => Promise<void>;
  signal: AbortSignal;
  readGithubToken?: () => Promise<string | null>;
};

function gitEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
}

function cloneStderr(error: unknown): string {
  return typeof error === "object" && error && "stderr" in error ? String(error.stderr) : "";
}

function authenticationFailed(error: unknown): boolean {
  return /authentication failed|could not read username|repository not found|access denied|HTTP (?:401|403|404)|error: (?:401|403|404)/i.test(cloneStderr(error));
}

function cloneFailure(error: unknown): Error {
  if (error instanceof OwnedCommandCleanupError) {
    return new OwnedCommandCleanupError("Git did not exit cleanly on the owning instance. The owner left the destination folder in place.");
  }
  if (authenticationFailed(error)) {
    return new Error("The repository could not be accessed. Check the URL and Git credentials on the owning instance.");
  }
  if (/remote branch .* not found/i.test(cloneStderr(error))) {
    return new Error("The requested branch was not found in the repository.");
  }
  return new Error("Git could not clone the repository on the owning instance. Check the repository URL and the owner's network connection.");
}

async function githubAuthorization(options: CloneOptions, error: unknown): Promise<string | undefined> {
  if (!options.readGithubToken || new URL(options.url).origin !== "https://github.com" || !authenticationFailed(error)) return;
  const token = await options.readGithubToken().catch(() => null);
  if (!token || !/^[a-zA-Z0-9_]+$/.test(token)) return;
  return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")}`;
}

export async function runRemoteProjectClone(options: CloneOptions): Promise<void> {
  const { cwd, url, branch, beforeSpawn } = options;
  const timeout = AbortSignal.timeout(REMOTE_PROJECT_CLONE_TIMEOUT_MS);
  const runOptions = {
    bundledOnly: true, ownProcessTree: true, useProcessCwd: true,
    signal: AbortSignal.any([timeout, options.signal]), timeout: REMOTE_PROJECT_CLONE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024, beforeSpawn,
  };
  const env = {
    ...gitEnvironment(),
    GIT_ALLOW_PROTOCOL: "https",
    GIT_SSL_NO_VERIFY: "false",
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
  };
  const isolatedConfig = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
  const clone = (env: NodeJS.ProcessEnv) => runGitCommand(cwd, [
    "-c", `core.hooksPath=${os.devNull}`,
    "-c", "http.followRedirects=false",
    "-c", `http.${url}.followRedirects=false`,
    "clone", "--template=", "--no-checkout", "--no-recurse-submodules",
    ...(branch === undefined ? [] : ["--branch", branch]),
    "--", url, ".",
  ], { ...runOptions, env });
  try {
    // Keep the owner's credential helpers available for the fetch. Defer
    // checkout so owner-configured filters never handle repository contents.
    await clone(env).catch(async (error: unknown) => {
      if (error instanceof OwnedCommandCleanupError) throw error;
      options.signal.throwIfAborted();
      const header = await githubAuthorization(options, error);
      if (!header) throw error;
      await clone({ ...env, ...isolatedConfig, GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${url}.extraHeader`, GIT_CONFIG_VALUE_0: header });
    });
  } catch (error) {
    if (error instanceof OwnedCommandCleanupError) throw cloneFailure(error);
    options.signal.throwIfAborted();
    if (timeout.aborted) throw new Error("Cloning timed out on the owning instance.");
    throw cloneFailure(error);
  }
  try {
    await runGitCommand(cwd, [
      "-c", `core.hooksPath=${os.devNull}`, "reset", "--hard", "--",
    ], { ...runOptions, env: { ...env, ...isolatedConfig } });
  } catch (error) {
    if (error instanceof OwnedCommandCleanupError) throw cloneFailure(error);
    options.signal.throwIfAborted();
    throw new Error("Git could not check out the repository on the owning instance.");
  }
}
