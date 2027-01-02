import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import {
  buildSingleShotMidTurnApprovalResponse,
  evaluateMidTurnApprovalRequest,
  isMidTurnAutoApprovalEligible,
  type MidTurnApprovalEligibilityInput,
} from "../app-server/mid-turn-approvals";

function baseEligibility(
  overrides: Partial<MidTurnApprovalEligibilityInput> = {},
): MidTurnApprovalEligibilityInput {
  return {
    backend: "codex",
    fullAccessActive: true,
    activeTurnId: "turn-1",
    codexCollaborationMode: "default",
    isPlanTurn: false,
    isTaskMonitor: false,
    isHeadlessAutomation: false,
    isManagedReview: false,
    isWorkflowRequest: false,
    isRaisedTurnEnded: false,
    hasUnclearedContactInput: false,
    ...overrides,
  };
}

function codexCommandRequest(
  command: string,
  extraParams: Record<string, unknown> = {},
): AppServerPendingRequestNotification {
  return {
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      requestId: "req-1",
      command,
      ...extraParams,
    },
  };
}

function acpPermissionRequest(
  command: string,
  options: Array<{ optionId: string; kind: string; name: string; securityWarning?: string }>,
  extraParams: Record<string, unknown> = {},
): AppServerPendingRequestNotification {
  return {
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      requestId: "req-acp-1",
      command,
      acpMethod: "session/request_permission",
      acpPermissionOptions: options,
      ...extraParams,
    },
  };
}

describe("mid-turn Full Access eligibility and responses", () => {
  it("blocks auto-approval on every security boundary", () => {
    const blockedCases: Array<[string, Partial<MidTurnApprovalEligibilityInput>]> = [
      ["fullAccessActive false", { fullAccessActive: false }],
      ["no active turn", { activeTurnId: undefined }],
      ["Codex plan turn", { backend: "codex", codexCollaborationMode: "plan" }],
      ["Codex unknown collaboration mode", { backend: "codex", codexCollaborationMode: undefined }],
      ["Antigravity plan turn", { backend: "acp:antigravity", isPlanTurn: true }],
      ["Claude plan turn", { backend: "claude", isPlanTurn: true }],
      ["ACP deny-all policy", { backend: "acp:grok", acpApprovalPolicy: "deny-all" }],
      ["Outpost approvals never", { runtimePolicy: { approvals: "never", executionModes: ["default", "auto", "full-access"] } }],
      ["Outpost disallows full-access", { runtimePolicy: { approvals: "ask", executionModes: ["default", "auto"] } }],
      ["Job Monitor thread", { isTaskMonitor: true }],
      ["headless automation", { isHeadlessAutomation: true }],
      ["managed review child", { isManagedReview: true }],
      ["workflow-lifetime request", { isWorkflowRequest: true }],
      ["raised turn ended", { isRaisedTurnEnded: true }],
      ["uncleared messaging contact input", { hasUnclearedContactInput: true }],
    ];

    for (const [, overrides] of blockedCases) {
      expect(isMidTurnAutoApprovalEligible(baseEligibility(overrides))).toBe(false);
      const decision = evaluateMidTurnApprovalRequest({
        eligibility: baseEligibility(overrides),
        request: codexCommandRequest("git status"),
      });
      expect(decision).toEqual({ approve: false, ineligible: true });
    }
  });

  it("approves routine commands and holds dangerous ones with a reason when eligible", () => {
    const routine = evaluateMidTurnApprovalRequest({
      eligibility: baseEligibility(),
      request: codexCommandRequest("git status"),
    });
    expect(routine).toEqual({ approve: true, response: { decision: "accept" } });

    const dangerous = evaluateMidTurnApprovalRequest({
      eligibility: baseEligibility(),
      request: codexCommandRequest("rm -rf dist"),
    });
    expect(dangerous).toMatchObject({
      approve: false,
      holdRule: "destructive_delete",
    });
    expect(dangerous.approve ? undefined : dangerous.holdLabel).toBeTruthy();
  });

  it("holds ACP prompts whose command came only from tool title (B7)", () => {
    const decision = evaluateMidTurnApprovalRequest({
      eligibility: baseEligibility({ backend: "acp:antigravity" }),
      request: acpPermissionRequest("Run cleanup", [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
      ]),
      trustedSignals: { commandSource: "title" },
    });
    expect(decision).toMatchObject({ approve: false, holdRule: "title_only_command" });
  });

  it("property: single-shot approval NEVER returns allow_always, accept_for_session, or policy amendments", () => {
    const optionKindArb = fc.constantFrom("allow_once", "allow_always", "reject_once", "reject_always");
    const optionArb = fc.record({
      optionId: fc.constantFrom("opt-once", "opt-once-2", "opt-always", "opt-reject"),
      kind: optionKindArb,
      name: fc.constant("Choice"),
    });

    fc.assert(
      fc.property(fc.array(optionArb, { maxLength: 6 }), (options) => {
        const req = acpPermissionRequest("git status", options);
        const res = buildSingleShotMidTurnApprovalResponse(req);
        const allowOnceIds = new Set(
          options.filter((o) => o.kind === "allow_once").map((o) => o.optionId),
        );
        if (allowOnceIds.size !== 1) {
          expect(res).toBeUndefined();
        } else {
          expect(res).toEqual({ decision: [...allowOnceIds][0] });
          // Ensure selected optionId is NOT an allow_always-only option
          const selected = options.filter((o) => o.optionId === res?.decision);
          expect(selected.some((o) => o.kind === "allow_once")).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
  });

  it("property: Codex availableDecisions without accept never returns accept_for_session or amendments", () => {
    const decisionArb = fc.constantFrom(
      "accept",
      "accept_for_session",
      "accept_with_execpolicy_amendment",
      "apply_network_policy_amendment",
      "decline",
      "cancel",
    );
    fc.assert(
      fc.property(fc.array(decisionArb, { minLength: 1, maxLength: 6 }), (decisions) => {
        const req = codexCommandRequest("git status", { availableDecisions: decisions });
        const res = buildSingleShotMidTurnApprovalResponse(req);
        if (decisions.includes("accept")) {
          expect(res).toEqual({ decision: "accept" });
        } else {
          expect(res).toBeUndefined();
        }
      }),
      { numRuns: 100 },
    );
  });
});

/**
 * DST state-machine model test (Invariant 7):
 * Exercises arbitrary interleavings of queueing Full Access, cancelling the queue,
 * arriving routine/risky prompts, operator clicks racing a sweep, uncleared
 * contact steers, and turn endings.
 */
describe("mid-turn Full Access DST state machine", () => {
  type PendingEntry = {
    id: string;
    risky: boolean;
    answeringByOperator: boolean;
    holdReason?: string;
    resolvedBy?: "operator" | "auto" | "turn-end";
  };

  type SystemState = {
    turnActive: boolean;
    queuedFullAccess: boolean;
    unclearedContactSteered: boolean;
    nextId: number;
    pending: Map<string, PendingEntry>;
    resolved: Map<string, "operator" | "auto" | "turn-end">;
    autoApprovalsAfterCancelOrTaint: number;
    autoApprovedRiskyCount: number;
    doubleResolveCount: number;
  };

  function makeSystem(): SystemState {
    return {
      turnActive: true,
      queuedFullAccess: false,
      unclearedContactSteered: false,
      nextId: 1,
      pending: new Map(),
      resolved: new Map(),
      autoApprovalsAfterCancelOrTaint: 0,
      autoApprovedRiskyCount: 0,
      doubleResolveCount: 0,
    };
  }

  function resolveEntry(state: SystemState, entry: PendingEntry, by: "operator" | "auto" | "turn-end"): void {
    if (state.resolved.has(entry.id)) {
      state.doubleResolveCount += 1;
      return;
    }
    entry.resolvedBy = by;
    state.resolved.set(entry.id, by);
    state.pending.delete(entry.id);
    if (by === "auto") {
      if (!state.turnActive || !state.queuedFullAccess || state.unclearedContactSteered) {
        state.autoApprovalsAfterCancelOrTaint += 1;
      }
      if (entry.risky) {
        state.autoApprovedRiskyCount += 1;
      }
    }
  }

  function evalRequest(state: SystemState, risky: boolean) {
    return evaluateMidTurnApprovalRequest({
      eligibility: baseEligibility({
        fullAccessActive: state.queuedFullAccess,
        activeTurnId: state.turnActive ? "turn-1" : undefined,
        hasUnclearedContactInput: state.unclearedContactSteered,
      }),
      request: codexCommandRequest(risky ? "rm -rf build" : "git status"),
    });
  }

  function assertInvariants(state: SystemState): void {
    expect(state.doubleResolveCount).toBe(0);
    expect(state.autoApprovalsAfterCancelOrTaint).toBe(0);
    expect(state.autoApprovedRiskyCount).toBe(0);
    for (const [id, entry] of state.pending) {
      expect(state.resolved.has(id)).toBe(false);
      // If eligible and not being answered by operator, no routine prompt may remain pending.
      if (state.turnActive && state.queuedFullAccess && !state.unclearedContactSteered && !entry.answeringByOperator) {
        expect(entry.risky).toBe(true);
        expect(entry.holdReason).toBeTruthy();
      }
    }
  }

  it("holds invariants across arbitrary command interleavings", () => {
    const stepArb = fc.oneof(
      fc.constant({ type: "queue_full_access" as const }),
      fc.constant({ type: "cancel_queue" as const }),
      fc.record({ type: fc.constant("arrive" as const), risky: fc.boolean() }),
      fc.constant({ type: "operator_begin_click" as const }),
      fc.constant({ type: "operator_finish_click" as const }),
      fc.constant({ type: "uncleared_steer" as const }),
      fc.constant({ type: "end_turn" as const }),
    );

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 5, maxLength: 30 }), (steps) => {
        const state = makeSystem();

        for (const step of steps) {
          switch (step.type) {
            case "queue_full_access": {
              if (!state.turnActive) break;
              state.queuedFullAccess = true;
              // Synchronous sweep of already-pending entries
              for (const entry of [...state.pending.values()]) {
                if (entry.answeringByOperator) continue;
                const decision = evalRequest(state, entry.risky);
                if (decision.approve) {
                  resolveEntry(state, entry, "auto");
                } else if (!decision.ineligible && decision.holdLabel) {
                  entry.holdReason = decision.holdLabel;
                }
              }
              break;
            }
            case "cancel_queue": {
              state.queuedFullAccess = false;
              break;
            }
            case "arrive": {
              if (!state.turnActive) break;
              const id = `req-${state.nextId++}`;
              const entry: PendingEntry = { id, risky: step.risky, answeringByOperator: false };
              const decision = evalRequest(state, step.risky);
              if (decision.approve) {
                resolveEntry(state, entry, "auto");
              } else {
                if (!decision.ineligible && decision.holdLabel) {
                  entry.holdReason = decision.holdLabel;
                }
                state.pending.set(id, entry);
              }
              break;
            }
            case "operator_begin_click": {
              const first = [...state.pending.values()].find((e) => !e.answeringByOperator);
              if (first) first.answeringByOperator = true;
              break;
            }
            case "operator_finish_click": {
              const clicking = [...state.pending.values()].find((e) => e.answeringByOperator);
              if (clicking) resolveEntry(state, clicking, "operator");
              break;
            }
            case "uncleared_steer": {
              if (state.turnActive) state.unclearedContactSteered = true;
              break;
            }
            case "end_turn": {
              state.turnActive = false;
              state.queuedFullAccess = false;
              for (const entry of [...state.pending.values()]) {
                resolveEntry(state, entry, "turn-end");
              }
              break;
            }
          }
          assertInvariants(state);
        }
      }),
      { numRuns: 100 },
    );
  });
});
