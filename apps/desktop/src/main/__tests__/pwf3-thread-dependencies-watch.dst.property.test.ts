import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { network } from "./helpers/pwf3-desktop-network";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const FULL_DEPS_CAPS: readonly FederationCapability[] = [
  "event_subscriptions", "thread_navigation", "thread_detail", "thread_dependencies_v1", "turn_control",
];

type ModelCommand =
  | { kind: "subscribeNav" }
  | { kind: "unsubscribeNav" }
  | { kind: "clickThread"; id: number }
  | { kind: "emitOwnerUpdate" }
  | { kind: "toggleCap"; cap: "thread_navigation" | "thread_dependencies_v1" | "turn_control" | "thread_detail" }
  | { kind: "reconnect"; threadsVersion: 8 | 9; failure?: "cursor_expired" | "scope_denied" | "invalid_request" | "profile_unsupported" };

const modelCommandArb: fc.Arbitrary<ModelCommand> = fc.oneof(
  fc.constant({ kind: "subscribeNav" as const }),
  fc.constant({ kind: "unsubscribeNav" as const }),
  fc.record({ kind: fc.constant("clickThread" as const), id: fc.integer({ min: 1, max: 6 }) }),
  fc.constant({ kind: "emitOwnerUpdate" as const }),
  fc.record({
    kind: fc.constant("toggleCap" as const),
    cap: fc.constantFrom(
      "thread_navigation" as const,
      "thread_dependencies_v1" as const,
      "turn_control" as const,
      "thread_detail" as const,
    ),
  }),
  fc.record({
    kind: fc.constant("reconnect" as const),
    threadsVersion: fc.constantFrom(8 as const, 9 as const),
    failure: fc.constantFrom(
      undefined,
      "cursor_expired" as const,
      "scope_denied" as const,
      "invalid_request" as const,
      "profile_unsupported" as const,
    ),
  }),
);

describe("PWFv3 thread_dependencies watch DST & scaling audit", () => {
  it("recovers from a transient ERR_CURSOR_EXPIRED snapshot race when opening owner.watch", async () => {
    const runtime = new DesktopFederationRuntime();
    const target = { scope: "remote", instanceId: "owner_m2" } as const;
    vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([
      { target, label: "M2", capabilities: [...FULL_DEPS_CAPS] },
    ]);
    vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation(
      (_target, cap) => FULL_DEPS_CAPS.includes(cap),
    );
    const published: AgentEvent[] = [];
    runtime.setAgentEventPublisher(event => published.push(event));

    let attempts = 0;
    let liveReceive: ((event: OwnerEvent) => void) | undefined;
    const sessionSignal = new AbortController().signal;
    const client = {
      threadsVersion: 9,
      sessionSignal,
      watchOwner: vi.fn((interest: OwnerEvent["interest"], receive: (event: OwnerEvent) => void,
        failed: (error: unknown) => void, acknowledged?: () => void) => ({
        suspend: vi.fn(),
        resume: vi.fn(async () => {
          if (interest !== "thread_dependencies") return;
          attempts += 1;
          if (attempts === 1) {
            // Simulate capture() rejecting with ERR_CURSOR_EXPIRED because a
            // dependency changed mid-snapshot.
            failed(new CommandError(E.ERR_CURSOR_EXPIRED));
            return;
          }
          liveReceive = receive;
          receive({ interest: "thread_dependencies" });
          acknowledged?.();
        }),
      })),
    };
    Object.assign(runtime, {
      application: { client: (peer: string) => (peer === "owner_m2" ? client : undefined) },
      ensureLocalInstanceId: () => "viewer_m5",
    });

    runtime.setRemoteWindowEventSubscription(10, "owner_m2", FULL_DEPS_CAPS);
    await flush();
    await flush();

    expect(attempts).toBe(2);
    expect(liveReceive).toBeDefined();
    const beforeLive = published.length;
    liveReceive!({ interest: "thread_dependencies" });
    expect(published.length).toBe(beforeLive + 1);
    expect(published.at(-1)?.notification).toEqual({
      method: "navigation/invalidated",
      params: { sourceMethod: "thread/dependencies/updated" },
    });
  });

  it("caps immediate cursor-expiry retries, backs off, and stops on last detach", async () => {
    const runtime = new DesktopFederationRuntime();
    const target = { scope: "remote", instanceId: "owner_m2" } as const;
    vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([
      { target, label: "M2", capabilities: [...FULL_DEPS_CAPS] },
    ]);
    vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation(
      (_target, cap) => FULL_DEPS_CAPS.includes(cap),
    );
    let attempts = 0;
    const client = {
      threadsVersion: 9,
      sessionSignal: new AbortController().signal,
      watchOwner: vi.fn((_interest: OwnerEvent["interest"], _receive: (event: OwnerEvent) => void,
        failed: (error: unknown) => void) => ({
        suspend: vi.fn(),
        resume: vi.fn(async () => {
          attempts += 1;
          failed(new CommandError(E.ERR_CURSOR_EXPIRED));
        }),
      })),
    };
    Object.assign(runtime, {
      application: { client: (peer: string) => (peer === "owner_m2" ? client : undefined) },
      ensureLocalInstanceId: () => "viewer_m5",
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      runtime.setRemoteWindowEventSubscription(10, "owner_m2", FULL_DEPS_CAPS);
      await flush();
      // The initial open and three immediate retries share one delayed retry.
      expect(attempts).toBe(4);
      for (const [delay, before] of [[500, 4], [1_000, 5], [2_000, 6]] as const) {
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(attempts).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(attempts).toBe(before + 1);
      }
      runtime.clearRendererEventSubscriptions(10, "remote-window");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(attempts).toBe(7);
    } finally {
      runtime.clearRendererEventSubscriptions(10, "remote-window");
      vi.useRealTimers();
    }
  });

  it("survives a ReplayLog overflow (>64 burst updates) over real PWFv3 transport and delivers subsequent updates", async () => {
    const { client, owner } = await network(false);
    owner.caps.push("thread_dependencies_v1", "event_subscriptions");
    const received: OwnerEvent[] = [];
    const failed = vi.fn();
    const watch = client.watchOwner("thread_dependencies", event => received.push(event), failed);
    await watch.resume();
    await flush();
    expect(failed).not.toHaveBeenCalled();

    const { publisher } = owner.engine;
    const beforeBurst = received.length;
    for (let i = 0; i < 75; i++) {
      publisher.agent("viewer", {
        backend: "codex",
        notification: { method: "thread/dependencies/updated", params: { threadId: "T", dependencyId: `dep-${i}` } },
      });
    }
    await flush();
    await flush();
    expect(failed).not.toHaveBeenCalled();
    expect(received.length).toBeGreaterThan(beforeBurst);

    const afterBurst = received.length;
    publisher.agent("viewer", {
      backend: "codex",
      notification: { method: "thread/dependencies/updated", params: { threadId: "T", dependencyId: "dep-final" } },
    });
    await flush();
    expect(received.length).toBe(afterBurst + 1);
    expect(received.at(-1)).toEqual({ interest: "thread_dependencies" });
    watch.suspend();
  });

  it("keeps O(1) watch handles across n = 1, 4, 16 navigation re-subscriptions", () => {
    for (const n of [1, 4, 16]) {
      const runtime = new DesktopFederationRuntime();
      const target = { scope: "remote", instanceId: "owner_m2" } as const;
      vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([
        { target, label: "M2", capabilities: [...FULL_DEPS_CAPS] },
      ]);
      vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation(
        (_target, cap) => FULL_DEPS_CAPS.includes(cap),
      );
      let watchOpens = 0;
      const client = {
        threadsVersion: 9,
        sessionSignal: new AbortController().signal,
        subscribeThread: vi.fn(() => ({ suspend: vi.fn(), resume: vi.fn(async () => {}) })),
        watchOwner: vi.fn(() => {
          watchOpens += 1;
          return { suspend: vi.fn(), resume: vi.fn(async () => {}) };
        }),
      };
      Object.assign(runtime, {
        application: { client: (peer: string) => (peer === "owner_m2" ? client : undefined) },
        ensureLocalInstanceId: () => "viewer_m5",
      });

      runtime.setRemoteWindowEventSubscription(10, "owner_m2", FULL_DEPS_CAPS);
      for (let i = 0; i < n; i++) {
        // Simulates clicking different threads in the remote window (updating
        // transcript selection while navigation stays active).
        runtime.setRendererEventSubscriptions(10, "thread-view", [{
          sourceInstanceId: "owner_m2",
          eventClasses: ["navigation", "transcript"],
          threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: `t-${i}` }] },
        }]);
      }
      expect(watchOpens, `watch opens at n=${n}`).toBe(1);
    }
  });

  it("gates thread_dependencies watch on THREADS_CORE v9 and thread_navigation capability", () => {
    const runCase = (threadsVersion: number, caps: readonly FederationCapability[]) => {
      const runtime = new DesktopFederationRuntime();
      const target = { scope: "remote", instanceId: "owner_m2" } as const;
      vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([
        { target, label: "M2", capabilities: [...caps] },
      ]);
      vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation(
        (_target, cap) => caps.includes(cap),
      );
      const watched: OwnerEvent["interest"][] = [];
      const client = {
        threadsVersion,
        sessionSignal: new AbortController().signal,
        watchOwner: vi.fn((interest: OwnerEvent["interest"]) => {
          watched.push(interest);
          return { suspend: vi.fn(), resume: vi.fn(async () => {}) };
        }),
      };
      Object.assign(runtime, {
        application: { client: (peer: string) => (peer === "owner_m2" ? client : undefined) },
        ensureLocalInstanceId: () => "viewer_m5",
      });
      runtime.setRendererEventSubscriptions(10, "remote-window", [{
        sourceInstanceId: "owner_m2",
        eventClasses: ["navigation"],
      }]);
      return watched;
    };

    // Pre-PR THREADS_CORE v8 peers do not support owner.watch("thread_dependencies").
    expect(runCase(8, FULL_DEPS_CAPS)).not.toContain("thread_dependencies");
    // Missing thread_navigation must not open owner.watch("thread_dependencies")
    // (owner authorization requires thread_navigation).
    expect(runCase(9, FULL_DEPS_CAPS.filter(cap => cap !== "thread_navigation"))).not.toContain("thread_dependencies");
    // THREADS_CORE v9 + full capabilities opens the watch.
    expect(runCase(9, FULL_DEPS_CAPS)).toContain("thread_dependencies");
  });

  it("caches terminal watch rejections per session across n = 1, 4, 16 thread clicks and retries after reconnect", async () => {
    for (const terminalCode of [E.ERR_SCOPE_DENIED, E.ERR_INVALID_REQUEST, E.ERR_PROFILE_UNSUPPORTED]) {
      for (const n of [1, 4, 16]) {
        const runtime = new DesktopFederationRuntime();
        const target = { scope: "remote", instanceId: "owner_m2" } as const;
        vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([
          { target, label: "M2", capabilities: [...FULL_DEPS_CAPS] },
        ]);
        vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation(
          (_target, cap) => FULL_DEPS_CAPS.includes(cap),
        );
        let sessionController = new AbortController();
        let watchOpens = 0;
        let rejectNext = true;
        const makeClient = (controller: AbortController) => ({
          threadsVersion: 9,
          sessionSignal: controller.signal,
          subscribeThread: vi.fn(() => ({ suspend: vi.fn(), resume: vi.fn(async () => {}) })),
          watchOwner: vi.fn((interest: OwnerEvent["interest"], _receive: (event: OwnerEvent) => void,
            failed: (error: unknown) => void) => ({
            suspend: vi.fn(),
            resume: vi.fn(async () => {
              if (interest !== "thread_dependencies") return;
              watchOpens += 1;
              if (rejectNext) failed(new CommandError(terminalCode));
            }),
          })),
        });
        let client = makeClient(sessionController);
        Object.assign(runtime, {
          application: { client: (peer: string) => (peer === "owner_m2" ? client : undefined) },
          ensureLocalInstanceId: () => "viewer_m5",
        });

        runtime.setRemoteWindowEventSubscription(10, "owner_m2", FULL_DEPS_CAPS);
        await flush();
        expect(watchOpens).toBe(1);

        for (let i = 0; i < n; i++) {
          runtime.setRendererEventSubscriptions(10, "thread-view", [{
            sourceInstanceId: "owner_m2",
            eventClasses: ["navigation", "transcript"],
            threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: `t-${i}` }] },
          }]);
          await flush();
        }
        // O(1) per session: clicking n threads must never re-open a rejected watch.
        expect(watchOpens, `terminalCode=${terminalCode} n=${n}`).toBe(1);

        // Reconnect replaces sessionSignal and allows a fresh watch attempt.
        rejectNext = false;
        sessionController.abort();
        sessionController = new AbortController();
        client = makeClient(sessionController);
        runtime.setRendererEventSubscriptions(10, "thread-view", [{
          sourceInstanceId: "owner_m2",
          eventClasses: ["navigation", "transcript"],
          threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "t-after" }] },
        }]);
        await flush();
        expect(watchOpens, `after reconnect terminalCode=${terminalCode} n=${n}`).toBe(2);
      }
    }
  });

  it("converges viewer dependency invalidations under arbitrary scheduler interleavings, snapshot races, and capability toggles", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(modelCommandArb, { minLength: 1, maxLength: 16, size: "max" }),
        async (scheduler, commands) => {
          const runtime = new DesktopFederationRuntime();
          const target = { scope: "remote", instanceId: "owner_m2" } as const;
          const caps = new Set<FederationCapability>(FULL_DEPS_CAPS);
          vi.spyOn(runtime, "connectedPeerTargets").mockImplementation(() => [
            { target, label: "M2", capabilities: [...caps] },
          ]);
          vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation(
            (_target, cap) => caps.has(cap),
          );

          let ownerEpoch = 0;
          let viewerSeenEpoch = -1;
          let navSubscribed = false;
          let threadsVersion: 8 | 9 = 9;
          let sessionController = new AbortController();
          let failNextWithCursorExpired = false;
          let sessionTerminalCode: E | undefined;
          let sessionWatchOpens = 0;

          type ActiveWatch = {
            session: AbortController;
            receive: (event: OwnerEvent) => void;
            suspended: boolean;
            ready: boolean;
          };
          let activeWatch: ActiveWatch | undefined;

          runtime.setAgentEventPublisher(event => {
            if (event.notification.method === "navigation/invalidated"
              && event.notification.params.sourceMethod === "thread/dependencies/updated") {
              viewerSeenEpoch = ownerEpoch;
            }
          });

          const makeClient = (controller: AbortController, version: 8 | 9, terminalCode?: E) => ({
            threadsVersion: version,
            sessionSignal: controller.signal,
            subscribeThread: () => ({ suspend() {}, resume: async () => {} }),
            watchOwner(interest: OwnerEvent["interest"], receive: (event: OwnerEvent) => void,
              failed: (error: unknown) => void, acknowledged?: () => void) {
              const entry: ActiveWatch = { session: controller, receive, suspended: false, ready: false };
              return {
                suspend() {
                  entry.suspended = true;
                  if (activeWatch === entry) activeWatch = undefined;
                },
                async resume() {
                  if (interest !== "thread_dependencies") return;
                  if (controller === sessionController) sessionWatchOpens += 1;
                  await scheduler.schedule(Promise.resolve(), `open:${interest}`);
                  if (entry.suspended || controller.signal.aborted) return;
                  if (terminalCode !== undefined) {
                    failed(new CommandError(terminalCode));
                    return;
                  }
                  if (failNextWithCursorExpired) {
                    failNextWithCursorExpired = false;
                    failed(new CommandError(E.ERR_CURSOR_EXPIRED));
                    return;
                  }
                  activeWatch = entry;
                  entry.ready = true;
                  receive({ interest: "thread_dependencies" });
                  acknowledged?.();
                },
              };
            },
          });

          let client = makeClient(sessionController, threadsVersion);
          Object.assign(runtime, {
            application: { client: (peer: string) => (peer === "owner_m2" ? client : undefined) },
            ensureLocalInstanceId: () => "viewer_m5",
          });

          const canWatch = () => navSubscribed
            && threadsVersion >= 9
            && caps.has("event_subscriptions")
            && caps.has("thread_navigation")
            && caps.has("thread_detail")
            && caps.has("thread_dependencies_v1")
            && caps.has("turn_control");

          const syncSubscription = () => {
            if (navSubscribed) {
              runtime.setRendererEventSubscriptions(10, "remote-window", [{
                sourceInstanceId: "owner_m2",
                eventClasses: ["navigation"],
              }]);
            } else {
              runtime.clearRendererEventSubscriptions(10, "remote-window");
              runtime.clearRendererEventSubscriptions(10, "thread-view");
            }
          };

          for (const cmd of commands) {
            if (cmd.kind === "subscribeNav") {
              navSubscribed = true;
              syncSubscription();
            } else if (cmd.kind === "unsubscribeNav") {
              navSubscribed = false;
              syncSubscription();
            } else if (cmd.kind === "clickThread") {
              if (navSubscribed) {
                const opensBeforeClick = sessionWatchOpens;
                runtime.setRendererEventSubscriptions(10, "thread-view", [{
                  sourceInstanceId: "owner_m2",
                  eventClasses: ["navigation", "transcript"],
                  threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: `t-${cmd.id}` }] },
                }]);
                // Clicking threads while already subscribed must never re-open a
                // watch that was already opened or terminally rejected.
                if (opensBeforeClick > 0) expect(sessionWatchOpens).toBe(opensBeforeClick);
              }
            } else if (cmd.kind === "toggleCap") {
              if (caps.has(cmd.cap)) caps.delete(cmd.cap);
              else caps.add(cmd.cap);
              // Re-apply subscription so capability change is reflected, as on
              // peer reconnect / capability refresh.
              runtime.clearRendererEventSubscriptions(10, "remote-window");
              runtime.clearRendererEventSubscriptions(10, "thread-view");
              syncSubscription();
            } else if (cmd.kind === "reconnect") {
              const previous = activeWatch;
              sessionController.abort();
              sessionController = new AbortController();
              threadsVersion = cmd.threadsVersion;
              sessionWatchOpens = 0;
              failNextWithCursorExpired = cmd.failure === "cursor_expired";
              sessionTerminalCode = cmd.failure === "scope_denied" ? E.ERR_SCOPE_DENIED
                : cmd.failure === "invalid_request" ? E.ERR_INVALID_REQUEST
                : cmd.failure === "profile_unsupported" ? E.ERR_PROFILE_UNSUPPORTED
                : undefined;
              client = makeClient(sessionController, threadsVersion, sessionTerminalCode);
              // Stale event from aborted session must never update viewer state.
              const beforeStale = viewerSeenEpoch;
              if (previous) previous.receive({ interest: "thread_dependencies" });
              expect(viewerSeenEpoch).toBe(beforeStale);
              runtime.clearRendererEventSubscriptions(10, "remote-window");
              runtime.clearRendererEventSubscriptions(10, "thread-view");
              syncSubscription();
            } else if (cmd.kind === "emitOwnerUpdate") {
              ownerEpoch += 1;
              if (activeWatch && !activeWatch.suspended && !activeWatch.session.signal.aborted && canWatch()) {
                activeWatch.receive({ interest: "thread_dependencies" });
              }
            }
          }

          const expectActive = () => canWatch() && sessionTerminalCode === undefined;
          await drainSchedulerUntil(
            scheduler,
            () => scheduler.count() === 0 && (!expectActive() || activeWatch?.ready === true),
          );

          // Final owner update after settling: if authorized and not terminally
          // rejected, viewer MUST observe it; otherwise viewer MUST NOT have an
          // active watch.
          if (expectActive()) {
            expect(activeWatch?.ready).toBe(true);
            ownerEpoch += 1;
            activeWatch!.receive({ interest: "thread_dependencies" });
            expect(viewerSeenEpoch).toBe(ownerEpoch);
          } else {
            expect(activeWatch).toBeUndefined();
          }
        },
      ),
      { numRuns: dstRunCount(20) },
    );
  });
});
