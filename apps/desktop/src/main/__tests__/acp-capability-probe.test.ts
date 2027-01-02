import os from "node:os";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { recordWithSessionRuntimeCapabilities, shouldReprobeAcpCapabilities } from "../acp/acp-capability-freshness";
import { probeAcpRuntimeCapabilities, refreshAcpRuntimeCapabilities } from "../acp/acp-capability-probe";
import {
  formatGrokMissingPermissionModeError,
  formatGrokUnsupportedVersionError,
} from "../acp/acp-discovery-error";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { discoverAcpRuntimeCapabilities } from "../acp/acp-runtime-discovery";
import { describeInstalledAcpBackend } from "../app-server/acp-backend-adapter";

vi.mock("../acp/acp-runtime-discovery", () => ({
  discoverAcpRuntimeCapabilities: vi.fn(),
}));

const managedAntigravity: AcpInstalledAgentRecord = {
  backendId: "acp:antigravity",
  registryId: "antigravity",
  name: "Antigravity",
  version: "1.5.16",
  distributionKind: "local",
  distributionSource: "agy",
  installStatus: "installed",
  authStatus: "not-required",
  verificationStatus: "not-applicable",
  allowlistRuleId: "local-antigravity-cli",
  installedAt: 1,
  updatedAt: 2,
  launchDescriptor: {
    backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
    command: "/fixture/agy", args: ["acp"], env: {}, managedAntigravityFallback: true,
  },
};

it("shares a managed Antigravity discovery between Settings and the background probe", async () => {
  const discover = vi.mocked(discoverAcpRuntimeCapabilities);
  for (const settingsFirst of [false, true]) {
    discover.mockReset();
    const response = Promise.withResolvers<Awaited<ReturnType<typeof discoverAcpRuntimeCapabilities>>>();
    discover.mockReturnValue(response.promise);
    const controller = new AbortController();
    const startSettings = () => probeAcpRuntimeCapabilities(managedAntigravity, os.tmpdir(), 1_000, { signal: controller.signal });
    const startBackground = () => refreshAcpRuntimeCapabilities(managedAntigravity, os.tmpdir());
    const first = settingsFirst ? startSettings() : startBackground();
    const second = settingsFirst ? startBackground() : startSettings();
    const settings = settingsFirst ? first : second;
    const background = settingsFirst ? second : first;
    const settled = Promise.all([expect(settings).rejects.toThrow("cancelled"), expect(background).resolves.toMatchObject({
      lastDiscoveredAt: expect.any(Number),
    })]);
    try {
      await Promise.resolve();
      expect(discover).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort(new Error("cancelled"));
      response.resolve({});
      await settled;
    }
  }
});

it("waits for the cancelled Antigravity process to close before re-probing the same runtime", async () => {
  const discover = vi.mocked(discoverAcpRuntimeCapabilities);
  discover.mockReset();
  const draining = Promise.withResolvers<Awaited<ReturnType<typeof discoverAcpRuntimeCapabilities>>>();
  discover.mockReturnValueOnce(draining.promise).mockResolvedValueOnce({});
  const controller = new AbortController();
  const first = probeAcpRuntimeCapabilities(managedAntigravity, os.tmpdir(), undefined, { signal: controller.signal });
  await Promise.resolve();
  const cancelled = expect(first).rejects.toThrow("cancelled");
  controller.abort(new Error("cancelled"));
  await cancelled;
  expect(discover.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  const replacement = refreshAcpRuntimeCapabilities(managedAntigravity, os.tmpdir());
  try {
    expect(discover).toHaveBeenCalledTimes(1);
  } finally {
    draining.resolve({});
    await replacement;
  }
  expect(discover).toHaveBeenCalledTimes(2);
});

it("keeps the carried model list when Antigravity only reports protocol capabilities", async () => {
  const models = { currentModelId: "model-a", availableModels: [{ id: "model-a" }] };
  vi.mocked(discoverAcpRuntimeCapabilities).mockResolvedValueOnce({
    runtimeCapabilities: { schemaVersion: 1, status: "discovered", agentCapabilities: { loadSession: true } },
  });
  const result = await probeAcpRuntimeCapabilities({
    ...managedAntigravity,
    runtimeCapabilities: { schemaVersion: 1, status: "stale", models },
  }, os.tmpdir());
  expect(result.record.runtimeCapabilities).toMatchObject({ models, agentCapabilities: { loadSession: true } });
});

it("recovers Gemini CLI after the consumer account is replaced", async () => {
  const now = Date.now();
  const runtime = {
    schemaVersion: 1,
    status: "discovered",
  } as const;
  const previouslyDiscovered = {
    backendId: "acp:gemini",
    registryId: "gemini",
    name: "Gemini CLI",
    version: "0.42.0",
    distributionKind: "local",
    distributionSource: "gemini",
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-gemini-cli",
    installedAt: now,
    updatedAt: now,
    lastDiscoveredAt: now,
    runtimeCapabilities: runtime,
  } as const;
  const rejection = "json-rpc error (-32000): This client is no longer supported for Gemini Code Assist for individuals.\nTo continue using Gemini, please migrate to the Antigravity suite of products.";
  const discover = vi.mocked(discoverAcpRuntimeCapabilities);
  discover.mockRejectedValueOnce(new Error(rejection));
  const failure = await probeAcpRuntimeCapabilities(previouslyDiscovered, os.tmpdir());
  expect(failure.record.lastDiscoveryError).toBe(rejection);
  expect(failure.record.runtimeCapabilities).toBeUndefined();
  expect(failure.error).toContain("paid Gemini API key");
  expect(shouldReprobeAcpCapabilities(
    { ...previouslyDiscovered, lastDiscoveryError: rejection }, previouslyDiscovered.version, now,
  )).toBe(true);

  await fc.assert(fc.asyncProperty(
    fc.constantFrom("ACP request timed out", "ACP transport closed", "Could not start executable"),
    async (inconclusiveError) => {
      discover.mockRejectedValueOnce(new Error(inconclusiveError));
      const recheck = await probeAcpRuntimeCapabilities(failure.record, os.tmpdir());
      expect(recheck.error).toBe(inconclusiveError);
      expect(recheck.record.lastDiscoveryError).toBe(rejection);
    },
  ));

  // Even a successful session with no model catalog proves auth recovered.
  discover.mockResolvedValueOnce({});
  const recovery = await probeAcpRuntimeCapabilities(failure.record, os.tmpdir());
  expect(recovery.error).toBeUndefined();
  expect(recovery.record.backendId).toBe("acp:gemini");
  expect(recovery.record.lastDiscoveryError).toBeUndefined();
});

// Model of an ACP agent's cached capabilities across Settings saves of its
// environment rows, Settings probes, and agent processes (each started under
// the rows saved at launch) reporting session capabilities. Promise: whenever
// a non-forced refresh treats the cache as fresh, its capabilities came from
// the rows saved now; a failed probe never marks old capabilities as new.
type CapabilityOp =
  | { kind: "save"; revision: string | undefined }
  | { kind: "refresh"; succeeds: boolean }
  | { kind: "launch" }
  | { kind: "report"; process: number };

async function replayCapabilities(ops: readonly CapabilityOp[]): Promise<void> {
  const discover = vi.mocked(discoverAcpRuntimeCapabilities);
  const now = 2_000_000_000_000;
  let saved: string | undefined;
  let record: AcpInstalledAgentRecord = {
    ...managedAntigravity, backendId: "acp:gemini", registryId: "gemini", launchDescriptor: undefined,
    runtimeCapabilities: { discoveredAt: now } as never, lastDiscoveredAt: now,
  };
  // The rows the cached capabilities' content came from.
  let contentFrom: string | undefined;
  const processes: Array<string | undefined> = [];
  for (const [step, op] of ops.entries()) {
    if (op.kind === "save") {
      saved = op.revision;
    } else if (op.kind === "launch") {
      processes.push(saved);
    } else if (op.kind === "report") {
      if (!processes.length) continue;
      const launched = processes[op.process % processes.length];
      record = recordWithSessionRuntimeCapabilities(record, { discoveredAt: now } as never, now, true, launched);
      contentFrom = launched;
    } else if (shouldReprobeAcpCapabilities(record, record.version, now, { providerEnvRevision: saved })) {
      discover.mockReset();
      if (op.succeeds) discover.mockResolvedValueOnce({ runtimeCapabilities: { discoveredAt: now } as never });
      else discover.mockRejectedValueOnce(new Error("ACP request timed out"));
      record = (await probeAcpRuntimeCapabilities(record, os.tmpdir(), undefined, { providerEnvRevision: saved })).record;
      if (op.succeeds) contentFrom = saved;
    } else {
      expect({ step, cachedFrom: contentFrom }).toEqual({ step, cachedFrom: saved });
    }
  }
}

const capabilityOp: fc.Arbitrary<CapabilityOp> = fc.oneof(
  fc.record({ kind: fc.constant("save" as const), revision: fc.constantFrom(undefined, "rev-a", "rev-b") }),
  fc.record({ kind: fc.constant("refresh" as const), succeeds: fc.boolean() }),
  fc.constant({ kind: "launch" as const }),
  fc.record({ kind: fc.constant("report" as const), process: fc.nat({ max: 3 }) }),
);

// Shrunk from the model with session reports keeping the probe's stamp: a
// process started under old rows reported after the new rows' probe.
it("re-probes after a process started under old rows reports over a new probe", async () => {
  await replayCapabilities([
    { kind: "save", revision: "rev-a" },
    { kind: "launch" },
    { kind: "save", revision: "rev-b" },
    { kind: "refresh", succeeds: true },
    { kind: "report", process: 0 },
    { kind: "refresh", succeeds: false },
  ]);
});

it("re-probes capabilities after the agent's environment rows change", async () => {
  await fc.assert(fc.asyncProperty(fc.array(capabilityOp, { minLength: 1, maxLength: 14, size: "max" }), replayCapabilities));
});

it("gives a managed Antigravity probe with other environment rows its own process", async () => {
  const discover = vi.mocked(discoverAcpRuntimeCapabilities);
  discover.mockReset();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof discoverAcpRuntimeCapabilities>>>();
  discover.mockReturnValue(pending.promise);
  const before = refreshAcpRuntimeCapabilities(managedAntigravity, os.tmpdir(), undefined, { providerEnvRevision: "rev-a" });
  const after = refreshAcpRuntimeCapabilities(managedAntigravity, os.tmpdir(), undefined, { providerEnvRevision: "rev-b" });
  await Promise.resolve();
  try {
    expect(discover).toHaveBeenCalledTimes(2);
  } finally {
    pending.resolve({});
    await Promise.all([before, after]);
  }
});

it("clears cached Grok capabilities and marks Grok unavailable on below-floor or missing-permission_mode probes, then recovers on upgrade", async () => {
  const now = Date.now();
  const validGrokCapabilities = {
    schemaVersion: 1 as const,
    status: "discovered" as const,
    configOptions: [
      {
        id: "permission_mode",
        label: "Permissions",
        category: "mode",
        type: "select" as const,
        currentValue: "default",
        values: [
          { value: "default", label: "Default" },
          { value: "auto", label: "Auto" },
        ],
      },
    ],
  };
  const grokRecord: AcpInstalledAgentRecord = {
    backendId: "acp:grok",
    registryId: "grok",
    name: "Grok",
    version: "1.0.70",
    distributionKind: "local",
    distributionSource: "grok agent stdio",
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-grok-cli",
    installedAt: now,
    updatedAt: now,
    lastDiscoveredAt: now,
    runtimeCapabilities: validGrokCapabilities,
  };
  const discover = vi.mocked(discoverAcpRuntimeCapabilities);

  for (const rejection of [
    formatGrokUnsupportedVersionError("1.0.69"),
    formatGrokUnsupportedVersionError("1.0.69 (b06756fd)"),
    formatGrokMissingPermissionModeError("1.0.70"),
    formatGrokMissingPermissionModeError("1.0.70 (b06756fd)"),
  ]) {
    discover.mockRejectedValueOnce(new Error(rejection));
    const failure = await probeAcpRuntimeCapabilities(grokRecord, os.tmpdir());
    expect(failure.error).toBe(rejection);
    expect(failure.record.lastDiscoveryError).toBe(rejection);
    expect(failure.record.runtimeCapabilities).toBeUndefined();
    expect(failure.record.lastDiscoveredAt).toBeUndefined();
    expect(describeInstalledAcpBackend(failure.record)).toMatchObject({
      available: false,
      unavailableReason: rejection,
    });
    expect(shouldReprobeAcpCapabilities(failure.record, "1.0.70", now)).toBe(true);

    // An inconclusive timeout preserves the incompatible-Grok restriction.
    discover.mockRejectedValueOnce(new Error("ACP request timed out"));
    const timeoutRecheck = await probeAcpRuntimeCapabilities(failure.record, os.tmpdir());
    expect(timeoutRecheck.record.lastDiscoveryError).toBe(rejection);
    expect(timeoutRecheck.record.runtimeCapabilities).toBeUndefined();

    // Upgrading to a Grok CLI that advertises permission_mode clears the error.
    discover.mockResolvedValueOnce({ runtimeCapabilities: validGrokCapabilities });
    const recovery = await probeAcpRuntimeCapabilities(failure.record, os.tmpdir());
    expect(recovery.error).toBeUndefined();
    expect(recovery.record.lastDiscoveryError).toBeUndefined();
    expect(recovery.record.runtimeCapabilities).toEqual(validGrokCapabilities);
    expect(describeInstalledAcpBackend(recovery.record).available).toBe(true);
  }

  // A transient failure while re-probing a stale planning-only Grok cache
  // still evicts that incompatible catalog instead of keeping it live.
  discover.mockRejectedValueOnce(new Error("ACP request timed out"));
  const stalePlanningRecord: AcpInstalledAgentRecord = {
    ...grokRecord,
    runtimeCapabilities: {
      schemaVersion: 1,
      status: "discovered",
      modes: {
        currentModeId: "build",
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
      },
    },
  };
  const transientOnStale = await probeAcpRuntimeCapabilities(stalePlanningRecord, os.tmpdir());
  expect(transientOnStale.record.runtimeCapabilities).toBeUndefined();
});
