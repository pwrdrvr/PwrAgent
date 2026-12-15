import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  mcpConnectionIdsForNewThread,
  resolveMcpConnectionSetup,
  type McpConnectionStatus,
} from "../contracts/mcp-connections";

function connection(
  overrides: Partial<McpConnectionStatus> & { id: string },
): McpConnectionStatus {
  return {
    displayName: overrides.id,
    serverUrl: `https://${overrides.id}.example/mcp`,
    authMode: "oauth",
    kind: "remote",
    enabled: true,
    selectForNewThreads: true,
    configured: true,
    state: "ready",
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe("mcpConnectionIdsForNewThread", () => {
  it("seeds only the connections marked for new threads", () => {
    expect(
      mcpConnectionIdsForNewThread([
        connection({ id: "datadog" }),
        connection({ id: "linear", selectForNewThreads: false }),
        // An owner broker from an older build answers without the flag.
        connection({ id: "legacy", selectForNewThreads: undefined }),
      ]),
    ).toEqual(["datadog"]);
  });

  /**
   * `enabled` is the outer gate. A connection the operator withheld from every
   * thread must not reach a new one because a second switch still says yes.
   */
  it("never seeds a connection that is not offered to threads", () => {
    expect(
      mcpConnectionIdsForNewThread([connection({ id: "parked", enabled: false })]),
    ).toEqual([]);
  });

  /**
   * The thread's MCP access panel offers an unhealthy connection as an
   * Authorize button, not a switch, so a seeded one would be a default the
   * operator could not turn off from the thread.
   */
  it("never seeds a connection without working credentials", () => {
    expect(
      mcpConnectionIdsForNewThread([
        connection({ id: "unauthorized", configured: false, state: "disconnected" }),
        connection({ id: "expired", state: "reauthorization_required" }),
      ]),
    ).toEqual([]);
  });

  it("still seeds a signed-in connection whose server is briefly away", () => {
    expect(
      mcpConnectionIdsForNewThread([
        connection({ id: "blip", state: "temporarily_unavailable" }),
        connection({ id: "refreshing", state: "refreshing" }),
      ]),
    ).toEqual(["blip", "refreshing"]);
  });
});

describe("resolveMcpConnectionSetup", () => {
  it("says a ready connection is also on for new threads", () => {
    const summary = resolveMcpConnectionSetup({
      connection: connection({ id: "datadog" }),
      gatewayEnabled: true,
    });
    expect(summary.state).toBe("ready");
    expect(summary.detail).toMatch(/^On in every new thread/);
    expect(
      resolveMcpConnectionSetup({
        connection: connection({ id: "datadog", selectForNewThreads: false }),
        gatewayEnabled: true,
      }).detail,
    ).toMatch(/^Off in new threads/);
  });

  /*
   * The oracle is the seeding itself: a ready row claims "On in every new
   * thread" exactly when the next thread will start with it on. A recent
   * sign-in failure at discovery makes seeding skip a selected connection,
   * and the row used to keep saying it was on.
   */
  it("says on in new threads only for a connection new threads will start with", () => {
    fc.assert(
      fc.property(
        fc.record({
          kind: fc.constantFrom("remote" as const, "stdio" as const),
          selectForNewThreads: fc.boolean(),
          discovery: fc.constantFrom("none", "ready", "failed", "authFailed", "staleAuthFailed"),
        }),
        (input) => {
          const now = Date.now();
          const discovery: McpConnectionStatus["discovery"] = input.discovery === "none"
            ? undefined
            : input.discovery === "ready"
              ? { state: "ready", lastSuccessAt: now }
              : {
                state: "failed",
                authFailed: input.discovery !== "failed",
                lastFailure: {
                  at: input.discovery === "staleAuthFailed" ? now - 2 * 60 * 60_000 : now - 60_000,
                  message: "Sign-in failed.",
                },
              };
          const subject = connection({
            id: "subject",
            kind: input.kind,
            authMode: input.kind === "stdio" ? "none" : "oauth",
            selectForNewThreads: input.selectForNewThreads,
            ...(discovery ? { discovery } : {}),
          });
          const summary = resolveMcpConnectionSetup({ connection: subject, gatewayEnabled: true });
          expect(summary.state).toBe("ready");
          const seeded = mcpConnectionIdsForNewThread([subject]).includes("subject");
          expect(/^On in every new thread/.test(summary.detail)).toBe(seeded);
        },
      ),
    );
  });
});
