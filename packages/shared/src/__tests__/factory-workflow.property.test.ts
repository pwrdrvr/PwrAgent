import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_EARLY_WORKFLOW_ID,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  carryBadgesAcrossRebase,
  dedupeProjectSkills,
  deriveLocalPrePrPlan,
  derivePostPrWorkflowPlan,
  disposeLocalThread,
  factoryPrModeOf,
  factoryOpenPrAuthority,
  formatWorkflowBadgeChecklist,
  inspectOpenPrNowOverride,
  isFactoryLocalThread,
  normalizeWorkflowSteps,
  resolveEffectiveProjectWorkflow,
  resolvePromptSnippet,
  resolveWorkflowPromptSkills,
  withProjectOpenPrAuthority,
  type FactoryProjectSkillCatalogEntry,
  type FactoryPromptSnippet,
  type FactoryWorkflow,
  type FactoryWorkflowCompletedStep,
  type FactoryWorkflowRun,
  type FactoryWorkflowStep,
} from "../factory-workflow";

const stepKindArb = fc.constantFrom("review", "prompt", "rebase") as fc.Arbitrary<"review" | "prompt" | "rebase">;
const gateArb = fc.constantFrom("auto", "pause") as fc.Arbitrary<"auto" | "pause">;
const modeArb = fc.constantFrom("off", "observe", "semi_auto", "enforce") as fc.Arbitrary<
  "off" | "observe" | "semi_auto" | "enforce"
>;

const middleStepArb: fc.Arbitrary<FactoryWorkflowStep> = fc.record({
  id: fc.stringMatching(/^[a-z][a-z0-9_-]{1,12}$/),
  kind: stepKindArb,
  label: fc.string({ minLength: 1, maxLength: 24 }),
  badge: fc.option(fc.string({ minLength: 1, maxLength: 18 }), { nil: undefined }),
  gate: gateArb,
  enabled: fc.boolean(),
  when: fc.constantFrom("always", "logic") as fc.Arbitrary<"always" | "logic">,
  text: fc.constant("Run checks"),
  resolveFindings: fc.boolean(),
  fixRounds: fc.integer({ min: 1, max: 3 }),
});

describe("factory-workflow properties", () => {
  it("isFactoryLocalThread excludes threads with open PRs or zero local work", () => {
    const tracked = new Set(["directory:/repo/a"]);
    fc.assert(
      fc.property(
        fc.record({
          projectKey: fc.constantFrom("directory:/repo/a", "directory:/repo/b", undefined),
          archivedAt: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: undefined }),
          settledAt: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: undefined }),
          hasGitDirectory: fc.boolean(),
          hasOpenPr: fc.boolean(),
          dirtyFiles: fc.integer({ min: 0, max: 5 }),
          untrackedFiles: fc.integer({ min: 0, max: 5 }),
          baseAheadCommitCount: fc.integer({ min: 0, max: 5 }),
          unpushedCommits: fc.integer({ min: 0, max: 5 }),
        }),
        (sample) => {
          const result = isFactoryLocalThread(
            {
              projectKey: sample.projectKey,
              archivedAt: sample.archivedAt,
              settledAt: sample.settledAt,
              hasGitDirectory: sample.hasGitDirectory,
              hasOpenPr: sample.hasOpenPr,
              gitWorkingState: {
                dirtyFiles: sample.dirtyFiles,
                untrackedFiles: sample.untrackedFiles,
                baseAheadCommitCount: sample.baseAheadCommitCount,
                unpushedCommits: sample.unpushedCommits,
              },
            },
            tracked,
          );
          if (sample.hasOpenPr) expect(result).toBe(false);
          if (sample.dirtyFiles + sample.untrackedFiles === 0
            && sample.baseAheadCommitCount === 0
            && sample.unpushedCommits === 0) {
            expect(result).toBe(false);
          }
          if (sample.archivedAt !== undefined || sample.settledAt !== undefined) {
            expect(result).toBe(false);
          }
          if (!sample.hasGitDirectory || sample.projectKey !== "directory:/repo/a") {
            expect(result).toBe(false);
          }
        },
      ),
    );
  });

  it("factoryPrModeOf is late iff an enabled review, prompt, or rebase precedes open_pr", () => {
    fc.assert(
      fc.property(
        fc.array(middleStepArb, { maxLength: 4 }),
        fc.array(middleStepArb, { maxLength: 4 }),
        (beforeOpenPr, afterOpenPr) => {
          const steps = normalizeWorkflowSteps([
            { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true },
            ...beforeOpenPr.map((step, i) => ({ ...step, id: `pre_${i}` })),
            { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
            ...afterOpenPr.map((step, i) => ({ ...step, id: `post_${i}` })),
          ]);
          const expectedLate = beforeOpenPr.some((step) => step.enabled !== false);
          expect(factoryPrModeOf(steps)).toBe(expectedLate ? "late" : "early");
        },
      ),
    );
  });

  it("deriveLocalPrePrPlan enforces monotonic completion, single next step, and badge freshness", () => {
    fc.assert(
      fc.property(
        fc.array(middleStepArb, { maxLength: 5 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 3 }),
        fc.constantFrom("aaaa111", "bbbb222"),
        fc.constantFrom("aaaa111", "bbbb222"),
        fc.boolean(),
        (middle, agentRunning, dirtyFiles, ahead, behind, headOid, doneHeadOid, openPrAuto) => {
          const steps = normalizeWorkflowSteps([
            { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true },
            ...middle.map((step, i) => ({ ...step, id: `step_${i}` })),
            { id: "open_pr", kind: "open_pr", label: "Open PR", gate: openPrAuto ? "auto" : "ask", enabled: true },
          ]);
          const done: FactoryWorkflowCompletedStep[] = steps
            .filter((step) => step.kind === "review" || step.kind === "prompt")
            .map((step) => ({
              stepId: step.id,
              headOid: doneHeadOid,
              badge: step.badge,
              at: 1000,
            }));
          const run: FactoryWorkflowRun = {
            threadId: "t1",
            backend: "codex",
            workflowId: "custom",
            done,
            resumedGates: [],
            updatedAt: 1000,
          };
          const { plan, badges } = deriveLocalPrePrPlan(
            {
              headOid,
              agentRunning,
              git: {
                dirtyFiles,
                dirtyAdditions: dirtyFiles * 10,
                dirtyDeletions: 0,
                untrackedFiles: 0,
                unpushedCommits: ahead,
                baseAheadCommitCount: ahead,
                baseBehindCommitCount: behind,
                isBehindBase: behind > 0,
              },
              review: { status: "none", open: 0, rounds: 0 },
              changedFiles: ["apps/desktop/src/main/index.ts"],
            },
            steps,
            run,
          );

          // Invariant 1: No step after a non-done, non-skipped step is ever `done`.
          let seenNonComplete = false;
          let activeCount = 0;
          for (const entry of plan) {
            if (seenNonComplete) {
              expect(entry.status).toBe("pending");
            }
            if (entry.status !== "done" && entry.status !== "skipped" && entry.status !== "pending") {
              activeCount++;
              seenNonComplete = true;
            }
          }
          // Invariant 2: Exactly one active next step in pre-PR plan (open_pr is never done while local).
          expect(activeCount).toBe(1);

          // Invariant 3: A badge is fresh iff its head matches HEAD and tree is clean.
          const expectedFresh = doneHeadOid === headOid && dirtyFiles === 0;
          for (const badge of badges) {
            expect(badge.stale).toBe(!expectedFresh);
          }
        },
      ),
    );
  });

  it("disposeLocalThread respects off/observe, pause gates, and open_pr ask gate", () => {
    fc.assert(
      fc.property(
        modeArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (mode, gatePaused, gateResumed, openPrAsk) => {
          const steps = normalizeWorkflowSteps([
            { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true },
            { id: "cat", kind: "prompt", label: "Cat", badge: "CatOk", gate: gatePaused ? "pause" : "auto", enabled: true, text: "Run Cat" },
            { id: "dog", kind: "prompt", label: "Dog", badge: "DogOk", gate: "auto", enabled: true, text: "Run Dog" },
            { id: "open_pr", kind: "open_pr", label: "Open PR", gate: openPrAsk ? "ask" : "auto", enabled: true },
          ]);
          const run: FactoryWorkflowRun = {
            threadId: "t1",
            backend: "codex",
            workflowId: "w1",
            done: [{ stepId: "cat", headOid: "abc1234", badge: "CatOk", at: 1000 }],
            resumedGates: gateResumed ? [{ stepId: "cat", headOid: "abc1234", at: 1001 }] : [],
            updatedAt: 1001,
          };
          const { plan } = deriveLocalPrePrPlan(
            {
              headOid: "abc1234",
              agentRunning: false,
              git: {
                dirtyFiles: 0,
                dirtyAdditions: 0,
                dirtyDeletions: 0,
                untrackedFiles: 0,
                unpushedCommits: 2,
                baseAheadCommitCount: 2,
                baseBehindCommitCount: 0,
                isBehindBase: false,
              },
              review: { status: "none", open: 0, rounds: 0 },
              changedFiles: ["src/index.ts"],
            },
            steps,
            run,
          );
          const disposition = disposeLocalThread({
            plan,
            autopilotMode: mode,
            headOid: "abc1234",
            agentRunning: false,
            run,
          });

          if (mode === "off" || mode === "observe") {
            expect(disposition.auto).toBe(false);
          }
          if (gatePaused && !gateResumed && (mode === "semi_auto" || mode === "enforce")) {
            expect(disposition.auto).toBe(false);
            expect(disposition.pill).toBe("Paused");
            expect(disposition.lane).toBe("needs_you");
          }

          // Also verify open_pr ask gate never yields auto even when all prior steps are done.
          const allDoneRun: FactoryWorkflowRun = {
            ...run,
            done: [
              { stepId: "cat", headOid: "abc1234", badge: "CatOk", at: 1000 },
              { stepId: "dog", headOid: "abc1234", badge: "DogOk", at: 1002 },
            ],
            resumedGates: [{ stepId: "cat", headOid: "abc1234", at: 1001 }],
          };
          const readyPlan = deriveLocalPrePrPlan(
            {
              headOid: "abc1234",
              agentRunning: false,
              git: {
                dirtyFiles: 0,
                dirtyAdditions: 0,
                dirtyDeletions: 0,
                untrackedFiles: 0,
                unpushedCommits: 2,
                baseAheadCommitCount: 2,
                baseBehindCommitCount: 0,
                isBehindBase: false,
              },
              review: { status: "none", open: 0, rounds: 0 },
              changedFiles: ["src/index.ts"],
            },
            steps,
            allDoneRun,
          ).plan;
          const openPrDisposition = disposeLocalThread({
            plan: readyPlan,
            autopilotMode: mode,
            headOid: "abc1234",
            agentRunning: false,
            run: allDoneRun,
          });
          if (openPrAsk) {
            expect(openPrDisposition.auto).toBe(false);
          }
        },
      ),
    );
  });

  it("supports post-PR prompt steps (e.g. PR Early -> /review -> Cat -> Dog -> Frog)", () => {
    const steps = normalizeWorkflowSteps([
      { id: "commit", kind: "commit", label: "Commit", gate: "auto", enabled: true },
      { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "ask", enabled: true },
      { id: "review", kind: "review", label: "/review", badge: "Reviewed", gate: "auto", enabled: true },
      { id: "cat", kind: "prompt", label: "Cat", badge: "Cat", gate: "auto", enabled: true, text: "Do Cat" },
      { id: "dog", kind: "prompt", label: "Dog", badge: "Dog", gate: "pause", enabled: true, text: "Do Dog" },
      { id: "frog", kind: "prompt", label: "Frog", badge: "Frog", gate: "auto", enabled: true, text: "Do Frog" },
    ]);
    expect(factoryPrModeOf(steps)).toBe("early");

    const run: FactoryWorkflowRun = {
      threadId: "t1",
      backend: "codex",
      workflowId: "early-animals",
      done: [
        { stepId: "review", headOid: "deadbeef", badge: "Reviewed", at: 10 },
        { stepId: "cat", headOid: "deadbeef", badge: "Cat", at: 20 },
      ],
      resumedGates: [],
      updatedAt: 20,
    };
    const post = derivePostPrWorkflowPlan(
      {
        headOid: "deadbeef",
        agentRunning: false,
        review: { status: "clean", open: 0, rounds: 1, headOid: "deadbeef" },
        changedFiles: ["src/app.ts"],
      },
      steps,
      run,
    );
    expect(post.plan.map((p) => [p.step.id, p.status])).toEqual([
      ["review", "done"],
      ["cat", "done"],
      ["dog", "current"],
      ["frog", "pending"],
    ]);
    expect(post.badges.map((b) => [b.label, b.stale])).toEqual([
      ["Reviewed", false],
      ["Cat", false],
    ]);
  });

  it("carryBadgesAcrossRebase preserves badges iff every commit patch-id matches", () => {
    const done: FactoryWorkflowCompletedStep[] = [
      { stepId: "review", headOid: "old1111", badge: "Reviewed", at: 100 },
      { stepId: "bh", headOid: "old1111", badge: "Audited", at: 200 },
    ];
    const carried = carryBadgesAcrossRebase(done, "old1111", "new2222", ["p1", "p2"], ["p1", "p2"]);
    expect(carried.every((d) => d.headOid === "new2222")).toBe(true);

    const stale = carryBadgesAcrossRebase(done, "old1111", "new2222", ["p1", "p2"], ["p1", "p3"]);
    expect(stale.every((d) => d.headOid === "old1111")).toBe(true);

    expect(
      formatWorkflowBadgeChecklist(
        [
          { stepId: "review", stepLabel: "/review", label: "Reviewed", stale: false, headOid: "5aa0c4e123" },
          { stepId: "bh", stepLabel: "Bug Hunt", label: "Audited", stale: false, headOid: "5aa0c4e123" },
          { stepId: "old", stepLabel: "Old", label: "OldBadge", stale: true, headOid: "1111111" },
        ],
        "5aa0c4e123",
      ),
    ).toBe("- [x] Reviewed · Audited at `5aa0c4e`");
  });

  it("resolvePromptSnippet prefers project scope over profile scope and resolves workflow drift", () => {
    const snippets: FactoryPromptSnippet[] = [
      { id: "bh", name: "Bug Hunt", scope: "profile", text: "Profile prompt", revision: 1 },
      { id: "bh", name: "Bug Hunt", scope: "directory:/p1", text: "P1 prompt", revision: 2 },
    ];
    expect(resolvePromptSnippet("bh", "directory:/p1", snippets)?.text).toBe("P1 prompt");
    expect(resolvePromptSnippet("bh", "directory:/p2", snippets)?.text).toBe("Profile prompt");

    const custom: FactoryWorkflow = {
      id: "custom-1",
      name: "PR Late Custom",
      builtin: false,
      revision: 3,
      steps: BUILTIN_FACTORY_WORKFLOWS[1]!.steps,
    };
    const resolved = resolveEffectiveProjectWorkflow("directory:/p1", {
      workflows: [custom],
      snippets,
      assignments: {
        "directory:/p1": {
          workflowId: "custom-1",
          override: {
            basedOnRevision: 2,
            steps: BUILTIN_FACTORY_WORKFLOWS[0]!.steps,
          },
        },
      },
    });
    expect(resolved.source).toBe("customized");
    expect(resolved.libraryChangedSinceOverride).toBe(true);
    expect(resolved.prMode).toBe("early");
    expect(
      resolveEffectiveProjectWorkflow("directory:/unassigned", {
        workflows: [],
        snippets: [],
        assignments: {},
      }).workflowId,
    ).toBe(BUILTIN_PR_EARLY_WORKFLOW_ID);
  });

  it.each([false, true])("honors a profile Ask lock when the repo requests auto with draft=%s", (draft) => {
    const projectKey = "directory:/locked";
    const resolved = resolveEffectiveProjectWorkflow(projectKey, {
      workflows: [], snippets: [], assignments: { [projectKey]: { workflowId: BUILTIN_PR_EARLY_WORKFLOW_ID } },
    }, { steps: [{ id: "publish", kind: "open_pr", label: "Publish", gate: "auto", draft }] });
    expect(resolved.steps.find((step) => step.id === "publish")?.gate).toBe("ask");
  });

  it("keeps the effective Open PR authority at the lowest grant across the full matrix", () => {
    const authorities = ["ask", "auto_draft", "auto_ready"] as const;
    const projectKey = "directory:/matrix";
    for (const [profileIndex, profile] of authorities.entries()) {
      const library = withProjectOpenPrAuthority({ workflows: [], snippets: [], assignments: {} }, projectKey, profile);
      for (const [repoIndex, gate] of authorities.entries()) {
        const repoWorkflow = { steps: [{ id: "open_pr", kind: "open_pr" as const, label: "Open PR", gate }] };
        const resolved = resolveEffectiveProjectWorkflow(projectKey, library, repoWorkflow);
        expect(factoryOpenPrAuthority(resolved.steps.find((step) => step.kind === "open_pr"))).toBe(authorities[Math.min(profileIndex, repoIndex)]);
      }
    }
  });

  it("keeps mandatory local clearance steps when a repo workflow reuses their IDs", () => {
    const workflow = resolveEffectiveProjectWorkflow("directory:/local", { workflows: [], snippets: [], assignments: {} }, {
      steps: [{ id: "verify", kind: "prompt", label: "Custom prompt", gate: "auto" }],
    }, true);
    expect(workflow.steps.map((step) => step.kind)).toEqual(["commit", "verify", "review", "rebase", "land_local"]);
  });

  it("preserves the repo's manual draft preference and unrelated step gates under an Ask ceiling", () => {
    const projectKey = "directory:/ask";
    const library = withProjectOpenPrAuthority({ workflows: [], snippets: [], assignments: {} }, projectKey, "ask");
    const resolved = resolveEffectiveProjectWorkflow(projectKey, library, { steps: [
      { id: "review", kind: "review", label: "Review", gate: "auto" },
      { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "ask", draft: true },
    ] });
    expect(resolved.steps.find((step) => step.kind === "review")?.gate).toBe("auto");
    expect(resolved.steps.find((step) => step.kind === "open_pr")?.draft).toBe(true);
  });

  it("dedupeProjectSkills merges harnesses and prioritizes repo > user > builtin", () => {
    const entries: FactoryProjectSkillCatalogEntry[] = [
      {
        harness: "codex",
        name: "model-based-bug-hunt",
        path: "~/.codex/skills/model-based-bug-hunt/SKILL.md",
        origin: "user",
      },
      {
        harness: "claude",
        name: "Model-Based-Bug-Hunt",
        description: "Hunt bugs with MBT",
        path: ".agents/skills/model-based-bug-hunt/SKILL.md",
        origin: "repo",
      },
      {
        harness: "codex",
        name: "simplify",
        description: "Simplify diff",
        path: "~/.codex/skills/simplify/SKILL.md",
        origin: "user",
      },
      {
        harness: "claude",
        name: "simplify",
        path: "~/.claude/skills/simplify/SKILL.md",
        origin: "user",
      },
    ];
    const skills = dedupeProjectSkills(entries, ["codex", "claude", "acp:antigravity"]);
    expect(skills).toHaveLength(2);
    const mbt = skills.find((s) => s.name.toLowerCase() === "model-based-bug-hunt")!;
    expect(mbt.origin).toBe("repo");
    expect(mbt.path).toBe(".agents/skills/model-based-bug-hunt/SKILL.md");
    expect(mbt.sources).toBe(2);
    expect(mbt.missingHarnesses).toEqual([]);

    const simplify = skills.find((s) => s.name === "simplify")!;
    expect(simplify.harnesses).toEqual(["codex", "claude"]);
    expect(simplify.missingHarnesses).toEqual(["acp:antigravity"]);

    const rewritten = resolveWorkflowPromptSkills({
      text: "Use [$model-based-bug-hunt](.agents/skills/model-based-bug-hunt/SKILL.md) and [$simplify](~/.codex/skills/simplify/SKILL.md)",
      harness: "acp:antigravity",
      worktreeRoot: "/tmp/wt/PwrAgnt",
      availableSkills: skills,
    });
    expect(rewritten.text).toBe(
      "Use [$model-based-bug-hunt](/tmp/wt/PwrAgnt/.agents/skills/model-based-bug-hunt/SKILL.md) and $simplify",
    );
    expect(rewritten.warnings).toEqual(["$simplify is not available in acp:antigravity"]);
  });

  it("inspectOpenPrNowOverride flags confirmation when skipping a pause-gated step", () => {
    const steps = normalizeWorkflowSteps([
      ...BUILTIN_FACTORY_WORKFLOWS.find((w) => w.id === BUILTIN_PR_LATE_WORKFLOW_ID)!.steps.slice(0, 2),
      { id: "bh", kind: "prompt", label: "Bug Hunt", badge: "Audited", gate: "pause", enabled: true, text: "Hunt" },
      ...BUILTIN_FACTORY_WORKFLOWS.find((w) => w.id === BUILTIN_PR_LATE_WORKFLOW_ID)!.steps.slice(2),
    ]);
    const { plan } = deriveLocalPrePrPlan(
      {
        headOid: "aaa1111",
        agentRunning: false,
        git: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 1,
          baseAheadCommitCount: 1,
          baseBehindCommitCount: 1,
          isBehindBase: true,
        },
        review: { status: "none", open: 0, rounds: 0 },
      },
      steps,
    );
    const override = inspectOpenPrNowOverride(plan);
    expect(override.requiresConfirmation).toBe(true);
    expect(override.skippedPauseGates.map((s) => s.step.id)).toEqual(["bh"]);
  });
});
