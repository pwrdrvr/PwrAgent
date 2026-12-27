import fc from "fast-check";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";
import { toolsFor } from "./helpers/thread-status-tool";
import { expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import type { AppServerThreadStatus } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadToolsOwner } from "../federation/owner-access";
import { DesktopRemoteBackend, type DesktopNativeClient } from "../federation/pwf3-desktop-engine";

const ref = { backend: "codex", threadId: "t" } as const;
const statuses = ["active", "idle", "notLoaded", "systemError", "unknown"] as const;
const summary = (threadStatus: AppServerThreadStatus) => ({
  id: ref.threadId, source: ref.backend, title: "Collector", titleSource: "explicit" as const,
  linkedDirectories: [], inbox: { inInbox: false }, threadStatus,
});

function fixture(status: AppServerThreadStatus) {
  let state = summary(status);
  const counters = { resolve: 0, detail: 0, metadata: 0, history: 0, frames: 0, other: 0 };
  const peersList = Array.from({ length: 2 }, (_, i) => ({
    target: { scope: "remote", instanceId: i ? "other" + i : "owner" },
    label: "Peer " + i, capabilities: ["thread_navigation", "thread_detail"],
  }));
  const legacy = vi.fn(() => { throw new Error("Unexpected legacy request"); });
  let controller = new AbortController();
  const other = new AbortController();
  const routes = new Map(peersList.map(peer => [peer.target.instanceId, {}]));
  const owners = new Set(["owner"]);
  const otherRead = Promise.withResolvers<void>();
  const link = { deliver: async (reply: unknown) => reply };
  const native = (peer: string) => ({
    peer, desktopHistory: true, threadsVersion: 15, sessionSignal: peer === "owner" ? controller.signal : other.signal,
    history: { read: () => { counters.frames++; throw new Error("Unexpected history frame"); } },
    navigation: { describe: async (request: { selection: { inspection?: boolean } }) => {
      if (request.selection.inspection) counters.metadata++;
      else counters.resolve++;
      const selection = owners.has(peer)
        ? { identity: "present", inspection: { pending: false }, configuration: state }
        : { identity: "deleted" };
      return link.deliver({ ok: true, value: { thread: ref, header: { threadId: "t", selection: {
        readiness: "ready", revision: "1", ...selection,
      } } } });
    } },
  } as unknown as DesktopNativeClient);
  const runtime = {
    connectedPeerTargets: () => peersList,
    remoteBackend: ({ instanceId }: { instanceId: string }) => {
      if (instanceId !== "owner") counters.other++;
      const backend = new DesktopRemoteBackend(() => native(instanceId), () => [], new FederationRpcEndpoint({
        localInstanceId: "viewer", remoteInstanceId: instanceId, sendEnvelope: legacy,
      }), undefined, undefined, undefined, undefined, undefined, () => {
        const issued = routes.get(instanceId);
        return () => issued === routes.get(instanceId);
      });
      if (instanceId === "other1") {
        const metadata = backend.readThreadMetadata.bind(backend);
        backend.readThreadMetadata = async (...args) => {
          const value = await metadata(...args);
          otherRead.resolve();
          return value;
        };
      }
      const read = backend.readThread.bind(backend);
      backend.readThread = request => { counters.history++; return read(request); };
      return backend;
    },
    remoteNavigationSelectedDetail: async () => {
      counters.detail++;
      throw new Error("Unexpected additional detail request");
    },
  } as unknown as ThreadToolsOwner;
  return {
    inspect: toolsFor(runtime), otherRead: otherRead.promise, disconnectOther: () => other.abort(), counters, legacy, owners, link, peersList,
    setStatus(value: AppServerThreadStatus) { state = summary(value); },
    reconnect(routed = false) {
      if (routed) routes.set("owner", {});
      else { controller.abort(); controller = new AbortController(); }
    },
    replaceOtherRoute() { routes.set("other1", {}); },
  };
}

it.each(statuses)("reads owner status %s without invoking the history reader", async status => {
  const { inspect, counters, legacy } = fixture(status);
  expect(await inspect("owner")).toMatchObject({ ok: true, data: { thread: { instanceId: "owner", status } } });
  expect(counters).toEqual({ resolve: 0, detail: 0, metadata: 1, history: 0, frames: 0, other: 0 });
  expect(legacy).not.toHaveBeenCalled();
});

it("requires a unique implicit owner and reads only a named owner", async () => {
  const { inspect, owners, counters } = fixture("active");
  expect(await inspect()).toMatchObject({ ok: true, data: { thread: { instanceId: "owner", status: "active" } } });
  owners.add("other1");
  expect(await inspect()).toMatchObject({ ok: false, error: { message: expect.stringContaining("multiple") } });
  expect(await inspect("other1")).toMatchObject({ ok: true, data: { thread: { instanceId: "other1" } } });
  expect(counters.metadata).toBe(5);
  owners.clear();
  expect(await inspect()).toMatchObject({ ok: false, error: { code: "not_found" } });
});

it.each(["thread_detail", "thread_navigation"])("rejects a missing %s grant before any owner work", async capability => {
  const { inspect, peersList, counters } = fixture("idle");
  peersList[0]!.capabilities = peersList[0]!.capabilities.filter(x => x !== capability);
  expect(await inspect("owner")).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(counters.metadata).toBe(0);
});

it.each([
  ["denied", { identity: "denied" }, "forbidden"],
  ["unresolved", { identity: "unresolved" }, "peer_unavailable"],
  ["missing", { identity: "deleted" }, "not_found"],
  ["failed", { readiness: "failed" }, "peer_unavailable"],
  ["no configuration", { configuration: undefined }, "internal_error"],
  ["no pending evidence", { inspection: undefined }, "internal_error"],
] as const)("refuses %s detail even with a stale idle observation", async (_, override, code) => {
  const { inspect, link } = fixture("idle");
  link.deliver = async reply => {
    Object.assign((reply as { value: { header: { selection: object } } }).value.header.selection, override);
    return reply;
  };
  expect(await inspect("owner")).toMatchObject({ ok: false, error: { code } });
});

it.each([{ threadId: "other" }, { backend: "claude" }])("rejects a crossed description %j", async changed => {
  const { inspect, link } = fixture("idle");
  link.deliver = async reply => {
    (reply as { value: { thread: object } }).value.thread = { ...ref, ...changed };
    return reply;
  };
  expect(await inspect("owner")).toMatchObject({ ok: false, error: { code: "internal_error" } });
});

it("does not accept one owner's match while another candidate refuses inspection", async () => {
  const { inspect, peersList } = fixture("idle");
  peersList[1]!.capabilities = ["thread_navigation"];
  expect(await inspect()).toMatchObject({ ok: false, error: { code: "forbidden" } });
});

it("rejects a late idle completion after session replacement", async () => {
  const { inspect, reconnect, link } = fixture("idle");
  link.deliver = async reply => { reconnect(); return reply; };
  expect(await inspect("owner")).toMatchObject({ ok: false, error: { code: "peer_unavailable" } });
});

it.each([false, true])("rejects a stale negative before accepting another owner (same gateway %s)", async routed => {
  const { inspect, link, disconnectOther, replaceOtherRoute, otherRead, owners } = fixture("idle");
  const positive = Promise.withResolvers<void>();
  link.deliver = async reply => {
    if ((reply as { value: { header: { selection: { identity: string } } } }).value.header.selection.identity === "present") {
      await positive.promise;
    }
    return reply;
  };
  const pending = inspect();
  await otherRead;
  if (routed) replaceOtherRoute();
  else disconnectOther();
  owners.add("other1");
  positive.resolve();
  expect(await pending).toMatchObject({ ok: false, error: { code: "peer_unavailable" } });
});

const step = fc.record({
  status: fc.constantFrom(...statuses), loss: fc.boolean(), duplicate: fc.boolean(),
  routed: fc.boolean(), replace: fc.boolean(), pick: fc.nat(9), advance: fc.constantFrom(1, 40, 10_001),
});

it("only accepts the status sampled for this call on the same uninterrupted session", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, { minLength: 2, maxLength: 7, size: "max" }),
    async (scheduler, steps) => {
      const clock = createSimulatedClock();
      const timer = vi.spyOn(performance, "now").mockImplementation(clock.monotonic);
      const { inspect, counters, link, reconnect, setStatus } = fixture("unknown");
      const replies = new SimulatedEnvelopeQueue<{ send: (lost: boolean) => void }>();
      const calls: Array<ReturnType<typeof inspect>> = [];
      const expected: object[] = [];
      const completions: Promise<void>[] = [];
      let generation = 0;
      let done = 0;
      link.deliver = reply => new Promise(resolve => {
        const op = steps[calls.length]!;
        const issued = generation;
        const index = calls.length;
        const started = clock.monotonic();
        replies.enqueue({ send(lost) {
          const expired = lost || clock.monotonic() - started >= 10_000;
          expected[index] ??= issued === generation && !expired
            ? { ok: true, data: { thread: { status: op.status, instanceId: "owner" } } }
            : { ok: false, error: { code: "peer_unavailable" } };
          resolve(lost ? { ok: false, error: { code: E.ERR_DEADLINE_EXCEEDED } } : reply);
        } });
      });
      try {
        for (const op of steps) {
          setStatus(op.status);
          calls.push(inspect("owner"));
          if (op.replace) { generation++; reconnect(op.routed); }
        }
        expect(replies.size).toBe(steps.length);
        for (const op of steps) {
          const duplicate = op.duplicate && replies.peek(op.pick);
          const packet = op.loss ? replies.drop(op.pick)! : replies.take(op.pick)!;
          const schedule = (label: string, deliver: () => void) => {
            completions.push(scheduler.schedule(Promise.resolve(), label).then(() => {
              clock.advance(op.advance);
              clock.jump(-op.advance * 2);
              deliver();
              done++;
            }));
          };
          schedule(op.loss ? "deadline" : "reply", () => packet.send(op.loss));
          if (duplicate) schedule("duplicate", () => duplicate.send(false));
          if (op.replace) schedule("disconnect and reconnect", () => { generation++; reconnect(op.routed); });
        }
        await drainSchedulerUntil(scheduler, () => done === completions.length);
        await Promise.all(completions);
        expect(await Promise.all(calls)).toMatchObject(expected);
        expect(counters.metadata).toBe(steps.length);
        expect(counters.history).toBe(0);
      } finally {
        timer.mockRestore();
        clock.restore();
      }
    }), { numRuns: dstRunCount(5) });
});
