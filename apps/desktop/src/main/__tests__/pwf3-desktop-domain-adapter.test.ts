import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { commandHash } from "@pwragent/owner-core/pwf3-command-receipts";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commands, queries, PeerRole, type Dispatch, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { attachSqliteWriteMetrics, measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { createDesktopDomainAdapter, type DesktopDomainOptions } from "../federation/pwf3-desktop-domain-adapter";

const context = { authenticatedOrigin: "viewer", role: PeerRole.client, grants: 8191n };
const target = { backend: "codex", threadId: "allowed" };
const lookup = { tag: "thread.rename", owner: "owner", requestId: "request", target } as const;

async function rename() {
  const request: Dispatch = { ...lookup, createdAtMs: BigInt(Date.now()), typedInput: { title: "New" }, payloadHash: new Uint8Array(32) };
  request.payloadHash = await commandHash(request, encodeCbor);
  return request;
}

function profile() {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-desktop-"));
  const file = join(directory, "state.db");
  let db: StateDb;
  onTestFinished(() => {
    if (db.raw.open) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return (options: Partial<DesktopDomainOptions> = {}) => {
    db?.close();
    db = StateDb.open(file);
    attachSqliteWriteMetrics({ db: db.raw, dbPath: db.raw.name });
    return createDesktopDomainAdapter({
      owner: "owner", store: new SqliteCommandReceiptStore(db),
      capabilities: () => FEDERATION_CAPABILITIES, authorize: () => true, ...options,
    });
  };
}

it("commits one admission, dispatch and outcome, and reopens without re-executing", async () => {
  const open = profile();
  const renameThread = vi.fn();
  const registry = { renameThread } as unknown as NonNullable<DesktopDomainOptions["registry"]>;
  const command = await rename();
  const owner = open({ registry });
  const first = await measureSqliteWrites(() => owner.dispatch(command, context));
  expect(first.result).toMatchObject({ state: "completed", outcome: "completed" });
  expect(first.writes.commits).toBe(3);
  expect(renameThread).toHaveBeenCalledWith({ ...target, name: "New" });
  const restarted = open({ registry });
  const retry = await measureSqliteWrites(() => restarted.dispatch(command, context));
  expect(retry.result).toEqual(first.result);
  expect(retry.writes.commits).toBe(0);
  expect(restarted.receipt(lookup, context)).toEqual(first.result);
  expect(renameThread).toHaveBeenCalledOnce();
});

it("requires target policy on reads, new work and retries including receipt lookup", async () => {
  const open = profile();
  const threadRename = vi.fn().mockResolvedValue({ state: "completed", outcome: "completed" });
  const owner = open({ writes: { threadRename } });
  const command = await rename();
  await owner.dispatch(command, context);
  const revoked = open({ writes: { threadRename }, authorize: (_, request) =>
    !("target" in request) && request.tag === "turn.active" && request.selector.threadId === "other" });
  await expect(revoked.dispatch(command, context)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(() => revoked.receipt(lookup, context)).toThrow(expect.objectContaining({ code: E.ERR_SCOPE_DENIED }));
  await expect(revoked.read({ tag: "turn.active", selector: target }, context, new AbortController().signal))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(threadRename).toHaveBeenCalledOnce();
});

it("rejects unavailable operations before admission and rechecks revocation after admission", async () => {
  const open = profile();
  const owner = open();
  const command = await rename();
  await expect(owner.dispatch(command, context)).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(() => owner.receipt(lookup, context)).toThrow(expect.objectContaining({ code: E.ERR_RESOURCE_NOT_FOUND }));
  const threadRename = vi.fn();
  const narrowing = open({ writes: { threadRename }, authorize: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) });
  await expect(narrowing.dispatch(command, context)).resolves.toMatchObject({ state: "completed", outcome: "failed" });
  expect(threadRename).not.toHaveBeenCalled();
});

it("denies every registered operation without its feature or grants", async () => {
  const open = profile();
  const denied = { code: E.ERR_SCOPE_DENIED };
  expect(Object.keys(queries)).toHaveLength(69);
  expect(Object.keys(commands)).toHaveLength(156);
  for (const grants of [8191n, 0n]) {
    const owner = open({ capabilities: () => grants ? [] : FEDERATION_CAPABILITIES });
    const caller = { ...context, grants };
    for (const tag of Object.keys(queries)) {
      await expect(owner.read({ tag, selector: target } as DomainRead, caller, new AbortController().signal), tag)
        .rejects.toMatchObject(denied);
    }
    for (const tag of Object.keys(commands)) {
      await expect(owner.dispatch({ tag, target } as Dispatch, caller), tag).rejects.toMatchObject(denied);
    }
  }
});

it("projects only the viewer's local workspace and its observed cursor", async () => {
  const snapshot = { epoch: 3n, seq: 4n };
  const owner = profile()({
    inventory: async viewer => ({
      snapshot, index: {
        threads: [], directories: viewer !== "viewer" ? [] : [{
          key: "project", label: "Project", kind: "directory", path: "/project", needsAttentionCount: 0,
          threadKeys: [], gitStatus: { currentBranch: "main", ahead: 2, behind: 1 },
        }],
      },
    }),
  });
  const request = { tag: "git.status", selector: { dirId: "project" } } as const;
  const signal = new AbortController().signal;
  await expect(owner.read(request, context, signal)).resolves.toMatchObject({
    snapshot, typedState: { dirId: "project", path: "/project", headBranch: "main", ahead: 2, behind: 1 },
  });
  await expect(owner.read(request, { ...context, authenticatedOrigin: "other" }, signal))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("forwards only a verified prompt with the reserved queue identity", async () => {
  const prompt = { type: "text" as const, text: "Verified" };
  const input = vi.fn(async () => [prompt]);
  const submitTurn = vi.fn(async ({ queueEntryId }) => ({ status: "queued", entry: { id: queueEntryId } }));
  const owner = profile()({ input, registry: { submitTurn } as unknown as NonNullable<DesktopDomainOptions["registry"]> });
  const request: Dispatch = {
    ...lookup, tag: "turn.queue", createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
    typedInput: { input: "Review", resources: [{
      purpose: "threadFile", transferId: "file", lifetime: BigInt(Date.now() + 10000), owner: "owner",
      digest: new Uint8Array(32), length: 10n, name: "file", mediaType: "text/plain",
    }] },
  };
  request.payloadHash = await commandHash(request, encodeCbor);
  await expect(owner.dispatch(request, { ...context, grants: 7n })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(input).not.toHaveBeenCalled();
  const receipt = await owner.dispatch(request, context);
  expect(receipt.state).toBe("accepted");
  expect(receipt.result).toEqual({ queueEntryId: receipt.queueEntryId });
  expect(submitTurn).toHaveBeenCalledWith(expect.objectContaining({
    input: [prompt], queueEntryId: receipt.queueEntryId, ...target,
  }), "federation");
  expect(input).toHaveBeenCalledOnce();
});
