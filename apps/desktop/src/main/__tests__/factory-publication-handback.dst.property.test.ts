import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  activeFactoryHandback,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  disposeLocalThread,
  FACTORY_UNCONFIRMED_PR_REASON,
  factoryBlockingReason,
  type FactoryLocalItem,
  type FactoryPublicationHandback,
  type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import {
  completeHandbackPublished,
  factoryHandbackEnrollmentDigest,
  handleFactoryPublicationHandbackAction,
  reconcileActivePublicationHandbacks,
  recoverUnreservedPublishingHandback,
  revertHandbackToActive,
  transitionHandbackToPublishing,
  type FactoryPublicationHandbackPorts,
} from "../factory/factory-publication-handback";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

describe("factory publication handback DST & oracle properties", () => {
  it("oracle: factoryBlockingReason is invariant across idle vs agentRunning for all 5 sources and precedence order", () => {
    const f = automaticFixture("auto_ready", "directory:/test/project");
    const baseItem = f.item();
    const headOid = baseItem.headOid!;
    const baseOid = baseItem.git.baseTipCommit!;
    const policyKey = baseItem.policyKey!;

    fc.assert(
      fc.property(
        fc.record({
          unconfirmedPr: fc.boolean(),
          uxHold: fc.boolean(),
          quotaHold: fc.boolean(),
          failed: fc.boolean(),
          dispatchHold: fc.boolean(),
        }),
        (flags) => {
          const run: FactoryWorkflowRun = {
            backend: baseItem.backend,
            threadId: baseItem.threadId,
            workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
            done: [],
            resumedGates: [],
            updatedAt: 100,
            ...(flags.uxHold || flags.quotaHold ? {
              running: {
                stepId: "investigate",
                startedAt: 90,
                ...(flags.uxHold ? { uxHold: "UX check needed at " + headOid.slice(0, 10) } : {}),
                ...(flags.quotaHold ? { quotaHold: "Plan quota reached." } : {}),
              },
            } : {}),
            ...(flags.failed ? {
              failed: {
                stepId: "investigate",
                reason: "Missing upfront UX design.",
                headOid,
                baseOid,
                policyKey,
                at: 95,
              },
            } : {}),
          };
          const build = (agentRunning: boolean): FactoryLocalItem => {
            const item: FactoryLocalItem = {
              ...baseItem,
              agentRunning,
              run,
              ...(flags.unconfirmedPr ? { unconfirmedPr: true } : {}),
              ...(flags.dispatchHold ? {
                dispatchHold: {
                  stepId: "investigate",
                  stepLabel: "Investigate",
                  reason: "Implementing session is pinned to its provider.",
                  at: 98,
                },
              } : {}),
            };
            const disposition = disposeLocalThread({
              plan: item.plan,
              agentRunning,
              autopilotMode: "semi_auto",
              run,
              workflowId: item.workflowId,
              worktreePath: item.worktreePath,
              branch: item.branch,
              headOid: item.headOid,
              baseBranch: item.baseBranch,
              policyKey: item.policyKey,
              unconfirmedPr: item.unconfirmedPr,
              dispatchHold: item.dispatchHold,
              now: 100,
            });
            return { ...item, disposition };
          };

          const idleBlocking = factoryBlockingReason(build(false));
          const runningBlocking = factoryBlockingReason(build(true));
          expect(runningBlocking).toEqual(idleBlocking);

          const expectedSource = flags.unconfirmedPr
            ? "unconfirmed_pr"
            : flags.uxHold
              ? "ux"
              : flags.quotaHold
                ? "quota"
                : flags.failed
                  ? "failed"
                  : flags.dispatchHold
                    ? "denied"
                    : undefined;
          expect(idleBlocking?.source).toBe(expectedSource);
          if (expectedSource === "unconfirmed_pr") {
            expect(idleBlocking?.reason).toBe(FACTORY_UNCONFIRMED_PR_REASON);
          }
        },
      ),
      { numRuns: 32 },
    );
  });

  it("DST model: single-publisher exclusivity, drift/enrollment invalidation, and evidence preservation across interleaved actions", async () => {
    const projectKey = "directory:/test/project";
    const origin = { host: "github.com", owner: "sample", repo: "project", remoteName: "origin" };

    type Model = {
      enrolled: boolean;
      headIndex: number;
      prCount: number;
      prLateStepsWhileHandedBack: number;
      preservedDoneLen: number;
      preservedResumedLen: number;
    };

    type Real = {
      fixture: ReturnType<typeof automaticFixture>;
      ports: FactoryPublicationHandbackPorts;
      readConfig: () => ReturnType<FactoryPublicationHandbackPorts["readConfig"]>;
      buildItem: () => FactoryLocalItem;
      setEnrolled: (v: boolean) => void;
      advanceHead: () => void;
      recordOpenPr: (headOid: string) => void;
      hasDiskReceipt: { value: boolean };
    };

    class ConfirmCmd implements fc.AsyncCommand<Model, Real> {
      check = () => true;
      toString = () => "confirm";
      async run(m: Model, r: Real) {
        const before = r.ports.store.get("codex", "ordinary");
        const p = await handleFactoryPublicationHandbackAction(r.ports, {
          action: "preview", projectKey, backend: "codex", threadId: "ordinary",
        });
        if (!m.enrolled || m.prCount > 0) {
          expect(p.ok).toBe(false);
          return;
        }
        if (p.ok && p.action === "preview") {
          const c = await handleFactoryPublicationHandbackAction(r.ports, {
            action: "confirm", projectKey, backend: "codex", threadId: "ordinary", digest: p.digest,
          });
          expect(c.ok).toBe(true);
        }
        const after = r.ports.store.get("codex", "ordinary");
        expect(after?.done.length ?? 0).toBe(before?.done.length ?? m.preservedDoneLen);
        expect(after?.resumedGates.length ?? 0).toBe(before?.resumedGates.length ?? m.preservedResumedLen);
      }
    }

    class ReturnCmd implements fc.AsyncCommand<Model, Real> {
      check = () => true;
      toString = () => "return";
      async run(m: Model, r: Real) {
        const cur = r.ports.store.get("codex", "ordinary")?.handback;
        if (!cur || cur.state !== "active") return;
        const res = await handleFactoryPublicationHandbackAction(r.ports, {
          action: "return", backend: "codex", threadId: "ordinary", handbackId: cur.id,
        });
        expect(res).toMatchObject({ ok: true, action: "return", handback: { state: "ended" } });
        const after = r.ports.store.get("codex", "ordinary");
        expect(after?.done.length ?? 0).toBe(m.preservedDoneLen);
        expect(after?.resumedGates.length ?? 0).toBe(m.preservedResumedLen);
      }
    }

    class PublishAttemptCmd implements fc.AsyncCommand<Model, Real> {
      constructor(readonly outcome: "deliver" | "unsent" | "crash_unreserved" | "concurrent_lost_ack") {}
      check = () => true;
      toString = () => `publish(${this.outcome})`;
      async run(m: Model, r: Real) {
        const item = r.buildItem();
        const active = activeFactoryHandback(item);
        if (!active || active.state !== "active" || !m.enrolled || m.prCount > 0) return;
        const tok1 = `tok-${++m.headIndex}-1`;
        const moved = transitionHandbackToPublishing(r.ports.store, "codex", "ordinary", active.id, 200, tok1);
        if (!moved) return;
        if (this.outcome === "concurrent_lost_ack") {
          // Competing second attempt arrives while first is `publishing` (with lost ack):
          // second attempt must NOT enter `publishing` and must NOT revert first attempt to `active`!
          const tok2 = `tok-${m.headIndex}-2`;
          expect(transitionHandbackToPublishing(r.ports.store, "codex", "ordinary", active.id, 201, tok2)).toBeUndefined();
          expect(revertHandbackToActive(r.ports.store, "codex", "ordinary", active.id, 201, tok2)).toBe(false);
          expect(r.ports.store.get("codex", "ordinary")?.handback?.state).toBe("publishing");
          // Now simulate lost ack reconciled into PR #42.
          m.prCount += 1;
          r.recordOpenPr(active.headOid);
          expect(completeHandbackPublished(r.ports.store, "codex", "ordinary", active.id, 42, "https://github.com/sample/project/pull/42", 203)).toBe(true);
        } else if (this.outcome === "unsent") {
          expect(revertHandbackToActive(r.ports.store, "codex", "ordinary", active.id, 201, tok1)).toBe(true);
        } else if (this.outcome === "crash_unreserved") {
          const rec = await recoverUnreservedPublishingHandback({
            directory: r.ports.evidenceDir,
            store: r.ports.store,
            run: moved,
            origin,
            now: 202,
          });
          expect(rec.handback?.state).toBe("active");
        } else {
          m.prCount += 1;
          r.recordOpenPr(active.headOid);
          expect(completeHandbackPublished(r.ports.store, "codex", "ordinary", active.id, 42, "https://github.com/sample/project/pull/42", 203)).toBe(true);
        }
        expect(m.prCount).toBeLessThanOrEqual(1);
      }
    }

    class PrLateAttemptCmd implements fc.AsyncCommand<Model, Real> {
      check = () => true;
      toString = () => "pr_late_step";
      async run(m: Model, r: Real) {
        const item = r.buildItem();
        const active = activeFactoryHandback(item);
        if (active) {
          // PR Late MUST refuse to advance while handback is active or publishing.
          expect(item.disposition.auto).toBe(false);
          return;
        }
        if (r.ports.store.get("codex", "ordinary")?.handback?.state === "publishing") {
          m.prLateStepsWhileHandedBack += 1;
        }
        expect(m.prLateStepsWhileHandedBack).toBe(0);
      }
    }

    class DriftHeadCmd implements fc.AsyncCommand<Model, Real> {
      check = () => true;
      toString = () => "drift_head";
      async run(m: Model, r: Real) {
        m.headIndex += 1;
        r.advanceHead();
        await reconcileActivePublicationHandbacks({
          store: Object.assign(r.ports.store, {
            listWithHandback: () => {
              const run = r.ports.store.get("codex", "ordinary");
              return run?.handback ? [run] : [];
            },
          }),
          readConfig: r.readConfig,
          readCheckout: async () => {
            const item = r.buildItem();
            return {
              worktreePath: item.worktreePath,
              branch: item.branch,
              headOid: item.headOid,
              baseBranch: item.baseBranch,
              policyKey: item.policyKey,
            };
          },
        });
        const hb: FactoryPublicationHandback | undefined = r.ports.store.get("codex", "ordinary")?.handback;
        if (hb && hb.headOid !== r.buildItem().headOid) {
          expect(hb.state).not.toBe("active");
        }
      }
    }

    class ToggleEnrollCmd implements fc.AsyncCommand<Model, Real> {
      check = () => true;
      toString = () => "toggle_enroll";
      async run(m: Model, r: Real) {
        m.enrolled = !m.enrolled;
        r.setEnrolled(m.enrolled);
        await reconcileActivePublicationHandbacks({
          store: Object.assign(r.ports.store, {
            listWithHandback: () => {
              const run = r.ports.store.get("codex", "ordinary");
              return run?.handback ? [run] : [];
            },
          }),
          readConfig: r.readConfig,
        });
        if (!m.enrolled) {
          expect(r.ports.store.get("codex", "ordinary")?.handback?.state).not.toBe("active");
        }
      }
    }

    const commands = fc.commands([
      fc.constant(new ConfirmCmd()),
      fc.constant(new ReturnCmd()),
      fc.constantFrom("deliver" as const, "unsent" as const, "crash_unreserved" as const, "concurrent_lost_ack" as const)
        .map((o) => new PublishAttemptCmd(o)),
      fc.constant(new PrLateAttemptCmd()),
      fc.constant(new DriftHeadCmd()),
      fc.constant(new ToggleEnrollCmd()),
    ], { maxCommands: 16 });

    await fc.assert(
      fc.asyncProperty(commands, async (cmds) => {
        const fixture = automaticFixture("auto_ready", projectKey);
        let enrolled = true;
        let headCounter = 0;
        const openPrs: unknown[] = [];
        const hasDiskReceipt = { value: false };
        const initialItem = fixture.item();
        // Seed prior evidence that must never be mutated by handback confirm/return.
        fixture.ports.store.compareAndSet(undefined, {
          backend: "codex",
          threadId: "ordinary",
          workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
          done: [{ stepId: "commit", headOid: initialItem.headOid!, baseOid: initialItem.git.baseTipCommit!, policyKey: initialItem.policyKey!, at: 1 }],
          resumedGates: [{ stepId: "commit", headOid: initialItem.headOid!, baseOid: initialItem.git.baseTipCommit!, policyKey: initialItem.policyKey!, at: 1 }],
          updatedAt: 1,
        });

        const readConfig = () => ({
          tracking: { [projectKey]: enrolled },
          projectPolicies: { [projectKey]: { autopilotMode: "semi_auto" as const } },
          workflowLibrary: {
            workflows: [],
            snippets: [],
            assignments: {
              [projectKey]: {
                ...fixture.library.assignments[projectKey]!,
                automation: {
                  ...fixture.library.assignments[projectKey]!.automation,
                  mode: enrolled ? ("live" as const) : ("observe" as const),
                },
              },
            },
          },
        });

        const buildItem = (): FactoryLocalItem => {
          const item = fixture.item();
          const withHold: FactoryLocalItem = {
            ...item,
            dispatchHold: { stepId: "investigate", stepLabel: "Investigate", reason: "Implementing session is pinned to its provider.", at: 10 },
          };
          return {
            ...withHold,
            disposition: disposeLocalThread({
              plan: withHold.plan,
              agentRunning: false,
              autopilotMode: enrolled ? "semi_auto" : "observe",
              run: withHold.run,
              workflowId: withHold.workflowId,
              worktreePath: withHold.worktreePath,
              branch: withHold.branch,
              headOid: withHold.headOid,
              baseBranch: withHold.baseBranch,
              policyKey: withHold.policyKey,
              dispatchHold: withHold.dispatchHold,
              now: 100,
            }),
          };
        };

        let clock = 1_000;
        const ports: FactoryPublicationHandbackPorts = {
          evidenceDir: "/nonexistent-empty-receipts",
          leaseHeld: () => true,
          readConfig,
          readItem: async () => buildItem(),
          readSetup: async () => structuredClone({
            ...fixture.setup,
            tracked: enrolled,
            automation: { ...fixture.setup.automation, mode: enrolled ? "live" : "observe" },
          }),
          resolveOrigin: async () => origin,
          resolveForgeAccess: async () => "ask",
          isForgeEnabled: () => true,
          isOpeningPullRequest: () => false,
          isSchedulerBusy: () => false,
          activeTurnId: () => undefined,
          isLiveReviewRunning: () => false,
          requestGithub: async () => openPrs,
          store: fixture.ports.store,
          now: () => ++clock,
        };

        const real: Real = {
          fixture,
          ports,
          readConfig,
          buildItem,
          setEnrolled: (v) => { enrolled = v; },
          advanceHead: () => {
            headCounter += 1;
            fixture.checkout.headOid = headCounter.toString(16).padStart(40, "a");
          },
          recordOpenPr: (headOid: string) => {
            openPrs.push({
              number: 42,
              html_url: "https://github.com/sample/project/pull/42",
              state: "open",
              draft: false,
              head: { ref: fixture.checkout.branch, sha: headOid, repo: { full_name: "sample/project" } },
              base: { ref: fixture.checkout.baseBranch, sha: fixture.git.baseTipCommit, repo: { full_name: "sample/project" } },
            });
          },
          hasDiskReceipt,
        };
        const model: Model = {
          enrolled: true,
          headIndex: 0,
          prCount: 0,
          prLateStepsWhileHandedBack: 0,
          preservedDoneLen: 1,
          preservedResumedLen: 1,
        };

        // Ensure enrollment digest responds to toggle cleanly.
        expect(factoryHandbackEnrollmentDigest(projectKey, readConfig(), initialItem.threadRef)).toBeTruthy();
        await fc.asyncModelRun(() => ({ model, real }), cmds);
        expect(model.prCount).toBeLessThanOrEqual(1);
        expect(model.prLateStepsWhileHandedBack).toBe(0);
      }),
      { numRuns: 30 },
    );
  });
});
