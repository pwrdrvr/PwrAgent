import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { CodexEnvironmentOption } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { codexSpeedSettings } from "@pwragent/shared/codex-speed";
import { admitEnvironment, admitLaunch, describeEnvironments, describeLaunch, launchRow, maxLaunchBytes, type LaunchProvider } from "../federation/connect-launch";
import { connectOwnerPort } from "../federation/connect-owner";

const levels = ["low", "medium", "high", "xhigh"];
const modes: ThreadExecutionMode[] = ["default", "auto", "full-access"];
const model = fc.record({
  id: fc.constantFrom("m1", "m2", "m3", "@router/m4", "@router/m5"),
  label: fc.option(fc.constantFrom("One", "Two"), { nil: undefined }),
  current: fc.boolean(),
  supportsReasoning: fc.option(fc.boolean(), { nil: undefined }),
  reasoningEfforts: fc.option(fc.subarray(levels), { nil: undefined }),
  supportsFast: fc.option(fc.boolean(), { nil: undefined }),
  serviceTiers: fc.option(fc.subarray(["priority", "ultrafast"]), { nil: undefined }),
}).map(({ id, ...rest }): BackendModelOption => ({ id, ...rest, ...(id.startsWith("@") ? { providerId: "router", providerLabel: "Router" } : {}) }));
const provider = fc.record({
  kind: fc.constantFrom("codex" as const, "claude" as const, "acp:kimi" as const),
  models: fc.uniqueArray(model, { selector: ({ id }) => id, maxLength: 5 }),
  efforts: fc.subarray(levels),
  available: fc.subarray(modes),
  codexFastAllowed: fc.option(fc.boolean(), { nil: undefined }),
}).map(({ kind, models, efforts, available, codexFastAllowed }): LaunchProvider => ({
  kind, label: "Agent", launchpadOptions: { models, reasoningEfforts: efforts }, codexFastAllowed,
  executionModes: modes.map(mode => ({ mode, label: mode, available: available.includes(mode) })),
}));

describe("what a phone may choose for a new thread", () => {
  it("property: admits exactly what it offers, and replaces nothing", () => {
    fc.assert(fc.property(provider, fc.constantFrom("m1", "m2", "m3", "@router/m4", "@router/m5", "gone"),
      fc.option(fc.constantFrom(...levels), { nil: undefined }), fc.constantFrom("standard" as const, "fast" as const, "ultrafast" as const),
      fc.constantFrom(...modes), (provider, id, effort, speed, access) => {
        const offer = describeLaunch(provider);
        const row = offer.models.find(model => model.id === id);
        const offered = !!row && (effort === undefined || row.efforts.includes(effort)) && row.speeds.includes(speed)
          && offer.access.includes(access);
        let admitted = true;
        try {
          expect(admitLaunch(provider, { model: id, reasoningEffort: effort, executionMode: access, ...codexSpeedSettings(speed) })).toBeUndefined();
        } catch (error) {
          expect(error).toHaveProperty("wireCode");
          admitted = false;
        }
        expect(admitted).toBe(offered);
        expect(offer.access[0]).toBe("default");
        expect(offer.access).toContain(offer.opens);
      }), { numRuns: 100 });
  });

  it("property: opens on settings that it would admit", () => {
    const saved = fc.record({ model: fc.constantFrom("m1", "@router/m4", "gone"), reasoningEffort: fc.constantFrom(...levels),
      fastMode: fc.boolean(), executionMode: fc.constantFrom(...modes) });
    fc.assert(fc.property(provider, saved, (provider, saved) => {
      const offer = describeLaunch(provider, { backend: provider.kind, ...saved });
      if (!provider.launchpadOptions?.models?.length) {
        expect(offer.model).toBeUndefined();
        return;
      }
      const row = offer.models.find(model => model.id === offer.model)!;
      admitLaunch(provider, { model: row.id, reasoningEffort: row.effort, executionMode: offer.opens, ...codexSpeedSettings(offer.speed!) });
      // The access last used here, unless this provider has lost it.
      if (offer.access.includes(saved.executionMode)) expect(offer.opens).toBe(saved.executionMode);
      else expect(offer.opens).toBe("default");
      if (offer.models.some(({ id }) => id === saved.model)) expect(offer.model).toBe(saved.model);
    }), { numRuns: 100 });
  });

  it("bounds a huge catalog, and always lists the model it opens on", () => {
    const models = Array.from({ length: 900 }, (_, i): BackendModelOption => ({ id: "vendor/" + "x".repeat(400) + i, label: "é".repeat(200) + i,
      supportsReasoning: true, reasoningEfforts: levels }));
    const offer = describeLaunch({ kind: "acp:opencode", label: "OpenCode", executionModes: [], launchpadOptions: { models } },
      { backend: "acp:opencode", executionMode: "default", model: models[850]!.id }, maxLaunchBytes / 4);
    expect(offer.model).toBe(models[850]!.id);
    expect(offer.models.map(({ id }) => id)).toContain(models[850]!.id);
    expect(offer.models.length).toBeLessThanOrEqual(100);
    expect(offer.models.length + offer.more).toBe(900);
    expect(encodeCbor(launchRow(offer)).length).toBeLessThan(maxLaunchBytes / 4 + 1024);
  });
});

function owner(executionModes: LaunchProvider["executionModes"]) {
  const startThread = vi.fn(async (_request: Record<string, unknown>) => ({ backend: "codex", threadId: "t", executionMode: "default" }));
  const registry = { startThread, rememberPhoneLaunchSettings: vi.fn(),
    readLaunchpadEnvironments: async () => new Map(), listBackends: async () => ({ backends: [{ kind: "codex", label: "Codex",
    available: true, capabilities: { createThread: true }, executionModes, launchpadOptions: { models: [{ id: "m1" }] } }] }) };
  const prepare = connectOwnerPort(registry as unknown as Parameters<typeof connectOwnerPort>[0],
    {} as Parameters<typeof connectOwnerPort>[1]).prepareThread!;
  return { startThread, create: async (request: Parameters<typeof prepare>[0]) => (await prepare(request))() };
}
const available = modes.map(mode => ({ mode, label: mode, available: true }));

it("starts Full Access for a phone that chose it, and never for one that did not", async () => {
  const { create, startThread } = owner(available);
  await create({ backend: "codex", model: "m1", choice: { executionMode: "full-access" } });
  await create({ backend: "codex", model: "m1", choice: {} });
  await create({ backend: "codex", model: "m1" });
  expect(startThread.mock.calls.map(([request]) => [request.executionMode, request.rejectExecutionModePromotion]))
    .toEqual([["full-access", true], ["default", true], ["default", true]]);
});

it("refuses an access the runtime has lost, rather than starting on Default Access", async () => {
  const { create, startThread } = owner(available.map(option => ({ ...option, available: option.mode === "default" })));
  for (const executionMode of ["auto", "full-access"] as const) await expect(create({ backend: "codex", model: "m1", choice: { executionMode } }))
    .rejects.toMatchObject({ wireCode: WireErrorCode.ERR_INVALID_REQUEST });
  expect(startThread).not.toHaveBeenCalled();
});

const environment = (id: string, name = id): CodexEnvironmentOption => ({ id, name, sourcePath: "/" + id, actions: [] });
it("property: runs the environment that was asked for, the one it opens on, or says it is gone", () => {
  const names = ["web", "ios", "gone"];
  fc.assert(fc.property(fc.subarray(names.slice(0, 2)), fc.constantFrom(undefined, null, ...names), fc.constantFrom(undefined, ...names),
    (here, requested, remembered) => {
      const options = here.map(id => environment(id)), offer = describeEnvironments(options, remembered);
      expect(offer.options.map(({ id }) => id)).toEqual(here);
      const asked = requested === undefined ? remembered : requested;
      if (requested && !here.includes(requested)) {
        expect(() => admitEnvironment(options, requested, remembered)).toThrow("no longer in this project");
        return;
      }
      const runs = admitEnvironment(options, requested, remembered)?.id;
      expect(runs).toBe(here.find(id => id === asked));
      // A phone that takes what is on show gets what the computer would open on.
      if (requested === undefined) expect(runs).toBe(offer.opens);
    }), { numRuns: 100 });
});

it("always lists the environment a project opens on, within the limit", () => {
  const offer = describeEnvironments(Array.from({ length: 40 }, (_, i) => environment("e" + i, "é".repeat(200))), "e39");
  expect(offer.options).toHaveLength(16);
  expect(offer.options.at(-1)!.id).toBe("e39");
  expect(offer.options[0]!.name!.length).toBeLessThanOrEqual(64);
});
