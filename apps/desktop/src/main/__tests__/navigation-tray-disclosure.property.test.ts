import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { createNavigationQuerySnapshot } from "@pwragent/owner-core/navigation-query-projection";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import { buildPagedDirectoryPresentation } from "../../renderer/src/features/navigation/paged-directory-presentation";
import { indexLoadedThreadRows } from "../../renderer/src/lib/navigation-loaded-rows";
import { navigationIdentityKey } from "../../renderer/src/lib/navigation-query-state";
import { buildNavigationWindowDemand } from "../../renderer/src/lib/navigation-window-demand";
import { NavigationWindowQueries } from "../../renderer/src/lib/navigation-window-queries";

const DIRECTORY = "directory:/repo";
const PARENT = { backend: "codex", threadId: "parent" } as const;
const NOW = 10_000;

type Action = { child: number; kind: "settle" | "unsettle" | "archive" | "restore" };

async function replay(pinned: boolean, disclosed: boolean, childCount: number, actions: Action[], extraPins = 0) {
  const thread = (id: string): NavigationThreadSummary => ({
    id, source: "codex", title: id, titleSource: "explicit", inbox: { inInbox: false },
    linkedDirectories: [{ id: "repo", kind: "local", path: "/repo", label: "repo" }],
  });
  const parent = { ...thread(PARENT.threadId), ...(pinned ? { pinnedRank: "1" } : {}) };
  const otherPins = Array.from({ length: extraPins }, (_, i) => ({
    ...thread(`pin-${i}`), pinnedRank: String(i + 2),
  }));
  const children = Array.from({ length: childCount }, (_, child) => ({
    ...thread(`child-${child}`), parentThreadId: parent.id,
  }));
  const settled = new Set<number>();
  const archived = new Set<number>();
  const ownerIndex = () => {
    const threads = [parent, ...otherPins, ...children.flatMap((child, i) => archived.has(i) ? [] : [
      settled.has(i) ? { ...child, settledAt: NOW } : child,
    ])];
    return createNavigationQuerySnapshot({ threads, directories: buildDirectorySummaries({ threads }), evaluatedAt: NOW });
  };
  let index = ownerIndex();
  const store = new NavigationQueryStore();
  const queries = new NavigationWindowQueries({
    getNavigationQueryPage: (request) => store.readPage({ request, scopeKey: "tray-disclosure", loadIndex: async () => index }),
  });
  const snapshot = queries.getSnapshot;
  const descriptors = () => snapshot().resources.get("directory-index")?.state.page?.directories ?? [];
  const setDemand = () => queries.setDemand(buildNavigationWindowDemand({
    browseMode: "directories", attentionView: { id: "tray-disclosure", promoteOnTurnEnd: true },
    directories: descriptors(), expandedByKey: { [DIRECTORY]: true }, unpinnedExpandedByKey: {},
    disclosedParents: disclosed ? [PARENT] : [],
    disclosedParentDirectoryKeys: new Map([[navigationIdentityKey(PARENT), DIRECTORY]]),
  }));
  const waitForPages = async () => {
    for (let i = 0; i < 200 && [...snapshot().resources.values()].some((resource) => resource.loading); i++) {
      await Promise.resolve();
    }
    expect([...snapshot().resources.values()].filter((resource) => resource.loading || resource.state.error)).toEqual([]);
  };
  const check = (label: string) => {
    const directory = descriptors().find(({ key }) => key === DIRECTORY)!;
    const { resources } = snapshot();
    const rows = [...resources.values()].flatMap(({ state }) => state.page?.entries.map(({ row }) => row) ?? []);
    const presentation = buildPagedDirectoryPresentation({
      directory, resources, threadsByKey: indexLoadedThreadRows(rows), now: NOW,
    });
    const visibleChildren = children.filter((_, i) => !settled.has(i) && !archived.has(i));
    // The disclosure counts direct children still in the tray, whether loaded or not.
    expect({
      label,
      count: presentation.ordinaryChildCounts.get("codex:parent"),
      hasLoadedChild: Boolean(presentation.childThreadsByParentKey.get("codex:parent")?.length),
      pinnedRoots: presentation.directoryPinnedThreads.map(({ id }) => id).sort(),
    }).toEqual({
      label, count: visibleChildren.length,
      hasLoadedChild: disclosed && visibleChildren.length > 0,
      pinnedRoots: (pinned ? [parent, ...otherPins] : otherPins).map(({ id }) => id).sort(),
    });
  };
  try {
    setDemand();
    await waitForPages();
    setDemand();
    await waitForPages();
    if (extraPins) await queries.loadMore(`directory-pins:${DIRECTORY}`);
    check("initial");
    for (const [step, { child, kind }] of actions.entries()) {
      if (archived.has(child) ? kind !== "restore" : kind === "restore") continue;
      const threadId = children[child]!.id;
      let notification: AgentEvent["notification"];
      if (kind === "settle" || kind === "unsettle") {
        if (kind === "settle") settled.add(child);
        else settled.delete(child);
        notification = { method: "thread/settled/updated", params: {
          threadId, ...(kind === "settle" ? { settledAt: NOW } : {}),
        } };
      } else if (kind === "archive") {
        archived.add(child);
        settled.delete(child);
        notification = { method: "thread/archived", params: { threadId } };
      } else {
        archived.delete(child);
        notification = { method: "thread/unarchived", params: { threadId } };
      }
      index = ownerIndex();
      queries.invalidate(undefined, undefined, { backend: "codex", notification });
      await queries.refresh(undefined, undefined, true);
      setDemand();
      await waitForPages();
      check(`${step}: ${kind} ${child}`);
    }
  } finally {
    queries.dispose();
  }
}

it.each([true, false])("takes away the pinned parent's empty disclosure after its only child settles (open: %s)", async (disclosed) => {
  await replay(true, disclosed, 1, [{ child: 0, kind: "settle" }]);
});

it("keeps loaded pins while settling, unsettling, archiving, and restoring the last child", async () => {
  await replay(true, true, 1, [
    { child: 0, kind: "settle" },
    { child: 0, kind: "unsettle" },
    { child: 0, kind: "archive" },
    { child: 0, kind: "restore" },
  ], 12);
});

it("counts only the current children of pinned and unpinned trays across owner updates", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.integer({ min: 1, max: 16 }),
    fc.array(fc.record({
      child: fc.nat(),
      kind: fc.constantFrom<Action["kind"]>("settle", "unsettle", "archive", "restore"),
    }), { minLength: 1, maxLength: 20, size: "max" }),
    (pinned, disclosed, childCount, actions) =>
      replay(pinned, disclosed, childCount, actions.map(({ child, kind }) => ({ child: child % childCount, kind }))),
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
