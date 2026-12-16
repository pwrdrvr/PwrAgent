import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import { decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { expect, it } from "vitest";
import { projectThreadDetailHeader } from "@pwragent/owner-core/pwf3-domain-projections";
import type { CollectionSnapshot, CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { Pwf3CollectionId as Id, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { collectionNames, type CollectionManifest } from "@pwragent/shared/contracts/pwf3-domain";
import { bindOwnerCollections, type OwnerCollections, createCollectionService, projectCollection, projectWorkspaceBranches, projectWorkspaceDirs } from "../app-server/pwf3-collection-service";

function sources(snapshot: CollectionSnapshot) {
  const providers = {} as CollectionSources;
  for (const id of Object.values(Id)) providers[id] = () => snapshot;
  return providers;
}

it("pages 100 repositories and their 10,000 deduplicated branches with one row visit per item", () => {
  const service = createCollectionService();
  let visits = 0;
  function scan(collection_id: Id, snapshot: CollectionSnapshot) {
    const providers = sources({ ...snapshot, row(index) {
      visits++;
      return snapshot.row(index);
    } });
    let cursor: Uint8Array | undefined;
    let count = 0;
    do {
      const result = service.read("local", { collection_id, scope_params: null, page_limit: 31, cursor }, providers);
      if (!result.ok || result.value.kind !== "Page") throw new Error(JSON.stringify(result));
      count += result.value.items.length;
      cursor = result.value.next_cursor;
    } while (cursor);
    expect(count).toBe(100);
  }
  const summaries = Array.from({ length: 100 }, (_, i) => {
    const branches = Array.from({ length: 100 }, (_, j) => "feature/" + i + "/" + j);
    const snapshot = projectWorkspaceBranches({ localBranches: branches, remoteBranches: branches,
      baseBranches: branches, handoffBranches: branches }, 1n);
    expect(snapshot.row(0).item).toEqual(new Map<number, string | number>([[1, branches[0]], [2, 23]]));
    scan(Id.WORKSPACE_BRANCHES, snapshot);
    return { dirId: String(i), path: "/src/" + i, gitFlags: 0, ahead: 0, behind: 0,
      branchCount: 100, commitCount: 0, gitRev: new Uint8Array(16) };
  });
  const dirs = projectWorkspaceDirs(summaries, 1n);
  const manifest = Object.fromEntries(collectionNames.map((key) =>
    [key, { count: key === "workspaceDirs" ? 100 : 0, rev: dirs.revision }])) as CollectionManifest;
  expect(projectThreadDetailHeader({ id: "thread" }, summaries, manifest).workspaceSummaries).toHaveLength(16);
  scan(Id.WORKSPACE_DIRS, dirs);
  expect(visits).toBe(10100);
});

it.each(Object.values(Id))("serves all response variants and fences cursors for %i", (collection_id) => {
  const service = createCollectionService();
  const request = { collection_id, scope_params: null, page_limit: 2 };
  const original = sources(projectCollection(["a", "b", "c"], 1n));
  const first = service.read("peer", request, original);
  if (!first.ok || first.value.kind !== "Page") throw new Error("Missing page");
  const known_baseline = first.value;
  expect(service.read("peer", { ...request, known_rev: first.value.collection_rev }, original))
    .toMatchObject({ value: { kind: "Unchanged" } });
  expect(service.read("peer", { ...request, known_baseline }, sources(projectCollection(["a", "b"], 2n))))
    .toMatchObject({ value: { kind: "RangeUnchanged" } });
  const changed = sources(projectCollection(["b", "b", "d"], 3n));
  expect(service.read("peer", { ...request, known_baseline }, changed))
    .toMatchObject({ value: { kind: "Delta", ops: [{ kind: "Keep", prior_idx: 1 }, { kind: "Insert", item: "b" }] } });
  expect(service.read("other", { ...request, known_baseline }, changed)).toMatchObject({ value: { kind: "Page" } });
  expect(service.read("peer", { ...request, cursor: first.value.next_cursor }, changed))
    .toMatchObject({ error: { code: WireErrorCode.ERR_CURSOR_EXPIRED } });
});

it("selects exactly one owner projection and rejects future resume positions", () => {
  const service = createCollectionService();
  const providers = {} as OwnerCollections;
  const calls: string[] = [];
  for (const name of Object.keys(Id) as (keyof typeof Id)[]) {
    providers[name] = (scope) => {
      calls.push(name);
      return projectCollection([scope], 2n);
    };
  }
  const bound = bindOwnerCollections(providers);
  for (const collection_id of Object.values(Id)) {
    expect(service.read("local", { collection_id, scope_params: collection_id }, bound))
      .toMatchObject({ value: { kind: "Page", items: [collection_id] } });
  }
  expect(calls).toEqual(Object.keys(Id));
  expect(service.read("local", { collection_id: Id.THREAD_LIST, scope_params: null, resume_seq: 3n }, bound))
    .toMatchObject({ error: { code: WireErrorCode.ERR_CURSOR_EXPIRED } });
});

it("advances only past admitted rows when the byte budget binds before the count", () => {
  const service = createCollectionService();
  const request = { collection_id: Id.THREAD_QUEUE, scope_params: null };
  const bound = sources(projectCollection([1, new Uint8Array(250 * 1024), new Uint8Array(4096)], 1n));
  const first = service.read("local", request, bound);
  if (!first.ok || first.value.kind !== "Page") throw new Error("Missing first page");
  expect(first.value.items).toHaveLength(2);
  const next = service.read("local", { ...request, cursor: first.value.next_cursor }, bound);
  if (!next.ok || next.value.kind !== "Page") throw new Error("Missing continuation");
  expect(next.value.items).toHaveLength(1);
  expect(next.value.next_cursor).toBeUndefined();
  expect(service.read("local", request, sources(projectCollection([new Uint8Array(253 * 1024)], 1n))))
    .toMatchObject({ error: { code: WireErrorCode.ERR_ITEM_TOO_LARGE } });
});

it("refreshes a retained range without revisiting rows and preserves its continuation", () => {
  const service = createCollectionService();
  const request = { collection_id: Id.THREAD_LIST, scope_params: null, page_limit: 2 };
  const snapshot = projectCollection(["a", "b", "c"], 1n);
  const page = service.read("local", request, sources(snapshot));
  if (!page.ok || page.value.kind !== "Page") throw new Error("Missing page");
  let visits = 0;
  const result = service.read("local", { ...request, known_baseline: page.value }, sources({
    ...snapshot, seq: 2n, row(i) {
      visits++;
      return snapshot.row(i);
    },
  }));
  expect(result).toMatchObject({ value: { kind: "RangeUnchanged", resume_seq: 2n, next_cursor: page.value.next_cursor } });
  expect(visits).toBe(0);
});

it("serves a valid prefix before a row larger than the CBOR frame", () => {
  const service = createCollectionService();
  const request = { collection_id: Id.THREAD_QUEUE, scope_params: null };
  const bound = sources(projectCollection(["first", new Uint8Array(300 * 1024)], 1n));
  const first = service.read("local", request, bound);
  if (!first.ok || first.value.kind !== "Page") throw new Error("Missing prefix");
  expect(first.value.items).toEqual(["first"]);
  expect(first.value.next_cursor).toBeDefined();
  expect(service.read("local", { ...request, cursor: first.value.next_cursor }, bound))
    .toMatchObject({ error: { code: WireErrorCode.ERR_ITEM_TOO_LARGE } });
});

it.each([61, 62])("uses deltas only when the insert fits at depth %i", (levels) => {
  const service = createCollectionService();
  const request = { collection_id: Id.THREAD_QUEUE, scope_params: null };
  const first = service.read("local", request, sources(projectCollection(["keep", "old"], 1n)));
  if (!first.ok || first.value.kind !== "Page") throw new Error("Missing baseline");
  let item: DetCbor = "leaf";
  for (let i = 0; i < levels; i++) item = i % 2 ? [item] : new Map<number, DetCbor>([[1, item]]);
  const next = service.read("local", { ...request, known_baseline: first.value },
    sources(projectCollection(["keep", item], 2n)));
  if (!next.ok || (next.value.kind !== "Delta" && next.value.kind !== "Page")) throw new Error("Missing update");
  const response = next.value;
  const rows = response.kind === "Page" ? response.items :
    response.ops.map((op) => op.kind === "Keep" ? [1, op.prior_idx] : [2, op.item]);
  const frame = encodeCbor(new Map<number, DetCbor>([[6, rows]]));
  expect(decodeCbor(frame).ok).toBe(true);
  expect(response.kind).toBe(levels === 61 ? "Delta" : "Page");
});
