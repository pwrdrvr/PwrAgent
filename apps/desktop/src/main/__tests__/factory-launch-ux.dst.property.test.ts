import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadHandoffOrigin } from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  FACTORY_UX_MODEL,
  FACTORY_UX_REASONING_EFFORT,
  FACTORY_UX_TITLE,
  deriveLocalPrePrPlan,
  disposeLocalThread,
  resolveFactoryProjectAutomation,
  type FactoryLocalItem,
  type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { launchUxActionBlocker, matchesLaunchUxRequest } from "../../renderer/src/features/factory/factory-launch-policy";

type GitHandler = ThreadGitRunner;

let activeGitHandler: GitHandler = async () => {
  throw new Error("No synthetic Git handler configured");
};

vi.mock("../factory/factory-local-delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../factory/factory-local-delivery")>();
  return {
    ...actual,
    localDeliveryGit: (cwd: string, args: string[], options?: { timeoutMs?: number }) =>
      activeGitHandler(cwd, args, options),
    streamDeliveryGit: async () => ({ stopped: true }),
  };
});

import { factoryLaunchUx } from "../factory/factory-launch-ux";
import {
  evaluateUxBaseline,
  executeFactoryLaunchUxAction,
  type FactoryLaunchUxHandoffPorts,
  type UxRecord,
} from "../factory/factory-launch-ux-action";
import { collectFactoryLocalItems } from "../factory/factory-local-threads";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

interface SyntheticCommit {
  oid: string;
  parents: string[];
  files: Map<string, string>;
}

class SyntheticGitRepo {
  readonly cwd: string;
  branch = "feat/ux";
  headOid: string;
  baseOid: string;
  dirty = false;
  commits = new Map<string, SyntheticCommit>();
  refs = new Map<string, string>();
  reflog: string[] = [];
  callCount = 0;
  private seq = 0;

  constructor(cwd = "/synthetic/repo") {
    this.cwd = cwd;
    const base = this.createCommit([], new Map([["README.md", "init"]]));
    this.baseOid = base;
    this.headOid = base;
    this.reflog = [base];
  }

  private nextOid(): string {
    this.seq += 1;
    return this.seq.toString(16).padStart(40, "0");
  }

  private blobHash(content: string): string {
    let acc = 0;
    for (let i = 0; i < content.length; i += 1) {
      acc = (acc * 31 + content.charCodeAt(i)) >>> 0;
    }
    return acc.toString(16).padStart(40, "a");
  }

  createCommit(parents: string[], files: Map<string, string>): string {
    const oid = this.nextOid();
    this.commits.set(oid, { oid, parents, files: new Map(files) });
    return oid;
  }

  commitFile(filePath: string, content: string): string {
    const parent = this.commits.get(this.headOid)!;
    const nextFiles = new Map(parent.files);
    nextFiles.set(filePath, content);
    const oid = this.createCommit([this.headOid], nextFiles);
    this.headOid = oid;
    this.reflog.unshift(oid);
    return oid;
  }

  resetTo(targetOid: string): void {
    if (!this.commits.has(targetOid)) {
      throw new Error(`fatal: unknown commit ${targetOid}`);
    }
    this.headOid = targetOid;
    this.reflog.unshift(targetOid);
  }

  pruneCommit(oid: string): void {
    this.commits.delete(oid);
  }

  private ancestors(start: string): Set<string> {
    if (!this.commits.has(start)) {
      throw new Error(`fatal: Not a valid object name ${start}`);
    }
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const oid = stack.pop()!;
      if (seen.has(oid)) continue;
      seen.add(oid);
      const commit = this.commits.get(oid);
      if (commit) {
        for (const parent of commit.parents) {
          if (this.commits.has(parent) && !seen.has(parent)) {
            stack.push(parent);
          }
        }
      }
    }
    return seen;
  }

  private reachableExcluding(include: string, excludes: string[]): string[] {
    const excluded = new Set<string>();
    for (const ex of excludes) {
      if (!this.commits.has(ex)) continue;
      for (const anc of this.ancestors(ex)) excluded.add(anc);
    }
    if (!this.commits.has(include)) {
      throw new Error(`fatal: Not a valid object name ${include}`);
    }
    const out: string[] = [];
    const seen = new Set<string>();
    const queue = [include];
    while (queue.length > 0) {
      const oid = queue.shift()!;
      if (seen.has(oid) || excluded.has(oid)) continue;
      seen.add(oid);
      out.push(oid);
      const commit = this.commits.get(oid);
      if (commit) {
        for (const parent of commit.parents) {
          if (this.commits.has(parent) && !seen.has(parent) && !excluded.has(parent)) {
            queue.push(parent);
          }
        }
      }
    }
    return out;
  }

  async run(_cwd: string, args: string[]): Promise<string> {
    this.callCount += 1;
    const cmd = args[0];
    if (cmd === "rev-parse") {
      if (args.includes("--git-path")) return "";
      const target = args.at(-1)!;
      if (target === "HEAD") return this.headOid;
      const resolved = this.refs.get(target);
      if (!resolved) throw new Error(`fatal: Needed a single revision: ${target}`);
      return resolved;
    }
    if (cmd === "symbolic-ref") {
      return `refs/heads/${this.branch}`;
    }
    if (cmd === "status") {
      return this.dirty ? " M dirty.ts" : "";
    }
    if (cmd === "reflog") {
      return this.reflog.join("\n");
    }
    if (cmd === "merge-base") {
      const a = args.at(-2)!;
      const b = args.at(-1)!;
      const ancA = this.ancestors(a);
      const ancB = this.ancestors(b);
      const common = [...ancA].filter((oid) => ancB.has(oid));
      if (common.length === 0) throw new Error("fatal: no common ancestor");
      // Keep only maximal common ancestors.
      const strictlyOlder = new Set<string>();
      for (const oid of common) {
        const commit = this.commits.get(oid);
        for (const parent of commit?.parents ?? []) {
          if (common.includes(parent)) {
            for (const anc of this.ancestors(parent)) strictlyOlder.add(anc);
          }
        }
      }
      const bases = common.filter((oid) => !strictlyOlder.has(oid));
      return bases.join("\n");
    }
    if (cmd === "diff") {
      const sepIndex = args.lastIndexOf("--");
      const from = args[sepIndex - 2]!;
      const to = args[sepIndex - 1]!;
      const fromCommit = this.commits.get(from);
      const toCommit = this.commits.get(to);
      if (!fromCommit || !toCommit) {
        throw new Error(`fatal: bad diff range ${from}..${to}`);
      }
      const allPaths = [...new Set([...fromCommit.files.keys(), ...toCommit.files.keys()])].sort();
      const zero = "0".repeat(40);
      let out = "";
      for (const filePath of allPaths) {
        const before = fromCommit.files.get(filePath);
        const after = toCommit.files.get(filePath);
        if (before === after) continue;
        if (before === undefined) {
          out += `:000000 100644 ${zero} ${this.blobHash(after!)} A\0${filePath}\0`;
        } else if (after === undefined) {
          out += `:100644 000000 ${this.blobHash(before)} ${zero} D\0${filePath}\0`;
        } else {
          out += `:100644 100644 ${this.blobHash(before)} ${this.blobHash(after)} M\0${filePath}\0`;
        }
      }
      return out;
    }
    if (cmd === "rev-list") {
      const countMode = args.includes("--count");
      const range = args.find((arg) => arg.includes(".."))!;
      const [from, to] = range.split("..");
      const excludes = [from!, ...args.filter((arg) => arg.startsWith("^")).map((arg) => arg.slice(1))];
      const list = this.reachableExcluding(to!, excludes);
      return countMode ? String(list.length) : list.join("\n");
    }
    if (cmd === "update-ref") {
      const zeroOid = args.at(-1)!;
      const oid = args.at(-2)!;
      const ref = args.at(-3)!;
      if (zeroOid === "0".repeat(oid.length) && this.refs.has(ref)) {
        throw new Error(`fatal: cannot lock ref '${ref}': reference already exists`);
      }
      this.refs.set(ref, oid);
      return "";
    }
    if (cmd === "reset") {
      if (this.dirty) throw new Error("error: Entry 'dirty.ts' not uptodate. Cannot merge.");
      const target = args.at(-1)!;
      this.resetTo(target);
      return "";
    }
    throw new Error(`Unsupported synthetic git command: ${args.join(" ")}`);
  }
}

function makeOrigin(cwd: string, branch = "feat/ux"): ThreadHandoffOrigin {
  return {
    sourceBackend: "codex",
    sourceThreadId: "parent-1",
    sourceTitle: "UX work",
    taskTitle: FACTORY_UX_TITLE,
    groupingMode: "subthread",
    seedMode: "clean",
    createdAt: 1_700_000_000_000,
    workspace: {
      mode: "same_workspace",
      cwd,
      branch,
      git: { kind: "git_worktree", worktreeCreationAvailable: true },
    },
  };
}

function makeLocalItem(params: {
  repo: SyntheticGitRepo;
  policy: "auto" | "required";
  threadId?: string;
  runningStep?: { stepId: string; uxHold?: string };
}): FactoryLocalItem {
  const { repo, policy, threadId = "parent-1", runningStep } = params;
  const workflow = BUILTIN_FACTORY_WORKFLOWS.find((entry) => entry.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
  const steps = workflow.steps.map((step) =>
    step.id === "investigate" ? { ...step, uxReview: policy } : step,
  );
  const ahead = repo.headOid === repo.baseOid ? 0 : 1;
  const git = {
    dirtyFiles: repo.dirty ? 1 : 0,
    dirtyAdditions: 0,
    dirtyDeletions: 0,
    untrackedFiles: 0,
    unpushedCommits: ahead,
    baseTipCommit: repo.baseOid,
    baseAheadCommitCount: ahead,
    baseBehindCommitCount: 0,
    isBehindBase: false,
  };
  const review = { status: "none" as const, open: 0, rounds: 0 };
  const policyKey = `policy-${policy}`;
  const run = runningStep
    ? {
        backend: "codex" as const,
        threadId,
        workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
        done: [],
        resumedGates: [],
        updatedAt: 100,
        running: {
          stepId: runningStep.stepId,
          headOid: repo.headOid,
          startedAt: 100,
          ...(runningStep.uxHold ? { uxHold: runningStep.uxHold } : {}),
        },
      }
    : undefined;
  const { plan, badges } = deriveLocalPrePrPlan(
    {
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      policyKey,
      branchReady: true,
      headOid: repo.headOid,
      agentRunning: false,
      git,
      review,
    },
    steps,
    run,
  );
  const disposition = disposeLocalThread({
    plan,
    autopilotMode: "semi_auto",
    headOid: repo.headOid,
    agentRunning: false,
    run,
  });
  return {
    key: `thread:codex:${threadId}`,
    projectKey: `directory:${repo.cwd}`,
    projectLabel: "repo",
    ownerProjectKey: `directory:${repo.cwd}`,
    backend: "codex",
    threadId,
    threadRef: `pwragent://thread/${threadId}?backend=codex`,
    title: "UX work",
    worktreePath: repo.cwd,
    branch: repo.branch,
    detached: false,
    baseBranch: "main",
    headOid: repo.headOid,
    agentRunning: false,
    lastActivityAt: 100,
    git,
    review,
    workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
    workflowName: workflow.name,
    policyKey,
    prMode: "late",
    plan,
    disposition,
    badges,
    ...(run ? { run } : {}),
  };
}

function makeLaunchInput(item: FactoryLocalItem, repo: SyntheticGitRepo): FactoryLaunchInput {
  return {
    item,
    projectKey: item.projectKey,
    ownerProjectKey: item.ownerProjectKey ?? item.projectKey,
    worktreePath: repo.cwd,
    branch: repo.branch,
    headOid: repo.headOid,
    baseBranch: "main",
    baseOid: repo.baseOid,
    policyKey: item.policyKey!,
    backend: item.backend,
    threadId: item.threadId,
    step: item.plan.find((row) => row.step.id === "investigate")!.step,
    automation: resolveFactoryProjectAutomation(),
    openPrAuthority: "ask",
    claimId: "claim-1",
    planDigest: "digest-1",
    resume: false,
    authorize: async () => {},
  };
}

const tempDirs: string[] = [];
function makeEvidenceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pwragent-ux-dst-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Factory UX DST state-machine audit", () => {
  it("pins clean completion baseline even when ended(true) races an in-flight non-terminal check(false)", async () => {
    const repo = new SyntheticGitRepo("/synthetic/race-pin");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    const evidenceDir = makeEvidenceDir();
    const baseline = repo.headOid;

    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async (scheduler) => {
        const dir = makeEvidenceDir();
        const r = new SyntheticGitRepo("/synthetic/race-pin");
        activeGitHandler = (cwd, args) => r.run(cwd, args);
        let replayReady = false;
        let readCalls = 0;

        const readCompleted = scheduler.scheduleFunction(async () => {
          readCalls += 1;
          return replayReady ? `Design\nFACTORY_UX_DESIGN ${r.baseOid}` : undefined;
        });

        const ux = factoryLaunchUx(dir, readCompleted, {
          confirmParent: async () => {},
          confirmChild: async () => makeOrigin(r.cwd, r.branch),
          startDesignChild: async () => ({ threadId: "unused", turnId: "unused" }),
          startReviewTurn: async () => ({ turnId: "unused" }),
        });
        const child = {
          threadId: "child-race",
          turnId: "turn-design",
          origin: makeOrigin(r.cwd, r.branch),
          model: FACTORY_UX_MODEL,
          reasoningEffort: FACTORY_UX_REASONING_EFFORT,
        };
        ux.accepted(child);

        // Start a non-terminal check (e.g. from ux() / runAction()) while replay is still lagging,
        // and simultaneously deliver the terminal ended() event before implementation commits land.
        let checkDone = false;
        let endedDone = false;
        const item = makeLocalItem({ repo: r, policy: "required" });
        const nonTerminal = ux.runAction(item, {
          action: "start_design",
          projectKey: item.projectKey,
          backend: item.backend,
          threadId: item.threadId,
          approval: { headOid: r.headOid, baseOid: r.baseOid, policyKey: item.policyKey! },
        }).catch(() => undefined).finally(() => {
          checkDone = true;
        });
        const terminal = ux.ended({
          backend: "claude",
          threadId: child.threadId,
          turnId: child.turnId,
          status: "completed",
        }).finally(() => {
          endedDone = true;
        });

        await drainSchedulerUntil(scheduler, () => checkDone && endedDone);
        await Promise.all([nonTerminal, terminal]);

        // Now implementation moves HEAD forward BEFORE Claude replay finishes catching up.
        r.commitFile("src/components/Button.tsx", "export const Button = () => null;");
        replayReady = true;

        // Reconcile on the next check: the pinned baseline from ended() MUST recognize the design,
        // so the branch needs implementation review rather than a forced clean restart.
        const nextItem = makeLocalItem({ repo: r, policy: "required" });
        let finalError: string | undefined;
        const uxCheckDone = ux.ux(makeLaunchInput(nextItem, r)).catch((err: unknown) => {
          finalError = err instanceof Error ? err.message : String(err);
        });
        await drainSchedulerUntil(scheduler, () => finalError !== undefined);
        await uxCheckDone;

        // Valid upfront design was recognized -> asks to resume Claude child for review, NOT missing design!
        expect(readCalls).toBeGreaterThanOrEqual(2);
        expect(finalError).toMatch(/Resume Claude child child-race/);
        expect(finalError).not.toMatch(/Missing upfront UX design|Confirm the clean planning branch/);
      }),
      { numRuns: dstRunCount(5) },
    );

    expect(baseline).toBe(repo.baseOid);
    expect(evidenceDir).toBeTruthy();
  });

  it("enforces the 128-entry FIFO early-completion cap and isolates distinct turnIds on the same thread", async () => {
    const repo = new SyntheticGitRepo("/synthetic/early-isolation");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);

    // 1. Target survives MAX_EARLY_ENTRIES - 1 (127) unrelated completions.
    const dirKeep = makeEvidenceDir();
    const uxKeep = factoryLaunchUx(dirKeep, async (child) =>
      child.turnId === "turn-design" ? `Design\nFACTORY_UX_DESIGN ${repo.baseOid}` : undefined,
    );
    await uxKeep.ended({
      backend: "claude",
      threadId: "ux-child-keep",
      turnId: "turn-design",
      status: "completed",
    });
    for (let i = 0; i < 127; i += 1) {
      await uxKeep.ended({
        backend: "claude",
        threadId: `unrelated-keep-${i}`,
        turnId: `unrelated-turn-${i}`,
        status: "completed",
      });
    }
    await uxKeep.accepted({
      threadId: "ux-child-keep",
      turnId: "turn-design",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    expect(await uxKeep.inspect(makeLocalItem({ repo, policy: "required" }))).toBeUndefined();

    // 2. Overflow beyond 128 evicts the oldest entry (index 0) while keeping newer entries (index 1).
    const dirEvict = makeEvidenceDir();
    const uxEvict = factoryLaunchUx(dirEvict, async (child) =>
      `Design\nFACTORY_UX_DESIGN ${repo.baseOid}`.replace("Design", child.turnId),
    );
    await uxEvict.ended({ backend: "claude", threadId: "ux-oldest", turnId: "t-oldest", status: "completed" });
    await uxEvict.ended({ backend: "claude", threadId: "ux-second", turnId: "t-second", status: "completed" });
    for (let i = 0; i < 127; i += 1) {
      await uxEvict.ended({
        backend: "claude",
        threadId: `overflow-${i}`,
        turnId: `overflow-turn-${i}`,
        status: "completed",
      });
    }
    // Oldest entry was evicted when total reached 129 -> accepted() remains pending (not reconciled).
    await uxEvict.accepted({
      threadId: "ux-oldest",
      turnId: "t-oldest",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    const afterOldest = await uxEvict.inspect(makeLocalItem({ repo, policy: "required" }));
    expect(afterOldest?.kind).toBe("pending");

    // Second entry (index 1) was NOT evicted -> accepted() on another branch reconciles immediately.
    const repo2 = new SyntheticGitRepo("/synthetic/early-isolation-2");
    activeGitHandler = (cwd, args) => repo2.run(cwd, args);
    await uxEvict.accepted({
      threadId: "ux-second",
      turnId: "t-second",
      origin: makeOrigin(repo2.cwd, repo2.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    expect(await uxEvict.inspect(makeLocalItem({ repo: repo2, policy: "required" }))).toBeUndefined();

    // 3. Another turnId on the SAME threadId does not clobber the target turnId.
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    const dirSame = makeEvidenceDir();
    const uxSame = factoryLaunchUx(dirSame, async (child) =>
      child.turnId === "turn-target" ? `Design\nFACTORY_UX_DESIGN ${repo.baseOid}` : undefined,
    );
    await uxSame.ended({
      backend: "claude",
      threadId: "ux-child-same",
      turnId: "turn-target",
      status: "completed",
    });
    await uxSame.ended({
      backend: "claude",
      threadId: "ux-child-same",
      turnId: "turn-other",
      status: "failed",
    });
    await uxSame.accepted({
      threadId: "ux-child-same",
      turnId: "turn-target",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    expect(await uxSame.inspect(makeLocalItem({ repo, policy: "required" }))).toBeUndefined();
  });

  it("refuses UX actions when startTurn resolves or routes off opus[1m]/high and preserves the refusal", async () => {
    const repo = new SyntheticGitRepo("/synthetic/model-mismatch");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    const dir = makeEvidenceDir();
    const onUxUpdated = vi.fn();

    const ux = factoryLaunchUx(dir, async () => `Design\nFACTORY_UX_DESIGN ${repo.baseOid}`, {
      confirmParent: async () => {},
      confirmChild: async () => makeOrigin(repo.cwd, repo.branch),
      startDesignChild: async () => ({
        threadId: "routed-child",
        turnId: "routed-turn",
        model: "sonnet",
        reasoningEffort: "medium",
      }),
      startReviewTurn: async () => ({
        turnId: "routed-review",
        model: undefined,
        reasoningEffort: undefined,
      }),
      onUxUpdated,
    });

    const item = makeLocalItem({ repo, policy: "required" });
    await expect(ux.runAction(item, {
      action: "start_design",
      projectKey: item.projectKey,
      backend: item.backend,
      threadId: item.threadId,
      approval: { headOid: repo.headOid, baseOid: repo.baseOid, policyKey: item.policyKey! },
    })).rejects.toThrow(/opus\[1m\].*sonnet/i);

    // Refusal is persisted and no pending receipt was written, so the routed turn cannot pass the gate.
    const inspected = await ux.inspect(item);
    expect(inspected?.kind).toBe("start_design");
    expect(inspected?.refusal).toMatch(/opus\[1m\]/i);
    expect(onUxUpdated).toHaveBeenCalled();

    // Even if the routed turn completes with a valid-looking marker, it is never accepted.
    await ux.ended({ backend: "claude", threadId: "routed-child", turnId: "routed-turn", status: "completed" });
    const afterEnd = await ux.inspect(item);
    expect(afterEnd?.kind).toBe("start_design");
    expect(afterEnd?.refusal).toMatch(/opus\[1m\]/i);
  });

  it("reconciles finished pending UX turns in inspect() after replay lag or app restart instead of staying stalled", async () => {
    const repo = new SyntheticGitRepo("/synthetic/inspect-reconcile");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);

    // Path 1: Replay lag at clean baseline (0 commits ahead) after ended() pinned completed.
    const dirLag = makeEvidenceDir();
    let lagReply: string | undefined;
    const uxLag = factoryLaunchUx(dirLag, async () => lagReply, {
      confirmParent: async () => {},
      confirmChild: async () => makeOrigin(repo.cwd, repo.branch),
      isChildTurnActive: () => false,
      startDesignChild: async () => ({ threadId: "c-lag", turnId: "t-lag" }),
      startReviewTurn: async () => ({ turnId: "t-rev" }),
    });
    uxLag.accepted({
      threadId: "c-lag",
      turnId: "t-lag",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    await uxLag.ended({ backend: "claude", threadId: "c-lag", turnId: "t-lag", status: "completed" });

    // Before replay catches up, inspect() surfaces stalled pending state.
    const baseItem = makeLocalItem({ repo, policy: "required" });
    expect(await uxLag.inspect(baseItem)).toMatchObject({ kind: "pending", stalled: true });

    // Once replay catches up, inspect() reconciles automatically and clears the stalled state.
    lagReply = `Plan\nFACTORY_UX_DESIGN ${repo.baseOid}`;
    expect(await uxLag.inspect(baseItem)).toBeUndefined();

    // Path 2: App restart where pending review turn finished while app was down (no completed pinned).
    const implHead = repo.commitFile("src/components/Toast.tsx", "export const Toast = () => null;");
    uxLag.accepted({
      threadId: "c-lag",
      turnId: "t-rev",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    // Simulate a fresh factoryLaunchUx instance after restart with reply already readable on disk.
    const uxRestarted = factoryLaunchUx(dirLag, async () => `Clear\nFACTORY_UX_CLEAR ${implHead}`, {
      confirmParent: async () => {},
      confirmChild: async () => makeOrigin(repo.cwd, repo.branch),
      isChildTurnActive: () => false,
      startDesignChild: async () => ({ threadId: "unused", turnId: "unused" }),
      startReviewTurn: async () => ({ turnId: "unused" }),
    });
    expect(await uxRestarted.inspect(makeLocalItem({ repo, policy: "required" }))).toBeUndefined();
  });

  it("blocks all Factory UX actions including restart_baseline while a live managed review is running", async () => {
    const repo = new SyntheticGitRepo("/synthetic/live-review-block");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    repo.commitFile("src/components/Sheet.tsx", "export const Sheet = () => null;");

    const item = makeLocalItem({ repo, policy: "auto" });
    item.review = { status: "running", open: 0, rounds: 1 };
    item.uxAction = {
      kind: "restart_design",
      policy: "auto",
      headOid: repo.headOid,
      baseOid: repo.baseOid,
      policyKey: item.policyKey!,
      restartBaselineOid: repo.baseOid,
      preservedCommitCount: 1,
      lateDesign: false,
      explanation: "Restart needed",
    };

    expect(launchUxActionBlocker(item)).toMatch(/current review/i);
    expect(matchesLaunchUxRequest(item, {
      action: "restart_baseline",
      projectKey: item.projectKey,
      backend: item.backend,
      threadId: item.threadId,
      restartConsent: {
        headOid: repo.headOid,
        baseOid: repo.baseOid,
        policyKey: item.policyKey!,
        baselineOid: repo.baseOid,
      },
    })).toBe(false);

    const ports: FactoryLaunchUxHandoffPorts = {
      confirmParent: async () => {},
      confirmChild: async () => makeOrigin(repo.cwd, repo.branch),
      startDesignChild: vi.fn(async () => ({ threadId: "never", turnId: "never" })),
      startReviewTurn: vi.fn(async () => ({ turnId: "never" })),
    };
    await expect(executeFactoryLaunchUxAction({
      item,
      request: {
        action: "restart_baseline",
        projectKey: item.projectKey,
        backend: item.backend,
        threadId: item.threadId,
        restartConsent: {
          headOid: repo.headOid,
          baseOid: repo.baseOid,
          policyKey: item.policyKey!,
          baselineOid: repo.baseOid,
        },
      },
      readRecord: () => undefined,
      writeRecord: () => {},
      recordAccepted: () => {},
      ports,
      git: (cwd, args) => repo.run(cwd, args),
    })).rejects.toThrow(/current review/i);
    // Branch HEAD was NOT reset while review was running.
    expect(repo.headOid).not.toBe(repo.baseOid);
  });

  it("falls through to review_implementation instead of throwing when reviewHeadOid is already in baseOid", async () => {
    const repo = new SyntheticGitRepo("/synthetic/reviewed-in-base");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    const dir = makeEvidenceDir();
    const replies = new Map<string, string>();
    const ux = factoryLaunchUx(dir, async (child) => replies.get(child.turnId));

    // Step 1: Upfront design at initial base, then commit UI v1 and clear it.
    const initialBase = repo.baseOid;
    replies.set("t-design", `Plan\nFACTORY_UX_DESIGN ${initialBase}`);
    ux.accepted({
      threadId: "child-base-ff",
      turnId: "t-design",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    await ux.ended({ backend: "claude", threadId: "child-base-ff", turnId: "t-design", status: "completed" });

    const reviewedV1 = repo.commitFile("src/components/Tab.tsx", "export const Tab = () => 1;");
    replies.set("t-rev-1", `Clear\nFACTORY_UX_CLEAR ${reviewedV1}`);
    ux.accepted({
      threadId: "child-base-ff",
      turnId: "t-rev-1",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    await ux.ended({ backend: "claude", threadId: "child-base-ff", turnId: "t-rev-1", status: "completed" });

    // Step 2: baseOid fast-forwards to include reviewedV1, and branch adds new UI commit v2.
    repo.baseOid = reviewedV1;
    repo.commitFile("src/components/Tab.tsx", "export const Tab = () => 2;");

    const item = makeLocalItem({ repo, policy: "auto" });
    const inspected = await ux.inspect(item);
    expect(inspected?.kind).toBe("review_implementation");
    await expect(ux.ux(makeLaunchInput(item, repo))).rejects.toThrow(/Resume Claude child child-base-ff/);
  });

  it("refuses start_design and review_implementation while a non-uxHold Factory step is running", async () => {
    const repo = new SyntheticGitRepo("/synthetic/step-mutex");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    const ports: FactoryLaunchUxHandoffPorts = {
      confirmParent: async () => {},
      confirmChild: async () => makeOrigin(repo.cwd, repo.branch),
      startDesignChild: vi.fn(async () => ({ threadId: "child-1", turnId: "t-design" })),
      startReviewTurn: vi.fn(async () => ({ turnId: "t-review" })),
    };

    // Case 1: start_design blocked during active verify step
    const itemDesign = makeLocalItem({
      repo,
      policy: "required",
      runningStep: { stepId: "verify" },
    });
    itemDesign.uxAction = {
      kind: "start_design",
      policy: "required",
      headOid: repo.headOid,
      baseOid: repo.baseOid,
      policyKey: itemDesign.policyKey!,
      explanation: "Needs design",
    };
    expect(launchUxActionBlocker(itemDesign)).toMatch(/Factory step/i);
    expect(matchesLaunchUxRequest(itemDesign, {
      action: "start_design",
      projectKey: itemDesign.projectKey,
      backend: itemDesign.backend,
      threadId: itemDesign.threadId,
      approval: { headOid: repo.headOid, baseOid: repo.baseOid, policyKey: itemDesign.policyKey! },
    })).toBe(false);
    await expect(executeFactoryLaunchUxAction({
      item: itemDesign,
      request: {
        action: "start_design",
        projectKey: itemDesign.projectKey,
        backend: itemDesign.backend,
        threadId: itemDesign.threadId,
        approval: { headOid: repo.headOid, baseOid: repo.baseOid, policyKey: itemDesign.policyKey! },
      },
      readRecord: () => undefined,
      writeRecord: () => {},
      recordAccepted: () => {},
      ports,
      git: (cwd, args) => repo.run(cwd, args),
    })).rejects.toThrow(/Factory step/i);

    // Case 2: review_implementation blocked during active review step
    const designHead = repo.headOid;
    repo.commitFile("src/components/Card.tsx", "export const Card = () => null;");
    const itemReview = makeLocalItem({
      repo,
      policy: "required",
      runningStep: { stepId: "review" },
    });
    itemReview.uxAction = {
      kind: "review_implementation",
      policy: "required",
      headOid: repo.headOid,
      baseOid: repo.baseOid,
      policyKey: itemReview.policyKey!,
      childThreadId: "child-1",
      designTurnId: "t-design",
      designHeadOid: designHead,
      explanation: "Needs review",
    };
    expect(launchUxActionBlocker(itemReview)).toMatch(/Factory step/i);
    await expect(executeFactoryLaunchUxAction({
      item: itemReview,
      request: {
        action: "review_implementation",
        projectKey: itemReview.projectKey,
        backend: itemReview.backend,
        threadId: itemReview.threadId,
        approval: {
          headOid: repo.headOid,
          baseOid: repo.baseOid,
          policyKey: itemReview.policyKey!,
          childThreadId: "child-1",
          designTurnId: "t-design",
          designHeadOid: designHead,
        },
      },
      readRecord: () => ({
        design: { childThreadId: "child-1", designTurnId: "t-design", designHeadOid: designHead },
        priorTips: [],
      }),
      writeRecord: () => {},
      recordAccepted: () => {},
      ports,
      git: (cwd, args) => repo.run(cwd, args),
    })).rejects.toThrow(/Factory step/i);
    expect(ports.startDesignChild).not.toHaveBeenCalled();
    expect(ports.startReviewTurn).not.toHaveBeenCalled();
  });
});

describe("Factory UX MBT differential oracle (evaluateUxBaseline <-> ux() <-> reconcile)", () => {
  it("never deadlocks between UI (design_ready) and PR Late gate ux() on a non-UI commit at designHeadOid", async () => {
    const repo = new SyntheticGitRepo("/synthetic/design-head-parity");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    const dir = makeEvidenceDir();
    const backendCommit = repo.commitFile("src/main/service.ts", "export const ok = true;");
    const ux = factoryLaunchUx(dir, async (child) =>
      child.turnId === "turn-design" ? `Design\nFACTORY_UX_DESIGN ${backendCommit}` : undefined,
    );
    ux.accepted({
      threadId: "child-parity",
      turnId: "turn-design",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    await ux.ended({
      backend: "claude",
      threadId: "child-parity",
      turnId: "turn-design",
      status: "completed",
    });

    const item = makeLocalItem({ repo, policy: "auto" });
    const inspected = await ux.inspect(item);
    expect(inspected).toBeUndefined();

    // Because UI hides the UX action (design_ready, 0 changes after design, 0 UI files),
    // the PR Late launch gate ux() MUST agree and not throw an impossible FACTORY_UX_CLEAR demand.
    await expect(ux.ux(makeLaunchInput(item, repo))).resolves.toBeUndefined();
  });

  it("never overwrites an existing valid upfront design when the same child emits FACTORY_UX_DESIGN on an implementation commit", async () => {
    const repo = new SyntheticGitRepo("/synthetic/no-overwrite-design");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    const dir = makeEvidenceDir();
    const replies = new Map<string, string>();
    const ux = factoryLaunchUx(dir, async (child) => replies.get(child.turnId));

    // Step 1: Valid upfront design at clean baseline.
    replies.set("t-design", `Plan\nFACTORY_UX_DESIGN ${repo.baseOid}`);
    ux.accepted({
      threadId: "child-keep",
      turnId: "t-design",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    await ux.ended({ backend: "claude", threadId: "child-keep", turnId: "t-design", status: "completed" });

    // Step 2: Implement UI commit.
    const implHead = repo.commitFile("src/components/Banner.tsx", "export const Banner = () => null;");

    // Step 3: Review turn mistakenly ends with FACTORY_UX_DESIGN <implHead> instead of FACTORY_UX_CLEAR.
    replies.set("t-wrong-marker", `Looks good\nFACTORY_UX_DESIGN ${implHead}`);
    ux.accepted({
      threadId: "child-keep",
      turnId: "t-wrong-marker",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    await ux.ended({ backend: "claude", threadId: "child-keep", turnId: "t-wrong-marker", status: "completed" });

    // The original upfront design MUST survive -> branch still offers review_implementation, NOT restart_design!
    const inspected = await ux.inspect(makeLocalItem({ repo, policy: "auto" }));
    expect(inspected?.kind).toBe("review_implementation");
    expect(inspected?.designHeadOid).toBe(repo.baseOid);
    expect(inspected?.designTurnId).toBe("t-design");
  });

  it("recovers gracefully to restart_design or review_implementation when designHeadOid or reviewHeadOid is pruned", async () => {
    const repo = new SyntheticGitRepo("/synthetic/pruned-oids");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);

    // Create a detached orphan commit OID that gets pruned from Git, while branch has real UI work.
    const orphanDesign = repo.createCommit([], new Map([["old.txt", "gone"]]));
    repo.pruneCommit(orphanDesign);
    repo.commitFile("src/components/Modal.tsx", "export const Modal = () => null;");

    const record: UxRecord = {
      design: { childThreadId: "child-1", designTurnId: "t-1", designHeadOid: orphanDesign },
      priorTips: [],
    };
    const evalResult = await evaluateUxBaseline({
      cwd: repo.cwd,
      policy: "auto",
      headOid: repo.headOid,
      baseOid: repo.baseOid,
      record,
      git: (cwd, args) => repo.run(cwd, args),
    });
    expect(evalResult.status).toBe("restart_design");

    // Also test a pruned reviewHeadOid with a valid designHeadOid -> must fall back to review_implementation, not throw!
    const orphanReview = repo.createCommit([], new Map([["old2.txt", "gone"]]));
    repo.pruneCommit(orphanReview);
    const evalPrunedReview = await evaluateUxBaseline({
      cwd: repo.cwd,
      policy: "auto",
      headOid: repo.headOid,
      baseOid: repo.baseOid,
      record: {
        design: { childThreadId: "child-1", designTurnId: "t-1", designHeadOid: repo.baseOid },
        priorTips: [],
        review: {
          childThreadId: "child-1",
          designTurnId: "t-1",
          designHeadOid: repo.baseOid,
          reviewTurnId: "t-rev",
          reviewHeadOid: orphanReview,
        },
      },
      git: (cwd, args) => repo.run(cwd, args),
    });
    expect(evalPrunedReview.status).toBe("review_implementation");
  });

  // Pinned counterexample shrunk by MBT sweep (seed 1309021810):
  // under policy "auto", an earlier refusal at baseline must not force start_design on a backend-only branch
  // when the PR Late ux() gate does not require UX design for non-UI changes.
  it("does not diverge on a backend-only branch after an earlier baseline refusal under policy auto", async () => {
    const repo = new SyntheticGitRepo("/synthetic/pinned-auto-refusal");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    const dir = makeEvidenceDir();
    const ux = factoryLaunchUx(dir, async () => `Clear\nFACTORY_UX_CLEAR ${repo.baseOid}`);
    ux.accepted({
      threadId: "child-0",
      turnId: "t-1",
      origin: makeOrigin(repo.cwd, repo.branch),
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
    });
    await ux.ended({ backend: "claude", threadId: "child-0", turnId: "t-1", status: "completed" });
    repo.commitFile("src/main/worker.ts", "backend only");

    const item = makeLocalItem({ repo, policy: "auto" });
    expect(await ux.inspect(item)).toBeUndefined();
    await expect(ux.ux(makeLaunchInput(item, repo))).resolves.toBeUndefined();
  });

  it("maintains UI vs PR Late gate parity across generated commit/design/review/restart/rollback sequences", async () => {
    type Op =
      | { kind: "commit_backend" }
      | { kind: "commit_ui" }
      | { kind: "design" }
      | { kind: "review" }
      | { kind: "wrong_design_marker" }
      | { kind: "restart" };

    const opArb = fc.constantFrom<Op>(
      { kind: "commit_backend" },
      { kind: "commit_ui" },
      { kind: "design" },
      { kind: "review" },
      { kind: "wrong_design_marker" },
      { kind: "restart" },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<"auto" | "required">("auto", "required"),
        fc.array(opArb, { minLength: 1, maxLength: 8, size: "max" }),
        async (policy, ops) => {
          const repo = new SyntheticGitRepo("/synthetic/mbt-parity");
          activeGitHandler = (cwd, args) => repo.run(cwd, args);
          const dir = makeEvidenceDir();
          const replies = new Map<string, string>();
          let turnSeq = 0;
          let childSeq = 0;
          let activeChildId = "child-0";
          const ux = factoryLaunchUx(dir, async (child) => replies.get(child.turnId), {
            confirmParent: async () => {},
            confirmChild: async () => makeOrigin(repo.cwd, repo.branch),
            startDesignChild: async () => {
              childSeq += 1;
              turnSeq += 1;
              activeChildId = `child-${childSeq}`;
              return { threadId: activeChildId, turnId: `t-${turnSeq}` };
            },
            startReviewTurn: async () => {
              turnSeq += 1;
              return { turnId: `t-${turnSeq}` };
            },
          });

          for (const op of ops) {
            if (op.kind === "commit_backend") {
              repo.commitFile("src/main/worker.ts", `v=${++turnSeq}`);
            } else if (op.kind === "commit_ui") {
              repo.commitFile("src/components/View.tsx", `v=${++turnSeq}`);
            } else if (op.kind === "design") {
              turnSeq += 1;
              childSeq += 1;
              activeChildId = `child-${childSeq}`;
              const tid = `t-${turnSeq}`;
              replies.set(tid, `Plan\nFACTORY_UX_DESIGN ${repo.headOid}`);
              ux.accepted({
                threadId: activeChildId,
                turnId: tid,
                origin: makeOrigin(repo.cwd, repo.branch),
                model: FACTORY_UX_MODEL,
                reasoningEffort: FACTORY_UX_REASONING_EFFORT,
              });
              await ux.ended({ backend: "claude", threadId: activeChildId, turnId: tid, status: "completed" });
            } else if (op.kind === "review") {
              const tid = `t-${++turnSeq}`;
              replies.set(tid, `Clear\nFACTORY_UX_CLEAR ${repo.headOid}`);
              ux.accepted({
                threadId: activeChildId,
                turnId: tid,
                origin: makeOrigin(repo.cwd, repo.branch),
                model: FACTORY_UX_MODEL,
                reasoningEffort: FACTORY_UX_REASONING_EFFORT,
              });
              await ux.ended({ backend: "claude", threadId: activeChildId, turnId: tid, status: "completed" });
            } else if (op.kind === "wrong_design_marker") {
              const tid = `t-${++turnSeq}`;
              replies.set(tid, `Oops\nFACTORY_UX_DESIGN ${repo.headOid}`);
              ux.accepted({
                threadId: activeChildId,
                turnId: tid,
                origin: makeOrigin(repo.cwd, repo.branch),
                model: FACTORY_UX_MODEL,
                reasoningEffort: FACTORY_UX_REASONING_EFFORT,
              });
              await ux.ended({ backend: "claude", threadId: activeChildId, turnId: tid, status: "completed" });
            } else if (op.kind === "restart") {
              const item = makeLocalItem({ repo, policy });
              const action = await ux.inspect(item);
              if (action?.kind === "restart_design" && action.restartBaselineOid) {
                await ux.runAction(item, {
                  action: "restart_baseline",
                  projectKey: item.projectKey,
                  backend: item.backend,
                  threadId: item.threadId,
                  restartConsent: {
                    headOid: action.headOid,
                    baseOid: action.baseOid,
                    policyKey: action.policyKey,
                    baselineOid: action.restartBaselineOid,
                  },
                });
              }
            }

            // Differential oracle check whenever the branch has work ahead of base.
            if (repo.headOid !== repo.baseOid) {
              const item = makeLocalItem({ repo, policy });
              const uiAction = await ux.inspect(item);
              let gateBlocked = false;
              try {
                await ux.ux(makeLaunchInput(item, repo));
              } catch {
                gateBlocked = true;
              }
              expect(Boolean(uiAction)).toBe(gateBlocked);
            }
          }
        },
      ),
      { numRuns: dstRunCount(5) },
    );
  });
});

describe("Factory UX scaling audit", () => {
  it("avoids O(N*R) Git subprocess storms on repeated and concurrent Factory refreshes and skips non-PR-Late hasUxState", async () => {
    const dir = makeEvidenceDir();
    const repos = new Map<string, SyntheticGitRepo>();
    const threadCount = 12;
    const threads: NavigationThreadSummary[] = [];

    for (let i = 0; i < threadCount; i += 1) {
      const cwd = `/synthetic/scale-${i}`;
      const repo = new SyntheticGitRepo(cwd);
      repo.branch = `feat/ux-${i}`;
      repo.commitFile("src/components/Panel.tsx", `export const P${i} = ${i};`);
      repos.set(cwd, repo);
      threads.push({
        id: `t-${i}`,
        source: "codex",
        title: `Thread ${i}`,
        updatedAt: 1000 + i,
        projectKey: `directory:${cwd}`,
        linkedDirectories: [{ path: cwd, worktreePath: cwd, gitBranch: repo.branch }],
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 1,
          headCommit: repo.headOid,
          baseBranch: "main",
          baseTipCommit: repo.baseOid,
          baseAheadCommitCount: 1,
          baseBehindCommitCount: 0,
          isBehindBase: false,
        },
      } as NavigationThreadSummary);
    }

    // Add 10 non-PR-Late threads to ensure hasUxState is never called for them.
    for (let i = 0; i < 10; i += 1) {
      const cwd = `/synthetic/other-${i}`;
      threads.push({
        id: `other-${i}`,
        source: "codex",
        title: `Other ${i}`,
        updatedAt: 1000 + i,
        projectKey: `directory:${cwd}`,
        linkedDirectories: [{ path: cwd, worktreePath: cwd, gitBranch: `feat/other-${i}` }],
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 1,
          headCommit: "1".repeat(40),
          baseBranch: "main",
          baseTipCommit: "2".repeat(40),
          baseAheadCommitCount: 1,
          baseBehindCommitCount: 0,
          isBehindBase: false,
        },
      } as NavigationThreadSummary);
    }

    let totalGitCalls = 0;
    activeGitHandler = async (cwd, args) => {
      totalGitCalls += 1;
      const repo = repos.get(cwd);
      if (!repo) throw new Error(`Unknown synthetic repo ${cwd}`);
      return repo.run(cwd, args);
    };

    const ux = factoryLaunchUx(dir, async () => undefined);
    const hasUxStateSpy = vi.fn((ws: Parameters<typeof ux.hasState>[0]) => ux.hasState(ws));

    const library: FactoryWorkflowLibrarySnapshot = {
      workflows: [...BUILTIN_FACTORY_WORKFLOWS],
      snippets: [],
      assignments: Object.fromEntries(
        Array.from(repos.keys(), (cwd) => [
          `directory:${cwd}`,
          { workflowId: BUILTIN_PR_LATE_WORKFLOW_ID },
        ]),
      ),
    };

    const trackedProjectKeys = [
      ...Array.from(repos.keys(), (cwd) => `directory:${cwd}`),
      ...Array.from({ length: 10 }, (_, i) => `directory:/synthetic/other-${i}`),
    ];

    const collectOnce = () =>
      collectFactoryLocalItems(
        {
          listThreads: () => threads,
          hasActiveTurn: () => false,
          isLiveReviewRunning: () => false,
          iterateThreadReviews: () => [],
          readWorkflowRun: () => undefined,
          readWorkflowLibrary: () => library,
          readProjectAutopilotMode: () => "semi_auto",
          readLaunchBase: async (cwd) => {
            const repo = repos.get(cwd);
            if (!repo) return undefined;
            return {
              baseTipCommit: repo.baseOid,
              baseAheadCommitCount: repo.headOid === repo.baseOid ? 0 : 1,
              baseBehindCommitCount: 0,
            };
          },
          readHeadOid: (cwd) => repos.get(cwd)?.headOid ?? "1".repeat(40),
          projectLabel: (key) => key,
          hasUxState: hasUxStateSpy,
          inspectUx: ux.inspect,
          now: () => 2000,
        },
        trackedProjectKeys,
      );

    // Cold refresh: computes UX baseline once per PR Late thread.
    const first = await collectOnce();
    const coldGitCalls = totalGitCalls;
    expect(first.filter((entry) => entry.uxAction?.kind === "restart_design")).toHaveLength(threadCount);
    // hasUxState MUST NOT be called for the 10 non-PR-Late threads!
    expect(hasUxStateSpy).toHaveBeenCalledTimes(threadCount);

    // 4 warm refreshes with unchanged checkouts + records MUST spawn 0 additional Git calls!
    totalGitCalls = 0;
    for (let r = 0; r < 4; r += 1) {
      const next = await collectOnce();
      expect(next.filter((entry) => entry.uxAction?.kind === "restart_design")).toHaveLength(threadCount);
    }
    expect(totalGitCalls).toBe(0);
    expect(coldGitCalls).toBeGreaterThan(0);

    // Mutate ONE repo's HEAD -> only that single workspace re-evaluates!
    const targetRepo = repos.get("/synthetic/scale-0")!;
    targetRepo.commitFile("src/components/Panel.tsx", "updated");
    const targetThread = threads[0]!;
    targetThread.gitWorkingState!.headCommit = targetRepo.headOid;
    totalGitCalls = 0;
    const afterMutation = await collectOnce();
    expect(afterMutation.filter((entry) => entry.uxAction?.kind === "restart_design")).toHaveLength(threadCount);
    expect(totalGitCalls).toBeGreaterThan(0);
    expect(totalGitCalls).toBeLessThan(coldGitCalls / 2);

    // Concurrent overlapping inspect() calls on a fresh commit share ONE Git evaluation!
    targetRepo.commitFile("src/components/Panel.tsx", "concurrent-burst");
    targetThread.gitWorkingState!.headCommit = targetRepo.headOid;
    const singleCallsBefore = totalGitCalls;
    const burstItem = makeLocalItem({ repo: targetRepo, policy: "auto", threadId: "t-0" });
    const burstResults = await Promise.all(Array.from({ length: 6 }, () => ux.inspect(burstItem)));
    const burstGitCalls = totalGitCalls - singleCallsBefore;
    expect(burstResults.every((res) => res?.kind === "restart_design")).toBe(true);
    // 1 merge-base + 1 diff + 1 rev-list --count = 3 calls total across 6 concurrent callers (not 18!).
    expect(burstGitCalls).toBeLessThanOrEqual(4);
  });

  it("matches #6075 backend x policy matrix (Claude auto self-designs; Antigravity, Codex, and Claude required still need a child)", async () => {
    const repo = new SyntheticGitRepo("/synthetic/backend-policy-matrix");
    activeGitHandler = (cwd, args) => repo.run(cwd, args);
    repo.commitFile("src/components/Dialog.tsx", "export const Dialog = () => null;");
    const dir = makeEvidenceDir();
    const ux = factoryLaunchUx(dir, async () => undefined);

    const backends = ["claude", "codex", "acp:antigravity"] as const;
    const policies = ["auto", "required", "off"] as const;

    for (const backend of backends) {
      for (const policy of policies) {
        const item = makeLocalItem({ repo, policy: policy === "off" ? "auto" : policy });
        item.backend = backend;
        item.key = `thread:${backend}:${item.threadId}`;
        item.threadRef = `pwragent://thread/${item.threadId}?backend=${backend}`;
        item.plan = item.plan.map((row) =>
          row.step.id === "investigate" ? { ...row, step: { ...row.step, uxReview: policy } } : row,
        );

        const expectedNeedsChild = policy === "required" || (policy === "auto" && backend !== "claude");
        const inspected = await ux.inspect(item);
        expect(Boolean(inspected), `${backend} ${policy} inspect`).toBe(expectedNeedsChild);

        let gateBlocked = false;
        try {
          await ux.ux(makeLaunchInput(item, repo));
        } catch {
          gateBlocked = true;
        }
        expect(gateBlocked, `${backend} ${policy} gate`).toBe(expectedNeedsChild);

        if (!expectedNeedsChild) {
          const ports: FactoryLaunchUxHandoffPorts = {
            confirmParent: async () => {},
            confirmChild: async () => makeOrigin(repo.cwd, repo.branch),
            startDesignChild: vi.fn(async () => ({ threadId: "never", turnId: "never" })),
            startReviewTurn: vi.fn(async () => ({ turnId: "never" })),
          };
          await expect(executeFactoryLaunchUxAction({
            item,
            request: {
              action: "start_design",
              projectKey: item.projectKey,
              backend,
              threadId: item.threadId,
              approval: { headOid: repo.headOid, baseOid: repo.baseOid, policyKey: item.policyKey! },
            },
            readRecord: () => undefined,
            writeRecord: () => {},
            recordAccepted: () => {},
            ports,
            git: (cwd, args) => repo.run(cwd, args),
          })).rejects.toThrow();
          expect(ports.startDesignChild).not.toHaveBeenCalled();
        }
      }
    }
  });
});
