import { describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { MessagingPermissionId } from "@pwragent/shared/contracts/rbac";
import { UNAVAILABLE_MODEL_SWITCH_COST_NOTE } from "@pwragent/shared/unavailable-model";
import { messagingInboundHarness } from "./fixtures/messaging-inbound-harness";

const ANTIGRAVITY_SUMMARY: BackendSummary = {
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
    models: [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", current: true, supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high"] },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", supportsReasoning: true, defaultReasoningEffort: "high", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
    ],
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    supportsFastMode: false,
  },
};

describe("messaging unavailable-model recovery", () => {
  it("replies with the unavailable model, uncached context cost explanation, and interactive model picker, then applies the chosen model", async () => {
    const harness = await messagingInboundHarness({ route: "binding" });
    try {
      const existing = await harness.store.findActiveBindingForChannel(harness.channel);
      expect(existing).toBeDefined();
      await harness.store.upsertBinding({
        ...existing!,
        backend: "acp:antigravity",
        preferences: { ...existing!.preferences, model: "gemini-3.8-flash", updatedAt: 1_000 },
      });

      const setThreadModelSettings = vi.fn(async (request: { model?: string }) => ({
        backend: "acp:antigravity" as const,
        threadId: existing!.threadId,
        model: request.model,
        reasoningEffort: "high",
      }));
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
            model: "gemini-3.8-flash",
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
            model: "gemini-3.8-flash",
          },
          threadStatus: "idle",
        }),
        listBackends: async () => ({ fetchedAt: 2_000, backends: [ANTIGRAVITY_SUMMARY] }),
        setThreadModelSettings,
        startTurn: async () => {
          throw new Error(
            'model="gemini-3.8-flash" is not available for backend="acp:antigravity". Available models: gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen.',
          );
        },
      };

      await harness.controller.handleInboundEvent(harness.event("Please finish the migration"));

      const picker = harness.deliveries.find((intent) => intent.kind === "single_select");
      expect(picker).toBeDefined();
      if (!picker || picker.kind !== "single_select") return;
      expect(picker.prompt).toContain("gemini-3.8-flash");
      expect(picker.prompt).toContain("Antigravity");
      expect(picker.prompt).toContain(UNAVAILABLE_MODEL_SWITCH_COST_NOTE);

      const neonChoice = picker.choices.find(
        (choice) => choice.id === "status:model:recovery-set"
          && choice.value
          && typeof choice.value === "object"
          && !Array.isArray(choice.value)
          && choice.value.model === "gemini-4-neon",
      );
      expect(neonChoice).toBeDefined();
      expect(picker.choices.some((choice) => choice.id === "status:model:recovery-cancel")).toBe(true);

      const pending = await harness.store.findActivePendingIntentForChannel({
        actorId: "fixture-actor",
        channel: harness.channel,
        now: 2_000,
      });
      expect(pending?.intent.id).toBe(picker.id);

      await harness.controller.handleInboundEvent({
        ...harness.event(),
        kind: "callback",
        actionId: neonChoice!.id,
        value: neonChoice!.value,
        sourceSurface: pending?.surface,
        interaction: { channel: harness.channel.channel, id: "pick-neon" },
      });

      expect(setThreadModelSettings).toHaveBeenCalledWith(expect.objectContaining({
        backend: "acp:antigravity",
        threadId: existing!.threadId,
        model: "gemini-4-neon",
      }));
      const updatedBinding = await harness.store.findActiveBindingForChannel(harness.channel);
      expect(updatedBinding?.preferences?.model).toBe("gemini-4-neon");
      expect(updatedBinding?.preferences?.reasoningEffort).toBe("high");

      const confirmation = harness.deliveries.at(-1);
      expect(confirmation?.kind).toBe("confirmation");
      if (confirmation?.kind === "confirmation") {
        expect(confirmation.title).toBe("Model updated");
        expect(confirmation.body).toContain("Gemini 4 Neon");
      }
      expect(await harness.store.findActivePendingIntentForChannel({
        actorId: "fixture-actor",
        channel: harness.channel,
        now: 2_000,
      })).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  it("supports cancelling model recovery and handles an empty replacement catalog cleanly", async () => {
    const harness = await messagingInboundHarness({ route: "binding" });
    try {
      const existing = await harness.store.findActiveBindingForChannel(harness.channel);
      await harness.store.upsertBinding({
        ...existing!,
        backend: "acp:antigravity",
        preferences: { ...existing!.preferences, model: "gemini-4-argon", updatedAt: 1_000 },
      });

      let offerModels = true;
      harness.controllerOptions.backend = {
        ...harness.backend,
        listBackends: async () => ({
          fetchedAt: 2_000,
          backends: [offerModels ? ANTIGRAVITY_SUMMARY : { ...ANTIGRAVITY_SUMMARY, launchpadOptions: { models: [] } }],
        }),
        startTurn: async () => {
          throw new Error('model="gemini-4-argon" is not available for backend="acp:antigravity".');
        },
      };

      await harness.controller.handleInboundEvent(harness.event("Check status"));
      const pending = await harness.store.findActivePendingIntentForChannel({
        actorId: "fixture-actor",
        channel: harness.channel,
        now: 2_000,
      });
      expect(pending).toBeDefined();

      await harness.controller.handleInboundEvent({
        ...harness.event(),
        kind: "callback",
        actionId: "status:model:recovery-cancel",
        sourceSurface: pending?.surface,
        interaction: { channel: harness.channel.channel, id: "cancel-recovery" },
      });
      const cancelled = harness.deliveries.at(-1);
      expect(cancelled?.kind).toBe("confirmation");
      if (cancelled?.kind === "confirmation") {
        expect(cancelled.title).toBe("Model unchanged");
      }

      offerModels = false;
      await harness.controller.handleInboundEvent(harness.event("Try again without catalog"));
      const fallbackError = harness.deliveries.at(-1);
      expect(fallbackError?.kind).toBe("error");
      if (fallbackError?.kind === "error") {
        expect(fallbackError.title).toBe("Model unavailable");
        expect(fallbackError.body).toContain("gemini-4-argon");
        expect(fallbackError.body).toContain(UNAVAILABLE_MODEL_SWITCH_COST_NOTE);
      }

      // When a picker is active and the catalog empties before a callback click,
      // the empty-catalog error path must clear the stale pending intent.
      offerModels = true;
      await harness.controller.handleInboundEvent(harness.event("Re-arm picker"));
      const rearmed = await harness.store.findActivePendingIntentForChannel({
        actorId: "fixture-actor",
        channel: harness.channel,
        now: 2_000,
      });
      expect(rearmed).toBeDefined();

      offerModels = false;
      await harness.controller.handleInboundEvent({
        ...harness.event(),
        kind: "callback",
        actionId: "status:model:recovery-set",
        value: { model: "gemini-4-neon" },
        sourceSurface: rearmed?.surface,
        interaction: { channel: harness.channel.channel, id: "pick-after-empty-catalog" },
      });
      expect(await harness.store.findActivePendingIntentForChannel({
        actorId: "fixture-actor",
        channel: harness.channel,
        now: 2_000,
      })).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  it("delivers a non-interactive error without storing a pending intent when the actor lacks thread.settings.model permission", async () => {
    const harness = await messagingInboundHarness({ route: "binding" });
    try {
      const existing = await harness.store.findActiveBindingForChannel(harness.channel);
      await harness.store.upsertBinding({
        ...existing!,
        backend: "acp:antigravity",
        preferences: { ...existing!.preferences, model: "gemini-3.8-flash", updatedAt: 1_000 },
      });

      const chatUserPermissions = new Set<MessagingPermissionId>(["message.reply"]);
      harness.controllerOptions.rbacPolicy = {
        isEnforcing: () => true,
        resolve: () => ({
          permissions: chatUserPermissions,
          roleIds: ["chat_user"],
          matchedSubjects: [],
          rejected: false,
        }),
      };
      harness.controllerOptions.backend = {
        ...harness.backend,
        listBackends: async () => ({ fetchedAt: 2_000, backends: [ANTIGRAVITY_SUMMARY] }),
        startTurn: async () => {
          throw new Error('model="gemini-3.8-flash" is not available for backend="acp:antigravity".');
        },
      };

      await harness.controller.handleInboundEvent(harness.event("Can you help with this?"));

      expect(harness.deliveries.some((intent) => intent.kind === "single_select")).toBe(false);
      const reply = harness.deliveries.at(-1);
      expect(reply?.kind).toBe("error");
      if (reply?.kind === "error") {
        expect(reply.title).toBe("Model unavailable");
        expect(reply.body).toContain("gemini-3.8-flash");
        expect(reply.body).toContain(UNAVAILABLE_MODEL_SWITCH_COST_NOTE);
        expect(reply.body).toContain("model-change permission");
      }
      expect(await harness.store.findActivePendingIntentForChannel({
        actorId: "fixture-actor",
        channel: harness.channel,
        now: 2_000,
      })).toBeUndefined();
    } finally {
      await harness.close();
    }
  });
});
