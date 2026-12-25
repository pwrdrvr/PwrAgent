import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { isThreadDependencyRefreshEvent } from "../useThreadDependencyIndicators";

describe("isThreadDependencyRefreshEvent", () => {
  it("matches exactly dependency updates, dependency invalidations, stream resets, and peer reconnects", () => {
    fc.assert(fc.property(
      fc.constantFrom(
        "thread/dependencies/updated",
        "navigation/invalidated",
        "federation/eventStream/changed",
        "federation/peerStatus/changed",
        "turn/started",
        "thread/name/updated",
      ),
      fc.constantFrom("thread/dependencies/updated", "thread/scheduledAction/updated", "thread/name/updated", undefined),
      fc.constantFrom("connected", "disconnected", "connecting", "reconnecting"),
      (method, sourceMethod, status) => {
        const event = {
          backend: "codex",
          notification: method === "navigation/invalidated"
            ? { method, params: sourceMethod ? { sourceMethod } : {} }
            : method === "federation/peerStatus/changed"
              ? { method, params: { instanceId: "peer", status } }
              : { method, params: {} },
        } as unknown as AgentEvent;
        const expected = method === "thread/dependencies/updated"
          || (method === "navigation/invalidated" && sourceMethod === "thread/dependencies/updated")
          || method === "federation/eventStream/changed"
          || (method === "federation/peerStatus/changed" && status === "connected");
        expect(isThreadDependencyRefreshEvent(event)).toBe(expected);
      },
    ));
  });
});
