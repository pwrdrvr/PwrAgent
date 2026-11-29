import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  GuardianApprovalReviewAction,
  GuardianApprovalReviewStatus,
  ItemGuardianApprovalReviewCompletedNotification,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import {
  buildGuardianAssessmentEvent,
  normalizeAutoReviewNotification,
} from "../codex-app-server/auto-review";

const OVERRIDEABLE_ACTION_TYPES = new Set([
  "command",
  "execve",
  "applyPatch",
  "networkAccess",
  "mcpToolCall",
]);

const nonEmptyToken = fc.stringMatching(/^[a-zA-Z0-9._/-]{2,24}$/);

const guardianActionArb: fc.Arbitrary<GuardianApprovalReviewAction> = fc.oneof(
  fc.record({
    type: fc.constant("command" as const),
    source: fc.constantFrom("shell" as const, "unifiedExec" as const),
    command: nonEmptyToken,
    cwd: fc.constant("/repo"),
  }),
  fc.record({
    type: fc.constant("execve" as const),
    source: fc.constant("shell" as const),
    program: nonEmptyToken,
    argv: fc.array(nonEmptyToken, { minLength: 1, maxLength: 4 }),
    cwd: fc.constant("/repo"),
  }),
  fc.record({
    type: fc.constant("applyPatch" as const),
    cwd: fc.constant("/repo"),
    files: fc.array(nonEmptyToken, { minLength: 1, maxLength: 3 }),
  }),
  fc.record({
    type: fc.constant("networkAccess" as const),
    target: nonEmptyToken,
    host: fc.constant("api.example.com"),
    protocol: fc.constantFrom("http" as const, "https" as const, "socks5Tcp" as const, "socks5Udp" as const),
    port: fc.integer({ min: 1, max: 65535 }),
  }),
  fc.record({
    type: fc.constant("mcpToolCall" as const),
    server: nonEmptyToken,
    toolName: nonEmptyToken,
    connectorId: fc.option(nonEmptyToken, { nil: null }),
    connectorName: fc.option(nonEmptyToken, { nil: null }),
    toolTitle: fc.option(nonEmptyToken, { nil: null }),
  }),
  fc.record({
    type: fc.constant("writeStdin" as const),
    approvalId: nonEmptyToken,
    processId: nonEmptyToken,
    stdin: fc.constant("y\n"),
    cwd: fc.constant("/repo"),
  }),
  fc.record({
    type: fc.constant("requestPermissions" as const),
    reason: fc.option(nonEmptyToken, { nil: null }),
    permissions: fc.constant({ network: null, fileSystem: null }),
  }),
);

const statusArb = fc.constantFrom<GuardianApprovalReviewStatus>(
  "inProgress",
  "approved",
  "denied",
  "timedOut",
  "aborted",
);

describe("Codex Guardian auto-review normalization properties", () => {
  it("emits snake_case GuardianAssessmentEvent iff status is denied and action is overrideable", () => {
    fc.assert(
      fc.property(
        guardianActionArb,
        statusArb,
        fc.constantFrom("low" as const, "medium" as const, "high" as const),
        fc.option(nonEmptyToken, { nil: null }),
        (action, status, riskLevel, rationale) => {
          const completed: ItemGuardianApprovalReviewCompletedNotification = {
            threadId: "thread-guardian-1",
            turnId: "turn-1",
            reviewId: "review-1",
            targetItemId: "item-1",
            decisionSource: "agent",
            startedAtMs: 1_000,
            completedAtMs: 1_250,
            action,
            review: {
              status,
              riskLevel,
              userAuthorization: "low",
              rationale,
            },
          };

          const event = buildGuardianAssessmentEvent(completed);
          const expectedOverrideable =
            status === "denied" && OVERRIDEABLE_ACTION_TYPES.has(action.type);

          if (expectedOverrideable) {
            expect(event).toBeDefined();
            expect(event?.id).toBe("review-1");
            expect(event?.turn_id).toBe("turn-1");
            expect(event?.status).toBe("denied");
            expect(event?.risk_level).toBe(riskLevel);
            expect(event?.user_authorization).toBe("low");
            const serializedAction = event?.action as Record<string, unknown>;
            // Verify camelCase keys and enum values were converted to snake_case.
            for (const key of Object.keys(serializedAction)) {
              expect(key).not.toMatch(/[A-Z]/);
            }
            if (typeof serializedAction.type === "string") {
              expect(serializedAction.type).not.toMatch(/[A-Z]/);
            }
            if (typeof serializedAction.protocol === "string") {
              expect(serializedAction.protocol).not.toMatch(/[A-Z]/);
            }
            if (typeof serializedAction.source === "string") {
              expect(serializedAction.source).not.toMatch(/[A-Z]/);
            }
          } else {
            expect(event).toBeUndefined();
          }

          // Verify the normalized AppServerNotification carries matching guardianReview metadata.
          const normalized = normalizeAutoReviewNotification(
            "item/autoApprovalReview/completed",
            completed,
          );
          expect(normalized?.method).toBe("item/completed");
          if (normalized?.method === "item/completed") {
            const item = normalized.params.item as {
              data?: {
                guardianReview?: {
                  reviewId: string;
                  threadId: string;
                  status: string;
                  actionSummary: string;
                  approvalEvent?: Record<string, unknown>;
                };
              };
            };
            const reviewDetail = item.data?.guardianReview;
            expect(reviewDetail?.reviewId).toBe("review-1");
            expect(reviewDetail?.threadId).toBe("thread-guardian-1");
            expect(reviewDetail?.actionSummary.length).toBeGreaterThan(0);
            expect(reviewDetail?.approvalEvent).toEqual(event);
          }
        },
      ),
    );
  });
});
