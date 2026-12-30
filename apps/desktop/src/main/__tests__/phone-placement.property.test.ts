import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { VoiceEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { ConnectStartAdmissions } from "../federation/connect-start-admission";
import { PhoneVoiceCall, type PhoneReach } from "../native-voice/phone-voice-call";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function fixture(acts = true) {
  const grants = new Map<string, number | "offline">();
  const shares = vi.fn(async (_id: string) => true);
  const events: VoiceEvent[] = [];
  const reach: PhoneReach = {
    local: () => "home",
    computers: () => [{ label: "Home" }, ...["a", "b", "c"].map(owner => ({ owner, label: owner }))],
    access: owner => grants.get(owner ?? "home") ?? 15,
    shares,
    inbox: async () => { throw new Error("Unexpected inbox"); },
    todo: async () => { throw new Error("Unexpected todo"); },
  };
  const call = new PhoneVoiceCall(reach, {
    acts, approvals: false, device: "test", emit: event => events.push(event), speak: async () => {},
  });
  const director = call.director();
  const forward = vi.fn(async (_args: unknown) => answer({}));
  const invoke = async (tool: string, args: object, data?: object) => {
    const result = await director.call({ own: tool === "set_computer_use", tool, arguments: args },
      data ? async args => { await forward(args); return answer(data); } : forward
    ) as ReturnType<typeof answer>;
    return { ok: result.success, value: JSON.parse(result.contentItems[0]!.text) };
  };
  const list = async (instances: object[]) => (await invoke("list_federation_instances", { includeLoad: true },
    { totalCount: instances.length, instances })).value;
  const start = (instanceId: unknown) => invoke("create_instance_thread", { instanceId, projectKey: "p", input: "work" });
  const set = (instanceId: string, use = "exclude") => invoke("set_computer_use", { instanceId, use });
  return { reach, grants, shares, events, director, forward, list, start, set, invoke, call };
}

function answer(value: object) {
  return { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(value) }] };
}

const machine = (instanceId: string, machineId = instanceId) => ({
  instanceId, label: instanceId, isLocal: instanceId === "home", status: "connected",
  host: { machineId, platform: "darwin", cpuCount: 8 }, capabilities: ["thread_navigation", "turn_control", "launchpad_metadata"],
});
const load = (loadAvg1: number) => ({ cpuCount: 8, loadAvg1, sampledAt: Date.now(), availableMemoryBytes: 4096 });

it("ranks only shared connected machines and never counts hidden profiles", async () => {
  const f = fixture();
  f.grants.set("a", 3);
  f.grants.set("b", "offline");
  f.shares.mockImplementation(async id => id !== "c");
  const visible = [machine("a"), machine("home")];
  const page = await f.list([...visible, machine("b"), machine("c")]);
  expect(f.forward).toHaveBeenCalledWith({ includeLoad: true });
  expect(page).toEqual(await f.list(visible));
  expect(page.totalCount).toBe(2);
  expect(page.suggestedInstanceIds).toEqual(["home"]);
  expect(page.instances[0].placement).toMatchObject({ cpuLoad: null, connection: null, reservations: null, wifi: null });
});

it("keeps manageable peers discoverable but suggests only peers with every launch capability", async () => {
  const f = fixture();
  const peer = machine("a");
  for (const missing of peer.capabilities) {
    const page = await f.list([{ ...peer, capabilities: peer.capabilities.filter(value => value !== missing) }, machine("b")]);
    expect(page.instances[0]).toMatchObject({ instanceId: "a", placement: { eligible: false } });
    expect(page.suggestedInstanceIds).toEqual(["b"]);
  }
});

it("prefers measured headroom, never treats Windows zero as idle, and spreads equal work across hardware", async () => {
  const f = fixture();
  const windows = { ...machine("c"), host: { platform: "win32" }, load: load(0) };
  const same = [machine("a"), machine("b"), machine("home", "a")].map(row => ({ ...row, load: load(2) }));
  expect((await f.list([{ ...machine("a"), load: load(7) }, same[1]!, windows])).suggestedInstanceIds).toEqual(["b", "a", "c"]);
  const picks: string[] = [];
  for (let i = 0; i < 6; i++) {
    const page = await f.list(i % 2 ? [...same].reverse() : same);
    expect(page.suggestedInstanceIds).toHaveLength(2);
    const pick = page.suggestedInstanceIds[0];
    picks.push(pick);
    expect((await f.start(pick)).ok).toBe(true);
  }
  expect(picks).toEqual(["a", "b", "a", "b", "a", "b"]);
});

it("suggests only profiles that can rule out sharing a computer with an exclusion", async () => {
  const f = fixture();
  const starts = new ConnectStartAdmissions();
  f.reach.prepareStart = (destination, source, operation, live) => starts.issue({
    gateway: "home", device: "device-" + "a".repeat(43), source: source ?? "home", destination, operation,
  }, undefined, live);
  await f.set("a");
  expect((await f.list([machine("b")])).suggestedInstanceIds).toEqual([]);
  expect((await f.start("b")).ok).toBe(false);
  const page = await f.list([machine("b"), { ...machine("c"), host: {} }, machine("a")]);
  expect(page.suggestedInstanceIds).toEqual(["b"]);
  expect((await f.start("c")).ok).toBe(false);
  expect((await f.start("b")).ok).toBe(true);
});

it("keeps exclusions across profiles, even while an owner check is outstanding", async () => {
  const f = fixture();
  const rows = [machine("a"), machine("b", "a"), machine("c")];
  await f.list(rows);
  f.forward.mockClear();
  const pending = Promise.withResolvers<boolean>();
  f.shares.mockReturnValueOnce(pending.promise);
  const start = f.start("b");
  const excluded = await f.set("a");
  pending.resolve(true);
  expect((await start).ok).toBe(false);
  expect(excluded.ok).toBe(true);
  expect(f.forward).not.toHaveBeenCalled();
  expect((await f.list(rows)).suggestedInstanceIds).toEqual(["c"]);
  expect((await f.set("a", "allow")).ok).toBe(true);
  expect((await f.start("b")).ok).toBe(true);
  expect(f.forward).toHaveBeenLastCalledWith(expect.objectContaining({ instanceId: "b" }));
});

it.each(["a", "b"])("a late allow cannot undo a newer exclusion on profile %s of the same machine", async id => {
  const f = fixture();
  await f.list([machine("a"), machine("b", "a")]);
  await f.set("a");
  f.forward.mockClear();
  const probe = Promise.withResolvers<boolean>();
  f.shares.mockReturnValueOnce(probe.promise);
  const pending = f.set("a", "allow");
  expect((await f.set(id)).ok).toBe(true);
  probe.resolve(true);
  expect((await pending).ok).toBe(false);
  expect((await f.start("a")).ok).toBe(false);
  expect((await f.start("b")).ok).toBe(false);
  expect(f.forward).not.toHaveBeenCalled();
  expect((await f.set("b", "allow")).ok).toBe(true);
  expect((await f.start("a")).ok).toBe(true);
});

it("preserves complete search totals across truncation only when all contributing owners are readable", async () => {
  const f = fixture(false);
  const args = { query: "plan", limit: 5 };
  const data = {
    threads: Array.from({ length: 5 }, (_, i) => ({ instanceId: "a", threadId: String(i), backend: "codex" })),
    searchedInstances: [{ instanceId: "a", resultCount: 20 }, { instanceId: "b", resultCount: 10 }],
    totalCount: 30, truncated: true,
  };
  expect((await f.invoke("search_threads", args, data)).value.totalCount).toBe(30);
  f.grants.set("b", 0);
  const filtered = (await f.invoke("search_threads", args, data)).value;
  expect(filtered).not.toHaveProperty("totalCount");
  expect(filtered.searchedInstances).toEqual([data.searchedInstances[0]]);
});

it("publishes only owner-readable search rows and scopes project queries to the named computer", async () => {
  const f = fixture(false);
  const row = { threadId: "same", backend: "codex", title: "Plan" };
  f.grants.set("b", 0);
  await f.invoke("search_threads", { instanceId: "home", query: "@disk" }, { threads: [row] });
  expect(f.forward).toHaveBeenCalledWith({ includeRemote: false, query: "@disk" });
  await f.invoke("search_threads", { instanceId: "a", query: "@disk" }, { threads: [{ ...row, instanceId: "a" }] });
  expect(f.forward).toHaveBeenLastCalledWith({ instanceId: "a", query: "@disk" });
  const page = await f.invoke("search_threads", {}, {
    threads: [row, { ...row, instanceId: "a" }, { ...row, instanceId: "b" }], totalCount: 3,
  });
  expect(page.value.totalCount).toBe(2);
  expect(f.events.filter(event => event.kind === "threads").at(-1)?.threads.map(t => t.owner)).toEqual([undefined, "a"]);
  expect(f.director.spec.tools.some(t => t.name === "set_computer_use")).toBe(false);
  expect((await f.set("a")).ok).toBe(false);
});

it("forwards only explicitly addressed starts with a current manage grant and sharing, without substitution", async () => {
  for (const grant of [0, 3, 7, 15, "offline"] as const) {
    for (const shared of [true, false]) {
      const f = fixture();
      f.grants.set("b", grant);
      f.shares.mockResolvedValue(shared);
      const allowed = grant === 15 && shared;
      expect((await f.start("b")).ok).toBe(allowed);
      expect(f.forward.mock.calls.map(([args]) => (args as { instanceId: string }).instanceId)).toEqual(allowed ? ["b"] : []);
    }
  }
  for (const id of [undefined, "", " ", 1]) expect((await fixture().start(id)).ok).toBe(false);
});

it.each(["end", "revoke"] as const)("checks %s after waiting for a sharing decision", async action => {
  const f = fixture();
  const pending = Promise.withResolvers<boolean>();
  f.shares.mockReturnValueOnce(pending.promise);
  const start = f.start("b");
  if (action === "end") f.call.end();
  else f.grants.set("b", 3);
  pending.resolve(true);
  expect((await start).ok).toBe(false);
  expect(f.forward).not.toHaveBeenCalled();
});

it("retains readable projects on a draining machine but omits it from suggestions", async () => {
  const f = fixture();
  const page = await f.list([
    { ...machine("a"), shutdown: "scheduled" },
    { ...machine("b"), connection: { kind: "connect-relay" } },
    { ...machine("c"), connection: { kind: "direct-lan" } },
    { ...machine("home"), status: "disconnected" },
  ]);
  expect(page.suggestedInstanceIds).toEqual(["c", "b"]);
  expect(page.instances[2].placement).toMatchObject({ connection: { kind: "direct-lan" }, wifi: null });
  const data = { instanceId: "a", projects: [{ key: "project", repositoryKey: "repo", path: "/private" }], nextCursor: "more" };
  const projects = await f.invoke("list_instance_projects", { instanceId: "a" }, data);
  expect(projects.value).toEqual({ ...data, projects: [{ key: "project", repositoryKey: "repo" }] });
});

it("keeps the continuation when a whole page was withheld", async () => {
  const f = fixture();
  f.grants.set("b", 0);
  const { value } = await f.invoke("list_federation_instances", {}, { instances: [machine("b")], nextCursor: "more", totalCount: 8 });
  expect(value).toMatchObject({ instances: [], suggestedInstanceIds: [], nextCursor: "more" });
  expect(value).not.toHaveProperty("totalCount");
});

it("treats absent or expired measurements as unknown and keeps saturated hosts behind them", async () => {
  const f = fixture();
  const page = await f.list([
    { ...machine("a"), load: load(8) },
    { ...machine("b"), load: { ...load(0), sampledAt: 1 } },
    { ...machine("c"), load: load(6) },
  ]);
  expect(page.suggestedInstanceIds).toEqual(["c", "b", "a"]);
  expect(page.instances[1].placement.cpuLoad).toBeNull();
});

it("never drops a local-only constraint to fulfill an explicit remote request", async () => {
  const f = fixture();
  const result = await f.invoke("send_message_to_thread", { instanceId: "a", backend: "codex", threadId: "same", includeRemote: false, prompt: "Go" });
  expect(result.ok).toBe(false);
  expect(f.forward).not.toHaveBeenCalled();
});

it("checks the live phone grant at dispatch across reordered owner checks and revocations", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, shares) => {
    const f = fixture();
    const forwarded: unknown[] = [];
    f.shares.mockImplementation(() => scheduler.schedule(Promise.resolve(shares), "owner"));
    f.forward.mockImplementation(async args => {
      forwarded.push({ args, grant: f.grants.get("b") ?? 15 });
      return answer({});
    });
    const revoke = scheduler.schedule(Promise.resolve(), "revoke").then(() => f.grants.set("b", 3));
    const start = f.start("b");
    let done = false;
    const settled = Promise.all([revoke, start]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [, result] = await settled;
    expect(forwarded).toEqual(result.ok ? [{ args: expect.objectContaining({ instanceId: "b" }), grant: 15 }] : []);
    if (!shares) expect(result.ok).toBe(false);
  }), { numRuns: dstRunCount(12) });
});

it.each([4, 8, 16])("checks sharing once per remote owner for %i computers regardless of thread count", async n => {
  for (const count of [1, 4, 16]) {
    const f = fixture();
    const threads = Array.from({ length: n * count }, (_, i) => ({
      instanceId: "owner-" + (i % n), threadId: String(i), backend: "codex", title: "Work",
    }));
    await f.invoke("search_threads", {}, { threads, totalCount: threads.length });
    expect(f.shares).toHaveBeenCalledTimes(n);
  }
});

it("uses the freshest usable reading on all profiles of the same machine", async () => {
  const f = fixture();
  const page = await f.list([
    { ...machine("a"), load: load(16) }, machine("b", "a"),
    { ...machine("home", "a"), load: { ...load(1), sampledAt: Date.now() - 5000 } },
    { ...machine("c"), load: load(9) },
  ]);
  expect(page.suggestedInstanceIds).toEqual(["c", "a"]);
  expect(page.instances.map((row: { placement: { cpuLoad: number } }) => row.placement.cpuLoad)).toEqual([2, 2, 2, 9 / 8]);
});

it("waits for the last page and ranks shared hardware once across the whole listing", async () => {
  const f = fixture();
  const first = await f.invoke("list_federation_instances", { limit: 1 }, {
    instances: [{ ...machine("a"), load: load(16) }], nextCursor: "page2",
  });
  expect(first.value.suggestedInstanceIds).toEqual([]);
  const last = await f.invoke("list_federation_instances", { cursor: "page2" }, {
    instances: [machine("b", "a"), { ...machine("c"), load: load(1) }],
  });
  expect(last.value.suggestedInstanceIds).toEqual(["c", "a"]);
  expect(last.value.totalCount).toBe(3);
});

it("rechecks earlier pages before ranking and keeps interleaved listings separate", async () => {
  const f = fixture();
  for (const id of ["a", "b"]) {
    await f.invoke("list_federation_instances", {}, { instances: [machine(id)], nextCursor: id });
  }
  f.grants.set("a", 0);
  const finish = async (cursor: string) => (await f.invoke("list_federation_instances", { cursor }, { instances: [machine("c")] })).value;
  expect((await finish("a")).suggestedInstanceIds).toEqual(["c"]);
  expect((await finish("b")).suggestedInstanceIds).toEqual(["b", "c"]);
  expect(await finish("missing")).toMatchObject({ placementIncomplete: true, suggestedInstanceIds: [] });
});

it("keeps a disconnected computer excluded through reconnect and prefers the default profile on ties", async () => {
  const f = fixture();
  const rows = [{ ...machine("a"), profileName: "dev" }, { ...machine("b", "a"), profileName: "default" }];
  expect((await f.list(rows)).suggestedInstanceIds).toEqual(["b"]);
  f.grants.set("a", "offline");
  expect(await f.set("a")).toEqual({ ok: true, value: { use: "exclude" } });
  f.grants.delete("a");
  expect((await f.start("b")).ok).toBe(false);
  expect((await f.list(rows)).suggestedInstanceIds).toEqual([]);
});

it.each(["sharing", "grant"] as const)("withholds accepted launch details on loss of %s without implying failure", async loss => {
  const f = fixture();
  f.forward.mockImplementation(async () => {
    if (loss === "grant") f.grants.set("b", 0);
    else f.shares.mockResolvedValue(false);
    return answer({ instanceId: "b", backend: "codex", threadId: "secret" });
  });
  const result = await f.start("b");
  expect(result).toMatchObject({ ok: true, value: { detailsWithheld: true } });
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(f.forward).toHaveBeenCalledTimes(1);
});

it.each([16, 32, 64])("bounds placement reads by distinct owners and six concurrent probes (%i)", async n => {
  const f = fixture();
  let active = 0, peak = 0;
  const observe = async () => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active--;
  };
  const confirm = vi.fn(observe);
  const probe = vi.fn(async () => {
    await observe();
    return Object.assign(() => ({ sampledAt: Date.now(), connection: "wired" as const }), { confirm });
  });
  f.reach.placement = probe;
  const instances = Array.from({ length: n }, (_, i) => machine("owner-" + i));
  await f.invoke("list_federation_instances", { includeLoad: true }, { instances, nextCursor: "more" });
  expect(probe).not.toHaveBeenCalled();
  await f.invoke("list_federation_instances", { includeLoad: true, cursor: "more" }, { instances: [machine("owner-0")] });
  expect(probe).toHaveBeenCalledTimes(n);
  expect(confirm).toHaveBeenCalledTimes(n);
  expect(peak).toBe(6);
});

it("rechecks the live start grant after the last concurrent observation", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom(0, 3, 7, 15), async (scheduler, grant) => {
    const f = fixture();
    const offered = { sampledAt: Date.now(), cpu: { capacity: 4, granted: 2, queued: 0 }, connection: "wifi" as const };
    f.reach.placement = owner => scheduler.schedule(Promise.resolve(() => owner === "a" ? offered : undefined), "report " + owner);
    f.shares.mockImplementation(id => scheduler.schedule(Promise.resolve(true), "share " + id));
    const revoke = scheduler.schedule(Promise.resolve(), "narrow").then(() => f.grants.set("a", grant));
    const check = f.list([machine("a"), machine("b")]).then(page => {
      if (f.grants.get("a") !== undefined && grant !== 15) {
        expect(JSON.stringify(page)).not.toContain('"capacity"');
        expect(JSON.stringify(page)).not.toContain('"connectionClass":"wifi"');
        expect(page.suggestedInstanceIds).toEqual(["b"]);
      }
    });
    let done = false;
    const settled = Promise.all([revoke, check]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await settled;
  }), { numRuns: dstRunCount(12) });
});

it("discards reports across a reconnect while the last owner is still answering", async () => {
  const f = fixture();
  const begin = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.reach.placement = async owner => {
    if (owner === "b") {
      begin.resolve();
      await release.promise;
    }
    return () => ({ sampledAt: Date.now(), connection: "wired" });
  };
  const result = f.list([machine("a"), machine("b")]);
  await begin.promise;
  f.call.reconnect();
  release.resolve();
  expect(JSON.stringify(await result)).not.toContain('"wired"');
});

it("drops a late owner without losing the other measurements or waiting for another wave", async () => {
  const f = fixture();
  const deadline = new AbortController();
  const completed = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    f.reach.placement = async owner => {
      if (owner === "b") {
        await pending.promise;
        return () => ({ sampledAt: Date.now(), connection: "metered" });
      }
      if (owner === "f") queueMicrotask(() => completed.resolve());
      return () => ({ sampledAt: Date.now(), connection: "wifi" });
    };
    const result = f.list(["a", "b", "c", "d", "e", "f"].map(id => machine(id)));
    await completed.promise;
    deadline.abort();
    const page = await result;
    pending.resolve();
    expect(timeout).toHaveBeenCalledWith(2_500);
    expect(page.instances[0].placement.connectionClass).toBe("wifi");
    expect(page.instances[1].placement.connectionClass).toBeNull();
    expect(page.suggestedInstanceIds).toContain("b");
    expect(JSON.stringify(page)).not.toContain("metered");
  } finally {
    pending.resolve();
    timeout.mockRestore();
  }
});

it("explains an earlier draining owner when the final request contains only the cursor", async () => {
  const f = fixture();
  f.reach.placement = async id => () => ({ sampledAt: Date.now(), availability: id === "a" ? "draining" : "available" });
  await f.invoke("list_federation_instances", { includeLoad: true }, { instances: [machine("a")], nextCursor: "next" });
  const { value } = await f.invoke("list_federation_instances", { cursor: "next" }, { instances: [machine("b")] });
  expect(value.suggestedInstanceIds).toEqual(["b"]);
  expect(value.placements).toContainEqual(expect.objectContaining({ representativeInstanceId: "a", machine: expect.objectContaining({ availability: "draining" }), eligible: false }));
});

it("does not probe a replacement line for a listing forwarded before reconnect", async () => {
  const f = fixture();
  const probe = vi.fn(async () => () => ({ sampledAt: Date.now(), connection: "wifi" as const }));
  f.reach.placement = probe;
  const forwarded = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.forward.mockImplementation(async () => {
    forwarded.resolve();
    await release.promise;
    return answer({});
  });
  const listing = f.list([machine("a")]);
  await forwarded.promise;
  f.call.reconnect();
  release.resolve();
  const page = await listing;
  expect(probe).not.toHaveBeenCalled();
  expect(page.instances[0].placement.connectionClass).toBeNull();
  expect(page.placements).toBeUndefined();
});
