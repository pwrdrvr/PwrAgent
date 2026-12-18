import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { readFactoryDeliveryRemote } from "./factory-branch-evidence";
import { localDeliveryGit } from "./factory-local-delivery";

export interface FactoryCheckTarget {
  worktreePath: string;
  headOid: string;
  branch?: string;
  baseBranch: string;
  baseOid: string;
}

export interface FactoryCheckOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface FactoryCheckPorts {
  inspect: (target: FactoryCheckTarget) => Promise<string[][]>;
  run: (cwd: string, args: string[]) => Promise<FactoryCheckOutput>;
}

const testFile = /(?:^|\/)[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const safeTestPath = /^[\w][\w./-]*$/;
const executionConfig = /(?:^|\/)(?:package\.json|pnpm-(?:workspace|lock)\.yaml|\.npmrc|\.?pnpmfile\.[cm]?js|\.yarnrc.*|\.env(?:\..+)?|(?:[\w.-]+\.)?(?:config|workspace)\.[\w.]+|tsconfig[\w.-]*\.json|scripts\/.*)$/i;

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
    if (typeof script !== "string" || !script.trim()) throw new Error(`Missing trusted pnpm ${name} script on the default branch.`);
  }
  if (!changed.length) throw new Error("No changed paths to verify.");
  if (changed.some((file) => executionConfig.test(file))) {
    throw new Error("Verification configuration differs from the trusted base. Review the change before running it.");
  }
  const requested = new Set<string>();
  for (const command of configured) {
    const [tool, script, ...args] = command.trim().split(/\s+/);
    if (tool !== "pnpm" || ![...required, "build"].includes(script)
      || !(script in scripts) || (args.length && script !== "test") || !args.every(selectsTest)) {
      throw new Error("Unsupported verification command in the default-branch policy. Only the approved pnpm checks can run.");
    }
    for (const arg of args) requested.add(arg);
  }
  const byName = new Map<string, string[]>();
  for (const file of tests) {
    if (!selectsTest(file)) continue;
    const stem = path.posix.basename(file).replace(/\.(?:test|spec)\.[^.]+$/, "");
    const list = byName.get(stem) ?? [];
    list.push(file);
    byName.set(stem, list);
  }
  // A single uncovered source, deletion, unsafe argument or overly large list
  // widens to the full suite. Never report a partial match as full coverage.
  let full = configured.some((command) => command.trim() === "pnpm test");
  const selected = new Set(requested);
  for (const file of changed) {
    const stem = path.posix.basename(file).replace(/\.[^.]+$/, "");
    const matches = selectsTest(file) ? [file] : byName.get(stem);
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
    throw new Error("Use a trusted SSH allowed-signers file outside the candidate checkout.");
  }
  const signatures = await localDeliveryGit(cwd, ["log", "--no-show-signature", "--format=%H %G?", `${baseOid}..${headOid}`, "--"]);
  const rows = signatures.split(/\r?\n/);
  if (!rows.includes(headOid + " G") || rows.some((line) => !line.endsWith(" G") || !isGitObjectId(line.slice(0, -2)))) {
    throw new Error("Every local commit ahead of the base must have a trusted, valid signature.");
  }
}

async function inspect(target: FactoryCheckTarget): Promise<string[][]> {
  const { worktreePath: cwd, headOid, baseOid, branch, baseBranch } = target;
  const git = (...args: string[]) => localDeliveryGit(cwd, args);
  if (!isGitObjectId(headOid) || !isGitObjectId(baseOid) || headOid === baseOid) {
    throw new Error("Verify requires distinct full head and base commit IDs.");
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
    throw new Error("Branch, HEAD, or trusted default base changed. Refresh before verifying.");
  }
  if (await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new Error("Verification needs a clean worktree. Unfinished edits were left in place.");
  }
  await verifySignatures(target);
  const manifest = await git("show", baseOid + ":package.json");
  const file = path.join(cwd, "package.json");
  if (!(await lstat(file)).isFile() || (await readFile(file, "utf8")).trim() !== manifest
    || await git("ls-files", "--others", "--ignored", "--exclude-standard", "--",
      ".npmrc", "pnpm-workspace.yaml", ".pnpmfile.cjs", "pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.mjs")) {
    throw new Error("Working package configuration differs from the trusted default branch.");
  }
  const policyPath = ".pwragent/FACTORY.md";
  const found = Boolean(await git("ls-tree", baseOid, "--", policyPath));
  const policy = parseFactoryPolicy(found ? await git("show", baseOid + ":" + policyPath) : undefined, {
    found, ref, commitOid: baseOid,
  });
  if (policy.warnings.length) throw new Error("Resolve default-branch Factory policy warnings before verifying.");
  const changed = (await git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z",
    baseOid, headOid, "--")).split("\0").filter(Boolean);
  const tests = (await git("ls-files", "-z", "--", "*.test.*", "*.spec.*")).split("\0");
  return factoryLaunchCommands(JSON.parse(manifest).scripts ?? {}, changed, tests, policy.policy.verify.commands ?? []);
}

const execute = promisify(execFile);
async function run(cwd: string, args: string[]): Promise<FactoryCheckOutput> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|NODE_OPTIONS$|MBT_RUNS$)/i.test(key)));
  try {
    const output = await execute("pnpm", args, {
      cwd, env, timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, shell: false,
    });
    return { exitCode: 0, ...output };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string; message: string };
    return {
      exitCode: typeof failure.code === "number" && failure.code !== 0 ? failure.code : -1,
      stdout: failure.stdout ?? "", stderr: failure.stderr || failure.message,
    };
  }
}

export const factoryLaunchChecks: FactoryCheckPorts = { inspect, run };
