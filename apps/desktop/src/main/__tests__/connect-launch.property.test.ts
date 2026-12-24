import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { codexSpeedSettings } from "@pwragent/shared/codex-speed";
import { admitLaunch, describeLaunch, launchRow, maxLaunchBytes, type LaunchProvider } from "../federation/connect-launch";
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
        expect(offer.access).not.toContain("full-access");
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
      admitLaunch(provider, { model: row.id, reasoningEffort: row.effort, ...codexSpeedSettings(offer.speed!) });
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
  const startThread = vi.fn(async () => ({ backend: "codex", threadId: "t", executionMode: "default" }));
  const registry = { startThread, rememberPhoneLaunchSettings: vi.fn(), listBackends: async () => ({ backends: [{ kind: "codex", label: "Codex",
    available: true, capabilities: { createThread: true }, executionModes, launchpadOptions: { models: [{ id: "m1" }] } }] }) };
  return { startThread, create: connectOwnerPort(registry as unknown as Parameters<typeof connectOwnerPort>[0],
    {} as Parameters<typeof connectOwnerPort>[1]).createThread! };
}
const available = modes.map(mode => ({ mode, label: mode, available: true }));

it("never starts Full Access for a phone, whatever the provider offers", async () => {
  const { create, startThread } = owner(available);
  await expect(create({ backend: "codex", model: "m1", choice: { executionMode: "full-access" } }))
    .rejects.toMatchObject({ wireCode: WireErrorCode.ERR_SCOPE_DENIED, message: "Full Access can only be started on the computer." });
  expect(startThread).not.toHaveBeenCalled();
});

it("refuses Auto where the runtime has lost it, rather than starting on Default Access", async () => {
  const { create, startThread } = owner(available.map(option => ({ ...option, available: option.mode !== "auto" })));
  await expect(create({ backend: "codex", model: "m1", choice: { executionMode: "auto" } }))
    .rejects.toMatchObject({ wireCode: WireErrorCode.ERR_INVALID_REQUEST });
  expect(startThread).not.toHaveBeenCalled();
});
