import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  aggregateFactoryReadHealth,
  appendFactoryItemAttempt,
  applyFactoryReadOutcome,
  classifyFactoryWorkerState,
  createRetryFactoryActionReceipt,
  deriveFactoryAuthoritySummary,
  deriveFactoryDryRunPlan,
  deriveFactoryFleetHealthAndProblems,
  deriveFactoryLandingGates,
  deriveFactorySetupProgress,
  deriveFactorySetupReceipt,
  FACTORY_HEALTH_THRESHOLDS_MS,
  formatFailureReasonWithSafety,
  formatFactoryAuthoritySaveLabel,
  primaryActionForFailure,
  resolveFactoryQueueSelection,
  selectGoLiveDispatchRows,
  transitionFactoryActionReceipt,
  type FactoryActionReceipt,
  type FactoryFailureCode,
  type FactoryHostRef,
  type FactoryItemAttempt,
  type FactoryPreservedRowsState,
  type FactoryQueueSelection,
  type FactoryReadSourceStatus,
} from "../factory-guided-setup";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "../factory-delivery-loop";

const NOW = 1_790_000_000_000;

const arbHost = fc.record<FactoryHostRef>({
  hostId: fc.constantFrom("local", "peer-lab", "peer-mini", "peer-ci"),
  label: fc.constantFrom("This Mac", "Lab Outpost", "Mac Mini", "CI Runner"),
  local: fc.boolean(),
  online: fc.boolean(),
  offlineSince: fc.option(fc.integer({ min: NOW - 3_600_000, max: NOW - 60_000 }), { nil: undefined }),
});

describe("Factory guided setup, authority, fleet health & recovery properties (§14.2)", () => {
  it("setup progress is a pure function of state, doneCount matches §3.2, and dismissal clears on any regression", () => {
    fc.assert(
      fc.property(
        fc.record({
          tracked: fc.boolean(),
          firstReadSucceeded: fc.boolean(),
          firstReadError: fc.option(fc.constant("Timed out reading repo"), { nil: undefined }),
          workflowConfigured: fc.boolean(),
          localOnly: fc.boolean(),
          authoritySaved: fc.boolean(),
          firstWorkStarted: fc.boolean(),
          enabledIntakeCount: fc.integer({ min: 0, max: 4 }),
          workflowSavedAt: fc.option(fc.integer({ min: 1000, max: 5000 }), { nil: undefined }),
          workflowAttentionReason: fc.option(fc.constant("Linear disconnected"), { nil: undefined }),
          planComputedAt: fc.option(fc.integer({ min: 1000, max: 6000 }), { nil: undefined }),
          planReviewedAt: fc.option(fc.integer({ min: 1000, max: 6000 }), { nil: undefined }),
          autopilotMode: fc.constantFrom("off" as const, "observe" as const, "semi_auto" as const, "enforce" as const),
          dismissedAt: fc.option(fc.integer({ min: 1000, max: 6000 }), { nil: undefined }),
          previousDoneCount: fc.option(fc.integer({ min: 0, max: 4 }), { nil: undefined }),
        }),
        (input) => {
          const result = deriveFactorySetupProgress({
            projectKey: "directory:/repo",
            ...input,
          });

          // Independent oracle from DESIGN_SPEC §3.2
          const step1Done = input.tracked && input.firstReadSucceeded && !input.firstReadError;
          const step2Done = input.workflowConfigured && (input.localOnly || input.enabledIntakeCount >= 1) && !input.workflowAttentionReason;
          const step3Done = Boolean(
            step2Done
            && input.planReviewedAt !== undefined
            && input.planComputedAt !== undefined
            && (input.workflowSavedAt === undefined || input.planReviewedAt >= input.workflowSavedAt),
          );
          const step4Done = input.authoritySaved || input.autopilotMode !== "off";
          const completed = Boolean(step1Done && input.firstWorkStarted);
          const expectedDone = completed ? 5 : [step1Done, step2Done, step3Done, step4Done].filter(Boolean).length;
          expect(result.steps.at(-1)).toMatchObject({ id: "first-work" });
          expect(result.steps.at(-1)?.state === "done").toBe(completed);

          expect(result.doneCount).toBe(expectedDone);
          expect(result.steps.filter((s) => s.state === "done")).toHaveLength(expectedDone);

          const hasAttention = result.steps.some((s) => s.state === "attention");
          const regressed = hasAttention
            || (input.previousDoneCount !== undefined && expectedDone < input.previousDoneCount);
          if (regressed || expectedDone === 5) {
            expect(result.dismissedAt).toBeUndefined();
          } else {
            expect(result.dismissedAt).toBe(input.dismissedAt);
          }

          // Pure idempotence check
          expect(deriveFactorySetupProgress({ projectKey: "directory:/repo", ...input })).toEqual(result);
        },
      ),
    );
  });

  it("finishes remote-only setup when the four supported steps are done", () => {
    const progress = deriveFactorySetupProgress({
      projectKey: "remote:outpost:github.com/example/dormer",
      remoteOnly: true,
      tracked: true,
      firstReadSucceeded: true,
      workflowConfigured: true,
      enabledIntakeCount: 1,
      planComputedAt: NOW - 1000,
      planReviewedAt: NOW,
      autopilotMode: "semi_auto",
    });
    expect(progress.steps.map((step) => step.id)).toEqual(["track", "workflow", "dry-run", "authority"]);
    expect(progress.doneCount).toBe(progress.steps.length);
  });

  it("selection never silently hijacks to rail[0] (model-based over select, action, ack, materialize, reorder, readFail)", () => {
    type ModelState = {
      items: string[];
      receipts: FactoryActionReceipt[];
      explicit: FactoryQueueSelection;
      allowedUserOrReceiptIds: Set<string>;
    };

    const commands = [
      fc.constantFrom("item-a", "item-b", "item-c").map((itemId): fc.Command<ModelState, ModelState> => ({
        check: (m) => m.items.includes(itemId),
        run: (m) => {
          m.explicit = { kind: "item", itemId };
          m.allowedUserOrReceiptIds.add(itemId);
          const resolved = resolveFactoryQueueSelection({
            explicitSelection: m.explicit,
            availableItemIds: new Set(m.items),
            pinnedReceipts: m.receipts,
            availableProblemKeys: new Set(),
          });
          expect(resolved).toEqual({ kind: "item", itemId });
        },
        toString: () => `select(${itemId})`,
      })),
      fc.constantFrom("item-a", "item-b").map((itemId): fc.Command<ModelState, ModelState> => ({
        check: () => true,
        run: (m) => {
          const id = `rcpt-${m.receipts.length + 1}`;
          const receipt: FactoryActionReceipt = {
            id,
            actionKey: `open_pr:${itemId}`,
            attempt: 1,
            verb: "Open PR",
            itemTitle: itemId,
            itemId,
            state: "requested",
            requestedAt: NOW,
            updatedAt: NOW,
          };
          m.receipts = [receipt, ...m.receipts];
          m.explicit = { kind: "receipt", receiptId: id };
          const resolved = resolveFactoryQueueSelection({
            explicitSelection: m.explicit,
            availableItemIds: new Set(m.items),
            pinnedReceipts: m.receipts,
            availableProblemKeys: new Set(),
          });
          expect(resolved).toEqual({ kind: "receipt", receiptId: id });
        },
        toString: () => `beginAction(${itemId})`,
      })),
      fc.constantFrom("pr-5290", "pr-5291").map((resultId): fc.Command<ModelState, ModelState> => ({
        check: (m) => m.receipts.some((r) => r.state === "requested" || r.state === "accepted"),
        run: (m) => {
          const idx = m.receipts.findIndex((r) => r.state === "requested" || r.state === "accepted");
          const target = m.receipts[idx]!;
          const acked = target.state === "requested"
            ? transitionFactoryActionReceipt(target, { type: "ack", ownerLabel: "This Mac", at: NOW + 100 })
            : target;
          const mat = transitionFactoryActionReceipt(acked, {
            type: "materialize",
            result: { label: `PR ${resultId}`, itemId: resultId },
            at: NOW + 500,
          });
          m.receipts[idx] = mat;
          if (!m.items.includes(resultId)) m.items = [...m.items, resultId];
          m.allowedUserOrReceiptIds.add(resultId);
          const resolved = resolveFactoryQueueSelection({
            explicitSelection: m.explicit,
            availableItemIds: new Set(m.items),
            pinnedReceipts: m.receipts,
            availableProblemKeys: new Set(),
          });
          if (m.explicit.kind === "receipt" && m.explicit.receiptId === mat.id) {
            expect(resolved).toEqual({ kind: "item", itemId: resultId });
          }
        },
        toString: () => `materialize(${resultId})`,
      })),
      // Simulate list reorder + unrelated rail[0] insertion while selection is removed or receipt pinned
      fc.constant({
        check: () => true,
        run: (m: ModelState) => {
          m.items = ["unrelated-top-item", ...m.items.filter((x) => x !== "unrelated-top-item")];
          const resolved = resolveFactoryQueueSelection({
            explicitSelection: m.explicit,
            availableItemIds: new Set(m.items),
            pinnedReceipts: m.receipts,
            availableProblemKeys: new Set(),
          });
          if (resolved.kind === "item") {
            expect(resolved.itemId).not.toBe("unrelated-top-item");
            expect(m.allowedUserOrReceiptIds.has(resolved.itemId)).toBe(true);
          }
        },
        toString: () => "insertUnrelatedTopItem",
      }),
    ];

    fc.assert(
      fc.property(fc.commands(commands, { maxCommands: 20 }), (cmds) => {
        const state: ModelState = {
          items: ["item-a", "item-b", "item-c"],
          receipts: [],
          explicit: { kind: "none" },
          allowedUserOrReceiptIds: new Set(),
        };
        fc.modelRun(() => ({ model: state, real: state }), cmds);
      }),
    );

    // Confirm the pre-fix fallback (`selectedId ?? selectableRail[0]`) violated this rule:
    const preFixFallback = (selectedId: string | undefined, rail: string[]) => selectedId ?? rail[0];
    expect(preFixFallback(undefined, ["unrelated-top-item", "item-a"])).toBe("unrelated-top-item");
    expect(resolveFactoryQueueSelection({
      explicitSelection: { kind: "none" },
      availableItemIds: new Set(["unrelated-top-item", "item-a"]),
      pinnedReceipts: [],
      availableProblemKeys: new Set(),
    })).toEqual({ kind: "none" });
  });

  it("a failed read never removes rows and never allows 'Updated' freshness (model-based)", () => {
    const arbEvent = fc.oneof(
      fc.record({
        type: fc.constant("ok" as const),
        sourceId: fc.constantFrom("inventory", "local-items", "delivery-loop"),
        rows: fc.array(fc.string({ minLength: 1, maxLength: 8 }), { maxLength: 6 }),
        at: fc.integer({ min: NOW, max: NOW + 600_000 }),
      }),
      fc.record({
        type: fc.constant("fail" as const),
        sourceId: fc.constantFrom("inventory", "local-items", "delivery-loop"),
        error: fc.constantFrom("timeout", "ECONNREFUSED", "502"),
        at: fc.integer({ min: NOW, max: NOW + 600_000 }),
      }),
    );

    fc.assert(
      fc.property(fc.array(arbEvent, { minLength: 1, maxLength: 25 }), (events) => {
        const rowsBySource = new Map<string, FactoryPreservedRowsState<string>>();
        const lastGoodOracle = new Map<string, readonly string[]>();
        const healthMap = new Map<string, FactoryReadSourceStatus>();

        for (const ev of events) {
          const prev = rowsBySource.get(ev.sourceId) ?? { rows: [], stale: false };
          if (ev.type === "ok") {
            const next = applyFactoryReadOutcome(prev, { ok: true, rows: ev.rows, observedAt: ev.at });
            rowsBySource.set(ev.sourceId, next);
            lastGoodOracle.set(ev.sourceId, ev.rows);
            healthMap.set(ev.sourceId, {
              id: ev.sourceId,
              label: ev.sourceId,
              scopeLabel: "This Mac",
              ok: true,
              lastSuccessAt: ev.at,
              lastAttemptAt: ev.at,
            });
          } else {
            const next = applyFactoryReadOutcome(prev, { ok: false, error: ev.error, attemptedAt: ev.at });
            rowsBySource.set(ev.sourceId, next);
            const priorHealth = healthMap.get(ev.sourceId);
            healthMap.set(ev.sourceId, {
              id: ev.sourceId,
              label: ev.sourceId,
              scopeLabel: "This Mac",
              ok: false,
              lastSuccessAt: priorHealth?.lastSuccessAt,
              lastAttemptAt: ev.at,
              error: ev.error,
            });
          }

          // Invariant 1: preserved rows ALWAYS equal last good read
          expect(rowsBySource.get(ev.sourceId)!.rows).toEqual(lastGoodOracle.get(ev.sourceId) ?? []);

          // Invariant 2: "Updated" allowed iff every latest attempt succeeded
          const sources = [...healthMap.values()];
          const agg = aggregateFactoryReadHealth({ sources }, false);
          const allOk = sources.every((s) => s.ok);
          expect(agg.canShowUpdated).toBe(allOk);
          if (!allOk) {
            expect(agg.state === "partial" || agg.state === "offline").toBe(true);
          }
        }
      }),
    );
  });

  it("receipt state machine follows §6.2 only and retry never loses failed attempt history", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom("ack", "slow", "fail", "retry", "materialize", "dismiss"),
          { minLength: 1, maxLength: 30, size: "max" },
        ),
        (ops) => {
          let receipt: FactoryActionReceipt | undefined = {
            id: "rcpt-1",
            actionKey: "start_next_chunk:item-1",
            attempt: 1,
            verb: "Start next chunk",
            itemTitle: "Import recovery chunks",
            itemId: "item-1",
            state: "requested",
            requestedAt: NOW,
            updatedAt: NOW,
          };
          let attempts: FactoryItemAttempt[] = [];
          const oracleTerminalAttempts: Array<{ attempt: number; state: "done" | "failed" }> = [];
          let clock = NOW;

          for (const op of ops) {
            clock += 1000;
            if (!receipt) {
              // Dismissed — start a fresh attempt only if needed
              continue;
            }
            const beforeState = receipt.state;
            if (op === "ack") {
              receipt = transitionFactoryActionReceipt(receipt, { type: "ack", ownerLabel: "This Mac", at: clock });
              if (beforeState === "materialized" || beforeState === "failed") {
                expect(receipt.state).toBe(beforeState);
              }
            } else if (op === "slow") {
              receipt = transitionFactoryActionReceipt(receipt, { type: "slow", at: clock });
              if (beforeState !== "accepted") {
                expect(receipt.state).toBe(beforeState);
              }
            } else if (op === "fail") {
              receipt = transitionFactoryActionReceipt(receipt, {
                type: "fail",
                failedAt: 2,
                code: "timeout",
                reason: "This Mac didn't start the thread within 30s",
                createdNothing: true,
                at: clock,
              });
              if (beforeState !== "failed" && beforeState !== "materialized") {
                attempts = appendFactoryItemAttempt(attempts, receipt);
                oracleTerminalAttempts.push({ attempt: receipt.attempt, state: "failed" });
              }
            } else if (op === "materialize") {
              receipt = transitionFactoryActionReceipt(receipt, {
                type: "materialize",
                result: { label: "Chunk 3 started", itemId: `chunk-${receipt.attempt}` },
                at: clock,
              });
              if (beforeState !== "failed" && beforeState !== "materialized") {
                attempts = appendFactoryItemAttempt(attempts, receipt);
                oracleTerminalAttempts.push({ attempt: receipt.attempt, state: "done" });
              }
            } else if (op === "retry" && receipt.state === "failed") {
              const prevAttempt = receipt.attempt;
              receipt = createRetryFactoryActionReceipt({
                previous: receipt,
                newId: `rcpt-${prevAttempt + 1}`,
                at: clock,
              });
              expect(receipt.attempt).toBe(prevAttempt + 1);
              expect(receipt.replaces?.attempt).toBe(prevAttempt);
              expect(receipt.state).toBe("requested");
            } else if (op === "dismiss" && (receipt.state === "materialized" || receipt.state === "failed")) {
              receipt = undefined;
            }

            // Invariant: attempts are append-only, exact match with oracle, never lost on retry or dismiss
            expect(attempts.map((a) => ({ attempt: a.attempt, state: a.state }))).toEqual(oracleTerminalAttempts);
          }
        },
      ),
    );
  });

  it("fleet health strip and Stuck list agree (single source of truth) and respect exact 5m / 15m thresholds", () => {
    // Boundary unit verification at exact 5m and 15m thresholds
    const onlineHost: FactoryHostRef = { hostId: "local", label: "This Mac", local: true, online: true };
    const offlineHost: FactoryHostRef = { hostId: "peer-lab", label: "Lab Outpost", local: false, online: false, offlineSince: NOW - 12 * 60_000 };

    expect(classifyFactoryWorkerState({ host: onlineHost, lastProgressAt: NOW - FACTORY_HEALTH_THRESHOLDS_MS.staleWorkerMs + 1 }, NOW)).toBe("working");
    expect(classifyFactoryWorkerState({ host: onlineHost, lastProgressAt: NOW - FACTORY_HEALTH_THRESHOLDS_MS.staleWorkerMs }, NOW)).toBe("stale");
    expect(classifyFactoryWorkerState({ host: onlineHost, lastProgressAt: NOW - FACTORY_HEALTH_THRESHOLDS_MS.stalledWorkerMs + 1 }, NOW)).toBe("stale");
    expect(classifyFactoryWorkerState({ host: onlineHost, lastProgressAt: NOW - FACTORY_HEALTH_THRESHOLDS_MS.stalledWorkerMs }, NOW)).toBe("stuck");
    expect(classifyFactoryWorkerState({ host: offlineHost, lastProgressAt: NOW }, NOW)).toBe("stuck");

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.string({ minLength: 1, maxLength: 10 }),
            itemTitle: fc.string({ minLength: 1, maxLength: 20 }),
            itemRef: fc.constant("PWR-418"),
            step: fc.constant("Writing tests"),
            host: arbHost,
            ageMs: fc.integer({ min: 0, max: 30 * 60_000 }),
          }),
          { maxLength: 12 },
        ),
        fc.constantFrom("active" as const, "paused" as const, "offline" as const, "none" as const),
        (rawWorkers, refineryState) => {
          // Ensure unique worker IDs as produced by owner-core
          const seen = new Set<string>();
          const workers = rawWorkers
            .filter((w) => {
              if (seen.has(w.id)) return false;
              seen.add(w.id);
              return true;
            })
            .map((w) => ({
              id: w.id,
              itemTitle: w.itemTitle,
              itemRef: w.itemRef,
              step: w.step,
              host: w.host,
              lastProgressAt: NOW - w.ageMs,
            }));

          const refineryHost: FactoryHostRef = {
            hostId: "peer-lab",
            label: "Lab Outpost",
            local: false,
            online: refineryState !== "offline",
            offlineSince: refineryState === "offline" ? NOW - 12 * 60_000 : undefined,
          };

          const { fleetHealth, problems } = deriveFactoryFleetHealthAndProblems({
            workers,
            refinery: refineryState === "none" ? { state: "none" } : { state: refineryState, host: refineryHost },
            now: NOW,
          });

          // Agreement 1: needRecovery === problems.length
          expect(fleetHealth.needRecovery).toBe(problems.length);

          // Agreement 2: every stuck worker has a stalled problem
          const stuckWorkers = fleetHealth.workers.filter((w) => w.state === "stuck");
          for (const w of stuckWorkers) {
            expect(problems.some((p) => p.key === `stalled:${w.id}`)).toBe(true);
          }

          // Agreement 3: deduped keys & exactly one offline problem per distinct offline host referenced
          const keys = problems.map((p) => p.key);
          expect(new Set(keys).size).toBe(keys.length);
          const referencedOfflineHosts = new Set<string>();
          for (const w of workers) {
            if (!w.host.online) referencedOfflineHosts.add(w.host.hostId);
          }
          if (refineryState === "offline") referencedOfflineHosts.add(refineryHost.hostId);
          expect(problems.filter((p) => p.kind === "offline")).toHaveLength(referencedOfflineHosts.size);

          // Agreement 4: every problem has owner + action & strict kind order
          const kindRank = { offline: 0, stalled: 1, blocked: 2, read: 3 };
          for (let i = 0; i < problems.length; i += 1) {
            const p = problems[i]!;
            expect(p.owner.label.length).toBeGreaterThan(0);
            expect(p.action.label.length).toBeGreaterThan(0);
            if (i > 0) {
              const prev = problems[i - 1]!;
              expect(kindRank[prev.kind]).toBeLessThanOrEqual(kindRank[p.kind]);
              if (prev.kind === p.kind) {
                expect(prev.since).toBeLessThanOrEqual(p.since);
              }
            }
          }
        },
      ),
    );
  });

  it("grants status reads and live delivery independently of the Autopilot rung", () => {
    fc.assert(fc.property(
      fc.boolean(),
      fc.integer({ min: 1, max: 50 }),
      fc.constantFrom("off", "observe", "semi_auto", "enforce"),
      fc.constantFrom("ask", "auto_draft", "auto_ready"),
      (live, cap, autopilotMode, openPrAuthority) => {
        const summary = deriveFactoryAuthoritySummary({
          projectKey: "local",
          localHost: { hostId: "mac", label: "Mac", local: true, online: true },
          autopilotMode, openPrAuthority,
          deliveryLoop: { enrolled: true, live, wipCap: cap },
          now: NOW,
        });
        expect(summary).toMatchObject({
          grants: [
            { id: "read", answer: "Yes, every 5 minutes" },
            { id: "start", answer: live ? `Up to ${cap} at a time` : "No" },
            { id: "maintain", answer: live ? "Yes, in the item's thread" : "No" },
            { id: "plan", answer: autopilotMode === "off" ? "No" : "Yes" },
            { id: "open-pr", answer: openPrAuthority === "ask" ? "Asks you first"
              : openPrAuthority === "auto_draft" ? "Yes, as a draft" : "Yes, ready for review" },
            { id: "land", answer: "Always you" },
          ],
        });
      },
    ));
  });

  it("names the saved loop mode, start cap and Open PR authority", () => {
    expect(formatFactoryAuthoritySaveLabel({
      live: true, wipCap: 2, autopilotMode: "off", openPrAuthority: "ask",
    })).toBe("Save: Live, 2 at a time, asks before PRs · Autopilot Off");
  });

  it("authority summary has unique capabilities and puts checkout owner first when remote-only", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("off" as const, "observe" as const, "semi_auto" as const, "enforce" as const),
        fc.boolean(),
        (isRemoteOnly, remoteOnline, autopilotMode, loopLive) => {
          const localHost: FactoryHostRef = { hostId: "local", label: "This Mac", local: true, online: true };
          const remoteOwner: FactoryHostRef | undefined = isRemoteOnly
            ? { hostId: "peer-lab", label: "Lab Outpost", local: false, online: remoteOnline, offlineSince: NOW - 12 * 60_000 }
            : undefined;

          const summary = deriveFactoryAuthoritySummary({
            projectKey: "repo:harbor",
            localHost,
            remoteOwner,
            autopilotMode,
            deliveryLoop: { enrolled: true, live: loopLive, wipCap: 4 },
            now: NOW,
          });

          const ids = summary.rows.map((r) => r.id);
          expect(new Set(ids).size).toBe(ids.length);
          if (isRemoteOnly) {
            expect(summary.remoteOnly).toBeDefined();
            expect(summary.rows[0]?.id).toBe("owner");
            // No policy from this owner. Never substitute the viewer's mode.
            expect(summary.rows.find((row) => row.id === "mode")?.value).toBe("Unknown");
            expect(summary.grants.find((grant) => grant.id === "plan")?.answer).toBe("Unknown");
          } else {
            expect(summary.remoteOnly).toBeUndefined();
            expect(ids).not.toContain("owner");
          }
        },
      ),
    );
  });

  it("failure code maps to §6.4 primary action and 'retrying is safe' appears iff createdNothing", () => {
    const codes: FactoryFailureCode[] = [
      "timeout",
      "transient",
      "dirty_worktree",
      "owner_offline",
      "read_failed",
      "ci_failed",
    ];
    for (const code of codes) {
      for (const createdNothing of [true, false]) {
        const spec = primaryActionForFailure(code, { createdNothing });
        const reason = formatFailureReasonWithSafety({
          baseReason: "Operation stopped",
          createdNothing,
        });
        expect(reason.includes("retrying is safe")).toBe(createdNothing);
        if (code === "timeout") {
          expect(spec.diagnosticsOpenByDefault).toBe(true);
          expect(spec.primary.label).toBe(createdNothing ? "Retry" : "Open thread");
        }
        if (code === "owner_offline") {
          expect(spec.primary.label).toBe("Reconnect");
        }
        if (code === "dirty_worktree") {
          expect(spec.primary.label).toBe("Open thread");
        }
      }
    }
  });

  it("dry-run plan coverage names every in-scope intake source exactly once and Go-live list matches dispatch rows", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 6 }),
        (linearConnected, githubConnected, redMainEnabled, issueCount) => {
          const config = defaultFactoryDeliveryLoopConfig("directory:/repo", { now: NOW });
          config.redMainEnabled = redMainEnabled;
          const issues = Array.from({ length: issueCount }, (_, idx) => ({
            id: `iss-${idx}`,
            key: `PWR-${400 + idx}`,
            title: `Work item ${idx}`,
            source: idx % 2 === 0 ? ("github" as const) : ("linear" as const),
            state: idx === issueCount - 1 && issueCount > 2 ? ("requires_human" as const) : ("todo" as const),
            labels: [],
            updatedAt: NOW - idx * 60_000,
            blockedBy: [],
            preflightStatus: "posted" as const,
            attempts: createEmptyDeliveryLoopAttempts(),
          }));

          const snapshot: FactoryDeliveryLoopSnapshot = {
            projectKey: "directory:/repo",
            linearConnected,
            githubConnected,
            availableTrackers: { local: true, github: githubConnected, linear: linearConnected, atlassian: false },
            liveExecutionAvailable: true,
            config,
            issues,
            lastTick: {
              dryRun: true,
              evaluatedAt: NOW,
              controls: { ok: true, issuesRead: issues.length, errors: [] },
              actions: issues.map((iss, idx) => ({
                issueId: iss.id,
                issueKey: iss.key,
                state: iss.state,
                nextState: "in_progress",
                action: iss.state === "requires_human" ? "escalate" : (idx < 2 ? "dispatch_implement" : "hold"),
                label: "Implement",
                dryRunLabel: "Would implement",
                reason: idx < 2 ? "Oldest ready" : "WIP cap",
                deferredByTickCap: idx >= 2,
                disarmAutoMerge: false,
                nextAttempts: iss.attempts,
                quotedUntrustedComments: [],
                blockedByKeys: [],
              })),
              tickBudgetUsed: { implement: 2, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
              cycleGroups: [],
            },
          };

          const plan = deriveFactoryDryRunPlan({
            projectKey: "directory:/repo",
            snapshot,
            ownerLabel: "This Mac",
            now: NOW,
          });

          // Coverage names all 4 in-scope sources exactly once
          const sourceIds = plan.coverage.map((c) => c.sourceId);
          expect(sourceIds).toEqual(["local", "github", "linear", "github-ci"]);

          // Go-live dispatch list === exact dispatch rows
          const goLive = selectGoLiveDispatchRows(plan);
          expect(goLive).toEqual(plan.rows.filter((r) => r.decision === "dispatch"));
          goLive.forEach((row, idx) => {
            expect(row.order).toBe(idx + 1);
          });
        },
      ),
    );
  });

  it("landing gates keep checks, review, and merge separate, and setup receipt orders ready intake before missing", () => {
    const gates = deriveFactoryLandingGates({
      requiredCheckCount: 2,
      managedReviewEnabled: true,
      requiredHumanApprovals: 1,
      policySource: "defaults",
      refinery: { enabled: false },
    });
    expect(gates.map((g) => g.id)).toEqual(["checks", "review", "merge"]);
    expect(gates[2]!.autonomousMerge).toBe("none");
    expect(gates[2]!.badge).toBe("No autonomous merge");

    const remoteGates = deriveFactoryLandingGates({
      requiredCheckCount: 2,
      managedReviewEnabled: true,
      requiredHumanApprovals: 0,
      policySource: "factory-md",
      refinery: { enabled: true, hostLabel: "Lab Outpost", online: false },
    });
    expect(remoteGates[2]!.state).toBe("human");
    expect(remoteGates[2]!.autonomousMerge).toBe("none");
    expect(remoteGates[2]!.badge).toBe("No autonomous merge");

    const receipt = deriveFactorySetupReceipt({
      projectKey: "directory:/repo",
      repo: "pwrdrvr/pwragnt",
      status: "ok",
      firstReadAt: NOW,
      checkoutPath: "~/pwrdrvr/PwrAgnt",
      branch: "main",
      owner: { hostId: "local", label: "This Mac", local: true, online: true },
      remote: false,
      policySource: "defaults",
      intake: [
        { id: "linear", label: "Linear", state: "missing", reason: "not connected" },
        { id: "github", label: "GitHub Issues", state: "ready", count: 2 },
      ],
      openPrs: 5,
      prePrThreads: 3,
      waitingOnYou: 0,
    });
    expect(receipt.intake[0]!.state).toBe("ready");
    expect(receipt.intake[1]!.state).toBe("missing");
  });

  it("landing stays with the operator and Refinery reports host health separately", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom("off", "observe", "semi_auto", "enforce"),
        (refOnline, autopilotMode) => {
          const summary = deriveFactoryAuthoritySummary({
            projectKey: "directory:/repo",
            localHost: { hostId: "local", label: "This Mac", local: true, online: true },
            autopilotMode,
            federationPolicy: {
              repositoryKey: "github.com/acme/repo",
              hosts: [
                {
                  instanceId: "local",
                  instanceLabel: "This Mac",
                  isLocal: true,
                  status: "connected",
                  supportsRemotePolicy: true,
                  canTogglePolicy: true,
                  refineryEligible: true,
                  hasCheckout: true,
                },
                {
                  instanceId: "peer-mini",
                  instanceLabel: "Mac Mini",
                  isLocal: false,
                  status: refOnline ? "connected" : "disconnected",
                  supportsRemotePolicy: true,
                  canTogglePolicy: true,
                  refineryEligible: true,
                  hasCheckout: true,
                },
              ],
              assignment: {
                repositoryKey: "github.com/acme/repo",
                mode: "pinned",
                hostInstanceId: "peer-mini",
                hostLabel: "Mac Mini",
                epoch: 2,
                updatedAt: NOW - 60_000,
              },
              authority: {
                repositoryKey: "github.com/acme/repo",
                role: "standby",
                authorized: false,
                mode: "pinned",
                activeHostInstanceId: "peer-mini",
                activeHostLabel: "Mac Mini",
                epoch: 2,
                reason: "pinned_remote",
                detail: "Pinned to Mac Mini",
              },
            },
            now: NOW,
          });
          const landRow = summary.rows.find((r) => r.id === "land");
          expect(landRow).toBeDefined();
          expect(landRow).toMatchObject({ value: "Always you", owner: { hostId: "local" }, health: "ok" });
          expect(summary.rows.find((row) => row.id === "refinery")).toMatchObject({
            owner: { hostId: "peer-mini" }, health: refOnline ? "ok" : "paused",
          });
        },
      ),
      { numRuns: 20 },
    );
  });

  it("dry-run plan reports the MOST RECENT failed attempt and next attempt number (never stale Attempt 1)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 6 }),
        (failedCount) => {
          const attempts = Array.from({ length: failedCount }, (_, idx) => ({
            actionKey: "dispatch:iss-9",
            attempt: idx + 1,
            at: NOW - (failedCount - idx) * 60_000,
            state: "failed" as const,
            summary: `error ${idx + 1}`,
          }));
          const plan = deriveFactoryDryRunPlan({
            projectKey: "directory:/acme",
            ownerLabel: "This Mac",
            now: NOW,
            attemptsByItemKey: { "iss-9": attempts },
            snapshot: {
              projectKey: "directory:/acme",
              config: {
                ...defaultFactoryDeliveryLoopConfig("directory:/acme"),
                enrolled: true,
                mode: "dry_run",
              },
              issues: [
                {
                  id: "iss-9",
                  key: "#9",
                  title: "Stabilize upload retry",
                  source: "github",
                  state: "ready",
                  blockedBy: [],
                  createdAt: NOW - 600_000,
                  updatedAt: NOW - 60_000,
                },
              ],
              attempts: createEmptyDeliveryLoopAttempts(),
              lastTick: {
                evaluatedAt: NOW - 5_000,
                actions: [
                  {
                    action: "dispatch_implement",
                    issueId: "iss-9",
                    issueKey: "#9",
                    reason: "Oldest ready",
                  },
                ],
                idleReason: undefined,
                openPrCount: 0,
              },
              liveExecutionAvailable: true,
              githubConnected: true,
              linearConnected: false,
            } as unknown as Parameters<typeof deriveFactoryDryRunPlan>[0]["snapshot"],
          });
          const row = plan.rows.find((r) => r.key === "iss-9");
          expect(row?.attempt?.n).toBe(failedCount + 1);
          expect(row?.attempt?.previous).toContain(`attempt ${failedCount} `);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("read failure problem never claims 'Showing rows from' when no read has ever succeeded", () => {
    const { problems } = deriveFactoryFleetHealthAndProblems({
      workers: [],
      refinery: { state: "none" },
      readHealth: {
        sources: [
          {
            id: "inventory:directory:/acme",
            label: "Pull requests",
            scopeLabel: "acme",
            ok: false,
            lastAttemptAt: NOW - 10_000,
            failingSince: NOW - 6 * 60_000,
            error: "403 Forbidden",
          },
        ],
      },
      now: NOW,
    });
    const readProblem = problems.find((p) => p.kind === "read");
    expect(readProblem).toBeDefined();
    expect(readProblem!.reason).not.toMatch(/Showing rows from/i);
    expect(readProblem!.reason).toContain("403 Forbidden");
  });
});
