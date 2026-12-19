import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  BUILTIN_LOCAL_DELIVERY_WORKFLOW_ID,
  type FactoryLocalItem,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";
import { factoryWorkflowLibraryEdits, readFactoryWorkflowLibrary } from "../settings/factory-workflow-config";
import { advanceFactoryLocalStep, collectFactoryProjectSkills, recordFactoryAutomaticWorkflowFailure } from "../factory/factory-local-threads";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("Factory workflow storage, config persistence, and skill discovery", () => {
  it("writes one workflow receipt each for successful local verification and landing", async () => {
    const previous = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-local-delivery-budget-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
      else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
      db.close();
      await rm(dir, { recursive: true, force: true });
    });
    const store = new SqliteFactoryWorkflowRunStore(db);
    const headOid = "b".repeat(40);
    const baseOid = "a".repeat(40);
    const proof = { headOid, baseOid };
    const projectKey = "directory:/contrived/fixture";
    const request = { backend: "codex" as const, threadId: "local", projectKey };
    const verify = { phase: "pre_pr", status: "current", step: { id: "verify", kind: "verify", label: "Verify", gate: "auto" } } as const;
    const land = { phase: "pre_pr", status: "current", step: { id: "land_local", kind: "land_local", label: "Land locally", gate: "ask" } } as const;
    let nextStep: FactoryLocalItem["plan"][number] = verify;
    const item: FactoryLocalItem = {
      ...request, key: "thread:codex:local", projectLabel: "Fixture", threadRef: "pwragent://thread/local", title: "Deliver work",
      detached: false, baseBranch: "main", headOid, agentRunning: false, lastActivityAt: 0,
      git: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1, baseTipCommit: baseOid },
      review: { status: "clean", open: 0, rounds: 1, reviewedHeadOid: headOid, baseOid },
      workflowId: BUILTIN_LOCAL_DELIVERY_WORKFLOW_ID, workflowName: "Local delivery", prMode: "local", plan: [verify, land], badges: [],
      disposition: { lane: "needs_you", reasonRank: 1, pill: "Verify", pillKind: "decision", reasonLine: "Verify", auto: false, nextStep: verify },
    };
    const unexpected = async (): Promise<never> => { throw new Error("Unexpected workflow step"); };
    const ports: Parameters<typeof advanceFactoryLocalStep>[0] = {
      readLocalItem: async () => ({ ...item, disposition: { ...item.disposition, nextStep } }),
      readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: {} }),
      readWorkflowRun: (backend, threadId) => store.get(backend, threadId),
      saveWorkflowRun: (run) => { store.upsert(run); },
      listProjectSkills: unexpected, submitThreadReply: unexpected, startManagedReview: unexpected,
      declineOpenReviewFindings: unexpected, openLocalPullRequest: unexpected,
      verifyLocal: async () => proof, landLocal: async () => headOid,
    };
    const { writes } = await measureSqliteWrites(async () => {
      await advanceFactoryLocalStep(ports, { ...request, stepId: "verify" });
      nextStep = land;
      await advanceFactoryLocalStep(ports, { ...request, stepId: "land_local", landing: { ...proof, method: "fast_forward" } });
      expect(store.get("codex", "local")?.done.map((step) => step.baseOid)).toEqual([baseOid, baseOid]);
    });
    expect(writes.commits).toBe(2);
    expectSqliteWriteBudget({ scenario: "factory-local-delivery-receipts", note: "One commit each for Verify and Land locally. Reads write nothing.", writes });

    const failedItem = { ...item, threadId: "automatic" };
    const { writes: failureWrites } = await measureSqliteWrites(() => {
      recordFactoryAutomaticWorkflowFailure(ports, failedItem, verify.step, 1);
      recordFactoryAutomaticWorkflowFailure(ports, failedItem, verify.step, 2);
      expect(store.get("codex", "automatic")?.failed).toMatchObject({ headOid, stepId: verify.step.id, at: 1 });
    });
    expect(failureWrites.commits).toBe(1);
    expectSqliteWriteBudget({ scenario: "factory-automatic-workflow-failure", note: "One commit for a failed step at a head, including duplicate delivery of the failure.", writes: failureWrites });
  });

  it("keeps factory_workflow_runs writes bounded with zero writes on reads and duplicate upserts", async () => {
    const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-workflow-run-budget-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
      else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    const store = new SqliteFactoryWorkflowRunStore(db);
    let clock = 1_796_000_000_000;

    const { writes } = await measureSqliteWrites(() => {
      // 0 commits: reads on empty table.
      expect(store.get("codex", "thr-1")).toBeUndefined();
      expect(store.list()).toEqual([]);

      // 1 commit: step started.
      const started: FactoryWorkflowRun = {
        backend: "codex",
        threadId: "thr-1",
        workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
        done: [],
        running: { stepId: "review", startedAt: ++clock },
        resumedGates: [],
        log: [{ at: clock, stepId: "review", stepLabel: "/review", event: "started", headOid: "abc1234" }],
        updatedAt: clock,
      };
      expect(store.upsert(started).changed).toBe(true);

      // 0 commits: identical no-op upsert.
      expect(store.upsert({ ...started, updatedAt: ++clock }).changed).toBe(false);

      // 1 commit: step passed with badge.
      const passed: FactoryWorkflowRun = {
        ...started,
        running: undefined,
        done: [{ stepId: "review", headOid: "abc1234", badge: "Reviewed", at: ++clock }],
        log: [
          ...(started.log ?? []),
          { at: clock, stepId: "review", stepLabel: "/review", event: "passed", headOid: "abc1234", badge: "Reviewed" },
        ],
        updatedAt: clock,
      };
      expect(store.upsert(passed).changed).toBe(true);

      // 1 commit: pause gate resumed.
      const resumed: FactoryWorkflowRun = {
        ...passed,
        resumedGates: [{ stepId: "review", headOid: "abc1234", at: ++clock }],
        updatedAt: clock,
      };
      expect(store.upsert(resumed).changed).toBe(true);

      // 1 commit: hold toggled on.
      const held: FactoryWorkflowRun = {
        ...resumed,
        heldUntil: clock + 3_600_000,
        updatedAt: ++clock,
      };
      expect(store.upsert(held).changed).toBe(true);

      // 0 commits: reads after writes.
      const loaded = store.get("codex", "thr-1");
      expect(loaded?.done).toHaveLength(1);
      expect(loaded?.resumedGates).toHaveLength(1);
      expect(store.list()).toHaveLength(1);
    });

    expect(writes.commits).toBe(4);
    expectSqliteWriteBudget({
      scenario: "factory-workflow-run-lifecycle",
      note: "Four commits across start, pass, gate resume, and hold; zero commits on reads and duplicate no-op upserts.",
      writes,
    });
  });

  it("round-trips workflow library, overrides, and scoped prompt snippets in config.toml while preserving comments", () => {
    const initialToml = `# Operator config comment
[factory]
require_exact_head_review = false

[[factory.projects]]
project_key = "directory:/Users/test/PwrAgnt"
autopilot_mode = "semi_auto"
tracked = true
`;
    const parsedInitial = parseTomlTables(initialToml, "config.toml");
    const snapshot: FactoryWorkflowLibrarySnapshot = {
      workflows: [
        {
          id: "pr-late-bh",
          name: "PR Late · Bug Hunt",
          builtin: false,
          revision: 2,
          steps: [
            ...BUILTIN_FACTORY_WORKFLOWS[1]!.steps.slice(0, 2),
            {
              id: "bh",
              kind: "prompt",
              label: "Bug Hunt & Scaling",
              badge: "Audited",
              gate: "pause",
              enabled: true,
              when: "always",
              snippetId: "bug-hunt-scaling",
            },
            ...BUILTIN_FACTORY_WORKFLOWS[1]!.steps.slice(2),
          ],
        },
      ],
      snippets: [
        {
          id: "bug-hunt-scaling",
          name: "Bug Hunt & Scaling Audit",
          scope: "profile",
          revision: 1,
          text: "Use [$model-based-bug-hunt](.agents/skills/model-based-bug-hunt/SKILL.md) now.",
        },
        {
          id: "bug-hunt-scaling",
          name: "Bug Hunt & Scaling Audit",
          scope: "directory:/Users/test/PwrAgnt",
          revision: 2,
          text: "Use [$model-based-bug-hunt](.agents/skills/model-based-bug-hunt/SKILL.md) and [$pwragent-scaling-audit](.agents/skills/pwragent-scaling-audit/SKILL.md).",
        },
      ],
      assignments: {
        "directory:/Users/test/PwrAgnt": {
          workflowId: "pr-late-bh",
        },
      },
    };

    const edits = factoryWorkflowLibraryEdits(parsedInitial.factory, snapshot);
    const nextToml = applyTomlEdits(initialToml, edits);
    expect(nextToml).toContain("# Operator config comment");
    expect(nextToml).toContain('autopilot_mode = "semi_auto"');

    const reparsed = readFactoryWorkflowLibrary(parseTomlTables(nextToml, "config.toml").factory);
    expect(reparsed.workflows).toHaveLength(1);
    expect(reparsed.workflows[0]?.steps.map((step) => step.id)).toEqual(["commit", "investigate", "bh", "review", "rebase", "verify", "open_pr"]);
    expect(reparsed.workflows[0]?.steps[1]?.text).toBe(BUILTIN_FACTORY_WORKFLOWS[1]!.steps[1]!.text);
    expect(reparsed.snippets).toHaveLength(2);
    expect(reparsed.assignments["directory:/Users/test/PwrAgnt"]?.workflowId).toBe("pr-late-bh");
  });

  it("collectFactoryProjectSkills scans repo .agents/skills and merges cross-harness catalogs", async () => {
    const repoDir = await mkdtemp(path.join(tmpdir(), "pwragent-skills-repo-"));
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));
    await mkdir(path.join(repoDir, ".agents/skills/model-based-bug-hunt"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".agents/skills/model-based-bug-hunt/SKILL.md"),
      "---\nname: model-based-bug-hunt\ndescription: Hunt bugs with MBT\n---\nBody\n",
      "utf8",
    );

    const result = await collectFactoryProjectSkills(
      {
        configuredHarnesses: () => ["codex", "claude", "acp:antigravity"],
        listBackendSkills: async (backend) => {
          if (backend === "codex") {
            return [
              { name: "simplify", description: "Simplify changed code", path: "/Users/test/.codex/skills/simplify/SKILL.md", enabled: true },
            ];
          }
          if (backend === "claude") {
            return [
              { name: "simplify", description: "Simplify changed code", path: "/Users/test/.claude/skills/simplify/SKILL.md", enabled: true },
            ];
          }
          return [];
        },
      },
      `directory:${repoDir}`,
      repoDir,
    );

    expect(result.configuredHarnesses).toEqual(["codex", "claude", "acp:antigravity"]);
    const mbt = result.skills.find((s) => s.name === "model-based-bug-hunt");
    expect(mbt?.origin).toBe("repo");
    expect(mbt?.path).toBe(".agents/skills/model-based-bug-hunt/SKILL.md");
    expect(mbt?.missingHarnesses).toEqual([]);

    const simplify = result.skills.find((s) => s.name === "simplify");
    expect(simplify?.missingHarnesses).toEqual(["acp:antigravity"]);
    expect(simplify?.sources).toBe(2);
  });
});
