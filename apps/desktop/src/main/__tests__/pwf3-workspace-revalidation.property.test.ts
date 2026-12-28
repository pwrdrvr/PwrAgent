import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { NavigationQuery, NavigationQueryPage, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { RemoteNavigationPageBaselines } from "../federation/remote-navigation-page-baselines";
import { network } from "./helpers/pwf3-desktop-network";

const target = { scope: "remote" as const, instanceId: "owner" };
const directory = "/repo/example";
const queries: readonly NavigationQuery[] = [
  { kind: "directory-index" },
  { kind: "exact", identities: [{ backend: "codex", threadId: "0" }, { backend: "codex", threadId: "1" }] },
  { kind: "search", text: "thread" },
];

/** A remote window's main-process read path over real sessions, owner store and viewer baselines. */
async function remoteWindow(routed: boolean, answer = (page: NavigationQueryPage) => page) {
  const graph = await network(routed);
  const titles = ["thread a", "thread b", "thread c"];
  let observedAt = 0;
  const loadIndex = async (): Promise<NavigationQueryIndex> => ({
    observedAt: ++observedAt,
    coverage: { state: "complete" },
    directories: [{ key: "directory:" + directory, kind: "directory", label: "example", path: directory,
      threadKeys: titles.map((_, i) => "codex:" + i) }] as unknown as NavigationQueryIndex["directories"],
    threads: titles.map((title, i): NavigationThreadSummary => ({
      id: String(i), title, source: "codex", titleSource: "explicit", inbox: { inInbox: true }, updatedAt: i + 1,
      linkedDirectories: [{ id: directory, kind: "local", label: "example", path: directory }],
    })),
  });
  const store = new NavigationQueryStore();
  const replies: NavigationQueryPage[] = [];
  Object.assign(graph.owner.desktop.backend, {
    getNavigationQueryPage: vi.fn(async (request: NavigationQueryRequest) => {
      const page = await store.readPage({ loadIndex, request, scopeKey: "viewer" });
      replies.push(page);
      return answer(page);
    }),
  });
  const runtime = new DesktopFederationRuntime();
  Object.assign(runtime, { application: graph.viewer.engine });
  const baselines = new RemoteNavigationPageBaselines();
  return {
    graph, replies, titles, runtime,
    read(query: NavigationQuery) {
      const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", federationTarget: target, query };
      const load = runtime.remoteNavigationReader(target, request);
      return baselines.read(request, load, true, true);
    },
    /** The owner's own answer, from a store that has never seen this viewer. */
    oracle: (query: NavigationQuery) => new NavigationQueryStore().readPage({
      loadIndex, request: { protocol: 2, consumer: "main-sidebar", query }, scopeKey: "oracle",
    }),
  };
}

const shown = (page: NavigationQueryPage) => ({
  rows: page.entries.map(({ row }) => [row.id, row.title]),
  directories: page.directories?.map(({ key }) => key) ?? [],
  complete: page.complete,
});

it("does not inflate a mounted page with placement or ranking fields the owner omitted", async () => {
  const { graph, replies } = await remoteWindow(true);
  const page = await graph.backend.getNavigationQueryPage({
    protocol: 2, consumer: "main-sidebar", readReason: "pins", pageSize: 100, ownerPageBase: "",
    query: { kind: "group-members", roots: [{ backend: "codex", threadId: "0" }] },
  });
  const entries = replies[0]!.entries;
  expect(entries).toHaveLength(1);
  expect(page.entries).toEqual(entries);
  expect(Buffer.byteLength(JSON.stringify(page.entries))).toBe(Buffer.byteLength(JSON.stringify(entries)));
});

it.each([false, true])("reloads a remote thread list the owner reports as unchanged (gateway %s)", async routed => {
  const { graph, read, replies } = await remoteWindow(routed);
  for (const query of queries) {
    const first = await read(query);
    expect(shown(await read(query))).toEqual(shown(first));
    // The second answer must be the cheap acknowledgement, not a hidden full reload.
    expect(replies.at(-1)).toMatchObject({ unchanged: true, entries: [] });
  }
  expect(replies).toHaveLength(queries.length * 2);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("echoes the viewer's baseline so 1.6.39 relays accept an unchanged page (gateway %s)", async routed => {
  const { graph, read } = await remoteWindow(routed);
  const { countsRevision } = await read(queries[0]!);
  const page = await graph.viewer.engine.client("owner")!.read({ tag: "navigation.workspace", selector: {
    query: { kind: "directory-index" }, consumer: "main-sidebar", completeBaselineRevision: countsRevision,
  } });
  expect(page).toMatchObject({ unchanged: true, revision: countsRevision });
});

it("reloads the full list from a 1.6.39 owner that refuses its own unchanged answer", async () => {
  const { read, replies } = await remoteWindow(true, page => {
    if (page.unchanged) throw new CommandError(WireErrorCode.ERR_SCOPE_DENIED);
    return page;
  });
  const first = await read(queries[0]!);
  expect(shown(await read(queries[0]!))).toEqual(shown(first));
  expect(replies.map(({ unchanged }) => !!unchanged)).toEqual([false, true, false]);
});

it("asks a 1.6.39 owner once per refresh after its first refusal, until that owner restarts", async () => {
  let upgraded = false;
  const { read, replies } = await remoteWindow(true, page => {
    if (upgraded) return { ...page, ownerEpoch: "upgraded" };
    if (page.unchanged) throw new CommandError(WireErrorCode.ERR_SCOPE_DENIED);
    return page;
  });
  const query = queries[0]!;
  for (let i = 0; i < 6; i++) await read(query);
  // One first page, one refused refresh and its retry, then one read each.
  expect(replies).toHaveLength(7);
  upgraded = true;
  await read(query);
  await read(query);
  expect(replies.slice(7).map(({ unchanged }) => !!unchanged)).toEqual([false, true]);
});

it("still reports a refusal when the viewer has no access", async () => {
  let revoked = false;
  const { read, replies } = await remoteWindow(true, page => {
    if (revoked) throw new CommandError(WireErrorCode.ERR_SCOPE_DENIED);
    return page;
  });
  await read(queries[0]!);
  revoked = true;
  await expect(read(queries[0]!)).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
  expect(replies).toHaveLength(3);
});

it.each([false, true])("acknowledges a retained partial range and continues from it (gateway %s)", async routed => {
  const { runtime } = await remoteWindow(routed);
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: queries[2]!, pageSize: 2 };
  const load = runtime.remoteNavigationReader(target, request);
  const first = await load(request);
  expect(first.entries).toHaveLength(2);
  const range = { start: 0, count: 2 };
  const kept = await load({ ...request, retainedRange: { ...range, revision: first.countsRevision, ownerEpoch: first.ownerEpoch } });
  expect(kept).toMatchObject({ rangeUnchanged: range, entries: [], countsRevision: first.countsRevision });
  expect((await load({ ...request, cursor: kept.nextCursor })).entries).toHaveLength(1);
});

it.each([false, true])("shows the owner's current rows after any order of refreshes and changes (gateway %s)", async routed => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.oneof(
      fc.record({ refresh: fc.nat({ max: queries.length - 1 }) }),
      fc.record({ rename: fc.nat({ max: 2 }) }),
    ), { minLength: 2, maxLength: 8 }),
    async steps => {
      const { titles, read, oracle } = await remoteWindow(routed);
      for (const [i, step] of steps.entries()) {
        if ("rename" in step) titles[step.rename] = "thread renamed " + i;
        else {
          const query = queries[step.refresh]!;
          expect(shown(await read(query))).toEqual(shown(await oracle(query)));
        }
      }
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5), examples: [[[{ refresh: 0 }, { refresh: 0 }]], [[{ refresh: 1 }, { rename: 0 }, { refresh: 1 }, { refresh: 1 }]]] });
});

it.each([771, 1028])("only retries mounted pins for unsupported profiles (wire error %i)", async code => {
  const { graph, replies } = await remoteWindow(true, page => {
    if (replies.length === 1) throw new CommandError(code as WireErrorCode);
    return page;
  });
  const read = graph.backend.getNavigationQueryPage({
    protocol: 2, consumer: "main-sidebar", readReason: "pins", pageSize: 3, ownerPageBase: "",
    query: { kind: "group-members", roots: [{ backend: "codex", threadId: "0" }] },
  });
  if (code === 771) await expect(read).resolves.toMatchObject({ entries: [expect.anything()] });
  else await expect(read).rejects.toMatchObject({ code: 1028 });
  expect(replies).toHaveLength(code === 771 ? 2 : 1);
  expect(graph.legacy).not.toHaveBeenCalled();
});
