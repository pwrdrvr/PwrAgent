import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import type {
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  ALL_MACHINES_MAX_TRAY_PAGES,
  AllMachinesNavigationEngine,
  REFRESH_DEBOUNCE_MS,
} from "../../renderer/src/features/federation/all-machines-navigation-engine";
import { dstRunCount } from "./helpers/dst-kit";

const LOCAL = "m5";

type FleetThread = { id: string; parent?: string; title: string; updatedAt: number; prCount?: number };
type FleetOwner = { projects: Map<string, FleetThread[]> };

/** Virtual timers for the engine's debounce and peer timeouts. */
class TimerClock {
  private time = 1_700_000_000_000;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; run: () => void }>();
  now = () => this.time;
  setTimeout = (run: () => void, ms: number) => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, run });
    return id;
  };
  clearTimeout = (id: unknown) => { this.timers.delete(id as number); };
  /** Fires due timers in order, letting promises run after each. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
      if (!next) break;
      this.timers.delete(next[0]);
      this.time = Math.max(this.time, next[1].at);
      next[1].run();
      await settle();
    }
    this.time = end;
  }
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => { setImmediate(resolve); });
}

function peer(id: string, status: FederationPeerSummary["status"] = "connected"): FederationPeerSummary {
  return { id, label: id, role: "client", status, capabilities: ["thread_navigation", "navigation_thread_filter_v2"] };
}

const projectKey = (owner: string, project: string) => `directory:/${owner}/${project}`;

/** One owner's answer from its state now: roots, and children of disclosed parents. */
function answer(name: string, owner: FleetOwner, request: NavigationQueryRequest, pageRows: number): NavigationQueryPage {
  const envelope = {
    protocol: 2 as const, queryKey: "q", generation: "g", ownerEpoch: "e", countsRevision: "c",
    coverage: { state: "complete" as const },
    counts: { total: [...owner.projects.values()].flat().length, active: 0, unread: 0, review: 0 },
  };
  if (request.query.kind !== "directory") {
    return { ...envelope, complete: true, entries: [], directories: [...owner.projects].map(([project, threads]) => ({
      key: projectKey(name, project), kind: "directory", label: project, path: `/${name}/${project}`,
      repositoryKey: `github.com/example/${project}`, repositoryKeys: [`github.com/example/${project}`],
      counts: { total: threads.length, active: 0, unread: 0, review: 0 },
      pinnedRootCount: 0, unpinnedRootCount: threads.length, launchpadPresent: false,
    })) };
  }
  const { directoryKey, disclosedParentThreadKeys } = request.query;
  const threads = [...owner.projects].find(([project]) => projectKey(name, project) === directoryKey)?.[1] ?? [];
  const disclosed = new Set(disclosedParentThreadKeys ?? []);
  const listed = threads.filter((thread) => !thread.parent || disclosed.has(`codex:${thread.parent}`));
  const start = Number(request.cursor ?? 0);
  const end = start + Math.min(pageRows, request.pageSize ?? pageRows);
  return {
    ...envelope,
    complete: end >= listed.length,
    ...(end < listed.length ? { nextCursor: String(end) } : {}),
    entries: listed.slice(start, end).map((thread, index) => ({
      orderKey: String(index),
      placement: thread.parent
        ? { kind: "child" as const, parent: { backend: "codex", threadId: thread.parent } } : { kind: "root" as const },
      row: {
        id: thread.id, source: "codex", title: thread.title, titleSource: "explicit",
        createdAt: thread.updatedAt, updatedAt: thread.updatedAt, inbox: { inInbox: false }, linkedDirectories: [],
        ref: { backend: "codex", threadId: thread.id }, rowRevision: `${thread.id}:${thread.title}`,
        // Owners attach pull requests after hashing the row.
        ...(thread.prCount ? { prCount: thread.prCount } : {}),
        ...(thread.parent ? { parentThreadId: thread.parent, parentThreadBackend: "codex" as const } : {}),
        ordinaryChildCount: threads.filter((child) => child.parent === thread.id).length,
        nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "ready" as const,
      },
    })),
  };
}

function owners(names: readonly string[], projects: readonly string[], threadsPerProject = 1): Map<string, FleetOwner> {
  return new Map(names.map((name) => [name, {
    projects: new Map(projects.map((project) => [project, Array.from({ length: threadsPerProject }, (_, index) => ({
      id: `${name}-${project}-${index}`, title: "v0", updatedAt: index,
    }))])),
  }]));
}

const requestOwner = (request: NavigationQueryRequest) =>
  request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : LOCAL;
const target = (owner: string) => owner === LOCAL ? { scope: "local" as const } : { scope: "remote" as const, instanceId: owner };
const groupKeys = (engine: AllMachinesNavigationEngine) =>
  new Map(engine.getSnapshot().consolidatedGroups.map((group) => [group.label, group.groupKey]));
const titles = (threads: readonly NavigationThreadSummary[]) =>
  Object.fromEntries(threads.map((thread) => [thread.id, thread.title]).sort(([a], [b]) => a! < b! ? -1 : 1));

const PROJECTS = ["one", "two"] as const;
type Command =
  | { kind: "expand"; project: number }
  | { kind: "collapse"; project: number }
  | { kind: "add"; owner: number; project: number; nested: boolean }
  | { kind: "rename"; owner: number; project: number; pick: number }
  | { kind: "peer"; connected: boolean }
  | { kind: "lens"; directories: boolean }
  | { kind: "refresh" }
  | { kind: "wait"; ms: number }
  | { kind: "deliver"; count: number };
const ownerPick = fc.integer({ min: 0, max: 1 });
const projectPick = fc.integer({ min: 0, max: 1 });
const quiet = <T>(arbitrary: fc.Arbitrary<T>) => ({ arbitrary, weight: 1 });
const often = <T>(arbitrary: fc.Arbitrary<T>) => ({ arbitrary, weight: 4 });
// Weighted to overlap reads. A change's event reloads its owner and a second
// machine's answer fills in the first's gaps, so either can hide a lost read.
const command: fc.Arbitrary<Command> = fc.oneof(
  often(fc.record({ kind: fc.constant("expand" as const), project: projectPick })),
  quiet(fc.record({ kind: fc.constant("collapse" as const), project: projectPick })),
  quiet(fc.record({ kind: fc.constant("add" as const), owner: ownerPick, project: projectPick, nested: fc.boolean() })),
  quiet(fc.record({ kind: fc.constant("rename" as const), owner: ownerPick, project: projectPick, pick: fc.nat({ max: 5 }) })),
  quiet(fc.record({ kind: fc.constant("peer" as const), connected: fc.boolean() })),
  quiet(fc.record({ kind: fc.constant("lens" as const), directories: fc.boolean() })),
  often(fc.constant({ kind: "refresh" as const })),
  quiet(fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(100, REFRESH_DEBOUNCE_MS) })),
  often(fc.record({ kind: fc.constant("deliver" as const), count: fc.integer({ min: 1, max: 4 }) })),
);

/**
 * Every request and every answer waits on the scheduler, so a read can be
 * overtaken before or after its owner looks at its state. Once each change's
 * event is delivered and reads drain, the window must show what owners hold.
 */
async function replay(scheduler: fc.Scheduler, peerOnline: boolean, commands: readonly Command[]): Promise<void> {
  const names = [LOCAL, "m2"];
  const fleet = owners(names, PROJECTS);
  const clock = new TimerClock();
  let connected = peerOnline;
  let directories = true;
  let keys: string[] = [];
  const expanded = new Set<string>();
  const engine = new AllMachinesNavigationEngine({
    clock,
    queryPage: async (request) => {
      await scheduler.schedule(Promise.resolve(), "request");
      const page = answer(requestOwner(request), fleet.get(requestOwner(request))!, request, 100);
      await scheduler.schedule(Promise.resolve(), "answer");
      return page;
    },
  });
  const pushTopology = () => engine.setTopology({ instanceId: LOCAL, label: LOCAL }, [peer("m2", connected ? "connected" : "disconnected")]);
  const pushQuery = () => {
    const groups = groupKeys(engine);
    keys = [...new Set([...keys, ...groups.values()])];
    engine.setQueryParams({
      browseMode: directories ? "directories" : "recents",
      expandedGroupKeys: [...expanded].flatMap((project) => groups.get(project) ?? []).sort(),
    });
  };
  const drain = async (steps: number) => {
    for (let step = 0; step < steps && scheduler.count() > 0; step += 1) {
      await scheduler.waitOne();
      await settle();
    }
  };
  pushTopology();
  pushQuery();
  for (let load = 0; load < 20 && engine.getSnapshot().consolidatedGroups.length === 0; load += 1) await drain(1);

  let serial = 0;
  for (const step of commands) {
    if (step.kind === "expand" || step.kind === "collapse") {
      if (step.kind === "expand") expanded.add(PROJECTS[step.project]!);
      else expanded.delete(PROJECTS[step.project]!);
      pushQuery();
    } else if (step.kind === "add" || step.kind === "rename") {
      const owner = names[step.owner]!;
      const threads = fleet.get(owner)!.projects.get(PROJECTS[step.project]!)!;
      serial += 1;
      if (step.kind === "add") {
        threads.push({ id: `${owner}-new-${serial}`, title: "v0", updatedAt: serial,
          ...(step.nested ? { parent: threads[serial % threads.length]!.id } : {}) });
      } else threads[step.pick % threads.length]!.title = `v${serial}`;
      if (owner === LOCAL || connected) engine.onAgentEvent({ federationTarget: target(owner) });
    } else if (step.kind === "peer") {
      connected = step.connected;
      pushTopology();
    } else if (step.kind === "lens") {
      directories = step.directories;
      pushQuery();
    } else if (step.kind === "refresh") engine.refreshNow();
    else if (step.kind === "wait") await clock.advance(step.ms);
    else await drain(step.count);
    await settle();
  }

  directories = true;
  pushQuery();
  for (let round = 0; round < 12; round += 1) {
    await drain(400);
    await clock.advance(REFRESH_DEBOUNCE_MS);
  }
  // Group keys can only be named once an owner has answered.
  pushQuery();
  await drain(400);
  const shown = engine.getSnapshot();
  const expected = names.filter((name) => name === LOCAL || connected).flatMap((name) =>
    [...fleet.get(name)!.projects].filter(([project]) => expanded.has(project)).flatMap(([, threads]) => threads));
  const visible = new Set(shown.directories.filter((directory) => expanded.has(directory.label)).flatMap((directory) => directory.threadKeys));
  const visibleRows = shown.threads.filter((thread) =>
    visible.has(thread.federation ? `remote:m2:codex:${thread.id}` : `codex:${thread.id}`));
  engine.dispose();
  expect(titles(visibleRows)).toEqual(Object.fromEntries(expected.map((thread) => [thread.id, thread.title])
    .sort(([a], [b]) => a! < b! ? -1 : 1)));
}

describe("All Machines refresh", () => {
  it("shows what every owner holds once reads settle, however they interleave", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.array(command, { minLength: 1, maxLength: 14, size: "max" }), replay),
      { numRuns: dstRunCount(8) },
    );
  });

  it("keeps a project opened while a refresh is reading", async () => {
    const fleet = owners([LOCAL], PROJECTS);
    const answers: (() => void)[] = [];
    const engine = new AllMachinesNavigationEngine({
      clock: new TimerClock(),
      queryPage: async (request) => {
        const page = answer(LOCAL, fleet.get(LOCAL)!, request, 100);
        await new Promise<void>((resolve) => { answers.push(resolve); });
        return page;
      },
    });
    const respond = async (index = 0) => { answers.splice(index, 1)[0]!(); await settle(); };
    engine.setQueryParams({ browseMode: "directories", expandedGroupKeys: [] });
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, []);
    await respond();
    const groups = groupKeys(engine);
    engine.setQueryParams({ browseMode: "directories", expandedGroupKeys: [groups.get("one")!] });
    await settle();
    await respond();
    engine.refreshNow();
    await settle();
    await respond();
    // The refresh is reading "one" when "two" opens, and "two" answers first.
    engine.setQueryParams({ browseMode: "directories", expandedGroupKeys: [...groups.values()] });
    await settle();
    await respond(1);
    expect(engine.getSnapshot().threads).toHaveLength(2);
    await respond();
    expect(engine.getSnapshot().threads).toHaveLength(2);
    engine.dispose();
  });

  it("keeps showing a busy peer's changes when its answers are slower than its events", async () => {
    const fleet = owners([LOCAL, "m2"], ["one"]);
    const clock = new TimerClock();
    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (request) => {
        const page = answer(requestOwner(request), fleet.get(requestOwner(request))!, request, 100);
        if (requestOwner(request) !== LOCAL) await new Promise<void>((resolve) => { clock.setTimeout(resolve, 200); });
        return page;
      },
    });
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, [peer("m2")]);
    const thread = fleet.get("m2")!.projects.get("one")![0]!;
    for (let tick = 1; tick <= 50; tick += 1) {
      thread.title = `v${tick}`;
      engine.onAgentEvent({ federationTarget: target("m2") });
      await clock.advance(100);
      if (tick < 20) continue;
      const seen = engine.getSnapshot().threads.find((row) => row.id === thread.id)?.title;
      expect(Number(seen?.slice(1) ?? -Infinity)).toBeGreaterThanOrEqual(tick - 15);
    }
    engine.dispose();
  });

  it.each([2, 4, 8])("reads each project once per machine as %i machines arrive", async (machines) => {
    const names = [LOCAL, ...Array.from({ length: machines - 1 }, (_, index) => `peer-${index}`)];
    const fleet = owners(names, ["one", "two", "three"]);
    const clock = new TimerClock();
    const reads = new Map<string, number>();
    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (request) => {
        const owner = requestOwner(request);
        if (request.query.kind === "directory") {
          const key = `${owner} ${request.query.directoryKey}`;
          reads.set(key, (reads.get(key) ?? 0) + 1);
          // This machine is still reading its projects as each peer arrives.
          await new Promise<void>((resolve) => { clock.setTimeout(resolve, owner === LOCAL ? 300 : 20); });
        } else await new Promise<void>((resolve) => { clock.setTimeout(resolve, 10 * (names.indexOf(owner) + 1)); });
        return answer(owner, fleet.get(owner)!, request, 100);
      },
    });
    engine.setQueryParams({ browseMode: "directories", expandedGroupKeys: [] });
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, names.slice(1).map((name) => peer(name)));
    // Expand while the machines' first answers are still arriving.
    for (let tick = 0; tick < 40; tick += 1) {
      await clock.advance(10);
      engine.setQueryParams({ browseMode: "directories", expandedGroupKeys: [...groupKeys(engine).values()].sort() });
    }
    expect(reads.size).toBe(machines * 3);
    expect(Math.max(...reads.values())).toBe(1);
    engine.dispose();
  });

  it("settles to one pass over a project too large to list", async () => {
    // Listing sub-threads pushes some parents past the last page. Forgetting
    // them there made every refresh find them again: 32 reads each time.
    const parents: Record<number, number> = { 0: 2, 1: 30, 4: 12, 5: 33, 8: 17, 12: 13, 20: 34, 30: 33 };
    const fleet = owners([LOCAL], ["one"], 0);
    fleet.get(LOCAL)!.projects.get("one")!.push(...Array.from({ length: 36 }, (_, index): FleetThread => ({
      id: `t${index}`, title: "v0", updatedAt: 1,
      ...(parents[index] !== undefined ? { parent: `t${parents[index]}` } : {}),
    })));
    let reads = 0;
    const engine = new AllMachinesNavigationEngine({
      clock: new TimerClock(),
      queryPage: async (request) => {
        if (request.query.kind === "directory") reads += 1;
        return answer(LOCAL, fleet.get(LOCAL)!, request, 8);
      },
    });
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, []);
    for (let refresh = 0; refresh < 3; refresh += 1) {
      for (let turn = 0; turn < 3; turn += 1) await settle();
      reads = 0;
      engine.refreshNow();
    }
    for (let turn = 0; turn < 3; turn += 1) await settle();
    expect(reads).toBeLessThanOrEqual(ALL_MACHINES_MAX_TRAY_PAGES);
    engine.dispose();
  });

  it("keeps the pages it read when a project's cursor expires", async () => {
    const fleet = owners([LOCAL], ["one"], 0);
    const threads = fleet.get(LOCAL)!.projects.get("one")!;
    threads.push({ id: "p", title: "v0", updatedAt: 0 });
    for (let index = 0; index < 150; index += 1) threads.push({ id: `c${index}`, parent: "p", title: "v0", updatedAt: 1 });
    const engine = new AllMachinesNavigationEngine({
      clock: new TimerClock(),
      queryPage: async (request) => {
        if (request.cursor) throw new Error("Navigation cursor expired; rebaseline around the visible anchor.");
        return answer(LOCAL, fleet.get(LOCAL)!, request, 100);
      },
    });
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, []);
    for (let turn = 0; turn < 10; turn += 1) await settle();
    expect(engine.getSnapshot().staleMachineIds.size).toBe(0);
    expect(engine.getSnapshot().threads).toHaveLength(100);
    engine.dispose();
  });

  it("ignores streamed output and reuses the rows a refresh did not change", async () => {
    const fleet = owners([LOCAL, "m2"], ["one"], 20);
    const clock = new TimerClock();
    let reads = 0;
    const engine = new AllMachinesNavigationEngine({
      clock,
      queryPage: async (request) => {
        reads += 1;
        return answer(requestOwner(request), fleet.get(requestOwner(request))!, request, 100);
      },
    });
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, [peer("m2")]);
    for (let turn = 0; turn < 10; turn += 1) await settle();
    const before = new Map(engine.getSnapshot().threads.map((row) => [row.id, row]));
    reads = 0;
    for (let chunk = 0; chunk < 200; chunk += 1) {
      engine.onAgentEvent({ federationTarget: target("m2"),
        notification: { method: "item/agentMessage/delta", params: { threadId: "m2-one-0" } } });
      await clock.advance(20);
    }
    expect(reads).toBe(0);

    fleet.get("m2")!.projects.get("one")![3]!.title = "v1";
    fleet.get("m2")!.projects.get("one")![5]!.prCount = 1;
    engine.onAgentEvent({ federationTarget: target("m2"),
      notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/name/updated", threadId: "m2-one-3" } } });
    await clock.advance(REFRESH_DEBOUNCE_MS);
    for (let turn = 0; turn < 10; turn += 1) await settle();
    expect(engine.getSnapshot().threads.filter((row) => before.get(row.id) !== row).map((row) => [row.id, row.title]))
      .toEqual([["m2-one-5", "v0"], ["m2-one-3", "v1"]]);
    engine.dispose();
  });
});
