import fc from "fast-check";
import { expect, it } from "vitest";
import type { MessagingInboundTextEvent } from "@pwragent/messaging-interface";
import type { MessagingPermissionId } from "@pwragent/shared/contracts/rbac";
import { MessagingAccessControl } from "../messaging/core/messaging-access-control";
import type { MessagingAccessContext } from "../messaging/core/messaging-access-context";

type Action =
  | { type: "grant"; permission: MessagingPermissionId; enabled: boolean }
  | { type: "enforce"; enabled: boolean }
  | { type: "admit"; enabled: boolean }
  | { type: "check"; remote: boolean };

it("matches current actor and grant state across revocation, re-admission and local/remote retries", async () => {
  const required: MessagingPermissionId[] = ["message.reply", "thread.execution.full_access", "federation.remote_control"];
  const action: fc.Arbitrary<Action> = fc.oneof(
    fc.record({ type: fc.constant("grant" as const), permission: fc.constantFrom(...required), enabled: fc.boolean() }),
    fc.record({ type: fc.constant("enforce" as const), enabled: fc.boolean() }),
    fc.record({ type: fc.constant("admit" as const), enabled: fc.boolean() }),
    fc.record({ type: fc.constant("check" as const), remote: fc.boolean() }),
  );
  await fc.assert(fc.asyncProperty(fc.array(action, { minLength: 12, maxLength: 48, size: "max" }), async (actions) => {
    let enforced = true;
    let admitted = true;
    let resolutions = 0;
    const permissions = new Set<MessagingPermissionId>(required);
    const event: MessagingInboundTextEvent = { id: "fixture-retry", kind: "text", receivedAt: 1000,
      actor: { platformUserId: "fixture-actor" }, channel: { channel: "telegram", conversation: { id: "fixture-topic", kind: "topic" } },
      text: "Fixture request" };
    const access = new MessagingAccessControl({
      config: { rbacPolicy: { resolveIfEnforcing: () => {
        resolutions += 1;
        return enforced ? { permissions: new Set(permissions), roleIds: ["fixture-role"], matchedSubjects: [], rejected: false } : null;
      } } },
      now: () => 1000,
      host: () => ({ desktopActivityLog: () => undefined, newIntentId: () => "fixture-denial",
        deliver: async () => ({ channel: "telegram", deliveredAt: 1000, outcome: "presented" }) }),
    } as unknown as MessagingAccessContext, [event.actor.platformUserId]);
    for (const step of actions) {
      if (step.type === "enforce") enforced = step.enabled;
      else if (step.type === "admit") {
        admitted = step.enabled;
        access.updateAuthorizedActorIds(admitted ? [event.actor.platformUserId] : []);
      } else if (step.type === "grant") {
        if (step.enabled) permissions.add(step.permission);
        else permissions.delete(step.permission);
      } else {
        const expected = enforced
          ? required.slice(0, step.remote ? 3 : 2).every((permission) => permissions.has(permission))
          : admitted;
        const before = resolutions;
        const decision = access.requireFullAccessReply(event, step.remote);
        if (expected) expect(decision, "allowed dispatch must not yield after reading current grants").toBe(true);
        expect(await decision).toBe(expected);
        expect(resolutions - before).toBe(1);
      }
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
