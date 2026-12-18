import { describe, expect, it } from "vitest";
import type { BackendAcpRuntimeCapabilities } from "@pwragent/shared/contracts/backend";
import { buildAcpCapabilities } from "../app-server/acp-backend-adapter";
import { buildCapabilities } from "../app-server/thread-model-options";

/**
 * `threadForkFromTurn` is the promise a viewer reads before it sends a turn
 * boundary: "any-turn" only where the owner's fork honours `lastTurnId`.
 */
describe("threadForkFromTurn capability", () => {
  it.each([
    { version: undefined, scope: "latest-turn" },
    { version: "codex-cli 0.143.0", scope: "latest-turn" },
    { version: "codex-cli 0.144.0", scope: "any-turn" },
    { version: "0.174.0", scope: "any-turn" },
  ])("Codex $version forks from $scope", ({ version, scope }) => {
    expect(buildCapabilities(["thread/fork"], "codex", version).threadForkFromTurn).toEqual({ scope });
    // An empty method list is a surface that predates discovery and has thread/fork.
    expect(buildCapabilities([], "codex", version).threadForkFromTurn).toEqual({ scope });
  });

  it("is absent where Codex cannot fork", () => {
    const capabilities = buildCapabilities(["thread/start", "turn/start"], "codex", "0.174.0");
    expect(capabilities.forkThread).toBe(false);
    expect(capabilities.threadForkFromTurn).toBeUndefined();
  });

  it("an ACP agent with session/fork forks only at its tip; one without it cannot fork", () => {
    const forking = { agentCapabilities: { session: { fork: true } } } as unknown as BackendAcpRuntimeCapabilities;
    expect(buildAcpCapabilities(undefined, forking)).toMatchObject({
      forkThread: true,
      threadForkFromTurn: { scope: "latest-turn" },
    });
    const plain = buildAcpCapabilities(undefined, undefined);
    expect(plain.forkThread).toBeUndefined();
    expect(plain.threadForkFromTurn).toBeUndefined();
  });
});
