import { expect, it, vi } from "vitest";
import { OwnerHistoryTail, replayTail, type TailRequest, type TailResult } from "@pwragent/owner-core/history-tail";
import {
  DEFAULT_HISTORY_CURSOR_LIFETIME_MS,
  OwnerTailIndex,
  type HistoryWindowScope,
} from "@pwragent/owner-core/history-tail-index";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";

const request = { backend: "claude", threadId: "t", signal: new AbortController().signal, items: 2, bytes: 16384 } as const;
const grant = { subject: "viewer", generation: "first", projection: "transcript", revision: "cut" } as const;
const scope = { session: new AbortController().signal, current: () => grant };
function message(id: string, text = id): AppServerThreadEntry {
  return { type: "message", id, role: "assistant", text, turn: { id: "answer", rootTurnId: "writer", status: "in_progress" },
    parts: [{ type: "image", url: "https://omitted.invalid/example" }] };
}

function page(result: Awaited<ReturnType<OwnerTailIndex["open"]>>) {
  if (result.kind !== "page") throw new Error(result.reason);
  return result;
}

it("shares a revalidated ordered slice while keeping the authorized fields distinct", async () => {
  const entries = [message("a"), message("b"), message("c")];
  const readHistoryTail = vi.fn(async (params: TailRequest) => replayTail(params, entries));
  const index = new OwnerTailIndex(new OwnerHistoryTail({ readHistoryTail }));
  const phone: HistoryWindowScope = { session: scope.session, current: () => ({ ...grant, subject: "paired", projection: "text" }) };
  const [a, b, c] = (await Promise.all([scope, phone, scope].map(view => index.open(request, view)))).map(page);
  expect(readHistoryTail).toHaveBeenCalledOnce();
  expect(a!.entries).toBe(c!.entries);
  expect(a!.entries[0]).toHaveProperty("attachments", "deferred");
  expect(b!.entries[0]).not.toHaveProperty("attachments");
  expect(JSON.stringify([a, b, c])).not.toContain("omitted.invalid");
  expect(a!.before).not.toBe(b!.before);
  expect(index.pressure()).toMatchObject({ pieces: 2, materialized: 2, hashedBytes: 2 });
  // Never reuse membership on just a live sequence. A late edit can be
  // visible to replay without another event or a change of item IDs.
  entries[1] = message("b", "B");
  const refreshed = page(await index.open(request, scope));
  expect(readHistoryTail).toHaveBeenCalledTimes(2);
  expect(refreshed.entries[0]!.bodyDigest).not.toEqual(a!.entries[0]!.bodyDigest);
  expect(refreshed.entries[1]).toBe(a!.entries[1]);
  expect(a!.entries[0]).toMatchObject({ text: "b" });
  expect(index.pressure()).toMatchObject({ materialized: 3, hashedBytes: 3 });
  entries[2] = { ...message("c"), turn: { id: "answer", rootTurnId: "writer", status: "completed" } };
  const settled = page(await index.open(request, scope));
  expect(settled.entries[1]!.status).toBe("completed");
  expect(index.pressure()).toMatchObject({ materialized: 4, hashedBytes: 3 });
  entries.pop();
  expect(page(await index.open(request, scope)).entries.map(item => item.id)).toEqual(["a", "b"]);
});

it("keeps provider positions private and bound to the original principal, route, policy and cut", async () => {
  let now = 0;
  const readHistoryTail = vi.fn(async (params: TailRequest) => replayTail(params, [message(params.before ? "older" : "last")],
    params.before ? undefined : "private-provider-cursor"));
  const index = new OwnerTailIndex(new OwnerHistoryTail({ readHistoryTail }), () => now);
  const head = page(await index.open(request, scope));
  expect(head.before).toBeTruthy();
  expect(JSON.stringify(head)).not.toContain("private-provider-cursor");
  const older = { ...request, before: head.before };
  for (const other of [
    { ...grant, subject: "other" }, { ...grant, generation: "repaired" },
    { ...grant, projection: "text" as const }, { ...grant, revision: "rewind" },
  ]) {
    expect(await index.open(older, { ...scope, current: () => other })).toMatchObject({ reason: "changed" });
  }
  expect(await index.open(older, { ...scope, session: new AbortController().signal })).toMatchObject({ reason: "changed" });
  expect(await index.open(older, { ...scope, current: () => undefined })).toMatchObject({ reason: "denied" });
  expect(await index.open({ ...older, backend: "codex" }, scope)).toMatchObject({ reason: "changed" });
  expect(await index.open({ ...older, threadId: "other" }, scope)).toMatchObject({ reason: "changed" });
  expect(readHistoryTail).toHaveBeenCalledOnce();
  expect(page(await index.open(older, scope)).entries[0]!.id).toBe("older");
  expect(readHistoryTail.mock.calls[1]![0].before).toEqual({ page: "private-provider-cursor" });
  // Reading for a couple of minutes must not expire an otherwise valid cursor.
  now += 2 * 60_000;
  expect(page(await index.open(older, scope)).entries[0]!.id).toBe("older");
  now += DEFAULT_HISTORY_CURSOR_LIFETIME_MS;
  expect(await index.open(older, scope)).toMatchObject({ reason: "changed" });
  expect(readHistoryTail).toHaveBeenCalledTimes(3);
});

it("keeps before cursors valid across live head revision advances when cursorRevision is stable", async () => {
  const entries = [message("a"), message("b"), message("c")];
  const readHistoryTail = vi.fn(async (params: TailRequest) => replayTail(params, entries));
  const index = new OwnerTailIndex(new OwnerHistoryTail({ readHistoryTail }));
  let liveRevision = "1/1/1";
  let cursorRevision = "1/0/1";
  const activeScope: HistoryWindowScope = {
    session: scope.session,
    current: () => ({ ...grant, revision: liveRevision, cursorRevision }),
  };
  const head = page(await index.open(request, activeScope));
  expect(head.before).toBeTruthy();

  // Active-turn progress advances `revision` without changing `cursorRevision`.
  liveRevision = "1/9/1";
  const older = page(await index.open({ ...request, before: head.before }, activeScope));
  expect(older.entries.map((item) => item.id)).toEqual(["a"]);

  // A real rewind or earlier-turn edit advances `cursorRevision` and invalidates the handle.
  cursorRevision = "1/10/1";
  expect(await index.open({ ...request, before: head.before }, activeScope)).toMatchObject({ reason: "changed" });
});

it("a routed session replacement, revocation or projection change cannot admit an old page", async () => {
  const pending = Promise.withResolvers<TailResult>();
  const controller = new AbortController();
  let changed = false;
  const readHistoryTail = vi.fn(async () => pending.promise);
  const index = new OwnerTailIndex(new OwnerHistoryTail({ readHistoryTail }));
  const first = index.open(request, { ...scope, session: controller.signal });
  const second = index.open(request, { ...scope, current: () => changed ? undefined : grant });
  const third = index.open(request, { ...scope, current: () => changed ? { ...grant, projection: "text" } : grant });
  const fourth = index.open(request, { ...scope, current: () => changed ? { ...grant, revision: "new" } : grant });
  changed = true;
  controller.abort();
  pending.resolve(replayTail(request, [message("old")]));
  await expect(first).rejects.toBe(controller.signal.reason);
  expect(await second).toMatchObject({ reason: "denied" });
  expect(await third).toMatchObject({ reason: "denied" });
  expect(await fourth).toMatchObject({ reason: "changed" });
  expect(readHistoryTail).toHaveBeenCalledOnce();
  expect(index.pressure()).toMatchObject({ pieces: 0, cursors: 0, materialized: 0 });
});

it("bounds continuations and pieces, reporting eviction and an unrepresentable position explicitly", async () => {
  let cursor = "next";
  const owner = new OwnerHistoryTail({ async readHistoryTail(params) {
    return replayTail(params, [message(params.threadId, "x".repeat(16384))], cursor);
  } });
  const index = new OwnerTailIndex(owner);
  const first = page(await index.open(request, scope));
  for (let n = 0; n < 132; n++) {
    cursor = String(n) + "x".repeat(6000);
    await index.open({ ...request, threadId: String(n) }, scope);
  }
  const stats = index.pressure();
  expect(stats.pieces).toBeGreaterThan(0);
  expect(stats.pieceBytes).toBeLessThanOrEqual(1024 * 1024);
  expect(stats.cursors).toBeLessThanOrEqual(128);
  expect(stats.cursorBytes).toBeLessThanOrEqual(512 * 1024);
  expect(await index.open({ ...request, before: first.before }, scope)).toMatchObject({ reason: "changed" });
  cursor = "x".repeat(8193);
  expect(await index.open(request, scope)).toMatchObject({ reason: "unsupported" });
});

it("limits physical calls until abandoned work actually returns", async () => {
  const pending = Promise.withResolvers<TailResult>();
  const readHistoryTail = vi.fn(async () => pending.promise);
  const owner = new OwnerHistoryTail({ readHistoryTail });
  const cancelled = new AbortController();
  const original = owner.read({ ...request, signal: cancelled.signal }, () => "live");
  const blocked = Array.from({ length: 15 }, (_, n) => owner.read({ ...request, threadId: String(n) }, () => "live"));
  cancelled.abort();
  await expect(original).rejects.toBe(cancelled.signal.reason);
  expect(await owner.read(request, () => "live")).toMatchObject({ reason: "busy" });
  expect(readHistoryTail).toHaveBeenCalledTimes(16);
  pending.resolve(replayTail(request, []));
  await Promise.all(blocked);
  expect(await owner.read(request, () => "live")).toMatchObject({ kind: "page" });
  expect(readHistoryTail).toHaveBeenCalledTimes(17);
});

it("charges even readers that cancel and rejoin the same flight", async () => {
  const pending = Promise.withResolvers<TailResult>();
  const readHistoryTail = vi.fn(async () => pending.promise);
  const owner = new OwnerHistoryTail({ readHistoryTail });
  const keeper = owner.read(request, () => "live");
  for (let i = 0; i < 31; i++) {
    const leaving = new AbortController();
    const read = owner.read({ ...request, signal: leaving.signal }, () => "live");
    leaving.abort();
    await expect(read).rejects.toBe(leaving.signal.reason);
  }
  expect(await owner.read(request, () => "live")).toMatchObject({ reason: "busy" });
  expect(readHistoryTail).toHaveBeenCalledOnce();
  pending.resolve(replayTail(request, [message("arrived")]));
  expect(await keeper).toMatchObject({ entries: [{ text: "arrived" }] });
});
