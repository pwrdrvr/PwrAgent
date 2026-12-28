import fc from "fast-check";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MessagingConnectionError } from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import type { MessagingChannelKind } from "@pwragent/shared/contracts/messaging";
import type { DesktopMessagingConfig } from "../messaging/messaging-config";
import type {
  DesktopMessagingAdapter,
  DesktopMessagingRuntime,
} from "../messaging/messaging-runtime";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import {
  cleanupMessagingRuntimeStores,
  createBackendBridge,
  initializeFederationForMessagingTests,
  prepareMessagingRuntimeStore,
  telegramConfig,
} from "./helpers/messaging-runtime-harness";

// Rules, for a platform whose start failed:
// 1. While it stays switched on, a start that failed because the network or
//    the provider was unavailable is repeated until one succeeds, after 5 s,
//    10 s, 20 s, 40 s, then every 60 s.
// 2. A rejected credential is never tried again without the operator.
// 3. Nothing starts while the platform or messaging is off, after the lease
//    is lost, or once the app is quitting.
// 4. No start begins while an earlier adapter may still be connected.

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

const DEADLINE_MS = 1_000;
const OUTAGE = "Network request for 'getWebhookInfo' failed!";
const REJECTED = "Call to 'getWebhookInfo' failed! (401: Unauthorized)";

/**
 * One adapter start. `hang` settles only when stopped, as a request on a dead
 * network does. `stubborn` ignores a stop until it has connected, 4 s later.
 */
type Start = "ok" | "slow" | "network" | "rejected" | "hang" | "stubborn";
type Op =
  | { kind: "advance"; ms: number }
  | { kind: "on" | "platform-off" | "messaging-off" | "lease-lost" | "settings" | "online" };

/** The config loader leaves a platform out when it is switched off. */
function configFor(platformOn: boolean, inputDebounceMs = 0): DesktopMessagingConfig {
  return platformOn
    ? telegramConfig(inputDebounceMs)
    : { inputDebounceMs } as DesktopMessagingConfig;
}

function fakeAdapter(
  channel: MessagingChannelKind,
  start: () => Promise<void>,
  stop: () => Promise<void> = async () => {},
): DesktopMessagingAdapter {
  return {
    authorizedActorIds: ["user-1"],
    capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
    channel,
    start,
    stop,
  } as unknown as DesktopMessagingAdapter;
}

function expectedDelayMs(failures: number): number {
  return Math.min(5_000 * 2 ** (failures - 1), 60_000);
}

function failedAt(start: { kind: Start; at: number }): number | undefined {
  if (start.kind === "network") return start.at;
  return start.kind === "hang" || start.kind === "stubborn" ? start.at + DEADLINE_MS : undefined;
}

class World {
  readonly violations: string[] = [];
  readonly starts: { kind: Start; at: number; acts: number; failures: number }[] = [];
  networkIsBack = false;
  wanted = true;
  /** What the operator did that may start the platform again. */
  acts = 0;
  private readonly connected = new Set<number>();
  private backoffRestarted = false;
  private readonly pending = new Set<Promise<unknown>>();
  private debounce = 0;

  private constructor(readonly runtime: DesktopMessagingRuntime) {}

  static async create(plan: readonly Start[]): Promise<World> {
    const { DesktopMessagingRuntime: Runtime } = await import("../messaging/messaging-runtime");
    const world: World = new World(new Runtime({
      adapterFactory: ({ config }) => config.telegram ? [world.adapter(plan)] : [],
      adapterStartTimeoutMs: DEADLINE_MS,
      backendBridge: createBackendBridge(),
      config: configFor(true),
    }));
    world.track(world.runtime.start());
    await vi.advanceTimersByTimeAsync(0);
    return world;
  }

  get status() {
    return this.runtime.getPlatformStatuses()[0];
  }

  async apply(op: Op): Promise<void> {
    switch (op.kind) {
      case "advance":
        await vi.advanceTimersByTimeAsync(op.ms);
        return;
      case "platform-off":
        this.wanted = false;
        this.track(this.runtime.applyConfig(configFor(false)));
        break;
      case "messaging-off":
        this.wanted = false;
        this.track(this.runtime.applyConfig({ enabled: false } as DesktopMessagingConfig));
        break;
      case "lease-lost":
        // The lease coordinator stops the runtime when it cannot hold the lease.
        this.wanted = false;
        this.track(this.runtime.stop());
        break;
      case "settings":
        if (!this.wanted) return;
        this.debounce = this.debounce === 0 ? 250 : 0;
        this.acts += 1;
        this.track(this.runtime.applyConfig(configFor(true, this.debounce)));
        break;
      case "on":
        this.wanted = true;
        this.acts += 1;
        this.track(this.runtime.applyConfig(configFor(true, this.debounce)));
        break;
      case "online": {
        const last = this.starts.at(-1);
        const at = last && failedAt(last);
        if (at !== undefined && Date.now() >= at) this.backoffRestarted = true;
        this.runtime.retryFailedStartsNow();
        break;
      }
    }
    await vi.advanceTimersByTimeAsync(0);
  }

  /** Let every switch and settings change that is still queued finish. */
  async settle(): Promise<void> {
    for (let step = 0; step < 200 && this.pending.size > 0; step += 1) {
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(this.pending.size).toBe(0);
  }

  async end(): Promise<void> {
    this.wanted = false;
    this.track(this.runtime.stop());
    await this.settle();
  }

  private track(work: Promise<unknown>): void {
    const settled: Promise<unknown> = work.catch(() => {})
      .finally(() => this.pending.delete(settled));
    this.pending.add(settled);
  }

  private adapter(plan: readonly Start[]): DesktopMessagingAdapter {
    let id: number | undefined;
    let settled = false;
    const aborted = Promise.withResolvers<void>();
    return fakeAdapter("telegram", async () => {
      id = this.starts.length;
      const kind = this.networkIsBack ? "ok" : plan[id] ?? "ok";
      this.checkStart(kind);
      this.connected.add(id);
      try {
        if (kind === "network") {
          throw Object.assign(new Error(OUTAGE), { cause: { code: "ENOTFOUND" } });
        }
        if (kind === "rejected") throw new Error(REJECTED);
        if (kind === "hang") await aborted.promise;
        const waitMs = kind === "slow" ? 300 : kind === "stubborn" ? 4_000 : 0;
        if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
      } finally {
        settled = true;
      }
    }, async () => {
      aborted.resolve();
      if (settled && id !== undefined) this.connected.delete(id);
    });
  }

  private checkStart(kind: Start): void {
    const at = Date.now();
    const index = this.starts.length;
    if (!this.wanted) this.violations.push(`start ${index} while switched off`);
    if (this.connected.size > 0) {
      this.violations.push(`start ${index} while ${[...this.connected]} may be connected`);
    }
    const last = this.starts.at(-1);
    let failures = 0;
    // Every queued switch starts the platform once itself, whatever came before.
    if (last && last.acts === this.acts && this.pending.size === 0) {
      if (last.kind === "rejected") this.violations.push(`start ${index} after a rejection`);
      const lastFailedAt = failedAt(last);
      if (lastFailedAt !== undefined && !this.backoffRestarted) {
        failures = last.failures + 1;
        const waited = at - lastFailedAt;
        if (waited !== expectedDelayMs(failures)) {
          this.violations.push(`start ${index} after ${waited} ms, failure ${failures}`);
        }
      }
    }
    this.backoffRestarted = false;
    this.starts.push({ kind, at, acts: this.acts, failures });
  }
}

async function runScenario(
  plan: readonly Start[],
  ops: readonly Op[],
  ending: "network-returns" | "quit",
): Promise<void> {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const world = await World.create(plan);
  try {
    for (const op of ops) await world.apply(op);
    await world.settle();
    if (ending === "quit") {
      world.runtime.endStartRetries();
      world.wanted = false;
    }
    world.networkIsBack = true;
    const startsBefore = world.starts.length;
    const last = world.starts.at(-1);
    // The longest wait, plus a start that has to run into its deadline first.
    await vi.advanceTimersByTimeAsync(70_000);
    expect(world.violations).toEqual([]);
    if (ending === "quit") {
      expect(world.starts.length).toBe(startsBefore);
    } else if (!world.wanted) {
      expect(world.starts.length).toBe(startsBefore);
      expect(world.status?.health ?? "suspended").toBe("suspended");
      expect(world.status?.degradationReasons ?? []).toEqual([]);
    } else if (last?.kind === "rejected") {
      expect(world.starts.length).toBe(startsBefore);
      expect(world.status).toMatchObject({
        degradationReasons: [], health: "errored", reason: REJECTED,
      });
    } else {
      expect(world.status).toMatchObject({ degradationReasons: [], health: "enabled" });
    }
  } finally {
    await world.end();
    vi.useRealTimers();
  }
}

beforeAll(async () => {
  // The first start imports the controller, which simulated time cannot wait for.
  await import("../messaging/core/messaging-controller");
});

beforeEach(async () => {
  await initializeFederationForMessagingTests();
  await prepareMessagingRuntimeStore("pwragent-messaging-reconnect-");
});

afterEach(cleanupMessagingRuntimeStores);

describe("a platform whose start failed", () => {
  it("connects by itself once the network is back", async () => {
    await runScenario(["network"], [], "network-returns");
  });

  it("backs off to one attempt a minute and keeps going", async () => {
    await runScenario(
      Array<Start>(12).fill("network"),
      [{ kind: "advance", ms: 8 * 60_000 }],
      "network-returns",
    );
  });

  it("does not repeat a rejected credential", async () => {
    await runScenario(["rejected"], [{ kind: "online" }], "network-returns");
  });

  it("repeats a start that ran past its deadline, once that adapter is down", async () => {
    await runScenario(
      ["stubborn", "hang", "stubborn"],
      [{ kind: "advance", ms: 3_000 }, { kind: "settings" }, { kind: "advance", ms: 10_000 }],
      "network-returns",
    );
  });

  it.each(["platform-off", "messaging-off", "lease-lost"] as const)(
    "stops trying after %s",
    async (kind) => {
      await runScenario(["network"], [{ kind: "advance", ms: 2_000 }, { kind }], "network-returns");
    },
  );

  it("stops trying when the app quits", async () => {
    await runScenario(["network"], [], "quit");
  });

  it("says when it will try again, and tries at once when the network returns", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const world = await World.create(["network", "network"]);
    try {
      await world.apply({ kind: "advance", ms: 5_000 });
      expect(world.status).toMatchObject({
        health: "errored",
        reason: OUTAGE,
        degradationReasons: [{
          kind: "reconnecting",
          attemptCount: 2,
          lastFailureReason: OUTAGE,
          nextAttemptAt: 1_015_000,
          startedAt: 1_000_000,
        }],
      });
      await world.apply({ kind: "online" });
      expect(world.starts).toHaveLength(3);
      expect(world.status).toMatchObject({ degradationReasons: [], health: "enabled" });
      expect(world.violations).toEqual([]);
    } finally {
      await world.end();
    }
  });

  it("does not make saved settings wait for an attempt that hangs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const world = await World.create(["network", "hang"]);
    try {
      await world.apply({ kind: "advance", ms: 5_100 });
      expect(world.starts).toHaveLength(2);
      await world.apply({ kind: "settings" });
      expect(world.starts).toHaveLength(3);
      expect(world.status?.health).toBe("enabled");
      expect(world.violations).toEqual([]);
    } finally {
      await world.end();
    }
  });

  it("waits at least as long as the provider asked", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const { DesktopMessagingRuntime: Runtime } = await import("../messaging/messaging-runtime");
    const runtime = new Runtime({
      adapterFactory: () => [fakeAdapter("telegram", async () => {
        starts.push(Date.now());
        if (starts.length === 1) {
          throw new MessagingConnectionError("Too Many Requests", { retryAfterMs: 90_000 });
        }
      })],
      backendBridge: createBackendBridge(),
      config: configFor(true),
    });
    try {
      await runtime.start();
      runtime.retryFailedStartsNow();
      await vi.advanceTimersByTimeAsync(89_000);
      expect(starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(starts).toHaveLength(2);
    } finally {
      await runtime.stop();
    }
  });

  it("leaves other platforms alone and writes nothing to SQLite per attempt", async () => {
    // Metrics attach when the database opens, so open a fresh one under them.
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    await prepareMessagingRuntimeStore("pwragent-messaging-reconnect-writes-");
    // Opening it also schedules one expiry sweep, which no attempt causes.
    const { getAppStateDb } = await import("../state/app-state");
    getAppStateDb().stopGc();
    vi.useFakeTimers();
    const starts = { discord: 0, telegram: 0 };
    const { DesktopMessagingRuntime: Runtime } = await import("../messaging/messaging-runtime");
    const runtime = new Runtime({
      adapterFactory: () => [
        fakeAdapter("discord", async () => {
          starts.discord += 1;
          throw new Error("An invalid token was provided.");
        }),
        fakeAdapter("telegram", async () => {
          starts.telegram += 1;
          throw new MessagingConnectionError(OUTAGE);
        }),
      ],
      backendBridge: createBackendBridge(),
      config: configFor(true),
    });
    try {
      // The first start creates the profile's owner row: proof that this counts.
      const first = await measureSqliteWrites(async () => runtime.start());
      expect(first.writes.commits).toBeGreaterThan(0);
      const { writes } = await measureSqliteWrites(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(starts).toEqual({ discord: 1, telegram: 13 });
      expect(writes.commits).toBe(0);
    } finally {
      await runtime.stop();
    }
  });

  it("holds for every order of failures, switches, lease loss and time", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom<Start>(
        "ok", "slow", "network", "network", "rejected", "hang", "stubborn",
      ), { maxLength: 10, size: "max" }),
      fc.array(fc.oneof(
        {
          weight: 5,
          arbitrary: fc.integer({ min: 0, max: 30_000 })
            .map((ms): Op => ({ kind: "advance", ms })),
        },
        {
          weight: 5,
          arbitrary: fc.constantFrom<Op>(
            { kind: "on" }, { kind: "on" }, { kind: "platform-off" }, { kind: "messaging-off" },
            { kind: "lease-lost" }, { kind: "settings" }, { kind: "online" },
          ),
        },
      ), { maxLength: 14, size: "max" }),
      fc.constantFrom("network-returns" as const, "network-returns" as const, "quit" as const),
      runScenario,
    ), { numRuns: 5 });
  });
});
