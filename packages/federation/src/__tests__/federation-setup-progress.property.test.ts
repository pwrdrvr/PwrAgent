import { describe, expect, it } from "vitest";
import type { CodexEnvironmentSetupProgressEvent } from "@pwragent/shared/contracts/agent";
import { FEDERATION_BACKEND_METHODS } from "../federation-backend-methods";
import { setupProgressDemandForRequest, setupProgressMatchesDemand } from "../federation-setup-progress";

const progress: CodexEnvironmentSetupProgressEvent = {
  directoryKey: "directory:repo", operationId: "operation", environmentId: "node",
  environmentName: "Node", command: "pnpm install", phase: "stdout", at: 2_000,
};

describe("setup progress demand", () => {
  it("retains a small identity for only the three setup-producing owner methods", () => {
    const allowed = new Set<string>([
      FEDERATION_BACKEND_METHODS.forkThread,
      FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment,
      FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
    ]);
    const request = { backend: "codex", threadId: "thread", sourceThreadId: "thread",
      directoryKey: "directory:repo", operationId: "operation", input: [{ type: "text", text: "private prompt" }] };
    for (const method of Object.values(FEDERATION_BACKEND_METHODS)) {
      const demand = setupProgressDemandForRequest(method, request);
      expect(Boolean(demand)).toBe(allowed.has(method));
      expect(JSON.stringify(demand ?? {})).not.toContain("private prompt");
    }
  });

  it.each([
    [FEDERATION_BACKEND_METHODS.forkThread,
      { backend: "codex", sourceThreadId: "parent", codexEnvironmentSetupProgressKey: "fork:custom" },
      { directoryKey: "fork:custom" }],
    [FEDERATION_BACKEND_METHODS.forkThread, { backend: "codex", sourceThreadId: "parent" },
      { directoryKey: "fork:codex:parent" }],
    [FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment, { backend: "codex", threadId: "thread" },
      { directoryKey: "thread:codex:thread" }],
    [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      { directoryKey: "directory:repo", codexEnvironmentSetupProgressKey: "launchpad:custom", operationId: "operation" },
      { directoryKey: "launchpad:custom", operationId: "operation" }],
    [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      { directoryKey: "directory:repo", operationId: "operation" },
      { directoryKey: "directory:repo", operationId: "operation" }],
  ] as const)("matches the dispatched %s request's progress identity", (method, request, expected) => {
    const demand = setupProgressDemandForRequest(method, request);
    expect(demand).toEqual(expected);
    const event = { ...progress, directoryKey: expected.directoryKey,
      operationId: "operationId" in expected ? expected.operationId : undefined };
    expect(setupProgressMatchesDemand(demand!, event)).toBe(true);
    expect(setupProgressMatchesDemand(demand!, { ...event, directoryKey: "other" })).toBe(false);
    expect(setupProgressMatchesDemand(demand!, { ...event, operationId: "other" })).toBe(false);
    expect(setupProgressMatchesDemand(demand!, { ...event, command: undefined } as unknown as CodexEnvironmentSetupProgressEvent)).toBe(false);
  });

  it("rejects missing or malformed request identities", () => {
    const cases: readonly [string, unknown][] = [
      [FEDERATION_BACKEND_METHODS.forkThread, null],
      [FEDERATION_BACKEND_METHODS.forkThread, {}],
      [FEDERATION_BACKEND_METHODS.forkThread, { backend: "codex" }],
      [FEDERATION_BACKEND_METHODS.forkThread, { backend: "codex", sourceThreadId: 4 }],
      [FEDERATION_BACKEND_METHODS.forkThread, { backend: 4, sourceThreadId: "parent" }],
      [FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment, {}],
      [FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment, { backend: "codex", threadId: 4 }],
      [FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment, { backend: 4, threadId: "thread" }],
      [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad, {}],
      [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad, { directoryKey: "" }],
      [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad, { directoryKey: 4 }],
      [FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad, { directoryKey: "repo", operationId: 4 }],
    ];
    for (const [method, request] of cases) expect(setupProgressDemandForRequest(method, request)).toBeUndefined();
    expect(setupProgressDemandForRequest(FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      { directoryKey: "directory:repo" })).toEqual({ directoryKey: "directory:repo" });
  });

  it("accepts each valid phase and rejects malformed progress fields", () => {
    const demand = { directoryKey: progress.directoryKey, operationId: progress.operationId };
    expect(setupProgressMatchesDemand(demand, null as unknown as CodexEnvironmentSetupProgressEvent)).toBe(false);
    for (const phase of ["started", "stdout", "stderr", "completed", "failed"] as const) {
      expect(setupProgressMatchesDemand(demand, { ...progress, phase })).toBe(true);
    }
    const optional = { cwd: "/repo", chunk: "tail", output: "whole", error: "failed",
      exitCode: 1, durationMs: 2, startedAt: 3, sequence: 4 };
    expect(setupProgressMatchesDemand(demand, { ...progress, ...optional })).toBe(true);
    for (const field of Object.keys(optional)) {
      expect(setupProgressMatchesDemand(demand, { ...progress, ...optional, [field]: null } as unknown as CodexEnvironmentSetupProgressEvent)).toBe(false);
    }
    for (const field of ["directoryKey", "environmentId", "environmentName", "command", "phase", "at"]) {
      expect(setupProgressMatchesDemand(demand, { ...progress, [field]: null } as unknown as CodexEnvironmentSetupProgressEvent)).toBe(false);
    }
    expect(setupProgressMatchesDemand(demand, { ...progress, phase: "unknown" } as unknown as CodexEnvironmentSetupProgressEvent)).toBe(false);
    expect(setupProgressMatchesDemand(demand, { ...progress, at: Infinity })).toBe(false);
  });
});
