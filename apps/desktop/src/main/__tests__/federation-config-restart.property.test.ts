import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DESKTOP_FEDERATION_PROTOCOL_MODES,
  type DesktopFederationProtocolMode,
  type DesktopSettingsConfigPatch,
} from "@pwragent/shared/contracts/settings";
import { applyFederationConfigPatch, subscribeFederationConfig } from "../federation/federation-config-subscription";
import { FederationRestartCoalescer } from "../federation/federation-restart-coalescer";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";

/**
 * One Settings write reaches the Federation runtime twice: the config store's
 * subscription sees the change while the write publishes, and the Settings IPC
 * then calls `applyFederationConfigPatch` for the same patch. A restart tears
 * every peer session and remote terminal down, so the promise is:
 *
 * - a restart pass starts only when restart-relevant config changed since the
 *   previous pass started (no pass repeats what the last one already read);
 * - once everything settles, the last pass read the current config (no change
 *   is lost);
 * - a Settings write that changed that config resolves only after a pass that
 *   started after the write has finished (the write awaits its effect).
 *
 * Restart-relevant means every `[federation]` key except the three the
 * subscription documents as applied in place. Scope: config edits are the only
 * restart triggers generated here; a session toggle restarts with config
 * unchanged by design and is not modeled.
 */

type FederationPatch = NonNullable<DesktopSettingsConfigPatch["federation"]>;

type Command =
  | { kind: "settingsWrite"; patch: FederationPatch }
  | { kind: "externalEdit"; protocolMode: DesktopFederationProtocolMode }
  | { kind: "finishPass" };

const IN_PLACE_KEYS = new Set(["cloudflareGatewayEnabled", "outpostModelProxies", "resourceCheckoutsEnabled", "sharePhoneCapacity", "sharePhoneConnection"]);
const BASE_TOML = '[federation]\nmode = "dual"\nlisten_port = 47830\n';

function restartRelevant(federation: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(federation).filter(([key]) => !IN_PLACE_KEYS.has(key)));
}

const protocolMode = fc.constantFrom(...DESKTOP_FEDERATION_PROTOCOL_MODES);
const federationPatch: fc.Arbitrary<FederationPatch> = fc.record(
  {
    protocolMode,
    listenPort: fc.constantFrom(47830, 49000),
    cloudflareGatewayEnabled: fc.boolean(),
    resourceCheckoutsEnabled: fc.boolean(),
    sharePhoneCapacity: fc.boolean(),
    sharePhoneConnection: fc.boolean(),
  },
  { requiredKeys: [] },
).filter((patch) => Object.keys(patch).length > 0);

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: federationPatch.map((patch) => ({ kind: "settingsWrite" as const, patch })) },
  { weight: 1, arbitrary: protocolMode.map((mode) => ({ kind: "externalEdit" as const, protocolMode: mode })) },
  { weight: 3, arbitrary: fc.constant({ kind: "finishPass" as const }) },
);

const scenario = fc.array(command, { minLength: 1, maxLength: 16, size: "max" });

async function yieldTurns(count = 5): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function replay(commands: readonly Command[]): Promise<void> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "federation-config-restart-"));
  const configPath = path.join(directory, "config.toml");
  writeFileSync(configPath, BASE_TOML);
  const store = new DesktopConfigStore({ configPath });

  // Oracle state, fed by a listener registered before the code under test so
  // a change is recorded before the subscription can start a pass for it.
  let previousRelevant = restartRelevant(store.read("federation"));
  let changedSinceLastPassStart = false;
  const unsubscribeOracle = store.subscribe(["federation"], ({ values }) => {
    const next = restartRelevant(values.federation);
    if (!isDeepStrictEqual(next, previousRelevant)) changedSinceLastPassStart = true;
    previousRelevant = next;
  });

  let passStarts = 0;
  let passesCompleted = 0;
  let lastObserved = restartRelevant(store.read("federation"));
  let releasePass: (() => void) | undefined;
  const violations: string[] = [];
  const restarts = new FederationRestartCoalescer(async () => {
    passStarts += 1;
    if (!changedSinceLastPassStart) {
      violations.push(`pass ${passStarts} started with no restart-relevant change since the previous pass`);
    }
    changedSinceLastPassStart = false;
    lastObserved = restartRelevant(store.read("federation"));
    await new Promise<void>((resolve) => { releasePass = resolve; });
    releasePass = undefined;
    passesCompleted += 1;
  });
  const runtime = {
    restart: () => restarts.request(),
    pendingRestart: () => restarts.pending(),
    applyCloudflareGatewaySetting: async () => {},
    reconcileOutpostModelProxies: async () => undefined,
  };
  const errors: unknown[] = [];
  const unsubscribe = subscribeFederationConfig(store, runtime, (error) => errors.push(error));
  const writes: Promise<void>[] = [];

  async function drain(): Promise<void> {
    for (let attempt = 0; attempt < 20 && (releasePass || restarts.pending()); attempt += 1) {
      releasePass?.();
      await yieldTurns();
    }
    expect(restarts.pending(), "restart passes drained").toBeUndefined();
  }

  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "settingsWrite") {
        const before = restartRelevant(store.read("federation"));
        // The pass that serves this write starts while the write publishes.
        const startedBeforeWrite = passStarts;
        await store.write({ federation: cmd.patch }, ["federation"]);
        const changed = !isDeepStrictEqual(before, restartRelevant(store.read("federation")));
        // The Settings IPC awaits this after the write returns.
        writes.push(applyFederationConfigPatch(runtime, cmd.patch).then(() => {
          if (changed && passesCompleted < startedBeforeWrite + 1) {
            violations.push(`write ${step} resolved before a pass that read it finished`);
          }
        }));
      } else if (cmd.kind === "externalEdit") {
        writeFileSync(configPath, `${BASE_TOML}protocol_mode = "${cmd.protocolMode}"\n`);
        store.reloadFromDisk("watch");
      } else {
        releasePass?.();
        await yieldTurns();
      }
    }
    await drain();
    await Promise.all(writes);
    expect({
      violations,
      errors,
      lastObserved,
    }).toEqual({
      violations: [],
      errors: [],
      lastObserved: restartRelevant(store.read("federation")),
    });
  } finally {
    releasePass?.();
    unsubscribe();
    unsubscribeOracle();
    store.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("Federation config restarts", () => {
  // Shrunk counterexample: one Settings write of a new protocol mode ran a
  // second full restart pass, because the subscription had already requested
  // one and `applyFederationConfigPatch` requested another while it ran.
  it("restarts once when the PWF3 switch writes a new protocol mode", () => replay([
    { kind: "settingsWrite", patch: { protocolMode: "auto" } },
  ]));

  // Shrunk counterexample: a Settings write that repeats the saved value
  // restarted Federation although nothing the runtime reads had changed.
  it("does not restart for a Settings write that changes nothing", () => replay([
    { kind: "settingsWrite", patch: { protocolMode: "legacy" } },
  ]));

  it("folds a change written during a pass into exactly one more pass", () => replay([
    { kind: "settingsWrite", patch: { protocolMode: "auto" } },
    { kind: "settingsWrite", patch: { listenPort: 49000 } },
    { kind: "externalEdit", protocolMode: "force_legacy" },
    { kind: "finishPass" },
  ]));

  it("agrees with the restart oracle for generated write sequences", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
