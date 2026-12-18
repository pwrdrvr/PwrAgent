import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FACTORY_PR_LATE_SKILLS, type FactoryLocalItem, type FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { createFactoryLaunchReview } from "../factory/factory-launch-review";
import type { LaunchReviewPorts } from "../factory/factory-launch-review-ports";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const headOid = "1".repeat(40);
const baseOid = "2".repeat(40);
const fixed = "3".repeat(40);
const identity = { backend: "codex" as const, threadId: "implementer" };
const technique = { command: "pnpm test", result: "passed" };
function report(head = headOid, extra = {}) {
  return "FACTORY_EVIDENCE " + JSON.stringify({
    model: technique, simulation: technique, scaling: { notApplicable: "No growing input" },
    headOid: head, commits: [], regressions: [], verified: [], ...extra,
  });
}

function fixture(kind: "prompt" | "review" = "review") {
  const directory = mkdtempSync(join(tmpdir(), "launch-review-"));
  directories.push(directory);
  const input: FactoryLaunchInput = {
    ...identity, claimId: "owner-claim", baseOid, headOid, baseBranch: "main", branch: "topic",
    projectKey: "directory:/repo", ownerProjectKey: "directory:/repo", worktreePath: "/work",
    policyKey: "policy", planDigest: "plan", openPrAuthority: "ask", resume: false, authorize: vi.fn(async () => {}),
    step: { id: kind === "prompt" ? "investigate" : "review", label: kind, gate: "auto", kind },
    automation: {
      mode: "live", paused: false, excludedThreadRefs: [], spendUsd: 10, mergeAuthority: "observe", repairAuthority: "ask",
      models: { investigation: "gpt-6", review: "gpt-6", repair: "gpt-6" },
    },
    item: { threadRef: "codex:implementer" } as FactoryLocalItem,
  };
  const review: ThreadReview = {
    ...identity, origin: "automatic", sourceKey: "managed-review:r:result", id: "review-id",
    title: "Review", status: "open", items: [{ id: "finding", status: "open", title: "Fix sorting", createdAt: 0, updatedAt: 0 }],
    createdAt: 0, updatedAt: 0,
  };
  const entry = {
    type: "review", id: review.sourceKey, review: "Review", turn: { id: "r", status: "completed" },
    reviewer: { backend: "codex", model: "gpt-6" },
    context: { workspacePath: "/work", gitBranch: "topic", baseBranch: baseOid, headCommit: headOid, baseCommit: baseOid },
    output: { overall_correctness: "patch is incorrect", overall_explanation: "Sorting", findings: [{}] },
  } as AppServerThreadReviewEntry;
  let turns = 0;
  const ports: LaunchReviewPorts = {
    evidenceDir: directory, inspect: async () => baseOid, verifySignedRange: vi.fn(async () => {}),
    maxTurnUsd: () => 1, reserveSpend: vi.fn(async () => async () => {}),
    savedPrompt: () => "Run my saved investigation", listSkills: async () => FACTORY_PR_LATE_SKILLS.map((name) => ({ name })),
    startTurn: vi.fn(async () => ({ turnId: "work-" + ++turns })),
    startReview: vi.fn(async () => ({ ...identity, turnId: "r", reviewThreadId: "child" })),
    readReview: async () => ({ entry, review }), readTurn: async () => ({ status: "completed", text: report() }),
  };
  const owner = () => createFactoryLaunchReview(ports);
  const resume = async () => owner().advance({ ...input, resume: true });
  return { input, review, entry, ports, owner, resume };
}

it.each(FACTORY_PR_LATE_SKILLS)("blocks the saved prompt before spending when %s is missing on the owner", async (missing) => {
  const { ports, owner, input } = fixture("prompt");
  ports.listSkills = async () => FACTORY_PR_LATE_SKILLS.map((name) => ({ name, enabled: name !== missing }))
    .concat({ name: "ge-scaling-audit", enabled: false });
  expect(await owner().advance(input)).toMatchObject({ status: "blocked", reason: expect.stringContaining(missing) });
  expect(ports.startTurn).not.toHaveBeenCalled();
  expect(ports.reserveSpend).not.toHaveBeenCalled();
});

it("runs the saved prompt once in the exact worktree and refuses an incomplete technique report", async () => {
  const { input, ports, owner, resume } = fixture("prompt");
  expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "work-1" });
  const prompt = vi.mocked(ports.startTurn).mock.calls[0]![1].prompt;
  for (const phrase of ["Run my saved investigation", "/work", "No push", ...FACTORY_PR_LATE_SKILLS]) {
    expect(prompt).toContain(phrase);
  }
  ports.readTurn = async () => ({ status: "completed", text: report(headOid, { simulation: undefined }) });
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.startTurn).toHaveBeenCalledTimes(1);
});

it("scopes terminal redelivery to the actual turn and remembers failure across restart", async () => {
  const { input, owner, resume } = fixture("prompt");
  await owner().advance(input);
  owner().onTerminal({ ...identity, turnId: "stale", status: "completed" });
  owner().onTerminal({ ...identity, turnId: "work-1", status: "failed" });
  owner().onTerminal({ ...identity, turnId: "work-1", status: "completed" });
  expect(await resume()).toMatchObject({ status: "blocked", reason: expect.stringContaining("failed") });
});

it("blocks an uncertain dispatch on restart instead of buying a second turn", async () => {
  const { input, owner, resume, ports } = fixture();
  vi.mocked(ports.startReview).mockRejectedValue(new Error("lost acceptance"));
  expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.startReview).toHaveBeenCalledTimes(1);
});

it("pins the managed review and routes at most two fresh repair turns to the actual implementer", async () => {
  const { input, owner, resume, ports, review } = fixture();
  await owner().advance(input);
  expect(ports.startReview).toHaveBeenCalledWith(input, expect.objectContaining({
    ...identity, cwd: "/work", runMode: "pwragent-sub-agent", afterReview: "auto-fix", target: { type: "baseBranch", branch: baseOid },
  }));
  expect(await resume()).toMatchObject({ status: "running", turnId: "work-1" });
  expect(await resume()).toMatchObject({ status: "running", turnId: "work-2" });
  expect(await resume()).toMatchObject({ status: "blocked", reason: expect.stringContaining("2/2") });
  expect(ports.startReview).toHaveBeenCalledTimes(1);
  expect(ports.startTurn).toHaveBeenCalledTimes(2);
  expect(ports.startTurn).toHaveBeenCalledWith(expect.objectContaining(identity), expect.objectContaining({ repair: review }));
  expect(review.items[0]!.status).toBe("open");
});

it("rechecks actual settlement and all signed fixes through the verified head before publication", async () => {
  const { input, owner, resume, ports, review } = fixture();
  await owner().advance(input);
  await resume();
  review.status = "handled";
  const finding = review.items[0]!;
  finding.status = "addressed";
  finding.resolution = { actor: "agent", at: 1, note: "Fixed sorting" };
  input.headOid = review.fixedThroughCommit = fixed;
  ports.readTurn = async () => ({ status: "completed", text: report(fixed, {
    commits: [fixed], regressions: [{ name: "sort", red: "unstable order", green: "stable" }], verified: ["finding"],
  }) });
  const done = await resume();
  expect(done).toMatchObject({
    status: "completed", investigation: { stepId: "investigate", headOid: fixed },
    evidence: { reviewId: review.id, headOid: fixed, reviewedHeadOid: fixed, turnId: "r" },
  });
  if (done.status !== "completed") throw new Error("Missing completion");
  input.item.run = { done: [done.evidence] } as FactoryWorkflowRun;
  input.step = { ...input.step, id: "open_pr", kind: "open_pr" };
  await owner().validate(input);
  expect(ports.verifySignedRange).toHaveBeenCalledTimes(2);
  finding.status = "declined";
  await expect(owner().validate(input)).rejects.toThrow(/finding/);
});

it("stops stale, unrelated or inconclusive reviews before issuing repairs", async () => {
  const { input, owner, entry, ports, resume } = fixture();
  await owner().advance(input);
  entry.context!.headCommit = fixed;
  expect(await resume()).toMatchObject({ status: "blocked" });
  entry.context!.headCommit = headOid;
  input.baseOid = fixed;
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.startTurn).not.toHaveBeenCalled();
});

it("admits one charged turn and one skill lookup per owner for racing wakes of the same claim", async () => {
  const { input, ports, owner } = fixture("prompt");
  const skills = vi.spyOn(ports, "listSkills");
  const worker = owner();
  await Promise.all([worker.advance(input), worker.advance(input), owner().advance(input)]);
  expect(skills).toHaveBeenCalledTimes(2);
  expect(ports.reserveSpend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "investigation" }));
  expect(ports.startTurn).toHaveBeenCalledTimes(1);
});

it("does not auto-fix in a non-independent child or with a missing cost bound", async () => {
  const { input, ports, owner, resume } = fixture();
  ports.maxTurnUsd = () => undefined;
  expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
  expect(ports.reserveSpend).not.toHaveBeenCalled();
  ports.maxTurnUsd = () => 0;
  ports.startReview = async () => ({ ...identity, turnId: "r", reviewThreadId: identity.threadId });
  expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.startTurn).not.toHaveBeenCalled();
});
