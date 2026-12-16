import { setImmediate } from "node:timers/promises";
import { NAVIGATION_QUERY_PROTOCOL_VERSION, type NavigationQueryPage, type NavigationRow } from "@pwragent/shared/contracts/navigation";
import { expect, it } from "vitest";
import type { DesktopApi } from "../desktop-api";
import { observeThreadLinkRows, readThreadLinkRow } from "../thread-link-rows";

const TARGET = { backend: "codex", threadId: "thread-0" } as const;
const OLDER = { id: TARGET.threadId, source: TARGET.backend, ref: TARGET, title: "Earlier title" } as NavigationRow;
const CURRENT = { ...OLDER, title: "Renamed by the owner" };
const EMPTY_PAGE: NavigationQueryPage = {
  protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
  queryKey: "exact",
  generation: "fixture",
  ownerEpoch: "fixture",
  countsRevision: "fixture",
  counts: { total: 0, active: 0, unread: 0, review: 0 },
  entries: [],
  complete: true,
  coverage: { state: "complete" },
};
const page = (row: NavigationRow): NavigationQueryPage => ({
  ...EMPTY_PAGE,
  entries: [{ row, orderKey: "1", placement: { kind: "root" } }],
});

function linkReads() {
  const pending: ReturnType<typeof Promise.withResolvers<NavigationQueryPage>>[] = [];
  const requests: string[] = [];
  const api = {
    getNavigationQueryPage: ((request) => {
      if (request.query.kind !== "exact") throw new Error("Expected an exact thread lookup");
      requests.push(request.query.identities[0].threadId);
      const read = Promise.withResolvers<NavigationQueryPage>();
      pending.push(read);
      return read.promise;
    }) satisfies NonNullable<DesktopApi["getNavigationQueryPage"]>,
  };
  const read = (index: number, reason?: "demand") =>
    readThreadLinkRow(api, { ...TARGET, threadId: `thread-${index}` }, undefined, reason);
  return { api, pending, read, requests };
}

it("coalesces a repeated thread chip lookup beyond the settled cache capacity", async () => {
  const fixture = linkReads();
  // Fill one transcript with 257 distinct off-page targets before its owner responds.
  const reads = Array.from({ length: 257 }, (_, index) => fixture.read(index));
  const duplicate = fixture.read(0);
  for (const read of fixture.pending) read.resolve(EMPTY_PAGE);
  await Promise.all([...reads, duplicate]);

  expect(fixture.requests).toHaveLength(257);
  const reload = fixture.read(0);
  fixture.pending.at(-1)!.resolve(EMPTY_PAGE);
  await reload;
  expect(fixture.requests).toHaveLength(258);
});

it("keeps a newer owner title for a pending chip after unrelated results fill the cache", async () => {
  const fixture = linkReads();
  const first = fixture.read(0);
  observeThreadLinkRows(fixture.api, [CURRENT], undefined);
  const unrelated = Array.from({ length: 256 }, (_, index) => fixture.read(index + 1));
  for (const read of fixture.pending.slice(1)) read.resolve(EMPTY_PAGE);
  await Promise.all(unrelated);
  fixture.pending[0].resolve(page(OLDER));

  await expect(first).resolves.toBe(CURRENT);
});

it.each([
  { passiveFirst: false, ownerObserved: false },
  { passiveFirst: true, ownerObserved: false },
  { passiveFirst: false, ownerObserved: true },
  { passiveFirst: true, ownerObserved: true },
])("preserves chip facts when demand fails (passive first: $passiveFirst, owner observed: $ownerObserved)", async ({ passiveFirst, ownerObserved }) => {
  const fixture = linkReads();
  const passive = fixture.read(0);
  const demand = fixture.read(0, "demand").then((row) => ({ row }), (error: unknown) => ({ error }));
  const error = new Error("Demand lookup failed");

  if (passiveFirst) {
    fixture.pending[0].resolve(page(OLDER));
    await setImmediate();
    if (ownerObserved) observeThreadLinkRows(fixture.api, [CURRENT], undefined);
    fixture.pending[1].reject(error);
  } else {
    fixture.pending[1].reject(error);
    await demand;
    if (ownerObserved) observeThreadLinkRows(fixture.api, [CURRENT], undefined);
    fixture.pending[0].resolve(page(OLDER));
  }

  const expected = ownerObserved ? CURRENT : OLDER;
  await expect(passive).resolves.toBe(expected);
  await expect(fixture.read(0)).resolves.toBe(expected);
  expect(await demand).toEqual(passiveFirst && ownerObserved ? { row: CURRENT } : { error });
  expect(fixture.requests).toHaveLength(2);
});
