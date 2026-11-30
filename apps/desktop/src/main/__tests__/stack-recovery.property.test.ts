import { renameSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { StackEngine } from "@pwragent/owner-core/stacks/engine/index";
import { expect, inject, it, onTestFinished, vi } from "vitest";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import * as gitExecutable from "../app-server/git-executable";
import { bundledGitDirectory, bundledGitExecutable, configureBundledGit } from "../bundled-git";
import { setManagedGitSelectionResolver } from "../git-command";
import * as managedGitRuntime from "../managed-git-runtime";
import { gitSubprocessDiagnostics } from "../diagnostics/git-subprocess-diagnostics";
import * as checkoutStore from "../git-info/stack-checkout-store";
import { GhStackCatalogStore, STACK_OPERATION_JOURNAL, stackGitRunner } from "../stacks/stack-engine-ports";
import { StackOperationsService } from "../stacks/stack-operations-service";
import { StackReadObservation } from "../stacks/stack-reader";
import { isolateProcessGitEnvironment, runIsolatedGit } from "./helpers/isolated-git";

vi.mock("../native-relay-path", () => ({ nativeRelayPath: () => inject("nativeHelperFixtures").stackEngine!.relay }));

vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => ({
    readNavigationPullRequests: () => [],
    listRemoteThreadPins: async () => [],
  }),
}));

const recoveryRegistry: Pick<DesktopBackendRegistry,
  "listThreads" | "isIncompleteThreadList" | "hasStackNotice" | "publishStackCompletion" | "withStackWorktreeMutation"
> = {
  listThreads: async () => [],
  isIncompleteThreadList: () => false,
  hasStackNotice: () => false,
  publishStackCompletion: async () => undefined,
  withStackWorktreeMutation: async <T>(_commonDir: string, run: () => Promise<T>) => await run(),
};
const registry = recoveryRegistry as DesktopBackendRegistry;

async function sandboxWithPackagedGit() {
  const sandbox = await realpath(await mkdtemp(path.join(tmpdir(), "pwragent-stack-recovery-oracle-")));
  onTestFinished(async () => await rm(sandbox, { recursive: true, force: true }));
  onTestFinished(isolateProcessGitEnvironment(sandbox));
  // Exercise the packaged discovery path even when the runner has loader
  // overrides or Git test flags in its environment.
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const key of Object.keys(process.env)) {
    if (/^(?:DYLD_|LD_|GIT_TEST_)/.test(key) || /^GIT_IMPLICIT_WORK_TREE$/i.test(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  configureBundledGit(path.dirname(bundledGitDirectory()));
  onTestFinished(() => configureBundledGit(undefined));
  process.env.PWRAGENT_GIT_PATH = bundledGitExecutable();
  return sandbox;
}

async function init(cwd: string) {
  await mkdir(cwd);
  await runIsolatedGit(cwd, ["init", "-b", "main"]);
  await runIsolatedGit(cwd, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Fixture base"]);
  await runIsolatedGit(cwd, ["branch", "fixture-layer"]);
}

async function writeInterruptedAdoption(store: GhStackCatalogStore, commonDir: string) {
  const cwd = path.dirname(commonDir);
  const { stdout } = await runIsolatedGit(cwd, ["rev-parse", "HEAD"]);
  const head = stdout.trim();
  const engine = new StackEngine(stackGitRunner, store, cwd, commonDir);
  const plan = await engine.plan({ kind: "adopt", repository: "github.com:fixture/stack", stack: {
    trunk: { branch: "main", head },
    branches: [{ branch: "fixture-layer", base: head, head }],
  } });
  const notice = { opId: "fixture-adopt", actor: { backend: "codex" as const, threadId: "lead" }, kind: "adopt" as const, participants: [] };
  const hooks = store.journalHooks(commonDir, notice);
  const interrupted = new Error("Stopped after durable journal publication before the ref transaction");
  await expect(engine.apply(plan, notice.opId, 1, {
    begin: async (entry) => {
      await hooks.begin?.(entry);
      throw interrupted;
    },
  })).rejects.toBe(interrupted);
}

it.skipIf(process.platform === "win32")("re-probes journal candidates while pruning ordinary empty paths for explicitly selected bundled Git", async () => {
  const sandbox = await sandboxWithPackagedGit();
  const repos = [path.join(sandbox, "first"), path.join(sandbox, "second")];
  const topic = path.join(sandbox, "topic");
  const moved = path.join(sandbox, "moved");
  const alias = path.join(sandbox, "alias");
  const subdirectory = path.join(repos[1]!, "nested");
  for (const repo of repos) await init(repo);
  await runIsolatedGit(repos[0]!, ["worktree", "add", "-b", "topic", topic]);
  await runIsolatedGit(repos[0]!, ["worktree", "move", topic, moved]);
  await symlink(moved, alias, "dir");
  await mkdir(subdirectory);
  const directories = [repos[0]!, subdirectory, alias, moved, topic];
  const commons = await Promise.all(directories.map(async (cwd) => {
    const result = await gitExecutable.runGitCommand(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => undefined);
    return result && await realpath(result.stdout.trim());
  }));
  expect(commons).toEqual([path.join(repos[0]!, ".git"), path.join(repos[1]!, ".git"),
    path.join(repos[0]!, ".git"), path.join(repos[0]!, ".git"), undefined]);
  const store = new GhStackCatalogStore();
  const start = vi.spyOn(gitSubprocessDiagnostics, "startGit");
  onTestFinished(() => start.mockRestore());
  // Each journal requires a real Git plan. Exercise these cases against one fixture.
  for (const { name, inputs, pending, concurrent } of [
    { name: "ordinary paths without journals", inputs: [repos[0]!, subdirectory], pending: [], concurrent: false },
    { name: "concurrent recovery through worktree aliases", inputs: [alias, moved, topic], pending: [repos[0]!], concurrent: true },
    { name: "reachable and unreachable journals", inputs: [subdirectory, topic], pending: repos, concurrent: false },
  ]) {
    const journals = new Set(pending.map((repo) => path.join(repo, ".git")));
    for (const commonDir of journals) await writeInterruptedAdoption(store, commonDir);
    try {
      const reachable = new Set(inputs.map((cwd) => commons[directories.indexOf(cwd)]));
      start.mockClear();
      const recover = () => new StackOperationsService().resumeInterrupted(inputs, registry);
      expect((await Promise.all(concurrent ? [recover(), recover()] : [recover()])).flat(), name).toEqual([]);
      const launches = start.mock.calls.filter(([, [verb], purpose]) => verb === "rev-parse" && purpose === "stack-checkout");
      expect(launches.every(([, , , source]) => source === "recovery"), name).toBe(true);
      const checked = launches.map(([cwd]) => cwd);
      for (const commonDir of journals) {
        expect(await store.hasJournal(commonDir), name).toBe(!reachable.has(commonDir));
        await expect(readFile(path.join(commonDir, "gh-stack"), "utf8"), name).rejects.toMatchObject({ code: "ENOENT" });
        if (reachable.has(commonDir)) {
          expect(checked.some((cwd) => commons[directories.indexOf(cwd)] === commonDir), name).toBe(true);
        }
      }
      const empty = inputs.filter((cwd) => {
        const commonDir = commons[directories.indexOf(cwd)];
        return commonDir && !journals.has(commonDir);
      });
      expect(checked.filter((cwd) => empty.includes(cwd)), name).toEqual([]);
    } finally {
      await Promise.all([...journals].map((commonDir) => rm(path.join(commonDir, STACK_OPERATION_JOURNAL), { force: true })));
    }
  }
});

it.skipIf(process.platform === "win32").each(["wrapper", "common-dir override"] as const)(
  "recovers an off-roster journal selected by a %s",
  async (mode) => {
    const sandbox = await sandboxWithPackagedGit();
    const hidden = path.join(sandbox, "hidden");
    const listed = path.join(sandbox, "listed");
    await init(hidden);
    const commonDir = path.join(hidden, ".git");
    const store = new GhStackCatalogStore();
    await writeInterruptedAdoption(store, commonDir);
    if (mode === "wrapper") {
      // A custom Git can recover even when the linked path itself is gone.
      const wrapper = path.join(sandbox, "wrapper");
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(wrapper, [
        "#!/bin/sh",
        `if [ "$1" = "-C" ] && [ "$2" = ${quote(listed)} ]; then shift 2; set -- -C ${quote(hidden)} "$@"; fi`,
        `exec ${quote(bundledGitExecutable())} "$@"`,
        "",
      ].join("\n"), { mode: 0o700 });
      process.env.PWRAGENT_GIT_PATH = wrapper;
    } else {
      await init(listed);
      process.env.GIT_COMMON_DIR = commonDir;
    }
    expect(await new StackOperationsService().resumeInterrupted([listed], registry)).toEqual([]);
    expect(await store.hasJournal(commonDir)).toBe(false);
  },
);

it.skipIf(process.platform === "win32").each([
  { mode: "symlink", failFirstWrite: false },
  { mode: "external wrapper", failFirstWrite: false },
  { mode: "managed runtime", failFirstWrite: true },
] as const)(
  "keeps carry ref deletion within the locked clone with $mode (write failure: $failFirstWrite)",
  async ({ mode, failFirstWrite }) => {
    const sandbox = await sandboxWithPackagedGit();
    const first = path.join(sandbox, "first");
    const second = path.join(sandbox, "second");
    const requested = path.join(sandbox, "requested");
    const replacement = path.join(sandbox, "replacement");
    const failWrite = path.join(sandbox, "fail-write");
    const launches = path.join(sandbox, "launches");
    await init(first);
    await runIsolatedGit(sandbox, ["clone", "--quiet", first, second]);
    const commonDir = path.join(first, ".git");
    const store = new GhStackCatalogStore();
    const head = (await runIsolatedGit(first, ["rev-parse", "HEAD"])).stdout.trim();
    const repo = "github.com:fixture/stack";
    await writeFile(path.join(commonDir, "gh-stack"), JSON.stringify({
      schemaVersion: 1, repository: repo, stacks: [{
        trunk: { branch: "main", head },
        branches: [{ branch: "fixture-layer", base: head, head }],
      }],
    }));
    const engine = new StackEngine(stackGitRunner, store, first, commonDir);
    const operation = { kind: "add_branch", root: "fixture-layer", branch: "new-layer" } as const;
    const plan = await engine.plan(operation);
    const notice = {
      opId: "interrupted-add", actor: { backend: "codex" as const, threadId: "lead" }, kind: operation.kind,
      operation, participants: [],
      carry: { ref: head, path: first, message: "Fixture carry", applied: false, dropped: false },
    };
    const ref = `refs/pwragent/stack-carry/${notice.opId}`;
    const hooks = store.journalHooks(commonDir, notice);
    const stopped = new Error("Stopped after saving carry, before committing the transaction");
    await expect(engine.apply(plan, notice.opId, 1, {
      begin: async (entry) => {
        await hooks.begin?.(entry);
        await runIsolatedGit(first, ["update-ref", ref, head]);
        throw stopped;
      },
    })).rejects.toBe(stopped);
    // Both copies satisfy the expected-old-value check on update-ref.
    await runIsolatedGit(second, ["update-ref", ref, head]);

    if (mode === "symlink") {
      await symlink(first, requested, "dir");
      await symlink(second, replacement, "dir");
    } else {
      const wrapper = path.join(sandbox, "wrapper");
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(wrapper, [
        "#!/bin/sh",
        "writing_ref=0",
        `for arg do
           if [ "$arg" = update-ref ]; then writing_ref=1; fi
         done`,
        // The external wrapper can pass every read and change only the delete.
        `if [ "$1" = "-C" ]; then
           if [ -e ${quote(replacement)} ] ${mode === "external wrapper" ? '&& [ "$writing_ref" = 1 ]' : ""}; then
             shift 2; set -- -C ${quote(second)} "$@"
             export GIT_DIR=${quote(path.join(second, ".git"))}
           elif [ "$2" = ${quote(requested)} ]; then shift 2; set -- -C ${quote(first)} "$@"; fi
         fi`,
        `printf '%s\\n' "$*" >> ${quote(launches)}`,
        `if [ "$writing_ref" = 1 ] && [ -e ${quote(failWrite)} ]; then
           echo "Fixture refused the ref write" >&2; exit 1
         fi`,
        `exec ${quote(bundledGitExecutable())} "$@"`,
        "",
      ].join("\n"), { mode: 0o700 });
      if (mode === "managed runtime") {
        await symlink(first, requested, "dir");
        const resolve = vi.spyOn(managedGitRuntime, "resolveManagedGitRuntime").mockReturnValue({
          root: bundledGitDirectory(), executable: wrapper,
        });
        setManagedGitSelectionResolver(() => "fixture-runtime");
        onTestFinished(() => {
          setManagedGitSelectionResolver(undefined);
          resolve.mockRestore();
        });
        delete process.env.PWRAGENT_GIT_PATH;
      } else process.env.PWRAGENT_GIT_PATH = wrapper;
    }

    const recover = GhStackCatalogStore.prototype.recover;
    const locked = vi.spyOn(GhStackCatalogStore.prototype, "recover").mockImplementation(function (this: GhStackCatalogStore, directory, run) {
      return recover.call(this, directory, async (entry) => {
        expect(directory).toBe(commonDir);
        if (mode === "symlink") await rename(replacement, requested);
        else await writeFile(replacement, "");
        return await run(entry);
      });
    });
    onTestFinished(() => locked.mockRestore());
    const recoverInterrupted = () => new StackOperationsService().resumeInterrupted([requested], registry);
    const carry = async (cwd: string) => (await runIsolatedGit(cwd, ["for-each-ref", "--format=%(objectname)", ref])).stdout.trim();
    if (failFirstWrite) {
      const journal = path.join(commonDir, STACK_OPERATION_JOURNAL);
      const original = await readFile(journal);
      await writeFile(failWrite, "");
      expect(await recoverInterrupted()).toEqual([expect.stringContaining("Fixture refused the ref write")]);
      expect(await readFile(journal)).toEqual(original);
      expect(await carry(first)).toBe(head);
      expect(await carry(second)).toBe(head);
      await rm(failWrite);
      await rm(replacement);
    }
    const errors = await recoverInterrupted();
    expect(await carry(second)).toBe(head);
    expect(errors).toEqual([]);
    expect(await store.hasJournal(commonDir)).toBe(false);
    expect(await carry(first)).toBe("");
    if (mode !== "symlink") expect(await readFile(launches, "utf8")).toContain("update-ref -d " + ref);
  },
);

const restackCases = process.platform === "win32"
  ? ["nested directory"] as const
  : ["nested directory", "line break", "replaced checkout", "copied Git marker", "late copied Git marker"] as const;

it.each(restackCases)("recovers a committed restack with $0", async (scenario) => {
  const sandbox = await sandboxWithPackagedGit();
  const primary = path.join(sandbox, "primary");
  const linked = path.join(sandbox, scenario === "line break" ? "linked\nworktree" : "linked");
  await init(primary);
  // Replay creates a commit in a separate Git process. Give the fixture
  // its own identity and forbid Git from deriving it from the machine.
  await runIsolatedGit(primary, ["config", "--local", "user.useConfigOnly", "true"]);
  await runIsolatedGit(primary, ["config", "--local", "user.name", "Fixture"]);
  await runIsolatedGit(primary, ["config", "--local", "user.email", "fixture@example.invalid"]);
  const commonDir = path.join(primary, ".git");
  const base = (await runIsolatedGit(primary, ["rev-parse", "HEAD"])).stdout.trim();
  await runIsolatedGit(primary, ["worktree", "add", "--quiet", linked, "fixture-layer"]);
  const commitFile = async (cwd: string, file: string) => {
    await writeFile(path.join(cwd, file), file);
    await runIsolatedGit(cwd, ["add", file]);
    await runIsolatedGit(cwd, ["commit", "-m", file]);
  };
  await commitFile(linked, "layer.txt");
  await commitFile(primary, "trunk.txt");
  const head = (await runIsolatedGit(linked, ["rev-parse", "HEAD"])).stdout.trim();
  const store = new GhStackCatalogStore();
  await writeFile(path.join(commonDir, "gh-stack"), JSON.stringify({
    schemaVersion: 1, repository: "github.com:fixture/stack", stacks: [{
      trunk: { branch: "main", head: base },
      branches: [{ branch: "fixture-layer", base, head }],
    }],
  }));
  const stopped = new Error("Stopped after committing refs and before updating the linked worktree");
  const engine = new StackEngine({
    run: (cwd, args, opts) => {
      if (args[0] === "read-tree" && args.includes("-u") && !args.includes("--dry-run")) throw stopped;
      return stackGitRunner.run(cwd, args, opts);
    },
  }, store, primary, commonDir);
  const plan = await engine.plan({ kind: "restack", root: "fixture-layer" });
  const notice = { opId: "interrupted-restack", actor: { backend: "codex" as const, threadId: "lead" }, kind: "restack" as const, participants: [] };
  await expect(engine.apply(plan, notice.opId, 1, store.journalHooks(commonDir, notice))).rejects.toBe(stopped);
  await expect(readFile(path.join(linked, "trunk.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  const nested = path.join(linked, "nested");
  await mkdir(nested);

  if (scenario === "replaced checkout" || scenario === "copied Git marker" || scenario === "late copied Git marker") {
    const moved = path.join(sandbox, "moved");
    if (scenario !== "copied Git marker") {
      // Swap the directory inside the wrapper, after the host's spawn guard.
      const wrapper = path.join(sandbox, "replace-at-read-tree");
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(wrapper, [
        "#!/bin/sh",
        "for arg do",
        `  if [ "$arg" = read-tree ]; then`,
        `    mv ${quote(linked)} ${quote(moved)} && mkdir ${quote(linked)} || exit 1`,
        ...(scenario === "late copied Git marker" ? [
          `    cp ${quote(path.join(moved, ".git"))} ${quote(path.join(linked, ".git"))} || exit 1`,
        ] : []),
        "    break",
        "  fi",
        "done",
        `exec ${quote(bundledGitExecutable())} "$@"`,
        "",
      ].join("\n"), { mode: 0o700 });
      process.env.PWRAGENT_GIT_PATH = wrapper;
    } else {
      // A copied marker is still valid Git syntax. The spawn guard must
      // compare the checkout's identity before asking Git to use it.
      const original = gitExecutable.runGitCommand;
      let replaced = false;
      const command = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (cwd, args, options) => {
        if (args.includes("read-tree") && !replaced) {
          replaced = true;
          await rename(linked, moved);
          await mkdir(linked);
          await writeFile(path.join(linked, ".git"), await readFile(path.join(moved, ".git")));
        }
        return await original(cwd, args, options);
      });
      onTestFinished(() => command.mockRestore());
    }
    const index = path.resolve(linked, (await runIsolatedGit(linked, ["rev-parse", "--git-path", "index"])).stdout.trim());
    const originalIndex = await readFile(index);
    const errors = await new StackOperationsService().resumeInterrupted([primary], registry);
    expect(await readFile(path.join(moved, "layer.txt"), "utf8")).toBe("layer.txt");
    expect(await readdir(linked)).toEqual(scenario === "replaced checkout" ? [] : [".git"]);
    expect(errors).toHaveLength(1);
    expect(await store.hasJournal(commonDir)).toBe(true);
    const movedTrunk = await readFile(path.join(moved, "trunk.txt"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const indexRemained = (await readFile(index)).equals(originalIndex);
    if (scenario === "copied Git marker") expect(indexRemained).toBe(true);
    expect(movedTrunk).toBe(indexRemained ? undefined : "trunk.txt");

    // A late move may finish the replay in the original checkout. Its
    // journal is still needed to reconcile after the checkout is restored.
    await rename(linked, path.join(sandbox, "replacement"));
    await rename(moved, linked);
    process.env.PWRAGENT_GIT_PATH = bundledGitExecutable();
    expect(await new StackOperationsService().resumeInterrupted([primary], registry)).toEqual([]);
    expect(await store.hasJournal(commonDir)).toBe(false);
    expect(await readFile(path.join(linked, "trunk.txt"), "utf8")).toBe("trunk.txt");
    return;
  }

  const requested = scenario === "line break" ? primary : nested;
  expect(await new StackOperationsService().resumeInterrupted([requested], registry)).toEqual([]);
  expect(await store.hasJournal(commonDir)).toBe(false);
  expect(await readFile(path.join(linked, "trunk.txt"), "utf8")).toBe("trunk.txt");
  expect((await runIsolatedGit(linked, ["status", "--porcelain"])).stdout).toBe("");
  expect((await runIsolatedGit(linked, ["rev-parse", "HEAD"])).stdout.trim()).toBe(plan.moves[0]?.next);
});

it.skipIf(process.platform === "win32").each([
  { selection: "default", layout: "sibling" },
  { selection: "explicit", layout: "sibling" },
  { selection: "explicit", layout: "in-repo" },
] as const)(
  "needs one Git checkout witness for one journal with $selection bundled Git and $layout worktrees",
  async ({ selection, layout }) => {
    const sandbox = await sandboxWithPackagedGit();
    for (const key of ["HOME", "XDG_CONFIG_HOME", "USERPROFILE"]) vi.stubEnv(key, sandbox);
    vi.stubEnv("GIT_CONFIG_GLOBAL", undefined);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", undefined);
    if (selection === "default") delete process.env.PWRAGENT_GIT_PATH;
    const primary = path.join(sandbox, "primary");
    const siblings = ["a", "b", "c"].map((name) => layout === "in-repo"
      ? path.join(primary, ".worktrees", name, "primary")
      : path.join(sandbox, name));
    await init(primary);
    for (const [index, cwd] of siblings.entries()) {
      if (layout === "in-repo") await mkdir(path.dirname(cwd), { recursive: true });
      await runIsolatedGit(primary, ["worktree", "add", "-qb", "sibling-" + index, cwd]);
    }
    const commonDir = path.join(primary, ".git");
    const store = new GhStackCatalogStore();
    const git = vi.spyOn(gitSubprocessDiagnostics, "startGit");
    onTestFinished(() => git.mockRestore());
    await fc.assert(fc.asyncProperty(fc.shuffledSubarray(siblings, { minLength: 2 }), async (inputs) => {
      await writeInterruptedAdoption(store, commonDir);
      try {
        git.mockClear();
        expect(await new StackOperationsService().resumeInterrupted([...inputs, inputs[0]!], registry)).toEqual([]);
        expect(await store.hasJournal(commonDir)).toBe(false);
        const starts = git.mock.calls.filter(([, [verb], purpose, source]) =>
          verb === "rev-parse" && purpose === "stack-checkout" && source === "recovery");
        expect(starts).toHaveLength(1);
        expect(inputs).toContain(starts[0]![0]);
      } finally {
        await rm(path.join(commonDir, STACK_OPERATION_JOURNAL), { force: true });
      }
    }), {
      examples: [[siblings.slice(0, 2)]],
      numRuns: 1,
    });
  },
);

it.skipIf(process.platform === "win32")("recovers a second journal when a sibling retargets during the Git witness", async () => {
  const sandbox = await sandboxWithPackagedGit();
  for (const key of ["HOME", "XDG_CONFIG_HOME", "USERPROFILE", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
    vi.stubEnv(key, key.startsWith("GIT_") ? undefined : sandbox);
  }
  const primary = path.join(sandbox, "primary");
  const hidden = path.join(primary, "nested");
  const siblings = ["first", "second"].map((name) => path.join(sandbox, name));
  const moved = path.join(sandbox, "moved");
  const replacement = path.join(sandbox, "replacement");
  await init(primary);
  await init(hidden);
  for (const [index, cwd] of siblings.entries()) {
    await runIsolatedGit(primary, ["worktree", "add", "-qb", "sibling-" + index, cwd]);
  }
  await symlink(hidden, replacement, "dir");
  const store = new GhStackCatalogStore();
  const first = path.join(primary, ".git");
  const second = path.join(hidden, ".git");
  await writeInterruptedAdoption(store, first);
  await writeInterruptedAdoption(store, second);
  const start = gitSubprocessDiagnostics.startGit.bind(gitSubprocessDiagnostics);
  const launches: string[] = [];
  const git = vi.spyOn(gitSubprocessDiagnostics, "startGit").mockImplementation((cwd, args, purpose, source) => {
    if (source === "recovery" && purpose === "stack-checkout") {
      launches.push(cwd);
      if (launches.length === 1) {
        const sibling = siblings.find((candidate) => candidate !== cwd)!;
        renameSync(sibling, moved);
        renameSync(replacement, sibling);
      }
    }
    return start(cwd, args, purpose, source);
  });
  onTestFinished(() => git.mockRestore());
  expect(await new StackOperationsService().resumeInterrupted(siblings, registry)).toEqual([]);
  expect(launches).toHaveLength(2);
  expect(new Set(launches)).toEqual(new Set(siblings));
  expect(await store.hasJournal(first)).toBe(false);
  expect(await store.hasJournal(second)).toBe(false);
});

it("starts independent recovery discovery while a shared witness is pending", async () => {
  const observation = new StackReadObservation({}, { purpose: "recovery", source: "recovery" });
  const paths = Array.from({ length: checkoutStore.STACK_CHECKOUT_SCAN_LIMITS.concurrency + 1 }, (_, index) => `sibling-${index}`);
  const representative = paths.at(-1);
  const independent = "independent";
  vi.spyOn(observation.hints, "recoveryGroupingVersion").mockReturnValue("bundled");
  vi.spyOn(observation.hints, "markerCandidates").mockResolvedValue([...paths, independent]);
  vi.spyOn(observation.hints, "possibleCommonDirs").mockImplementation(async (cwd) =>
    [cwd === independent ? "independent-common" : "shared-common"]);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<undefined>();
  const checkout = vi.spyOn(observation, "checkout").mockImplementation(async (cwd) => {
    if (cwd === representative) {
      entered.resolve();
      return release.promise;
    }
    return undefined;
  });
  const recovery = observation.recoveryCheckouts([...paths, independent], STACK_OPERATION_JOURNAL);
  await entered.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const issued = checkout.mock.calls.map(([cwd]) => cwd);
  release.resolve(undefined);
  await recovery;
  expect(issued).toEqual([representative, independent]);
  expect(checkout.mock.calls.map(([cwd]) => cwd)).toHaveLength(paths.length + 1);
});

it("starts a failed cohort's sibling fallback while another witness is pending", async () => {
  const observation = new StackReadObservation({}, { purpose: "recovery", source: "recovery" });
  const paths = ["a-sibling", "a-witness", "b-sibling", "b-witness"];
  vi.spyOn(observation.hints, "recoveryGroupingVersion").mockReturnValue("bundled");
  vi.spyOn(observation.hints, "markerCandidates").mockResolvedValue(paths);
  vi.spyOn(observation.hints, "possibleCommonDirs").mockImplementation(async (cwd) => [cwd[0]!]);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<undefined>();
  const checkout = vi.spyOn(observation, "checkout").mockImplementation(async (cwd) => {
    if (cwd === "a-witness") {
      entered.resolve();
      return release.promise;
    }
    return undefined;
  });
  const recovery = observation.recoveryCheckouts(paths, STACK_OPERATION_JOURNAL);
  await entered.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const issued = checkout.mock.calls.map(([cwd]) => cwd);
  release.resolve(undefined);
  await recovery;
  expect(issued).toContain("b-sibling");
  expect(issued).not.toContain("a-sibling");
});

it.each([
  { siblingBatches: 2, independentBatches: 3 },
  { siblingBatches: 4, independentBatches: 3 },
  { siblingBatches: 2, independentBatches: 6 },
])(
  "drains $independentBatches batches of recovery Git lookups during $siblingBatches batches of sibling rechecks",
  async ({ siblingBatches, independentBatches }) => {
    const observation = new StackReadObservation({}, { purpose: "recovery", source: "recovery" });
    const { concurrency, maxUnread } = checkoutStore.STACK_CHECKOUT_SCAN_LIMITS;
    const siblings = Array.from({ length: siblingBatches * concurrency }, (_, index) => `sibling-${index}`);
    const independent = Array.from({ length: independentBatches * maxUnread }, (_, index) => `independent-${index}`);
    const representative = "representative";
    const candidates = [...siblings, representative, ...independent];
    const commonDir = "shared";
    const recheck = checkoutStore.createStackCheckoutHints({}, "recovery");
    vi.spyOn(observation.hints, "recoveryGroupingVersion").mockReturnValue("bundled");
    vi.spyOn(observation.hints, "markerCandidates").mockResolvedValue(candidates);
    vi.spyOn(observation.hints, "possibleCommonDirs").mockImplementation(async (cwd) =>
      [cwd.startsWith("independent-") ? cwd : commonDir]);
    const hints = vi.spyOn(checkoutStore, "createStackCheckoutHints").mockReturnValue(recheck);
    onTestFinished(() => hints.mockRestore());

    const occupied = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const probe = vi.spyOn(recheck, "possibleCommonDirs").mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      if (active === concurrency) occupied.resolve();
      await release.promise;
      active -= 1;
      return [commonDir];
    });
    const checkout = vi.spyOn(observation, "checkout").mockImplementation(async (cwd) =>
      ({ cwd, root: cwd, commonDir: cwd === representative ? commonDir : cwd }));
    const recovery = observation.recoveryCheckouts(candidates, STACK_OPERATION_JOURNAL);
    await occupied.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    const issued = checkout.mock.calls.map(([cwd]) => cwd);
    release.resolve();
    expect((await recovery).map(({ cwd }) => cwd)).toEqual([representative, ...independent]);
    expect(issued).toEqual([representative, ...independent]);
    expect(probe).toHaveBeenCalledTimes(siblings.length);
    expect(peak).toBe(concurrency);
  },
);
