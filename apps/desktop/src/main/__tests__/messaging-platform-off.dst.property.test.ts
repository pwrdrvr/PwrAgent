import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import type { MessagingPlatformStatusEvent } from "@pwragent/shared/contracts/messaging";
import type { DesktopMessagingConfig } from "../messaging/messaging-config";
import type { DesktopMessagingAdapter } from "../messaging/messaging-runtime";
import { drainSchedulerUntil } from "./helpers/dst-kit";
import {
  cleanupMessagingRuntimeStores,
  createBackendBridge,
  initializeFederationForMessagingTests,
  prepareMessagingRuntimeStore,
} from "./helpers/messaging-runtime-harness";

// Rule: a platform the operator switched off reads as off. It carries no
// error from a connection that no longer exists, whatever its last start did
// and however starts and switches overlapped. While it stays off, applying
// settings again reports nothing new, so an unrelated save costs no work in
// the windows that listen.

vi.mock("../log", () => ({
  getMainLogger: vi.fn(() => ({
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  })),
}));

vi.mock("../state/migration", () => ({
  migrateIfNeeded: () => ({ status: "already-migrated" }),
}));

vi.mock("../profile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../profile")>();
  return {
    ...actual,
    resolveActiveProfilePath: (
      relativePath: Parameters<typeof actual.resolveActiveProfilePath>[0],
      options?: Parameters<typeof actual.resolveActiveProfilePath>[1],
    ) =>
      relativePath === "state/state.db"
        ? ":memory:"
        : actual.resolveActiveProfilePath(relativePath, options),
  };
});

const START_ERROR = "Network request for 'getWebhookInfo' failed!";

type Switch = "on" | "platform-off" | "messaging-off";

function configFor(position: Switch): DesktopMessagingConfig {
  if (position === "messaging-off") return { enabled: false } as DesktopMessagingConfig;
  return {
    inputDebounceMs: 0,
    telegram: {
      channel: "telegram",
      enabled: position === "on",
      botToken: "telegram-token",
      authorizedActorIds: [{ id: "user-1", displayName: "" }],
    },
  } as DesktopMessagingConfig;
}

beforeEach(async () => {
  await initializeFederationForMessagingTests();
  await prepareMessagingRuntimeStore("pwragent-platform-off-");
});

afterEach(cleanupMessagingRuntimeStores);

async function runScenario(
  switches: readonly Switch[],
  startsThatFail: readonly boolean[],
  scheduler?: fc.Scheduler,
): Promise<void> {
  const { DesktopMessagingRuntime: Runtime } = await import(
    "../messaging/messaging-runtime"
  );
  let starts = 0;
  let lastStartFailed = false;
  const events: MessagingPlatformStatusEvent[] = [];
  const runtime = new Runtime({
    adapterFactory: ({ config }) => config.telegram && config.telegram.enabled !== false
      ? [{
          authorizedActorIds: ["user-1"],
          capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
          channel: "telegram",
          start: async () => {
            const fails = startsThatFail[starts++] ?? false;
            await scheduler?.schedule(Promise.resolve(), "adapter start");
            lastStartFailed = fails;
            if (fails) throw new Error(START_ERROR);
          },
          stop: async () => {},
        } as unknown as DesktopMessagingAdapter]
      : [],
    backendBridge: createBackendBridge(),
    config: configFor("on"),
  });
  runtime.onPlatformStatus((event) => events.push(event));
  try {
    const pending: Promise<unknown>[] = [runtime.start()];
    for (const position of switches) {
      // Overlap only under a scheduler; otherwise each switch settles first.
      if (!scheduler) await Promise.all(pending);
      pending.push(runtime.applyConfig(configFor(position)));
    }
    if (scheduler) {
      let done = false;
      const settled = Promise.all(pending).finally(() => { done = true; });
      settled.catch(() => {});
      await drainSchedulerUntil(scheduler, () => done);
      await settled;
    } else {
      await Promise.all(pending);
    }

    const [status] = runtime.getPlatformStatuses();
    const last = switches.at(-1) ?? "on";
    if (last === "on") {
      expect(status?.health).toBe(lastStartFailed ? "errored" : "enabled");
      return;
    }
    if (starts > 0) expect(status?.health).toBe("suspended");
    expect(status?.reason).not.toBe(START_ERROR);

    const reported = events.length;
    await runtime.applyConfig(configFor(last));
    await runtime.applyConfig(configFor(last));
    expect(events.length - reported).toBe(0);
  } finally {
    await runtime.stop();
  }
}

describe("a platform switched off after its connection failed", () => {
  it("drops the failed start's error when the platform is switched off", async () => {
    await runScenario(["platform-off"], [true]);
  });

  it("drops the failed start's error when all messaging is switched off", async () => {
    await runScenario(["messaging-off"], [true]);
  });

  it("leaves a running channel that settings do not list alone", async () => {
    const { DesktopMessagingRuntime: Runtime } = await import(
      "../messaging/messaging-runtime"
    );
    const runtime = new Runtime({
      adapterFactory: () => [{
        authorizedActorIds: ["user-1"],
        capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
        channel: "custom-channel",
        start: async () => {},
        stop: async () => {},
      } as unknown as DesktopMessagingAdapter],
      backendBridge: createBackendBridge(),
      config: configFor("platform-off"),
    });
    try {
      await runtime.start();
      await runtime.applyConfig(configFor("platform-off"));
      expect(runtime.getPlatformStatuses()).toEqual([
        expect.objectContaining({ platform: "custom-channel", health: "enabled" }),
      ]);
    } finally {
      await runtime.stop();
    }
  });

  it("matches the last switch for every order of starts, failures and switches", async () => {
    // The first start imports the controller. The scheduler counts turns, not
    // time, so it cannot wait for real module loading.
    await runScenario(["on"], []);
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom<Switch>("on", "platform-off", "messaging-off"), {
        minLength: 1,
        maxLength: 6,
        size: "max",
      }),
      fc.array(fc.boolean(), { maxLength: 7, size: "max" }),
      fc.scheduler(),
      runScenario,
    ), { numRuns: 5 });
  });
});
