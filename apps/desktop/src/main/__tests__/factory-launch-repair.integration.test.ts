import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { pushFactoryLaunchHead } from "../factory-launch-git";
import { createFactoryLaunchRecovery } from "../factory-launch-recovery";
import { createRecoveryClassifier } from "../factory-recovery-classifier";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import { factoryLaunchChecks } from "../factory/factory-launch-checks";
import { createFactoryLaunchVerify } from "../factory/factory-launch-verify";
import { createOpenAIDecisionsAgentToolsHandler } from "../openai-decisions/openai-decisions-runtime";
import { createFactoryRecoveryStorage } from "../storage/factory-recovery-storage";
import { StateDb } from "../state/state-db";
import { journeyRepository, journeySetup, runJourneyCheck } from "./helpers/factory-journey-project";
import { forge } from "./helpers/factory-recovery";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it.each([["transient"], ["regression"], ["shared"], ["regression", 9.99], ["regression", 9.6]] as const)(
  "binds %s recovery to the saved Agent, decision account and verified branch across replay (spent today: %s)",
  async (cause, spent?: number) => {
    // The ledger and the engine keep the clock they start with.
    const clock = spent ? vi.spyOn(Date, "now").mockReturnValue(Date.now()) : undefined;
    onTestFinished(() => clock?.mockRestore());
    const { tempDir, dbPath } = createTempStateDb("recovery-launch-");
    vi.stubEnv("PWRAGENT_HOME", tempDir);
    const db = StateDb.open(dbPath);
    let setup: ReturnType<typeof journeySetup> | undefined;
    const model = "jev-1.14";
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({
      model, answers: { cause: { choice: cause, probabilities: { [cause]: 1 } } },
    }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const project = journeyRepository(tempDir, ["topic"]);
      const { projectKey, base, branches, git, remote } = project;
      const branch = branches[0]!;
      const cwd = branch.worktreePath;
      git(cwd, "push", "origin", branch.threadId);
      setup = journeySetup(tempDir, projectKey, base, [branch.threadId], db);
      expect(await setup.assign("ask")).toMatchObject({ ok: true });
      await setup.enable(0.5);
      const owner = factoryLaunchAuthority({
        readSetup: setup.read, leaseHeld: () => true, store: new SqliteFactoryLaunchSpendStore(db),
        primaryRepository: async () => "example/test",
      });
      const apiKeyId = "fixture-v1";
      const settings = {
        resolveDecisionModelSettings: () => ({ jev: { model, apiKeyId } }),
        resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
        resolveOpenAIDecisionsApiKey: async () => undefined,
        resolveDecisionApiKey: async () => undefined,
        resolveDecisionApiKeyWithSource: async () => ({ value: "fixture", source: "vault" as const, apiKeyId }),
        hasDecisionApiKey: async () => true, hasOpenAIDecisionsApiKey: async () => false,
      };
      const decisions = createOpenAIDecisionsAgentToolsHandler({ settings, recordUsageLines: async () => {} });
      const verifier = createFactoryLaunchVerify({ evidenceDir: join(tempDir, "evidence"), checks: {
        ...factoryLaunchChecks, run: runJourneyCheck,
      } });
      const f = forge(cause === "regression" ? "AssertionError: empty stock" : undefined, { head: branch.head, base });
      if (cause === "shared") f.base.conclusion = "failure";
      const event = {
        ...f.event, projectKey, threadRef: setup.refs[0]!, threadId: branch.threadId,
        pr: { ...f.event.pr, headSha: branch.head, baseSha: base, headRefName: branch.threadId },
      };
      const attempts: string[] = [];
      const verificationErrors: string[] = [];
      const active = () => createFactoryLaunchRecovery({
        ...f.deps, now: () => Date.now(), store: createFactoryRecoveryStorage(db), directory: async () => cwd,
        readAutomation: owner.readAutomation, reserveSpend: owner.reserveSpend,
        classify: createRecoveryClassifier(decisions, settings, owner.reserveSpend),
        repair: async (actor, worktree, _evidence, coder, authorize, admitRecovery) => {
          await admitRecovery();
          await authorize();
          expect(actor.threadId).toBe(branch.threadId);
          expect(worktree).toBe(cwd);
          expect(coder).toBe("gpt-6.1-terra");
          attempts.push("repair");
          expect(branch.check).toThrow(/empty stock/);
          const candidate = branch.save(branch.correct, "Count all boxes after CI regression");
          branch.check();
          return candidate;
        },
        verify: async input => {
          const result = await verifier.verifyRecovery(input).catch((error: unknown) => {
            verificationErrors.push(String(error));
            throw error;
          });
          expect(result.verification?.commands.map(row => row.exitCode)).toEqual([0, 0, 0, 0, 0]);
          attempts.push("checked");
        },
        push: async input => {
          expect(input.expectedRemoteOid).toBe(branch.head);
          await pushFactoryLaunchHead(input);
          attempts.push("push");
        },
      });
      if (spent) {
        // The rest of a $10 day can't pay for the $0.02 decision, or for the $0.50 turn after it.
        await owner.reserveSpend({ projectKey, threadRef: event.threadRef, claimId: "earlier", kind: "investigation",
          planDigest: (await owner.readAutomation(projectKey, event.threadRef))!.planDigest, maxUsd: spent });
        const waiting = await active().handle(event);
        // The refusal names what was asked for and what the day had left. Nothing more was held for it.
        // Both Project setup and this machine's config.toml sit at $10.00, so raising setup alone cannot lift the cap.
        expect(waiting).toMatchObject({ phase: "held", detail: (spent === 9.99 ? "Needs $0.02; $0.01" : "Needs $0.50; $0.38")
          + " left of $10.00 (this machine). Held until 00:00 UTC, or raise daily_spend_usd in this machine’s config.toml.",
        counters: { repairTurns: 0, pushes: 0 } });
        expect(active().resumable(event.pr, event.projectKey)).toBe(false);
        expect(await active().handle(event)).toEqual(waiting);
        expect(fetcher).toHaveBeenCalledTimes(spent === 9.99 ? 0 : 1);
        expect(attempts).toEqual([]);
        clock!.mockReturnValue(waiting!.wait!.until!);
        expect(active().resumable(event.pr, event.projectKey)).toBe(true);
      }
      const first = active();
      const record = await first.handle(event);
      if (!record) throw new Error("Missing recovery receipt");
      if (cause === "regression") expect(record.detail).toBe("Signed repair passed local checks and was pushed once with a lease.");
      const reopened = active();
      await reopened.handle(event);
      expect(fetcher).toHaveBeenCalledTimes(cause === "shared" ? 0 : 1);
      if (cause === "transient") {
        expect((await reopened.observe(event))?.phase).toBe("retry");
        f.head.attempt = 2;
        f.head.conclusion = "success";
        expect((await reopened.observe(event))?.phase).toBe("passed");
        await active().handle(event);
      }
      expect(f.posts).toEqual(cause === "transient" ? ["POST repos/example/test/actions/runs/1/rerun-failed-jobs"] : []);
      expect(verificationErrors).toEqual([]);
      expect(attempts).toEqual(cause === "regression" ? ["repair", "checked", "push"] : []);
      const remoteHead = git(remote, "rev-parse", "refs/heads/topic");
      expect(remoteHead).toBe(cause === "regression" ? record.candidate : branch.head);
      expect(record.counters).toMatchObject({
        failedJobRetries: Number(cause === "transient"), interventions: Number(cause === "shared"),
        repairTurns: Number(cause === "regression"), pushes: Number(cause === "regression"),
      });
      const expected = cause === "shared" ? 0 : cause === "regression" ? 0.52 : 0.02;
      expect(record.counters.reservedUsd).toBeCloseTo(expected);
      // The decision paid for yesterday isn't bought again.
      expect((await owner.readRiskAutomation(projectKey, event.threadRef))?.spendUsd).toBeCloseTo(10 - (spent === 9.6 ? 0.5 : expected));
      if (process.env.FACTORY_LAUNCH_METRICS === "1") console.info(JSON.stringify({
        fixture: "recovery", cause, base, head: branch.head, remoteHead, attempts,
        decisions: fetcher.mock.calls.length, models: record.models, counters: record.counters, phase: reopened.receipt(event.pr)?.phase,
      }));
    } finally {
      setup?.dispose();
      db.close();
      removeTempStateDbDir(tempDir);
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, 60_000,
);
