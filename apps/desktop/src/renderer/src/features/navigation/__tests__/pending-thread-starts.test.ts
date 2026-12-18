import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerPendingThreadStart } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { createNavigationPageState } from "../../../lib/navigation-query-state";
import type { NavigationWindowQueriesState } from "../../../lib/navigation-window-queries";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import {
  applyPendingThreadStartReport,
  pendingThreadStartOpenTarget,
  pendingThreadStartRows,
  retirePendingThreadStart,
  settledStartingThreadKeys,
  type PendingThreadStart,
  type PendingThreadStartReport,
} from "../pending-thread-starts";
import { selectUnlandedStartingThreads } from "../StartingThreadRow";
import { indexStartingThreadHomes } from "../starting-thread-home";

/**
 * The rule the starting row keeps in the list: a start is drawn exactly once
 * from its `starting` report until it is gone. First as its starting row,
 * then as its thread's own row, with no frame showing both or neither. A
 * start the owner refused leaves nothing behind.
 *
 * Steps per start, in the order the owner and the window produce them:
 * The owner keys a successful start before exposing its thread. Refreshes
 * and the `ended` report can arrive before or after the collection admits
 * the thread. A refused start simply ends. Independent starts interleave
 * and a report can arrive again after its start retires.
 */

type Step =
  | { kind: "report"; report: PendingThreadStartReport }
  | { kind: "read"; observation: Observation };

const incompleteObservations = ["omitted", "exact", "uninstalled", "unloaded", "stale", "cached", "failed", "reset", "other-lens"] as const;
type Observation = typeof incompleteObservations[number] | "admitted";

type Scenario = { created: boolean; admittedBeforeEnd: boolean; duplicates: number[]; reads: Observation[] };

function readThread(index: number, observation: Observation) {
  const threadId = `thread-${index}`;
  const ref = { backend: "codex", threadId } as const;
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar",
    query: observation === "exact" ? { kind: "exact", identities: [ref] }
      : { kind: "lens", lens: observation === "other-lens" ? "recents" : "inbox" } };
  const row: NavigationThreadSummary = {
    id: threadId, source: ref.backend, title: threadId, titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
  };
  const page = navigationQueryFixture(request, { directories: [], threads: observation === "omitted" ? [] : [row] });
  return {
    browseMode: "inbox" as const,
    resources: new Map([["read", { id: "read", loading: false, restoredFromCache: observation === "cached",
      state: { ...createNavigationPageState(request), page, stale: observation === "stale",
        rebaselineRequired: observation === "reset", error: observation === "failed" ? "read failed" : undefined } }]]),
    acceptedPages: new Map(observation === "uninstalled" ? [] : [["read", page]]),
    loadedRows: new Map(observation === "unloaded" ? [] : [[`codex:${threadId}`, row]]),
    archivedThreadKeys: new Set<string>(),
  };
}

const start = (index: number): AppServerPendingThreadStart => ({
  startId: `thread-todo:${index}`,
  title: `Card ${index}`,
  submittedAt: 1_000 + index,
  backend: "codex",
  workMode: "worktree",
  cwd: "/repo/project",
  parentThreadId: "parent",
  parentThreadBackend: "codex",
  progressThread: { backend: "codex", threadId: "parent" },
});

function stepsFor(index: number, scenario: Scenario): Step[] {
  const report = (phase: PendingThreadStartReport["phase"], landed: boolean): Step => ({
    kind: "report",
    report: { start: start(index), phase, ...(landed ? { createdThreadId: `thread-${index}` } : {}) },
  });
  const admitted: Step = { kind: "read", observation: "admitted" };
  const reads: Step[] = scenario.reads.map((observation) => ({ kind: "read", observation }));
  const steps: Step[] = scenario.created
    ? [report("starting", false), report("landed", true),
      ...(scenario.admittedBeforeEnd ? [...reads, admitted, report("ended", true)]
        : [report("ended", true), ...reads, admitted])]
    : [report("starting", false), report("ended", false)];
  // A report delivered again, at any later point, changes nothing.
  for (const duplicate of scenario.duplicates) {
    const reports = steps.map((step, at) => ({ step, at })).filter(({ step }) => step.kind === "report");
    const { step, at } = reports[duplicate % reports.length]!;
    steps.splice(at + 1 + (duplicate % (steps.length - at)), 0, step);
  }
  return steps;
}

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.record({
  created: fc.boolean(),
  admittedBeforeEnd: fc.boolean(),
  duplicates: fc.array(fc.nat({ max: 20 }), { maxLength: 3 }),
  reads: fc.array(fc.constantFrom(...incompleteObservations), { maxLength: 5 }),
});

/** Merges each start's steps in a generated order, keeping each start's own order. */
const interleavingArbitrary = fc.array(scenarioArbitrary, { minLength: 1, maxLength: 4 }).chain((scenarios) => {
  const lists = scenarios.map((scenario, index) => stepsFor(index, scenario));
  const total = lists.reduce((sum, list) => sum + list.length, 0);
  return fc.array(fc.nat({ max: scenarios.length - 1 }), { minLength: total, maxLength: total }).map((picks) => {
    const cursors = lists.map(() => 0);
    const order: { index: number; step: Step }[] = [];
    for (const pick of picks) {
      // The next start, from the pick on, that has a step left.
      for (let offset = 0; offset < lists.length; offset += 1) {
        const index = (pick + offset) % lists.length;
        if (cursors[index]! < lists[index]!.length) {
          order.push({ index, step: lists[index]![cursors[index]!]! });
          cursors[index]! += 1;
          break;
        }
      }
    }
    return { scenarios, order };
  });
});

describe("pending thread starts in the list", () => {
  it("draw each start exactly once from its starting report until it is gone", () => {
    fc.assert(fc.property(interleavingArbitrary, ({ scenarios, order }) => {
      let starts: readonly PendingThreadStart[] = [];
      const retired = new Set<string>();
      const renderedThreadKeys = new Set<string>();
      const begun = new Set<number>();
      const refusedEnded = new Set<number>();
      const lastRead = new Map<number, ReturnType<typeof readThread>>();
      for (const { index, step } of order) {
        if (step.kind === "report") {
          starts = applyPendingThreadStartReport(starts, step.report, retired, 0);
          if (step.report.phase === "starting") begun.add(index);
          // The window retires a refused start as soon as it ends.
          if (step.report.phase === "ended" && !step.report.createdThreadId) {
            retired.add(step.report.start.startId);
            refusedEnded.add(index);
          }
        } else {
          lastRead.set(index, readThread(index, step.observation));
          if (step.observation === "admitted") renderedThreadKeys.add(`codex:thread-${index}`);
        }
        const read = lastRead.get(index);
        const entry = starts.find(({ start: candidate }) => candidate.startId === start(index).startId);
        if (read && entry?.endedAt !== undefined && entry.createdThreadId
          && settledStartingThreadKeys(new Set([`codex:${entry.createdThreadId}`]), read).size > 0) {
          retired.add(entry.start.startId);
          starts = retirePendingThreadStart(starts, entry.start.startId);
        }
        const startingRows = selectUnlandedStartingThreads(pendingThreadStartRows(starts, undefined), renderedThreadKeys);
        scenarios.forEach((_, each) => {
          const drawn = startingRows.filter((row) => row.operationId === start(each).startId).length
            + (renderedThreadKeys.has(`codex:thread-${each}`) ? 1 : 0);
          const expected = begun.has(each) && !refusedEnded.has(each) ? 1 : 0;
          expect(drawn, `start ${each} after ${step.kind}`).toBe(expected);
        });
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
  });

  it.each(incompleteObservations)("keeps an ended start when the read is %s", (observation) => {
    const keys = new Set(["codex:thread-0"]);
    expect(settledStartingThreadKeys(keys, readThread(0, observation))).toEqual(new Set());
    expect(settledStartingThreadKeys(keys, readThread(0, "admitted"))).toEqual(keys);
  });

  it("keeps the handoff when an older owner lists an idle thread in Active", () => {
    const read = readThread(0, "admitted");
    const keys = new Set(["codex:thread-0"]);
    const resource = read.resources.get("read")!;
    resource.state.request = { ...resource.state.request, query: { kind: "lens", lens: "attention", attention: "active" } };
    const row = read.loadedRows.get("codex:thread-0")!;
    const activeView = { ...read, browseMode: "attention" as const, attentionScope: "active" as const };
    row.threadStatus = "idle";
    expect(settledStartingThreadKeys(keys, activeView)).toEqual(new Set());
    row.threadStatus = "active";
    expect(settledStartingThreadKeys(keys, activeView)).toEqual(keys);
    expect(settledStartingThreadKeys(keys, { ...activeView, attentionScope: "active-local" })).toEqual(new Set());
  });

  it("does not read unrelated collection identities on repeated checks for an exact-only start", () => {
    const read = readThread(0, "admitted");
    const page = read.resources.get("read")!.state.page;
    let reads = 0;
    const entry = page.entries[0]!;
    page.entries = Array.from({ length: 32 }, (_, index) => ({
      ...entry, row: { ...entry.row, get ref() { reads++; return { backend: "codex" as const, threadId: `other-${index}` }; } },
    }));
    const keys = new Set(["codex:thread-0"]);
    for (let check = 0; check < 8; check++) {
      expect(settledStartingThreadKeys(keys, read).size).toBe(0);
    }
    expect(reads).toBeLessThanOrEqual(32);
  });

  function expectLatestProgress(outputs: [string, string], snapshotFirst: boolean) {
    const report = (sequence: number, output: string): PendingThreadStartReport => ({
      start: { ...start(0), prompt: "Review the fixture." }, phase: "setup",
      setupProgress: { directoryKey: start(0).startId, environmentId: "env", environmentName: "Fixtures",
        command: "echo ready", phase: "stdout", at: sequence, sequence, output },
    });
    const older = report(1, outputs[0]);
    const newer = report(2, outputs[1]);
    const order = snapshotFirst ? [older, newer] : [newer, older];
    const starts = order.reduce<readonly PendingThreadStart[]>(
      (current, next) => applyPendingThreadStartReport(current, next, new Set(), 0), [],
    );
    expect(pendingThreadStartRows(starts, undefined)[0]).toMatchObject({
      input: [{ type: "text", text: "Review the fixture." }],
      setupProgress: { output: outputs[1] },
    });
  }

  it("projects the submitted message and the newest setup output regardless of snapshot delivery order", () => {
    fc.assert(fc.property(fc.tuple(fc.string(), fc.string()), fc.boolean(), expectLatestProgress));
  });

  it("keeps live setup output when an older snapshot arrives afterwards", () => {
    expectLatestProgress(["", ""], false);
    expectLatestProgress(["", "ready"], false);
  });

  it("files a sub-thread start under its parent and keys its landed thread", () => {
    let starts = applyPendingThreadStartReport([], { start: start(0), phase: "starting" }, new Set(), 0);
    expect(pendingThreadStartRows(starts, undefined)).toEqual([expect.objectContaining({
      directoryKey: "directory:/repo/project",
      directoryLabel: "project",
      parentThreadKey: "codex:parent",
      title: "Card 0",
      launchpad: expect.objectContaining({ workMode: "worktree", backend: "codex" }),
    })]);
    expect(pendingThreadStartRows(starts, undefined)[0]).not.toHaveProperty("threadKey");
    starts = applyPendingThreadStartReport(starts, { start: start(0), phase: "landed", createdThreadId: "thread-0" }, new Set(), 0);
    expect(pendingThreadStartRows(starts, undefined)[0]).toMatchObject({ threadKey: "codex:thread-0" });
  });

  it("places a cwd-only start when Windows checkout separators differ", () => {
    fc.assert(fc.property(
      fc.constantFrom("C:/Projects", "//Server/Share"),
      fc.string({ unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"), minLength: 1, maxLength: 12 }),
      (root, name) => {
        const checkoutPath = `${root}/${name}`;
        const cwd = checkoutPath.replaceAll("/", "\\");
        const directStart = { ...start(0), cwd, parentThreadId: undefined, progressThread: undefined };
        const starts = applyPendingThreadStartReport([], { start: directStart, phase: "starting" }, new Set(), 0);
        const [row] = pendingThreadStartRows(starts, undefined);
        const checkout = { key: `directory:${checkoutPath}`, kind: "directory" as const, label: "Checkout" };
        const project = { ...checkout, key: `directory:${root}/Main`, label: "Project",
          checkoutPaths: [`${root}/Main`, checkoutPath] };
        const unrelated = { ...checkout, key: `${checkout.key}-other` };
        const exact = { ...checkout, key: `directory:${cwd}` };
        const caseVariant = { ...checkout, key: `directory:${checkoutPath.toUpperCase()}` };

        expect(indexStartingThreadHomes([unrelated, checkout])(row!)).toBe(checkout.key);
        expect(indexStartingThreadHomes([unrelated, project])(row!)).toBe(project.key);
        expect(indexStartingThreadHomes([project, exact])(row!)).toBe(exact.key);
        expect(indexStartingThreadHomes([caseVariant, checkout])(row!)).toBe(checkout.key);
      },
    ));
  });

  it("leaves a Windows start without a project when case is the only evidence of a match", () => {
    const report = { ...start(0), cwd: "C:/Projects/repo", parentThreadId: undefined };
    const [row] = pendingThreadStartRows([{ start: report }], undefined);
    expect(indexStartingThreadHomes([
      { key: "directory:C:/Projects/Repo", kind: "directory", label: "Repo" },
    ])(row!)).toBeUndefined();
  });

  it("keys a peer parent by its machine, and a parent on this machine locally", () => {
    const onPeer = { ...start(0), parentThreadInstanceId: "peer" };
    const rows = (localInstanceId: string | undefined) => pendingThreadStartRows(
      applyPendingThreadStartReport([], { start: onPeer, phase: "starting" }, new Set(), 0), localInstanceId);
    expect(rows("peer")[0]!.parentThreadKey).toBe("codex:parent");
    expect(rows("this-machine")[0]!.parentThreadKey).not.toBe("codex:parent");
  });

  it("opens the thread whose tray reports the start, then the started thread", () => {
    let starts = applyPendingThreadStartReport([], { start: start(0), phase: "starting" }, new Set(), 0);
    const selectionKey = pendingThreadStartRows(starts, undefined)[0]!.selectionKey;
    expect(pendingThreadStartOpenTarget(starts, selectionKey)).toEqual({ backend: "codex", threadId: "parent" });
    starts = applyPendingThreadStartReport(starts, { start: start(0), phase: "landed", createdThreadId: "thread-0" }, new Set(), 0);
    expect(pendingThreadStartOpenTarget(starts, selectionKey)).toEqual({ backend: "codex", threadId: "thread-0" });
  });

  it("retires an ended sub-thread start when its collapsed parent is admitted in the same directory", () => {
    const directoryKey = "directory:/repo/project";
    const directory = { key: directoryKey, kind: "directory" as const, label: "project", path: "/repo/project" };
    const parent: NavigationThreadSummary = {
      id: "parent", source: "codex", title: "Parent", titleSource: "explicit",
      linkedDirectories: [{ id: directoryKey, kind: "local", label: "project", path: "/repo/project" }],
      inbox: { inInbox: false }, subthreadsCollapsed: true,
    };
    const child: NavigationThreadSummary = {
      id: "thread-0", source: "codex", title: "Child", titleSource: "explicit",
      parentThreadId: "parent", parentThreadBackend: "codex",
      linkedDirectories: [{ id: directoryKey, kind: "local", label: "project", path: "/repo/project" }],
      inbox: { inInbox: false },
    };
    const directoryRequest: NavigationQueryRequest = {
      protocol: 2, consumer: "main-sidebar",
      query: { kind: "directory", directoryKey, roots: "unpinned" },
    };
    const directoryPage = navigationQueryFixture(directoryRequest, { directories: [directory], threads: [parent] });
    const keys = new Set(["codex:thread-0"]);
    const settled = settledStartingThreadKeys(keys, {
      browseMode: "directories",
      resources: new Map([[`directory:${directoryKey}`, {
        id: `directory:${directoryKey}`, loading: false, restoredFromCache: false,
        state: { ...createNavigationPageState(directoryRequest), page: directoryPage, stale: false, rebaselineRequired: false },
      }]]),
      acceptedPages: new Map([[`directory:${directoryKey}`, directoryPage]]),
      loadedRows: new Map([["codex:parent", parent], ["codex:thread-0", child]]),
      archivedThreadKeys: new Set(),
      parentKeysByThreadKey: new Map([["codex:thread-0", "codex:parent"]]),
      directoryKeysByThreadKey: new Map([["codex:thread-0", directoryKey]]),
    });
    expect(settled).toEqual(keys);
  });

  it("keeps an ended sub-thread start in drafts, outside-lens parents, and cross-directory parents", () => {
    const parentDirKey = "directory:/repo/parent-project";
    const childDirKey = "directory:/repo/child-project";
    const parentDir = { key: parentDirKey, kind: "directory" as const, label: "parent-project", path: "/repo/parent-project" };
    const parent: NavigationThreadSummary = {
      id: "parent", source: "codex", title: "Parent", titleSource: "explicit",
      linkedDirectories: [{ id: parentDirKey, kind: "local", label: "parent-project", path: "/repo/parent-project" }],
      inbox: { inInbox: false }, subthreadsCollapsed: true,
    };
    const dirRequest: NavigationQueryRequest = {
      protocol: 2, consumer: "main-sidebar",
      query: { kind: "directory", directoryKey: parentDirKey, roots: "unpinned" },
    };
    const dirPage = navigationQueryFixture(dirRequest, { directories: [parentDir], threads: [parent] });
    const attentionRequest: NavigationQueryRequest = {
      protocol: 2, consumer: "main-sidebar",
      query: { kind: "lens", lens: "attention" },
    };
    const emptyAttentionPage = navigationQueryFixture(attentionRequest, { directories: [], threads: [] });
    const keys = new Set(["codex:thread-0"]);

    // Cross-directory child renders as a top-level row in childDirKey, not inside parent's tray.
    expect(settledStartingThreadKeys(keys, {
      browseMode: "directories",
      resources: new Map([[`directory:${parentDirKey}`, {
        id: `directory:${parentDirKey}`, loading: false, restoredFromCache: false,
        state: { ...createNavigationPageState(dirRequest), page: dirPage, stale: false, rebaselineRequired: false },
      }]]),
      acceptedPages: new Map([[`directory:${parentDirKey}`, dirPage]]),
      loadedRows: new Map([["codex:parent", parent]]),
      archivedThreadKeys: new Set(),
      parentKeysByThreadKey: new Map([["codex:thread-0", "codex:parent"]]),
      directoryKeysByThreadKey: new Map([["codex:thread-0", childDirKey]]),
    })).toEqual(new Set());

    // Parent absent from Attention's admitted lens page leaves the child top-level in Attention.
    expect(settledStartingThreadKeys(keys, {
      browseMode: "attention",
      resources: new Map([["lens", {
        id: "lens", loading: false, restoredFromCache: false,
        state: { ...createNavigationPageState(attentionRequest), page: emptyAttentionPage, stale: false, rebaselineRequired: false },
      }]]),
      acceptedPages: new Map([["lens", emptyAttentionPage]]),
      loadedRows: new Map([["codex:parent", parent]]),
      archivedThreadKeys: new Set(),
      parentKeysByThreadKey: new Map([["codex:thread-0", "codex:parent"]]),
    })).toEqual(new Set());

    // Drafts never retires unarchived starts via collapsed ancestors.
    expect(settledStartingThreadKeys(keys, {
      browseMode: "drafts",
      resources: new Map([[`directory:${parentDirKey}`, {
        id: `directory:${parentDirKey}`, loading: false, restoredFromCache: false,
        state: { ...createNavigationPageState(dirRequest), page: dirPage, stale: false, rebaselineRequired: false },
      }]]),
      acceptedPages: new Map([[`directory:${parentDirKey}`, dirPage]]),
      loadedRows: new Map([["codex:parent", parent]]),
      archivedThreadKeys: new Set(),
      parentKeysByThreadKey: new Map([["codex:thread-0", "codex:parent"]]),
      directoryKeysByThreadKey: new Map([["codex:thread-0", parentDirKey]]),
    })).toEqual(new Set());
  });

  it("normalizes a peer intermediate parent whose parentThreadInstanceId matches localInstanceId", () => {
    const localGrandparent: NavigationThreadSummary = {
      id: "grandparent", source: "codex", title: "Grandparent", titleSource: "explicit",
      linkedDirectories: [], inbox: { inInbox: false }, subthreadsCollapsed: true,
    };
    const peerParentKey = pendingThreadStartRows([{
      start: { ...start(0), parentThreadId: "peer-parent", parentThreadInstanceId: "peer" },
    }], "this-machine")[0]!.parentThreadKey!;
    const peerParent: NavigationThreadSummary = {
      id: "peer-parent", source: "codex", title: "Peer parent", titleSource: "explicit",
      parentThreadId: "grandparent", parentThreadBackend: "codex", parentThreadInstanceId: "this-machine",
      federation: {
        ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "peer-parent" },
        instanceLabel: "Peer", capabilities: [],
      },
      linkedDirectories: [], inbox: { inInbox: false }, subthreadsCollapsed: false,
    };
    const lensRequest: NavigationQueryRequest = {
      protocol: 2, consumer: "main-sidebar",
      query: { kind: "lens", lens: "inbox" },
    };
    const lensPage = navigationQueryFixture(lensRequest, { directories: [], threads: [localGrandparent] });
    const keys = new Set(["codex:thread-0"]);
    const settled = settledStartingThreadKeys(keys, {
      browseMode: "inbox",
      resources: new Map([["lens", {
        id: "lens", loading: false, restoredFromCache: false,
        state: { ...createNavigationPageState(lensRequest), page: lensPage, stale: false, rebaselineRequired: false },
      }]]),
      acceptedPages: new Map([["lens", lensPage]]),
      loadedRows: new Map([["codex:grandparent", localGrandparent], [peerParentKey, peerParent]]),
      archivedThreadKeys: new Set(),
      parentKeysByThreadKey: new Map([["codex:thread-0", peerParentKey]]),
      localInstanceId: "this-machine",
    });
    expect(settled).toEqual(keys);
  });

  it("keeps an ended sub-thread start when its parent is expanded and no children page has admitted it", () => {
    const parent: NavigationThreadSummary = {
      id: "parent", source: "codex", title: "Parent", titleSource: "explicit",
      linkedDirectories: [], inbox: { inInbox: false }, subthreadsCollapsed: false,
    };
    const keys = new Set(["codex:thread-0"]);
    const settled = settledStartingThreadKeys(keys, {
      browseMode: "directories",
      resources: new Map(),
      acceptedPages: new Map(),
      loadedRows: new Map([["codex:parent", parent]]),
      archivedThreadKeys: new Set(),
      parentKeysByThreadKey: new Map([["codex:thread-0", "codex:parent"]]),
      directoryKeysByThreadKey: new Map([["codex:thread-0", "directory:/repo/project"]]),
    });
    expect(settled).toEqual(new Set());
  });

  it("retires an ended start under a collapsed ancestor only when that ancestor is admitted in the active view", () => {
    fc.assert(fc.property(
      fc.constantFrom("directories" as const, "inbox" as const, "recents" as const, "attention" as const, "drafts" as const),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      (browseMode, parentCollapsed, grandparentCollapsed, hasChildrenResource, ancestorAdmittedInView, sameDirectory) => {
        const parentDirKey = "directory:/repo/project";
        const childDirKey = sameDirectory ? parentDirKey : "directory:/repo/other";
        const parentDir = { key: parentDirKey, kind: "directory" as const, label: "project", path: "/repo/project" };
        const grandparent: NavigationThreadSummary = {
          id: "grandparent", source: "codex", title: "Grandparent", titleSource: "explicit",
          linkedDirectories: [{ id: parentDirKey, kind: "local", label: "project", path: "/repo/project" }],
          inbox: { inInbox: true }, subthreadsCollapsed: grandparentCollapsed,
        };
        const parent: NavigationThreadSummary = {
          id: "parent", source: "codex", title: "Parent", titleSource: "explicit",
          parentThreadId: "grandparent", parentThreadBackend: "codex",
          linkedDirectories: [{ id: parentDirKey, kind: "local", label: "project", path: "/repo/project" }],
          inbox: { inInbox: true }, subthreadsCollapsed: parentCollapsed,
        };
        const child: NavigationThreadSummary = {
          id: "thread-0", source: "codex", title: "Child", titleSource: "explicit",
          parentThreadId: "parent", parentThreadBackend: "codex",
          linkedDirectories: [{ id: childDirKey, kind: "local", label: "child", path: childDirKey.slice("directory:".length) }],
          inbox: { inInbox: true },
        };
        const resources = new Map<string, NavigationWindowQueriesState["resources"] extends ReadonlyMap<string, infer V> ? V : never>();
        const acceptedPages = new Map<string, unknown>();
        if (ancestorAdmittedInView && browseMode !== "drafts") {
          const collectionRequest: NavigationQueryRequest = browseMode === "directories"
            ? { protocol: 2, consumer: "main-sidebar", query: { kind: "directory", directoryKey: parentDirKey, roots: "unpinned" } }
            : { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: browseMode } };
          const page = navigationQueryFixture(collectionRequest, {
            directories: browseMode === "directories" ? [parentDir] : [],
            threads: [grandparent],
          });
          resources.set("collection", {
            id: "collection", loading: false, restoredFromCache: false,
            state: { ...createNavigationPageState(collectionRequest), page, stale: false, rebaselineRequired: false },
          });
          acceptedPages.set("collection", page);
          if (!grandparentCollapsed) {
            const grandparentChildrenRequest: NavigationQueryRequest = {
              protocol: 2, consumer: "main-sidebar",
              query: {
                kind: "children",
                parent: { backend: "codex", threadId: "grandparent" },
                ...(browseMode === "directories" ? { directoryKey: parentDirKey } : {}),
              },
            };
            const grandparentChildrenPage = navigationQueryFixture(grandparentChildrenRequest, {
              directories: browseMode === "directories" ? [parentDir] : [],
              threads: [grandparent, parent],
            });
            resources.set("children:grandparent", {
              id: "children:grandparent", loading: false, restoredFromCache: false,
              state: { ...createNavigationPageState(grandparentChildrenRequest), page: grandparentChildrenPage, stale: false, rebaselineRequired: false },
            });
            acceptedPages.set("children:grandparent", grandparentChildrenPage);
          }
        }
        if (hasChildrenResource) {
          const collapsedParents = [
            ...(parentCollapsed ? [{ backend: "codex" as const, threadId: "parent" }] : []),
            ...(grandparentCollapsed ? [{ backend: "codex" as const, threadId: "grandparent" }] : []),
          ];
          for (const childrenParent of collapsedParents) {
            const childrenRequest: NavigationQueryRequest = {
              protocol: 2, consumer: "main-sidebar",
              query: {
                kind: "children",
                parent: childrenParent,
                ...(browseMode === "directories" ? { directoryKey: parentDirKey } : {}),
              },
            };
            resources.set(`children:${childrenParent.threadId}`, {
              id: `children:${childrenParent.threadId}`, loading: true, restoredFromCache: false,
              state: { ...createNavigationPageState(childrenRequest), stale: true, rebaselineRequired: false },
            });
          }
        }
        let starts = applyPendingThreadStartReport([], { start: start(0), phase: "starting" }, new Set(), 0);
        starts = applyPendingThreadStartReport(starts, { start: start(0), phase: "ended", createdThreadId: "thread-0" }, new Set(), 0);
        const keys = new Set(["codex:thread-0"]);
        const settled = settledStartingThreadKeys(keys, {
          browseMode,
          resources,
          acceptedPages,
          loadedRows: new Map([["codex:grandparent", grandparent], ["codex:parent", parent], ["codex:thread-0", child]]),
          archivedThreadKeys: new Set(),
          parentKeysByThreadKey: new Map([["codex:thread-0", "codex:parent"]]),
          directoryKeysByThreadKey: new Map([["codex:thread-0", childDirKey]]),
        });
        const anyCollapsed = parentCollapsed || grandparentCollapsed;
        const directoryMatches = browseMode !== "directories" || sameDirectory;
        const shouldSettle = browseMode !== "drafts" && ancestorAdmittedInView && directoryMatches && anyCollapsed && !hasChildrenResource;
        expect(settled).toEqual(shouldSettle ? keys : new Set());
        if (shouldSettle) {
          starts = retirePendingThreadStart(starts, start(0).startId);
          expect(selectUnlandedStartingThreads(pendingThreadStartRows(starts, undefined), new Set())).toEqual([]);
        }
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
  });
});
