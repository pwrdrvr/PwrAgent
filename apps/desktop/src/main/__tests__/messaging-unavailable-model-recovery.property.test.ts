import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  UNAVAILABLE_MODEL_SWITCH_COST_NOTE,
  formatUnavailableModelMessage,
} from "@pwragent/shared/unavailable-model";
import { messagingInboundHarness } from "./fixtures/messaging-inbound-harness";

type SetModelFailureMode = "none" | "genericError" | "unavailableRace";

type MessagingScenarioConfig = {
  catalogSize: number;
  setModelFailureMode: SetModelFailureMode;
  failDeliveryOnce: boolean;
};

type MessagingCommand =
  | { kind: "sendMessage" }
  | { kind: "paginateNext" }
  | { kind: "paginatePrev" }
  | { kind: "selectVisibleModel" }
  | { kind: "selectRetiredModel" }
  | { kind: "cancel" }
  | { kind: "shrinkCatalog" };

function buildCatalog(size: number): BackendModelOption[] {
  const models: BackendModelOption[] = [];
  for (let index = 0; index < size; index += 1) {
    models.push({
      id: `gemini-4-m${index}`,
      label: `Gemini 4 Model ${index}`,
      ...(index === 0 ? { current: true } : {}),
      supportsReasoning: true,
      defaultReasoningEffort: "high",
      reasoningEfforts: ["low", "medium", "high"],
    });
  }
  return models;
}

function makeSummary(models: BackendModelOption[]): BackendSummary {
  return {
    kind: "acp:antigravity",
    label: "Antigravity",
    available: true,
    methods: ["session/new", "session/prompt"],
    capabilities: {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: false,
      toolUse: true,
      approvalRequests: true,
      multiDirectoryThreads: true,
    },
    executionModes: [
      { mode: "default", label: "Default Access", available: true, isDefault: true },
      { mode: "full-access", label: "Full Access", available: true },
    ],
    launchpadOptions: {
      models,
      reasoningEfforts: ["low", "medium", "high"],
      supportsFastMode: false,
    },
  };
}

async function replay(
  config: MessagingScenarioConfig,
  commands: MessagingCommand[],
  options?: { expectPaginationExecutions?: number },
) {
  const harness = await messagingInboundHarness({ route: "binding" });
  let paginationExecutions = 0;
  try {
    const initialStatusSurface = {
      channel: harness.channel.channel,
      id: "status-card-surface-1",
    };
    const existing = await harness.store.findActiveBindingForChannel(harness.channel);
    expect(existing).toBeDefined();
    await harness.store.upsertBinding({
      ...existing!,
      backend: "acp:antigravity",
      statusSurface: initialStatusSurface,
      preferences: { ...existing!.preferences, model: "gemini-3.8-flash", updatedAt: 1_000 },
    });

    // Track total live pending intents stored across the whole store (not just latest).
    const activePendingIds = new Set<string>();
    const origUpsertPending = harness.store.upsertPendingIntent.bind(harness.store);
    const origDeletePending = harness.store.deletePendingIntent.bind(harness.store);
    vi.spyOn(harness.store, "upsertPendingIntent").mockImplementation(async (intent) => {
      activePendingIds.add(intent.id);
      return await origUpsertPending(intent);
    });
    vi.spyOn(harness.store, "deletePendingIntent").mockImplementation(async (id) => {
      activePendingIds.delete(id);
      return await origDeletePending(id);
    });

    let liveModels = buildCatalog(config.catalogSize);
    let ownerModel = "gemini-3.8-flash";
    let shouldFailNextDelivery = config.failDeliveryOnce;
    let deliveryRejectedThisStep = false;

    const origDeliver = harness.controllerOptions.adapter.deliver.bind(harness.controllerOptions.adapter);
    vi.spyOn(harness.controllerOptions.adapter, "deliver").mockImplementation(async (intent, context) => {
      if (shouldFailNextDelivery && intent.kind === "single_select") {
        shouldFailNextDelivery = false;
        deliveryRejectedThisStep = true;
        return {
          outcome: "failed" as const,
          channel: harness.channel.channel,
          deliveredAt: 2_000,
        };
      }
      return await origDeliver(intent, context);
    });

    harness.controllerOptions.backend = {
      ...harness.backend,
      getNavigationSelectedDetail: async (request) => ({
        protocol: 2,
        revision: "fixture",
        ref: request.ref,
        identity: "present",
        readiness: "ready",
        thread: {
          id: request.ref.threadId,
          source: "acp:antigravity",
          title: "Antigravity thread",
          titleSource: "explicit",
          linkedDirectories: [],
          inbox: { inInbox: false },
          executionMode: "default",
          model: ownerModel,
        },
      }),
      getThreadAdmissionState: async (request) => ({
        thread: {
          id: request.threadId,
          source: "acp:antigravity",
          title: "Antigravity thread",
          titleSource: "explicit",
          linkedDirectories: [],
          inbox: { inInbox: false },
          executionMode: "default",
          model: ownerModel,
        },
        threadStatus: "idle",
      }),
      listBackends: async () => ({ fetchedAt: 2_000, backends: [makeSummary(liveModels)] }),
      setThreadModelSettings: async (request) => {
        if (config.setModelFailureMode === "genericError") {
          throw new Error("Transient RPC timeout");
        }
        if (config.setModelFailureMode === "unavailableRace") {
          throw new Error(formatUnavailableModelMessage({
            backend: "acp:antigravity",
            model: request.model ?? "unknown",
            availableModels: liveModels.map((m) => m.id),
          }));
        }
        ownerModel = request.model ?? ownerModel;
        return {
          backend: "acp:antigravity" as const,
          threadId: request.threadId,
          model: ownerModel,
          reasoningEffort: "high",
        };
      },
      startTurn: async (request) => {
        if (!liveModels.some((model) => model.id === ownerModel)) {
          throw new Error(formatUnavailableModelMessage({
            backend: "acp:antigravity",
            model: ownerModel,
            availableModels: liveModels.map((m) => m.id),
          }));
        }
        return { backend: request.backend, threadId: request.threadId, turnId: "turn-ok" };
      },
    };

    let expectedStatusSurface = initialStatusSurface;
    const assertInvariants = async (step: string, allowStatusSurfaceRefresh = false) => {
      // Scaling & leak invariant: never stack more than 1 active pending recovery intent.
      expect({ step, activePendingCount: activePendingIds.size }).toMatchObject({
        step,
      });
      expect(activePendingIds.size, `step=${step} leaked pending intents`).toBeLessThanOrEqual(1);

      const currentBinding = await harness.store.findActiveBindingForChannel(harness.channel);
      if (allowStatusSurfaceRefresh && currentBinding?.statusSurface) {
        expectedStatusSurface = currentBinding.statusSurface;
      }
      // Status card surface must never be clobbered by recovery flows.
      expect({ step, statusSurface: currentBinding?.statusSurface }).toEqual({
        step,
        statusSurface: expectedStatusSurface,
      });
      // Binding model preference must never diverge from owner model after failed setThreadModelSettings.
      expect({ step, bindingModel: currentBinding?.preferences?.model, ownerModel }).toEqual({
        step,
        bindingModel: ownerModel,
        ownerModel,
      });
    };

    for (const [index, cmd] of commands.entries()) {
      const label = `${index}:${cmd.kind}`;
      if (cmd.kind === "shrinkCatalog") {
        liveModels = liveModels.slice(0, Math.max(1, Math.floor(liveModels.length / 2)));
        continue;
      }

      if (cmd.kind === "sendMessage") {
        deliveryRejectedThisStep = false;
        const modelWasAvailable = liveModels.some((model) => model.id === ownerModel);
        const deliveriesBefore = harness.deliveries.length;
        await harness.controller.handleInboundEvent(harness.event(`Prompt ${index}`));
        const newPickers = harness.deliveries
          .slice(deliveriesBefore)
          .filter((intent) => intent.kind === "single_select");
        for (const picker of newPickers) {
          if (picker.kind === "single_select") {
            expect(picker.prompt).toContain(ownerModel);
            expect(picker.prompt).toContain(UNAVAILABLE_MODEL_SWITCH_COST_NOTE);
          }
        }
        if (deliveryRejectedThisStep) {
          expect(activePendingIds.size, `step=${label} leaked pending intent on rejected delivery`).toBe(0);
        }
        await assertInvariants(label, modelWasAvailable);
        continue;
      }

      const pending = await harness.store.findActivePendingIntentForChannel({
        actorId: "fixture-actor",
        channel: harness.channel,
        now: 2_000,
      });
      if (!pending || pending.intent.kind !== "single_select") {
        continue;
      }

      if (cmd.kind === "paginateNext" || cmd.kind === "paginatePrev") {
        const expectedActionId =
          cmd.kind === "paginateNext"
            ? "status:model:recovery:next"
            : "status:model:recovery:previous";
        const target = pending.intent.choices.find(
          (choice) => choice.id === expectedActionId,
        );
        if (!target) {
          if (options?.expectPaginationExecutions) {
            throw new Error(`Expected pagination choice ${expectedActionId} at ${label}`);
          }
          continue;
        }
        const deliveriesBefore = harness.deliveries.length;
        await harness.controller.handleInboundEvent({
          ...harness.event(),
          kind: "callback",
          actionId: target.id,
          value: target.value,
          sourceSurface: pending.surface,
          interaction: { channel: harness.channel.channel, id: `page-${index}` },
        });
        paginationExecutions += 1;
        const pagePicker = harness.deliveries.slice(deliveriesBefore).find((i) => i.kind === "single_select");
        if (pagePicker && pagePicker.kind === "single_select") {
          expect(pagePicker.prompt).toContain(ownerModel);
          expect(pagePicker.prompt).toContain(UNAVAILABLE_MODEL_SWITCH_COST_NOTE);
        }
        await assertInvariants(label);
        continue;
      }

      if (cmd.kind === "selectVisibleModel") {
        const choice = pending.intent.choices.find((c) => c.id === "status:model:recovery-set");
        if (!choice) continue;
        let caught: unknown;
        try {
          await harness.controller.handleInboundEvent({
            ...harness.event(),
            kind: "callback",
            actionId: choice.id,
            value: choice.value,
            sourceSurface: pending.surface,
            interaction: { channel: harness.channel.channel, id: `pick-${index}` },
          });
        } catch (error) {
          caught = error;
        }
        if (config.setModelFailureMode !== "genericError") {
          expect(caught).toBeUndefined();
        }
        await assertInvariants(label);
        continue;
      }

      if (cmd.kind === "selectRetiredModel") {
        await harness.controller.handleInboundEvent({
          ...harness.event(),
          kind: "callback",
          actionId: "status:model:recovery-set",
          value: { model: "gemini-3.8-flash" },
          sourceSurface: pending.surface,
          interaction: { channel: harness.channel.channel, id: `pick-retired-${index}` },
        });
        await assertInvariants(label);
        continue;
      }

      if (cmd.kind === "cancel") {
        await harness.controller.handleInboundEvent({
          ...harness.event(),
          kind: "callback",
          actionId: "status:model:recovery-cancel",
          sourceSurface: pending.surface,
          interaction: { channel: harness.channel.channel, id: `cancel-${index}` },
        });
        expect(activePendingIds.size).toBe(0);
        await assertInvariants(label);
      }
    }
    if (options?.expectPaginationExecutions !== undefined) {
      expect(paginationExecutions).toBe(options.expectPaginationExecutions);
    }
  } finally {
    await harness.close();
  }
}

const configArb: fc.Arbitrary<MessagingScenarioConfig> = fc.record({
  catalogSize: fc.constantFrom(3, 25),
  setModelFailureMode: fc.constantFrom<SetModelFailureMode>("none", "genericError", "unavailableRace"),
  failDeliveryOnce: fc.boolean(),
});

const commandArb: fc.Arbitrary<MessagingCommand> = fc.oneof(
  fc.constant({ kind: "sendMessage" as const }),
  fc.constant({ kind: "paginateNext" as const }),
  fc.constant({ kind: "paginatePrev" as const }),
  fc.constant({ kind: "selectVisibleModel" as const }),
  fc.constant({ kind: "selectRetiredModel" as const }),
  fc.constant({ kind: "cancel" as const }),
  fc.constant({ kind: "shrinkCatalog" as const }),
);

describe("messaging unavailable-model recovery MBT", () => {
  // Pinned counterexample: repeated messages, retired picks, and pagination
  // previously stacked unbounded pending_intents rows instead of replacing them.
  it("keeps active pending recovery intents bounded at <= 1 across repeats and pagination", () =>
    replay(
      { catalogSize: 25, setModelFailureMode: "none", failDeliveryOnce: false },
      [
        { kind: "sendMessage" },
        { kind: "paginateNext" },
        { kind: "paginatePrev" },
        { kind: "selectRetiredModel" },
        { kind: "sendMessage" },
        { kind: "cancel" },
      ],
      { expectPaginationExecutions: 2 },
    ));

  // Pinned counterexample: a rejected picker delivery previously leaked an orphaned pending intent.
  it("deletes the pending recovery intent when platform delivery is rejected", () =>
    replay(
      { catalogSize: 3, setModelFailureMode: "none", failDeliveryOnce: true },
      [{ kind: "sendMessage" }, { kind: "sendMessage" }],
    ));

  // Pinned counterexample: setThreadModelSettings failure previously mutated binding.preferences.model
  // before backend confirmation and failed to re-present the picker on an unavailable-model race.
  it("keeps binding preferences atomic and re-presents picker on unavailable-model race", () =>
    replay(
      { catalogSize: 3, setModelFailureMode: "unavailableRace", failDeliveryOnce: false },
      [{ kind: "sendMessage" }, { kind: "selectVisibleModel" }],
    ));

  it("keeps pending recovery intents bounded and binding preferences consistent across pagination, retries, and races", async () => {
    await fc.assert(
      fc.asyncProperty(
        configArb,
        fc.array(commandArb, { minLength: 1, maxLength: 8, size: "max" }),
        (config, commands) => replay(config, commands),
      ),
      { numRuns: 5 },
    );
  });
});
