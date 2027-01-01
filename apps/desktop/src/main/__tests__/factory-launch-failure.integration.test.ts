import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { factoryLaunchCommands } from "../factory/factory-launch-checks";
import { createFactoryLaunchVerify } from "../factory/factory-launch-verify";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

const refusal = "PwrAgent does not automatically schedule another review after a review-fix or merge-conflict repair turn.";
const legacyMismatch = "Verification configuration differs from the trusted base.";
const mismatch = "This branch changes verification configuration.";

// A status question changes only turn eligibility. A failure belongs to the exact
// head, base and policy, even while the first visible plan step is Commit.
it.each([
  ["review", refusal],
  ["verify", mismatch],
  ["verify", legacyMismatch],
])("retains the %s failure through a busy turn and notifies the owner once (%s)", async (stepId, expectedReason) => {
  const { ports, item, setup, identity, projectKey, activity, errors, git, checkout } = automaticFixture();
  const original = structuredClone(setup);
  const evidenceDir = mkdtempSync(join(tmpdir(), "launch-failure-"));
  checkout.worktreePath = join(evidenceDir, "work");
  mkdirSync(checkout.worktreePath);
  const run = vi.fn();
  const verify = createFactoryLaunchVerify({ evidenceDir, checks: {
    prepare: async () => ({
      commands: factoryLaunchCommands({
        test: "test", lint: "lint", typecheck: "types", "lint:boundaries": "check",
      }, ["nested/package.json"], [], []),
      confirm: async () => {},
    }),
    run,
  } });
  const complete = ports.owner.advance;
  const attempt = vi.fn();
  ports.owner.advance = async input => {
    if (input.step.kind !== stepId) return complete(input);
    attempt();
    if (expectedReason === legacyMismatch) return { status: "blocked", reason: legacyMismatch };
    return stepId === "review" ? { status: "blocked", reason: refusal } : verify.advance(input);
  };
  const notify = vi.fn();
  ports.notifyFailure = notify;
  const external = vi.fn();
  const handler = createFactoryAgentToolsHandler({
    listProjects: async () => [{ key: projectKey, label: "Test", path: "/test/project" }],
    readLocalItems: async () => [item()], readProject: external,
    readPolicy: async () => defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: git.baseTipCommit, found: false }),
    readFocus: () => undefined, sendUiCommand: external, readGuards: external, resolveDecisionAuthority: external,
    invokeFactoryAssessment: external, dispatchFollowUp: external, mergePullRequest: external,
  });
  async function status() {
    const result = await handler({ operation: "read_factory_state", args: { projectKey }, context: { now: 100 } });
    if (!result.ok) throw new Error(result.error.message);
    return result.data as { queue: { prePr: unknown[]; needsYou: unknown[] }; lanes: Record<string, unknown[]> };
  }
  const owner = createFactoryAutomaticScheduler(ports);
  try {
    owner.request();
    await owner.drain();
    const reason = item().run?.failed?.reason;
    expect(reason).toContain(expectedReason);
    const step = stepId === "review" ? "/review" : "Verify";
    const operatorAction = stepId === "review"
      ? "Only the operator can request /review again. Once a non-repair operator turn finishes in the implementing thread, "
        + "check that the head still matches. In Factory, choose “Retry /review at aaaaaaaaaa”. Never retry automatically."
      : "Compare the verification configuration with the trusted base and resolve the difference before retrying. "
        + "In Factory, choose “Retry Verify at aaaaaaaaaa”.";
    const failure = { stepId, step, reason, operatorAction, headSha: checkout.headOid, baseSha: git.baseTipCommit };
    activity.agentRunning = true;
    owner.request();
    await owner.drain();
    const busy = await status();
    expect(busy.queue.prePr[0]).toMatchObject({
      agentRunning: true, failure, reason,
      nextStep: { id: "commit", status: "running", detail: "Waiting for the implementing turn to finish" },
    });
    expect(busy.lanes["Agents working"]).toEqual(busy.queue.prePr);
    activity.agentRunning = false;
    owner.request();
    await owner.drain();
    expect((await status()).queue.needsYou[0]).toMatchObject({
      agentRunning: false, failure, reason, nextStep: { id: stepId, status: "blocked" },
    });
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ owner: identity, detail: `${reason}\n${operatorAction}` }));
    expect(attempt).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(setup).toEqual(original);
    activity.agentRunning = true;
    git.baseTipCommit = "c".repeat(40);
    expect((await status()).queue.prePr[0]).not.toHaveProperty("failure");
    git.baseTipCommit = "b".repeat(40);
    checkout.headOid = "d".repeat(40);
    expect((await status()).queue.prePr[0]).not.toHaveProperty("failure");
    checkout.headOid = "a".repeat(40);
    const saved = item().run!;
    ports.store.compareAndSet(saved, { ...saved, failed: { ...saved.failed!, policyKey: "previous" } });
    expect((await status()).queue.prePr[0]).not.toHaveProperty("failure");
  } finally {
    owner.dispose();
    rmSync(evidenceDir, { recursive: true, force: true });
  }
});

it.each(["budget", "lost claim"])("does not announce a terminal failure for a %s", async condition => {
  const { ports, errors, item } = automaticFixture();
  const notify = vi.fn();
  ports.notifyFailure = notify;
  const complete = ports.owner.advance;
  ports.owner.advance = async input => {
    if (input.step.kind !== "review") return complete(input);
    if (condition === "budget") return { status: "deferred", until: 500, reason: "Daily limit" };
    const run = item().run!;
    ports.store.compareAndSet(run, { ...run, heldUntil: 500 });
    return { status: "blocked", reason: refusal };
  };
  const owner = createFactoryAutomaticScheduler(ports);
  owner.request();
  await owner.drain();
  owner.dispose();
  expect(errors).toEqual([]);
  expect(item().run?.heldUntil).toBe(500);
  expect(item().run?.failed).toBeUndefined();
  expect(notify).not.toHaveBeenCalled();
});
