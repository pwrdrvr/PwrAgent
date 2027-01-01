import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { wellKnownAgentBinDirs } from "@pwrdrvr/agent-acp/discovery";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import { captureVerificationSetup } from "../app-server/codex-environment-runtime";
import { confirmSetupInputs, trustedVerifyScript } from "./factory-verify-environment";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import { OwnedCommandCleanupError, runOwnedTextCommand } from "../owned-text-command";
import { pathIsExecutable } from "../settings/command-discovery";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { wrapCommandInWindowsJob } from "../windows-job-wrapper";
import { readFactoryDeliveryRemote } from "./factory-branch-evidence";
import { factoryVerificationFailures } from "./factory-launch-failure";
import {
  assertLaunchPaths, assertTrustedLaunchSigner, FactoryCheckError, hasIgnoredVerificationInput,
  insideDirectory, isVerificationInput, launchInputs, verificationInventory,
} from "./factory-launch-inputs";
import { localDeliveryGit, rawDeliveryGit } from "./factory-local-delivery";

export interface FactoryCheckTarget {
  worktreePath: string;
  headOid: string;
  branch?: string;
  baseBranch: string;
  baseOid: string;
  signal?: AbortSignal;
  assertClaim?: () => void;
}

export interface FactoryCheckOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface FactoryCheckPorts {
  prepare: (target: FactoryCheckTarget) => Promise<{
    commands: string[][];
    environment?: string;
    setup?: (authorize?: () => void) => Promise<NodeJS.ProcessEnv>;
    confirm: () => Promise<void>;
  }>;
  run: typeof run;
}

const testFile = /(?:^|\/)[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?$/;
const safeTestPath = /^[\w][\w./-]*$/;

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
  assertLaunchPaths(changed);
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

async function verifySignatures(target: FactoryCheckTarget) {
  const { worktreePath: cwd, headOid, baseOid } = target;
  await assertTrustedLaunchSigner(cwd);
  const signatures = await localDeliveryGit(cwd, ["log", "--no-show-signature", "--format=%H %G?", `${baseOid}..${headOid}`, "--"]);
  const rows = signatures.split(/\r?\n/);
  if (!rows.includes(headOid + " G") || rows.some((line) => !line.endsWith(" G") || !isGitObjectId(line.slice(0, -2)))) {
    throw new FactoryCheckError(factoryVerificationFailures.signature);
  }
}

async function confirmCheckout(target: FactoryCheckTarget) {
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
  return ref;
}

async function checkWorkingConfiguration(cwd: string, manifest: string) {
  const file = path.join(cwd, "package.json");
  if (!(await lstat(file)).isFile() || (await readFile(file, "utf8")).trim() !== manifest
    || await hasIgnoredVerificationInput(cwd)) {
    throw new FactoryCheckError(factoryVerificationFailures.workingConfiguration);
  }
}

async function checkInventory(cwd: string, collectTests: boolean) {
  // Status omits assume-unchanged (lowercase) and skip-worktree (S) entries.
  const tests: string[] = [];
  for (const entry of await verificationInventory(cwd)) {
    const name = entry.slice(2);
    const test = testFile.test(name);
    if (!entry.startsWith("H ") && (test || isVerificationInput(name))) {
      throw new FactoryCheckError("Git skips tests or verification configuration. Restore a full checkout and clear assume-unchanged flags before verifying.");
    }
    if (collectTests && test) tests.push(name);
  }
  return tests;
}

export async function readLaunchPolicy(cwd: string, baseOid: string, ref: string) {
  const policyPath = ".pwragent/FACTORY.md";
  const found = Boolean(await localDeliveryGit(cwd, ["ls-tree", baseOid, "--", policyPath]));
  // Leading whitespace determines whether the file starts with frontmatter.
  const source = found ? await rawDeliveryGit(cwd, ["show", baseOid + ":" + policyPath]) : undefined;
  return parseFactoryPolicy(source, {
    found, ref, commitOid: baseOid,
  });
}

// Only the immutable range, manifest and policy determine the plan. Keep it
// local to one attempt. Receipt replay always prepares a fresh plan.
async function prepare(target: FactoryCheckTarget) {
  const { worktreePath: cwd, baseOid } = target;
  const git = (...args: string[]) => localDeliveryGit(cwd, args);
  const ref = await confirmCheckout(target);
  await verifySignatures(target);
  const { changed, staleConfiguration } = await launchInputs(target);
  if (staleConfiguration) {
    throw new FactoryCheckError(factoryVerificationFailures.staleConfiguration + " Refresh the branch with a signed rebase and repeat Verify.");
  }
  const manifest = await git("show", baseOid + ":package.json");
  await checkWorkingConfiguration(cwd, manifest);
  const policy = await readLaunchPolicy(cwd, baseOid, ref);
  const setup = await prepareVerifySetup(cwd, baseOid, policy.policy.verify, target);
  if (policy.warnings.length) throw new FactoryCheckError("Resolve default-branch Factory policy warnings before verifying.");
  const tests = await checkInventory(cwd, true);
  const commands = factoryLaunchCommands(JSON.parse(manifest).scripts ?? {}, changed, tests, policy.policy.verify.commands ?? []);
  return {
    commands,
    ...(setup ? { setup, environment: policy.policy.verify.environment } : {}),
    async confirm() {
      await verifySignatures(target);
      await checkWorkingConfiguration(cwd, manifest);
      await checkInventory(cwd, false);
      if (setup) await confirmSetupInputs(cwd, baseOid);
      if (await confirmCheckout(target) !== ref) {
        throw new FactoryCheckError("The trusted delivery ref changed. Refresh before verifying.");
      }
    },
  };
}

type OwnerPathKind = "directory" | "file";
type OwnerPathLookup = (file: string, kind: OwnerPathKind) => Promise<string | undefined>;

async function resolveOwnerPath(root: string, file: string, kind: OwnerPathKind) {
  if (!path.isAbsolute(file) || !outsideCheckout(root, file)) return undefined;
  try {
    const target = await realpath(file);
    if (!outsideCheckout(root, target)) return undefined;
    const info = await stat(target);
    return (kind === "directory" ? info.isDirectory() : info.isFile()) ? target : undefined;
  } catch {
    return undefined;
  }
}

// Node cannot cancel realpath on a disconnected drive. Stop waiting immediately
// and never schedule the next probe or start a command after cancellation.
async function discoveryLookup(lookup: OwnerPathLookup, file: string, kind: OwnerPathKind, signal?: AbortSignal) {
  if (!signal) return lookup(file, kind);
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const cancel = () => reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([lookup(file, kind), promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Resolve a native executable or the CLI behind a .cmd shim, without a shell.
 * Only put checked directories on PATH. Stop once the toolchain is complete. */
export async function windowsPnpmInvocation(
  searchPath: string, args: string[], lookup: OwnerPathLookup, signal?: AbortSignal,
) {
  const bins = new Set<string>();
  let node: string | undefined;
  let cli: string | undefined;
  for (const entry of searchPath.split(";")) {
    const dir = entry.replace(/^"|"$/g, "");
    if (!path.win32.isAbsolute(dir)) continue;
    const bin = await discoveryLookup(lookup, dir, "directory", signal);
    if (!bin || bin.includes(";") || bins.has(bin)) continue;
    bins.add(bin);
    const find = (name: string) => discoveryLookup(lookup, path.win32.join(bin, name), "file", signal);
    node ??= await find("node.exe");
    if (!node || !cli) {
      const native = await find("pnpm.exe");
      if (native) return { command: native, args, searchPath: [...bins].join(";") };
    }
    if (!cli && await find("pnpm.cmd")) {
      for (const script of ["node_modules/pnpm/bin/pnpm.cjs", "node_modules/corepack/dist/pnpm.js", "../pnpm/bin/pnpm.cjs"]) {
        cli = await find(script);
        if (cli) break;
      }
    }
    if (node && cli) return { command: node, args: [cli, ...args], searchPath: [...bins].join(";") };
  }
  throw new FactoryCheckError(toolchainError);
}

export async function verificationWorktree(cwd: string): Promise<string> {
  try {
    const root = await realpath(cwd);
    if ((await stat(root)).isDirectory()) return root;
  } catch {
    // Filesystem errors can include private paths.
  }
  throw new FactoryCheckError("Verification worktree is missing or inaccessible. Restore it on the owner and retry Verify.");
}

async function verificationEnv(root: string, searchPath: string, signal?: AbortSignal): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { PATH: searchPath, COREPACK_ENV_FILE: "0", COREPACK_ENABLE_NETWORK: "0" };
  for (const key of [
    "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "SystemRoot", "ComSpec",
    "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramData",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // Forward just Corepack's effective cache. Validate the final subdirectory
  // too, since an external XDG root can contain a symlink into the checkout.
  const xdg = process.env.XDG_CACHE_HOME;
  const cache = process.env.COREPACK_HOME ?? (xdg && path.join(xdg, "node/corepack"));
  if (cache) {
    const target = await discoveryLookup(resolveOwnerPath.bind(null, root), cache, "directory", signal);
    if (target) env.COREPACK_HOME = target;
  }
  return env;
}

const toolchainError = "Factory needs pnpm and Node.js on the owner. Check the project's Node version and enable pnpm through Corepack, then retry Verify.";

function outsideCheckout(root: string, file: string) {
  return !insideDirectory(root, file) && !file.split(path.sep).some(part => part.toLowerCase() === ".bin");
}

async function ownerExecutable(root: string, bin: string, name: string) {
  const file = path.join(bin, name);
  if (!await pathIsExecutable(file)) return undefined;
  const target = await resolveOwnerPath(root, file, "file");
  // A rejected sibling would still shadow a trusted executable in a split
  // installation's PATH. In that case exclude the entire bin directory.
  if (!target) return null;
  return { bin, target };
}

// A setup script can select installed tools, but cannot opt Verify into a
// checkout binary, a shell profile, provider variables or Node preload hooks.
async function checkedSetupPath(root: string, search: string, signal: AbortSignal, nvmLink?: string) {
  const bins = new Set<string>();
  for (const entry of search.split(path.delimiter).slice(0, 128)) {
    const file = process.platform === "win32" ? entry.replace(/^"|"$/g, "") : entry;
    const dir = await discoveryLookup(resolveOwnerPath.bind(null, root), file, "directory", signal);
    if (!dir || dir.includes(path.delimiter)) continue;
    // nvm-windows retargets this junction during setup. Keep the checked
    // alias for the shell only, then resolve it again for verification.
    bins.add(nvmLink && path.relative(file, nvmLink) === "" ? nvmLink : dir);
  }
  return [...bins].join(path.delimiter);
}

export async function prepareVerifySetup(
  cwd: string, base: string, verify: FactoryPolicy["verify"],
  target: Pick<FactoryCheckTarget, "signal" | "assertClaim"> = {},
) {
  const script = await trustedVerifyScript(cwd, base, verify);
  if (!script) return undefined;
  const root = await verificationWorktree(cwd);
  const initial = process.platform === "win32" ? process.env.PATH ?? ""
    : "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
  const { signal } = target;
  const { env, manager } = await withDiscoveryDeadline(signal, async stop => {
    const manager: NodeJS.ProcessEnv = {};
    if (process.platform === "win32") {
      for (const key of ["NVM_HOME", "NVM_SYMLINK"]) {
        const file = process.env[key];
        if (!file || file.includes(path.delimiter)) continue;
        const dir = await discoveryLookup(resolveOwnerPath.bind(null, root), file, "directory", stop);
        if (dir && !dir.includes(path.delimiter)) manager[key] = key === "NVM_SYMLINK" ? file : dir;
      }
    }
    const search = await checkedSetupPath(root, initial, stop, manager.NVM_SYMLINK);
    return { env: await verificationEnv(root, search, stop), manager };
  });
  return async (authorize?: () => void) => {
    // Local Delivery does not have PR Late's per-command confirm() checks.
    // Keep the authority exception out of setup failure handling. Capture
    // and spawn are synchronous until the runner starts the child.
    if (authorize) {
      await confirmSetupInputs(cwd, base);
      authorize();
    }
    try {
      // Setup may populate the owner cache on a fresh machine. The checks
      // themselves retain verificationEnv's offline Corepack policy.
      const setupEnv = { ...env, ...manager };
      delete setupEnv.COREPACK_ENABLE_NETWORK;
      const captured = await captureVerificationSetup(script, setupEnv, async launch => {
        const job = process.platform === "win32" ? wrapCommandInWindowsJob({
          ...launch, cwd, keepDrainEvidenceOnStop: true, compiledLauncher: windowsJobLauncherPath(),
        }) : undefined;
        try {
          target.assertClaim?.();
          await runOwnedTextCommand({
            jobName: "Factory environment setup", launch: job ?? launch, windowsJob: job,
            cwd, signal, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024,
          });
        } finally {
          job?.cleanup();
        }
      });
      return await withDiscoveryDeadline(signal, async stop => {
        const search = captured?.PATH ?? captured?.Path;
        const PATH = search && await checkedSetupPath(root, search, stop);
        if (!PATH) throw new FactoryCheckError(factoryVerificationFailures.environmentTools);
        const prepared: NodeJS.ProcessEnv = { ...env, PATH };
        for (const name of ["JAVA_HOME", "GOROOT", "GOPATH", "CARGO_HOME", "RUSTUP_HOME",
          "VIRTUAL_ENV", "NVM_DIR", "NVM_BIN", "PNPM_HOME", "VOLTA_HOME", "FNM_DIR"]) {
          const value = captured?.[name];
          if (!value) continue;
          const directory = await discoveryLookup(resolveOwnerPath.bind(null, root), value, "directory", stop);
          if (directory) prepared[name] = directory;
        }
        return prepared;
      });
    } catch (error) {
      if (error instanceof OwnedCommandCleanupError) {
        throw new FactoryCheckError("Cannot confirm setup process cleanup. Preserve the worktree.");
      }
      if (signal?.aborted) throw new FactoryCheckError("Verification was cancelled.");
      if (error instanceof FactoryCheckError) throw error;
      // A shell error may contain the complete command, its output and secrets.
      const failure = error as { killed?: boolean; code?: unknown };
      const reason = failure?.killed ? factoryVerificationFailures.environmentTimeout : factoryVerificationFailures.environmentFailed;
      const exit = typeof failure?.code === "number" ? " Exit " + failure.code + "." : "";
      throw new FactoryCheckError(reason + " Environment " + verify.environment + "." + exit);
    }
  };
}

async function posixPnpmInvocation(
  root: string, args: string[], baseOid?: string, signal?: AbortSignal, prepared?: NodeJS.ProcessEnv,
) {
  const home = homedir();
  const nvm = path.join(home, ".nvm/versions/node");
  // Only an exact version from the verified base can prefer an installation.
  // Explicit setup already chose its PATH. Owner discovery uses the base pin.
  let preferred: string | undefined;
  if (!prepared && baseOid && isGitObjectId(baseOid) && await localDeliveryGit(root, ["ls-tree", baseOid, "--", ".nvmrc"])) {
    const version = await localDeliveryGit(root, ["show", baseOid + ":.nvmrc"]);
    const exact = /^v?(\d+\.\d+\.\d+)$/.exec(version);
    if (exact) preferred = path.join(nvm, "v" + exact[1], "bin");
  }

  const system = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const bins = wellKnownAgentBinDirs(home).filter(dir =>
    /^v\d+\.\d+\.\d+\/bin$/.test(path.relative(nvm, dir))
    || ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local/bin"), path.join(home, ".npm-global/bin")].includes(dir));
  const trusted = new Set([...bins, path.join(home, "Library/pnpm"), path.join(home, ".local/share/pnpm"), ...system]);
  // PATH can order known locations, never introduce one. Manager shims that
  // dispatch on project files (e.g. asdf) are deliberately excluded.
  const ordered = prepared ? new Set(prepared.PATH!.split(":")) : new Set([preferred, ...(process.env.PATH ?? "").split(":"), ...trusted]);
  type Executable = { bin: string; target: string };
  let preferredNode: Executable | undefined;
  let node: Executable | undefined;
  let pnpm: Executable | undefined;
  for (const dir of ordered) {
    signal?.throwIfAborted();
    if (!dir || (!prepared && !trusted.has(dir)) || dir.includes(":")) continue;
    const bin = await realpath(dir).catch(() => undefined);
    if (!bin || bin.includes(":") || !outsideCheckout(root, bin)) continue;
    const interpreter = await ownerExecutable(root, bin, "node");
    const cli = await ownerExecutable(root, bin, "pnpm");
    if (prepared) {
      // Match nested PATH lookup independently for each executable. Never
      // silently skip a rejected executable that a child would still see.
      if ((!node && interpreter === null) || (!pnpm && cli === null)) throw new FactoryCheckError(toolchainError);
      node ??= interpreter ?? undefined;
      pnpm ??= cli ?? undefined;
      if (node && pnpm) break;
      continue;
    }
    if (interpreter === null || cli === null) continue;
    // The base's Node pin takes precedence over a co-located interpreter.
    if (dir === preferred) preferredNode = interpreter;
    if (cli && (preferredNode || interpreter)) {
      node = preferredNode ?? interpreter;
      pnpm = cli;
      break;
    }
    node ??= interpreter;
    pnpm ??= cli;
  }
  if (!pnpm || !node) throw new FactoryCheckError(toolchainError);
  const env = prepared ?? await verificationEnv(root, [...new Set([node.bin, pnpm.bin, ...system])].join(":"), signal);
  // Pin the interpreter for Corepack and npm-installed pnpm. The same Node
  // must also be visible to shebangs and nested package scripts.
  return /\/pnpm\.(?:c?js|mjs)$/.test(pnpm.target)
    ? { command: node.target, args: [pnpm.target, ...args], env }
    : { command: pnpm.target, args, env };
}

async function windowsLaunch(root: string, args: string[], signal?: AbortSignal, prepared?: NodeJS.ProcessEnv) {
  return withDiscoveryDeadline(signal, async stop => {
    const { searchPath, ...invocation } = await windowsPnpmInvocation(
      prepared?.PATH ?? process.env.PATH ?? "", args, resolveOwnerPath.bind(null, root), stop,
    );
    return { ...invocation, env: prepared ?? await verificationEnv(root, searchPath, stop) };
  });
}

async function withDiscoveryDeadline<T>(signal: AbortSignal | undefined, discover: (stop: AbortSignal) => Promise<T>) {
  const timeout = AbortSignal.timeout(10_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    stop.throwIfAborted();
    return await discover(stop);
  } catch (error) {
    if (timeout.aborted) {
      throw new FactoryCheckError("Tool discovery timed out. Check the owner's PATH for unavailable drives and retry Verify.", { cause: error });
    }
    throw error;
  }
}

async function run(
  cwd: string, args: string[], signal?: AbortSignal, baseOid?: string, assertClaim?: () => void,
  prepared?: NodeJS.ProcessEnv,
): Promise<FactoryCheckOutput> {
  signal?.throwIfAborted();
  const root = await verificationWorktree(cwd);
  try {
    const launch = process.platform === "win32"
      ? await windowsLaunch(root, args, signal, prepared)
      : await posixPnpmInvocation(root, args, baseOid, signal, prepared);
    // Discovery can yield after the scheduler's post-confirmation claim check.
    try {
      assertClaim?.();
    } catch (error) {
      throw new FactoryCheckError("Factory claim changed during tool discovery. Refresh before verifying.", { cause: error });
    }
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
    if (signal?.aborted) throw new FactoryCheckError("Verification was cancelled.");
    if (prepared && error instanceof FactoryCheckError && error.message === toolchainError) {
      throw new FactoryCheckError(factoryVerificationFailures.environmentTools);
    }
    if (error instanceof FactoryCheckError) throw error;
    if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      await verificationWorktree(cwd);
      throw new FactoryCheckError(toolchainError, { cause: error });
    }
    const failure = error as { code?: number; stdout?: string; stderr?: string; message: string };
    return {
      exitCode: typeof failure.code === "number" && failure.code !== 0 ? failure.code : -1,
      stdout: failure.stdout ?? "", stderr: failure.stderr || failure.message,
    };
  }
}

export const factoryLaunchChecks = {
  prepare, run,
  async inspect(target: FactoryCheckTarget) {
    return (await prepare(target)).commands;
  },
};
