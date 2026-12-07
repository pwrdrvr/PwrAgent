import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import { createDuplicateCandidateIndex, findDuplicateCandidates } from "@pwragent/owner-core/factory-autopilot-triage";
import {
  createDeliveryLoopIntakeTriager,
  createFactoryAutopilotIntake,
  type FactoryAutopilotIntakePorts,
} from "../factory/factory-autopilot-intake";
import { StateDb } from "../state/state-db";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makePolicy(mode: FactoryPolicy["autopilot"]["mode"]): FactoryPolicy {
  const base = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  return {
    ...base,
    autopilot: { ...base.autopilot, mode },
    intake: { label: "factory", linearTeam: "PWR", redMain: true },
  };
}

describe("createFactoryAutopilotIntake (Slice 4 intake & Jev triage)", () => {
  it("ingests labeled Linear/GitHub issues + red main, runs parallel Jev triage, writes labels in code only in enforce mode, and forces sensitive -> needs-human", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-intake-s4-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });
    const askJev = vi.fn<FactoryAutopilotIntakePorts["askJev"]>();
    const applyLabel = vi.fn<NonNullable<FactoryAutopilotIntakePorts["applyLabel"]>>(async () => {});
    const intake = createFactoryAutopilotIntake(engine, {
      askJev,
      applyLabel,
      now: () => ++clock,
    });

    const projectKey = "directory:/example/aster";
    const enforcePolicy = makePolicy("enforce");

    // 1. Ingest Linear + GitHub issues + red main CI run.
    const batch = intake.ingestBatch({
      projectKey,
      repository: "northwind-labs/Aster",
      policy: enforcePolicy,
      linearIssues: [
        { provider: "linear", id: "lin-1", referenceLabel: "PWR-101", title: "Fix cache TTL expiry", body: "Cache entries expire early", labels: ["factory"], teamKey: "PWR" },
        { provider: "linear", id: "lin-2", referenceLabel: "PWR-102", title: "Unlabeled issue", body: "Ignore me", labels: ["bug"], teamKey: "PWR" },
      ],
      githubIssues: [
        { provider: "github", id: "gh-50", referenceLabel: "#50", title: "Rotate OAuth token refresh", body: "OAuth refresh fails after 24h", labels: ["factory"], repositoryId: "repo-A", number: 50 },
      ],
      redMainRuns: [
        { repository: "northwind-labs/Aster", workflowName: "desktop-ci", runId: "ci-888", title: "Red main: desktop-ci" },
      ],
    });
    expect(batch.created).toHaveLength(3);

    // Repeat identical ingest batch -> 0 new runs created!
    const repeatBatch = intake.ingestBatch({
      projectKey,
      repository: "northwind-labs/Aster",
      policy: enforcePolicy,
      linearIssues: [
        { provider: "linear", id: "lin-1", referenceLabel: "PWR-101", title: "Fix cache TTL expiry", body: "Cache entries expire early", labels: ["factory"], teamKey: "PWR" },
      ],
      redMainRuns: [
        { repository: "northwind-labs/Aster", workflowName: "desktop-ci", runId: "ci-888", title: "Red main: desktop-ci" },
      ],
    });
    expect(repeatBatch.created).toHaveLength(0);

    const cacheRun = batch.created.find((run) => run.referenceLabel === "PWR-101")!;
    const oauthRun = batch.created.find((run) => run.referenceLabel === "#50")!;

    // 2. Triage PWR-101 as agent-ready with low spec_needed -> code writes "agent-ready" label & starts builder!
    askJev.mockResolvedValueOnce({
      route: { choice: "agent-ready", probabilities: { "agent-ready": 0.92, "needs-human": 0.05, unclear: 0.03 } },
      kind: { choice: "bug", probabilities: { bug: 0.94, chore: 0.06 } },
      sensitive: { choice: "none", probabilities: { none: 0.97, auth: 0.03 } },
      spec_needed: { value: 0.18 },
      answer_only: { value: 0.04 },
    });
    const cacheTriaged = await intake.triageIssueRun({
      projectKey,
      runId: cacheRun.id,
      issue: { id: "lin-1", referenceLabel: "PWR-101", title: "Fix cache TTL expiry", body: "Cache entries expire early" },
      existingIssues: [],
    });
    expect(cacheTriaged.run.triage?.route).toBe("agent-ready");
    expect(cacheTriaged.run.triage?.labelWritten).toBe("agent-ready");
    expect(cacheTriaged.run.triage?.probabilities.route?.["agent-ready"]).toBe(0.92);
    expect(cacheTriaged.run.stage).toBe("build");
    expect(cacheTriaged.effects.some((effect) => effect.kind === "start_builder")).toBe(true);
    expect(applyLabel).toHaveBeenCalledWith(expect.objectContaining({ label: "agent-ready" }));

    // 3. Triage #50 where Jev says route=agent-ready BUT sensitive=auth -> code overrides to needs-human!
    askJev.mockResolvedValueOnce({
      route: { choice: "agent-ready", probabilities: { "agent-ready": 0.78, "needs-human": 0.22 } },
      kind: { choice: "bug", probabilities: { bug: 0.85 } },
      sensitive: { choice: "auth", probabilities: { auth: 0.91, none: 0.09 } },
      spec_needed: { value: 0.2 },
      answer_only: { value: 0.02 },
    });
    const oauthTriaged = await intake.triageIssueRun({
      projectKey,
      runId: oauthRun.id,
      issue: { id: "gh-50", referenceLabel: "#50", title: "Rotate OAuth token refresh", body: "OAuth refresh fails after 24h" },
      existingIssues: [],
    });
    expect(oauthTriaged.run.triage?.route).toBe("needs-human");
    expect(oauthTriaged.run.triage?.rawRoute).toBe("agent-ready");
    expect(oauthTriaged.run.triage?.overriddenBySensitive).toBe(true);
    expect(oauthTriaged.run.status).toBe("needs_you");
    expect(oauthTriaged.effects).toEqual([]);
    expect(applyLabel).toHaveBeenLastCalledWith(expect.objectContaining({ label: "needs-human" }));
  });

  it("never writes labels or starts builders in observe mode", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-intake-obs-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });
    const applyLabel = vi.fn(async () => {});
    const intake = createFactoryAutopilotIntake(engine, {
      askJev: async () => ({
        route: { choice: "agent-ready", probabilities: { "agent-ready": 0.9 } },
        kind: { choice: "bug", probabilities: { bug: 0.9 } },
        sensitive: { choice: "none", probabilities: { none: 0.95 } },
        spec_needed: { value: 0.1 },
      }),
      applyLabel,
      now: () => ++clock,
    });

    const projectKey = "directory:/example/aster";
    const batch = intake.ingestBatch({
      projectKey,
      repository: "northwind-labs/Aster",
      policy: makePolicy("observe"),
      linearIssues: [
        { provider: "linear", id: "lin-9", referenceLabel: "PWR-109", title: "Observe issue", body: "Fix button", labels: ["factory"], teamKey: "PWR" },
      ],
    });
    const triaged = await intake.triageIssueRun({
      projectKey,
      runId: batch.created[0]!.id,
      issue: { id: "lin-9", referenceLabel: "PWR-109", title: "Observe issue", body: "Fix button" },
      existingIssues: [],
    });
    expect(applyLabel).not.toHaveBeenCalled();
    expect(triaged.effects).toEqual([]);
    expect(triaged.observeEntries.length).toBeGreaterThanOrEqual(1);
  });

  it("reuses a pre-tokenized duplicate index across batch triage with exact findDuplicateCandidates parity", async () => {
    const existing = Array.from({ length: 120 }, (_, i) => ({
      id: `iss-${i}`,
      key: `PWR-${i}`,
      title: `Fix retry queue worker backoff timeout in service ${i % 10}`,
      description: `Detailed report for service ${i} with stack trace tokens alpha beta gamma ${i % 5}`,
    }));

    const index = createDuplicateCandidateIndex(
      existing.map((entry) => ({ id: entry.key, title: entry.title, body: entry.description })),
    );
    const target = {
      id: existing[0]!.key,
      title: existing[0]!.title,
      body: existing[0]!.description,
    };
    const expected = findDuplicateCandidates(
      target,
      existing.map((entry) => ({ id: entry.key, title: entry.title, body: entry.description })),
    );
    expect(index.findCandidates(target)).toEqual(expected);

    const seenCandidateIds: string[][] = [];
    const triager = createDeliveryLoopIntakeTriager({
      askJev: async (request) => {
        seenCandidateIds.push(request.candidateIds);
        return {
          route: { choice: "agent-ready" },
          kind: { choice: "bug" },
          sensitive: { choice: "none" },
          spec_needed: { value: 0.1 },
          answer_only: { value: 0.1 },
        };
      },
      now: () => 1_790_000_000_000,
    });

    for (let k = 0; k < 10; k += 1) {
      const res = await triager.triageIssue({
        issue: existing[k]!,
        existingIssues: existing,
      });
      expect(res.decision.outcome).toBe("agent_ready");
    }
    expect(seenCandidateIds[0]).toEqual(expected.map((c) => c.id));
    expect(seenCandidateIds[0]).not.toContain(existing[0]!.key);
  });
});
