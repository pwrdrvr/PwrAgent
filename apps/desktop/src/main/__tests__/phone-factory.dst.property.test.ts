import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { VoiceEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { PhoneFactory, type PhoneBoard } from "../native-voice/phone-factory";
import { PhoneVoiceCall, type PhoneReach } from "../native-voice/phone-voice-call";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

type Owner = string | undefined;
const home = { label: "M4" };
const peers = [home, { owner: "mini", label: "M2" }, { owner: "laptop", label: "M5" }];
function world(ports: Partial<PhoneReach> = {}): PhoneReach {
  return {
    local: () => "home", computers: () => peers, access: () => 3, shares: async () => true,
    inbox: async () => { throw new Error("Unexpected inbox read"); },
    todo: async () => { throw new Error("Unexpected write"); },
    ...ports,
  };
}
function ok(owner: Owner, current = () => true): PhoneBoard {
  return { status: "ok", total: 1, current, rows: [
    { kind: "workflow", state: "working", title: owner ?? "home", thread: { backend: "codex", threadId: "same" } },
  ] };
}
function call(reach: PhoneReach, tool = "factory_status", canEnd = false) {
  const events: VoiceEvent[] = [];
  const line = new PhoneVoiceCall(reach, {
    emit: event => events.push(event), device: "phone", approvals: true, acts: true, canEnd, speak: async () => {},
  });
  const read = async (args: object = {}, name = tool) => {
    const reply = await line.director().call({ own: true, tool: name, arguments: args },
      async () => { throw new Error("Unexpected forwarding"); }) as { success: boolean; contentItems: { text: string }[] };
    return { success: reply.success, value: JSON.parse(reply.contentItems[0]!.text) };
  };
  return { line, read, events };
}

const waiting = (owner: Owner) => ({
  total: 1, withheld: false, items: [{ key: "same", kind: "approval", label: "Approval",
    title: owner ?? "home", openedAtMs: 1, backend: "codex", threadId: "same", threadTitle: owner ?? "home" }],
});

it.each(["timeout", "revoke", "replace", "reconnect", "end"] as const)(
  "keeps responsive Inbox answers and rejects stale evidence across %s", async change => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const gate = Promise.withResolvers<void>();
    let stalled: AbortSignal | undefined;
    let valid = true;
    const reach = world({
      access: owner => owner === "mini" && !valid && change === "revoke" ? 0 : 3,
      inbox: (async (owner: Owner, _call: unknown, signal?: AbortSignal) => {
        if (owner === "laptop") { stalled = signal; await gate.promise; }
        return waiting(owner);
      }) as unknown as PhoneReach["inbox"],
    });
    const { line, events, read } = call({
      ...reach, inboxCurrent: (owner: Owner) => () => owner !== "mini" || valid || change !== "replace",
    }, "list_waiting");
    try {
      const pending = read();
      await vi.advanceTimersByTimeAsync(0);
      valid = false;
      if (change === "end" || change === "reconnect") line[change]();
      await vi.advanceTimersByTimeAsync(4_000);
      // The blocked peer ignores cancellation. Its late answer can neither
      // change a result nor appear in the next phone session.
      const beforePeer = await Promise.race([pending, Promise.resolve(undefined)]);
      gate.resolve();
      const result = await pending;
      expect(beforePeer).toBe(result);
      expect(stalled?.aborted).toBe(true);
      const shown = events.filter(e => e.kind === "threads");
      if (change === "end" || change === "reconnect") {
        expect(result.success).toBe(false);
        expect(shown).toHaveLength(0);
      } else {
        const labels = change === "timeout" ? ["M4", "M2"] : ["M4"];
        expect(result.success).toBe(true);
        expect(result.value.partial).toBe(true);
        expect(result.value.incomplete).toBe(true);
        expect(result.value.total).toBeUndefined();
        expect(result.value.computers.filter((computer: { waiting?: number }) => computer.waiting === 1)).toHaveLength(labels.length);
        expect(result.value.items.map((item: { computer: string }) => item.computer)).toEqual(labels);
        expect(shown.at(-1)?.threads.map(t => t.computer)).toEqual(labels);
        expect(result.value.computers.find((c: { computer: string }) => c.computer === "M5")).not.toHaveProperty("waiting");
        if (change === "revoke") expect(JSON.stringify(result.value)).not.toContain("M2");
      }
    } finally {
      gate.resolve();
      line.end();
      vi.useRealTimers();
    }
  });

it("bounds concurrent Inbox reads without losing owners beyond one dashboard page", async () => {
  for (const size of [8, 16, 32, 48, 65]) {
    let peak = 0, active = 0, seen = 0;
    const computers = vi.fn(() => [home, ...Array.from({ length: size - 1 }, (_, i) => ({ owner: String(i), label: "Mac " + i }))]);
    const { read, line } = call(world({
      computers,
      inbox: (async (owner: Owner) => {
        seen++;
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return waiting(owner);
      }) as unknown as PhoneReach["inbox"],
    }), "list_waiting");
    const result = await read();
    line.end();
    expect(peak).toBeLessThanOrEqual(4);
    expect(seen).toBe(size);
    expect(result.value.total).toBe(size);
    expect(result.value.computers).toHaveLength(size);
    expect(result.value.items).toHaveLength(Math.min(size, 40));
    expect(result.value.partial).toBe(size > 40);
    expect(computers.mock.calls.length).toBeLessThanOrEqual(2);
  }
});

it.each([0, 1])("accounts for unresolved Inbox items in the spoken total and hang-up reminder (hidden=%i)", async hidden => {
  const { line, read } = call(world({
    computers: () => [home],
    inbox: (async () => ({ total: 0, hidden, items: [] })) as unknown as PhoneReach["inbox"],
  }), "list_waiting", true);
  const { value } = await read();
  line.person("After this, let’s end the call.", 1);
  const end = await read({ summary: "Work continues." }, "end_call");
  line.end();
  expect(value.partial).toBe(hidden > 0);
  expect(value.items).toEqual([]);
  if (hidden) {
    expect(value.incomplete).toBe(true);
    expect(value.total).toBeUndefined();
    expect(value.computers[0].waiting).toBeUndefined();
    expect(value.computers[0].note).toMatch(/unavailable/);
    expect(end.value.say).toContain("Check your inbox");
  } else {
    expect(value.total).toBe(0);
    expect(end.value.say).toBe("Work continues.");
  }
});

it("only speaks evidence covered by the same session and grant when the last answer arrives", async () => {
  // Hold the gateway until the network has delivered both the policy edit and
  // the other answers. The oracle uses the final world, never product statuses.
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("disconnect", "deny", "replace", "missing", "healthy"), async (network, change) => {
    let online = true, granted = true, generation = 1;
    const gate = Promise.withResolvers<void>();
    const done = new Set<Owner>();
    const factory = new PhoneFactory();
    const result = factory.read(world({
      access: owner => owner !== "laptop" ? 3 : !online ? "offline" : granted ? 3 : 0,
      factory: async owner => {
        const entry = generation;
        if (!owner) await gate.promise;
        else await network.schedule(Promise.resolve(), owner);
        done.add(owner);
        if (owner === "laptop" && change === "missing") throw new Error("Unreachable");
        return ok(owner, () => owner !== "laptop" || generation === entry);
      },
    }), {});
    let changed = false;
    const edit = network.schedule(Promise.resolve(), change).then(() => {
      if (change === "deny") granted = false;
      if (change === "disconnect") online = false;
      if (change === "replace") generation++;
      changed = true;
    });
    await drainSchedulerUntil(network, () => changed && done.size === 2);
    await edit;
    gate.resolve();
    const snapshot = await result;
    const trusted = change === "healthy";
    expect(snapshot.items.map(row => row.title)).toEqual(trusted ? ["home", "mini", "laptop"] : ["home", "mini"]);
    expect(snapshot.visibleAnswersComplete).toBe(trusted);
    expect(snapshot.complete).toBe(false);
    if (!granted) expect(JSON.stringify(snapshot)).not.toContain("M5");
  }), { numRuns: dstRunCount(8) });
});

it("cannot claim full fleet coverage from a cold start while a laptop is gone", async () => {
  const query = new PhoneFactory();
  const reach = world({ computers: () => peers.slice(0, 2), factory: async owner => ok(owner) });
  const summary = await query.read(reach, {});
  expect(summary.complete).toBe(false);
  expect(summary.visibleAnswersComplete).toBe(true);
  expect(summary.scope).toMatch(/offline/);
  expect(summary.items.map(item => item.computer)).toEqual(["M4", "M2"]);
  expect(JSON.stringify(summary)).not.toContain("M5");
  const exact = await query.read(reach, { instanceId: "mini" });
  expect(exact.complete).toBe(true);
  expect(exact.items.map(item => item.computer)).toEqual(["M2"]);
  const absent = await query.read(reach, { instanceId: "laptop" });
  expect(absent.complete).toBe(false);
  expect(absent.items).toEqual([]);
  expect(JSON.stringify(absent)).not.toContain("M5");
});

it.each(["page", "same project", "another project", "partial card"] as const)("limits Quiet to complete evidence but keeps verified Inbox links for %s", async gap => {
  const reach = world({ factory: async () => ({ status: "ok", current: () => true, total: gap === "page" ? 4 : 3, rows: [
    { kind: "project", state: "quiet", projectKey: "one", project: "App", title: "App", checkedAgoMs: 1 },
    { kind: "notice", state: "needs_you", title: "Check", projectKey: "one", project: "App", partial: gap === "partial card",
      thread: { backend: "codex", threadId: "same" }, todoId: "card" },
    { kind: "project", state: "unknown", projectKey: gap === "same project" ? "one" : "two", title: "Missing", partial: true },
  ] }) });
  const result = await new PhoneFactory().read(reach, { instanceId: "home", project: "App" });
  const covered = gap === "another project";
  expect(result.visibleAnswersComplete).toBe(false);
  expect(result.items.find(row => row.kind === "project")?.state).toBe(covered ? "quiet" : "unknown");
  expect(Boolean(result.items.find(row => row.title === "Check")?.inboxKey)).toBe(gap !== "partial card");
});

it.each(["read_waiting", "ask_for_approval"])("discards late %s results when the line or owner changes", async tool => {
  for (const change of ["reconnect", "replace", "revoke"] as const) {
    const gate = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    let active = true;
    const { line, events, read } = call(world({
      access: () => active || change !== "revoke" ? 15 : 0,
      inboxCurrent: () => () => active || change !== "replace",
      inbox: (async () => {
        began.resolve();
        await gate.promise;
        return { item: waiting("mini").items[0], digest: new Uint8Array([1]),
          todo: { todo: { action: { type: "start_thread", executionMode: "default" } }, prompt: "Stale", sections: [] } };
      }) as unknown as PhoneReach["inbox"],
    }), tool);
    const pending = read({ key: "same", instanceId: "mini" });
    await began.promise;
    active = false;
    if (change === "reconnect") line.reconnect();
    gate.resolve();
    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.value.message).toMatch(/changed|may only read|can’t read/);
    expect(JSON.stringify(result)).not.toContain("Stale");
    expect(events.some(event => event.kind === "ask")).toBe(false);
    line.end();
  }
});

it("keeps only one Inbox page of connection pins and consumes a card read once", async () => {
  const done = vi.fn(async () => {});
  const { read, line } = call(world({
    access: () => 15, todo: done,
    inbox: (async (_owner: Owner, { key }: { key: string }) => ({
      item: { ...waiting("mini").items[0], key, kind: "todo" }, digest: new Uint8Array([1]),
      todo: { todo: { action: { type: "send_message" } }, prompt: key, sections: [] },
    })) as unknown as PhoneReach["inbox"],
  }), "read_waiting");
  try {
    const card = (i: number) => ({ instanceId: "mini", key: "todo-" + i });
    for (let i = 0; i < 41; i++) expect((await read(card(i))).success).toBe(true);
    expect.soft((await read(card(0), "mark_todo_done")).success).toBe(false);
    expect.soft(done).not.toHaveBeenCalled();
    const calls = await Promise.all([read(card(40), "mark_todo_done"), read(card(40), "mark_todo_done")]);
    expect(calls.filter(result => result.success)).toHaveLength(1);
    expect(done).toHaveBeenCalledOnce();
    expect((await read(card(1), "mark_todo_done")).success).toBe(true);
    expect(done).toHaveBeenCalledTimes(2);
  } finally {
    line.end();
  }
});

it.each(["allow", "refuse", "incomplete", "slow"] as const)("checks only registered phone routes on a cold Factory call (%s)", async outcome => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const waiting = Promise.withResolvers<boolean>();
  const board = vi.fn(async (owner: Owner) => ok(owner));
  const discover = vi.fn(async (owner: string, incomplete?: () => void) => {
    expect(owner).toBe("laptop");
    if (outcome === "slow") return waiting.promise;
    if (outcome === "incomplete") incomplete?.();
    return outcome === "allow";
  });
  const { line, events, read } = call(world({
    computers: () => peers.slice(0, 2), candidates: () => peers, discover, factory: board,
  }));
  try {
    const guess = await read({ instanceId: "guessed" });
    expect(guess.value.items).toEqual([]);
    expect(discover).not.toHaveBeenCalled();
    let answered = false;
    const started = read().then(reply => { answered = true; return reply; });
    await vi.advanceTimersByTimeAsync(4000);
    expect(answered).toBe(true);
    const result = (await started).value;
    expect(discover).toHaveBeenCalledTimes(1);
    expect(result.items.map((item: { computer: string }) => item.computer)).toEqual(
      outcome === "allow" ? ["M4", "M2", "M5"] : ["M4", "M2"]);
    expect(result.visibleAnswersComplete).toBe(outcome === "allow" || outcome === "refuse");
    waiting.resolve(true);
    await vi.advanceTimersByTimeAsync(1);
    if (outcome !== "allow") {
      expect(JSON.stringify([result, events])).not.toMatch(/M5|laptop/);
      expect(board.mock.calls.map(([owner]) => owner)).toEqual([undefined, "mini"]);
    }
  } finally {
    waiting.resolve(false);
    line.end();
    vi.useRealTimers();
  }
});

it("prioritizes reachable work within the first-call budget and only checks the requested owner for an exact read", async () => {
  const routes = Array.from({ length: 64 }, (_, i) => ({ owner: "route-" + i, label: "Mac " + i }));
  const candidates = vi.fn(() => [...routes, ...peers.slice(0, 2)]);
  const discover = vi.fn(async (_owner: string) => true);
  const board = vi.fn(async (owner: Owner) => ok(owner));
  const { line, read } = call(world({
    computers: () => peers.slice(0, 2), candidates, discover, factory: board,
  }));
  const wide = (await read()).value;
  expect(wide.computers).toHaveLength(32);
  expect(wide.omitted).toBe(true);
  expect(wide.computers.slice(0, 2).map((row: { computer: string }) => row.computer)).toEqual(["M4", "M2"]);
  expect(discover).toHaveBeenCalledTimes(30);
  expect(board).toHaveBeenCalledTimes(32);
  candidates.mockClear();
  discover.mockClear();
  board.mockClear();
  const direct = (await read({ instanceId: "mini" })).value;
  expect(direct.complete).toBe(true);
  expect(candidates).not.toHaveBeenCalled();
  expect(discover).not.toHaveBeenCalled();
  const exact = (await read({ instanceId: "route-63" })).value;
  expect(exact.complete).toBe(true);
  expect(exact.computers).toMatchObject([{ computer: "Mac 63", status: "ok" }]);
  expect(discover.mock.calls.map(([owner]) => owner)).toEqual(["route-63"]);
  expect(board.mock.calls.map(([owner]) => owner)).toEqual(["mini", "route-63"]);
  line.end();
});

it("does not look up a guessed owner or act on a remembered owner that disappeared", async () => {
  const factory = new PhoneFactory();
  const read = vi.fn(async (owner: Owner) => ok(owner));
  const reach = world({ factory: read });
  await factory.read(reach, {});
  read.mockClear();
  reach.computers = () => [home];
  for (const instanceId of ["laptop", "unlisted"]) {
    const snapshot = await factory.read(reach, { instanceId });
    expect(snapshot.items).toHaveLength(0);
    expect(snapshot.complete).toBe(false);
  }
  expect(read).not.toHaveBeenCalled();
  const snapshot = await factory.read(reach, {});
  expect(snapshot.computers).toContainEqual({ instanceId: "laptop", computer: "M5", status: "offline" });
  expect(read).toHaveBeenCalledExactlyOnceWith(undefined, expect.any(AbortSignal));
});

it.each([true, false])("distinguishes denied access from a sleeping owner on later reads (listed: %s)", async listed => {
  // After a direct phone grant changes the owner can leave computers() before
  // it leaves the gateway directory. A prior label must not defeat that change.
  for (const targeted of [false, true]) {
    const factory = new PhoneFactory();
    const board = vi.fn(async (owner: Owner) => ok(owner));
    const reach = world({ factory: board });
    const args = targeted ? { instanceId: "laptop" } : {};
    expect((await factory.read(reach, args)).computers).toContainEqual(expect.objectContaining({ computer: "M5" }));
    board.mockClear();
    reach.computers = () => peers.slice(0, 2);
    reach.candidates = () => listed ? peers : peers.slice(0, 2);
    reach.discover = async () => false;
    reach.access = owner => owner === "laptop" ? 0 : 3;
    const denied = await factory.read(reach, args);
    expect(denied.computers).toContainEqual({ status: "denied" });
    expect(denied.visibleAnswersComplete).toBe(false);
    expect(JSON.stringify(denied)).not.toMatch(/M5|laptop/);

    // Going offline afterwards must not bring back the old label.
    reach.access = owner => owner === "laptop" ? "offline" : 3;
    const disconnected = await factory.read(reach, {});
    expect(JSON.stringify(disconnected)).not.toMatch(/M5|laptop/);
    expect(board.mock.calls.some(([owner]) => owner === "laptop")).toBe(false);
  }
});

it("retains answers from home under a single deadline, even if a peer ignores cancellation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const late = Promise.withResolvers<PhoneBoard>();
    let remote: AbortSignal | undefined;
    const { line, events, read } = call(world({ factory: async (owner, signal) => {
      if (owner !== "laptop") return ok(owner);
      remote = signal;
      return late.promise;
    } }));
    const pending = read();
    await vi.advanceTimersByTimeAsync(4_000);
    const result = await pending;
    expect(result.value.computers.map((c: { status: string }) => c.status)).toEqual(["ok", "ok", "unavailable"]);
    expect(result.value.complete).toBe(false);
    expect(remote?.aborted).toBe(true);
    late.resolve(ok("laptop"));
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.stringify(events)).not.toContain("laptop");
    line.end();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each(["end", "reconnect", "supersede"] as const)("a late result cannot repopulate the phone after %s", async change => {
  const late = Promise.withResolvers<PhoneBoard>();
  const { line, events, read } = call(world({ factory: async owner => owner === "laptop" ? late.promise : ok(owner) }));
  const pending = read();
  if (change === "supersede") await read({ instanceId: "mini" });
  else line[change]();
  const result = await pending;
  expect(result.success).toBe(false);
  late.resolve(ok("laptop"));
  await late.promise;
  expect(JSON.stringify(events.filter(e => e.kind === "threads"))).not.toContain("laptop");
  line.end();
});

it("does not replay a prior Factory card after a new read loses access to its computer", async () => {
  let allowed = true;
  const { line, events, read } = call(world({
    factory: async owner => ok(owner),
    access: owner => owner === "laptop" && !allowed ? 0 : 3,
  }));
  await read();
  allowed = false;
  await read();
  const lists = events.filter(e => e.kind === "threads");
  expect(lists[0]!.threads).toHaveLength(3);
  expect(lists[1]!.threads).toHaveLength(2);
  expect(lists[1]!.threads.map(t => t.computer)).toEqual(["M4", "M2"]);
  line.end();
});

it("a request can filter or bound its result but cannot sneak in an action or widen the query", async () => {
  const read = vi.fn(async (owner: Owner) => ok(owner));
  const reach = world({ factory: read });
  const factory = new PhoneFactory();
  for (const args of [{ action: "run" }, { limit: 0 }, { limit: 13 }, { limit: 1.5 }, { project: "" }, { instanceId: {} }]) {
    await expect(factory.read(reach, args)).rejects.toThrow();
  }
  expect(read).not.toHaveBeenCalled();
  const filtered = await factory.read(reach, { project: "unrelated" });
  expect(filtered.items).toEqual([]);
  expect(filtered.computers).toHaveLength(3);
});

it("bounds directory passes, concurrent reads and speech at 8, 16 and 32 computers", async () => {
  for (const count of [8, 16, 32, 48]) {
    const machines = [home, ...Array.from({ length: count - 1 }, (_, i) => ({ owner: "id-" + i, label: "Mac " + i }))];
    const computers = vi.fn(() => machines);
    let pending = 0, peak = 0;
    const board = vi.fn(async (owner: Owner) => {
      peak = Math.max(peak, ++pending);
      await Promise.resolve();
      pending--;
      const rows = Array.from({ length: 100 }, (_, i) => ({
        kind: "backlog" as const, state: i === 99 ? "held" as const : "recent" as const,
        title: "Issue " + i, project: "App", projectKey: owner ?? "gateway", updatedAt: i,
      }));
      return { status: "ok" as const, total: rows.length, current: () => true, rows };
    });
    const { line, read } = call(world({ computers, factory: board }));
    const { value } = await read({ project: "aPP", limit: 4 });
    expect(computers.mock.calls.length).toBeLessThanOrEqual(2);
    expect(board).toHaveBeenCalledTimes(Math.min(32, count));
    expect(new Set(board.mock.calls.map(([owner]) => owner)).size).toBe(Math.min(32, count));
    expect(peak).toBe(4);
    expect(value.items).toHaveLength(4);
    expect(value.items[0].state).toBe("held");
    expect(value.more).toBe(Math.min(32, count) * 100 - 4);
    expect(value.omitted).toBe(count > 32);
    expect(value.complete).toBe(false);
    expect(value.visibleAnswersComplete).toBe(count <= 32);
    line.end();
  }
});
