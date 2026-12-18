import { statSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { OwnedCommandCleanupError, runOwnedTextCommand } from "../owned-text-command";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { wrapCommandInWindowsJob } from "../windows-job-wrapper";
import { readFactoryDeliveryRemote } from "./factory-branch-evidence";
import { localDeliveryGit } from "./factory-local-delivery";

export interface FactoryCheckTarget {
  worktreePath: string;
  headOid: string;
  branch?: string;
  baseBranch: string;
  baseOid: string;
  signal?: AbortSignal;
}

export interface FactoryCheckOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface FactoryCheckPorts {
  inspect: (target: FactoryCheckTarget) => Promise<string[][]>;
  run: (cwd: string, args: string[], signal?: AbortSignal) => Promise<FactoryCheckOutput>;
}

/** These messages are metadata suitable for the workflow log. */
export class FactoryCheckError extends Error {}

const testFile = /(?:^|\/)[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const safeTestPath = /^[\w][\w./-]*$/;
const executionConfig = /(?:^|\/)(?:\.dependency-cruiser\.[cm]?js|\.oxlintrc\.[\w.]+|oxlint\.[\w.]+|package\.json|pnpm-(?:workspace|lock)\.yaml|\.npmrc|\.?pnpmfile\.[cm]?js|\.yarnrc.*|\.env(?:\..+)?|(?:[\w.-]+\.)?(?:config|workspace)\.[\w.]+|tsconfig[\w.-]*\.json|scripts\/.*)$/i;

function selectsTest(file: string): boolean {
  return testFile.test(file) && safeTestPath.test(file) && !file.split("/").includes("..");
}

/** Fixed argv only. No shell, arbitrary script names, branch-selected flags or waived checks. */
export function factoryLaunchCommands(
  scripts: Record<string, unknown>,
  changed: string[],
  tests: string[],
  configured: string[],
): string[][] {
  const required = ["test", "lint", "typecheck", "lint:boundaries"];
  for (const name of [...required, ...("build" in scripts ? ["build"] : [])]) {
    const script = scripts[name];
    if (typeof script !== "string" || !script.trim()) throw new FactoryCheckError(`Missing trusted pnpm ${name} script on the default branch.`);
  }
  if (!changed.length) throw new FactoryCheckError("No changed paths to verify.");
  if (changed.some((file) => executionConfig.test(file))) {
    throw new FactoryCheckError("Verification configuration differs from the trusted base. Review the change before running it.");
  }
  const requested = new Set<string>();
  let full = false;
  for (const command of configured) {
    const [tool, script, ...args] = command.trim().split(/\s+/);
    if (tool !== "pnpm" || ![...required, "build"].includes(script)
      || !(script in scripts) || (args.length && script !== "test") || !args.every(selectsTest)) {
      throw new FactoryCheckError("Unsupported verification command in the default-branch policy. Only the approved pnpm checks can run.");
    }
    if (script === "test" && !args.length) full = true;
    for (const arg of args) requested.add(arg);
  }
  const inventory = new Set(tests);
  const bySource = new Map<string, string[]>();
  for (const file of tests) {
    if (!selectsTest(file)) continue;
    // Only colocated tests and the source directory's __tests__ belong
    // to this path. An index.test.ts elsewhere cannot cover this index.ts.
    const source = file.replace(/(?:^|\/)__tests__\/(?=[^/]+$)/, (part) => part.startsWith("/") ? "/" : "")
      .replace(/\.(?:test|spec)\.[^.]+$/, "");
    const list = bySource.get(source) ?? [];
    list.push(file);
    bySource.set(source, list);
  }
  // A single uncovered source, deletion, unsafe argument or overly large list
  // widens to the full suite. Never report a partial match as full coverage.
  if (requested.size > 64 || [...requested].some((test) => !inventory.has(test))) full = true;
  const selected = new Set(requested);
  for (const file of changed) {
    const matches = testFile.test(file)
      ? (selectsTest(file) && inventory.has(file) ? [file] : undefined)
      : bySource.get(file.replace(/\.[cm]?[jt]sx?$/, ""));
    if (!matches?.length) {
      full = true;
      break;
    }
    for (const test of matches) selected.add(test);
    if (selected.size > 64) {
      full = true;
      break;
    }
  }
  const lint = (scripts.lint as string).split("&&").map((part) => part.trim());
  const checks = [["test", ...(full ? [] : [...selected].sort())], ["lint"]];
  for (const name of ["typecheck", "lint:boundaries"]) {
    if (!lint.includes("pnpm " + name)) checks.push([name]);
  }
  if ("build" in scripts) checks.push(["build"]);
  return checks;
}

export function insideDirectory(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function verifySignatures(target: FactoryCheckTarget) {
  const { worktreePath: cwd, headOid, baseOid } = target;
  // A project-supplied allowed-signers file would let the candidate establish its own trust.
  const signer = await localDeliveryGit(cwd, ["config", "--path", "--get", "gpg.ssh.allowedSignersFile"])
    .catch((error) => {
      if (error.code === 1) return "";
      throw error;
    });
  if (signer && (!path.isAbsolute(signer) || insideDirectory(await realpath(cwd), await realpath(signer)))) {
    throw new FactoryCheckError("Use a trusted SSH allowed-signers file outside the candidate checkout.");
  }
  const signatures = await localDeliveryGit(cwd, ["log", "--no-show-signature", "--format=%H %G?", `${baseOid}..${headOid}`, "--"]);
  const rows = signatures.split(/\r?\n/);
  if (!rows.includes(headOid + " G") || rows.some((line) => !line.endsWith(" G") || !isGitObjectId(line.slice(0, -2)))) {
    throw new FactoryCheckError("Every local commit ahead of the base must have a trusted, valid signature.");
  }
}

async function inspect(target: FactoryCheckTarget): Promise<string[][]> {
  const { worktreePath: cwd, headOid, baseOid, branch, baseBranch } = target;
  const git = (...args: string[]) => localDeliveryGit(cwd, args);
  if (!isGitObjectId(headOid) || !isGitObjectId(baseOid) || headOid === baseOid) {
    throw new FactoryCheckError("Verify requires distinct full head and base commit IDs.");
  }
  const remote = (await readFactoryDeliveryRemote(cwd))?.remoteName ?? "origin";
  const prefix = `refs/remotes/${remote}/`;
  const baseName = baseBranch.startsWith(prefix) ? baseBranch.slice(prefix.length)
    : baseBranch.startsWith(remote + "/") ? baseBranch.slice(remote.length + 1) : baseBranch.replace(/^refs\/heads\//, "");
  const ref = prefix + baseName;
  await git("check-ref-format", ref);
  const defaultRef = await git("symbolic-ref", "--quiet", prefix + "HEAD").catch((error) => {
    if (error.code === 1 && (baseName === "main" || baseName === "master")) return ref;
    throw error;
  });
  const current = await git("rev-parse", "--symbolic-full-name", "HEAD");
  if (ref !== defaultRef || baseName === branch || current !== (branch ? "refs/heads/" + branch : "HEAD")
    || await git("rev-parse", "--verify", ref) !== baseOid || await git("rev-parse", "--verify", "HEAD") !== headOid) {
    throw new FactoryCheckError("Branch, HEAD, or trusted default base changed. Refresh before verifying.");
  }
  if (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new FactoryCheckError("Verification needs a clean worktree. Unfinished edits were left in place.");
  }
  await verifySignatures(target);
  const manifest = await git("show", baseOid + ":package.json");
  const file = path.join(cwd, "package.json");
  if (!(await lstat(file)).isFile() || (await readFile(file, "utf8")).trim() !== manifest
    || await git("ls-files", "--others", "--ignored", "--exclude-standard", "--",
      ".npmrc", "pnpm-workspace.yaml", ".pnpmfile.cjs", "pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.mjs")) {
    throw new FactoryCheckError("Working package configuration differs from the trusted default branch.");
  }
  const policyPath = ".pwragent/FACTORY.md";
  const found = Boolean(await git("ls-tree", baseOid, "--", policyPath));
  const policy = parseFactoryPolicy(found ? await git("show", baseOid + ":" + policyPath) : undefined, {
    found, ref, commitOid: baseOid,
  });
  if (policy.warnings.length) throw new FactoryCheckError("Resolve default-branch Factory policy warnings before verifying.");
  const changed = (await git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z",
    baseOid, headOid, "--")).split("\0").filter(Boolean);
  const tests = (await git("ls-files", "-z", "--", "*.test.*", "*.spec.*")).split("\0");
  return factoryLaunchCommands(JSON.parse(manifest).scripts ?? {}, changed, tests, policy.policy.verify.commands ?? []);
}

/** Never pass a .cmd file or command string to a shell. Resolve the
 * corresponding Corepack/npm CLI on the owner's executable search path. */
export function windowsPnpmInvocation(
  searchPath: string, args: string[], exists: (file: string) => boolean,
): { command: string; args: string[] } {
  const dirs = searchPath.split(";").map((dir) => dir.replace(/^"|"$/g, "")).filter((dir) => path.win32.isAbsolute(dir));
  const node = dirs.map((dir) => path.win32.join(dir, "node.exe")).find(exists);
  for (const dir of dirs) {
    const native = path.win32.join(dir, "pnpm.exe");
    if (exists(native)) return { command: native, args };
    if (!node || !exists(path.win32.join(dir, "pnpm.cmd"))) continue;
    for (const entry of ["node_modules/pnpm/bin/pnpm.cjs", "node_modules/corepack/dist/pnpm.js", "../pnpm/bin/pnpm.cjs"]) {
      const cli = path.win32.join(dir, entry);
      if (exists(cli)) return { command: node, args: [cli, ...args] };
    }
  }
  throw new FactoryCheckError("Install pnpm or Corepack on the owner before verifying.");
}

async function run(cwd: string, args: string[], signal?: AbortSignal): Promise<FactoryCheckOutput> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|NODE_OPTIONS$|MBT_RUNS$)/i.test(key)));
  try {
    const invocation = process.platform === "win32"
      ? windowsPnpmInvocation(process.env.PATH ?? "", args, (file) => statSync(file, { throwIfNoEntry: false })?.isFile() === true)
      : { command: "pnpm", args };
    const launch = { ...invocation, env };
    const job = process.platform === "win32" ? wrapCommandInWindowsJob({
      ...launch, cwd, keepDrainEvidenceOnStop: true, compiledLauncher: windowsJobLauncherPath(),
    }) : undefined;
    try {
      const output = await runOwnedTextCommand({
        jobName: "Factory Verify", launch: job ?? launch, windowsJob: job,
        cwd, signal, timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024,
      });
      return { exitCode: 0, ...output };
    } finally {
      job?.cleanup();
    }
  } catch (error) {
    if (error instanceof OwnedCommandCleanupError) {
      throw new FactoryCheckError("Cannot confirm verification process cleanup. Preserve the worktree.", { cause: error });
    }
    const failure = error as { code?: number; stdout?: string; stderr?: string; message: string };
    return {
      exitCode: typeof failure.code === "number" && failure.code !== 0 ? failure.code : -1,
      stdout: failure.stdout ?? "", stderr: failure.stderr || failure.message,
    };
  }
}

export const factoryLaunchChecks: FactoryCheckPorts = { inspect, run };
