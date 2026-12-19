import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { requestMap, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
import { decodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { type Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CollectionId as Id, WireErrorCode, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

const source = vi.hoisted(() => vi.fn());
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: source }));
vi.mock("../app-server/pwf3-attention-order", () => ({ localAttentionOrder: () => ({ members: new Map() }) }));

function relay() {
  const policy = new ProductionPolicy();
  const delegate = vi.spyOn(policy, "setPwf3RpcDelegate");
  const carrier = {} as CarrierConfig;
  const originRoot = mkdtempSync(join(tmpdir(), "pwf3-relay-"));
  let grants = ["thread_navigation", "thread_detail"];
  const work = { rows: 0, todos: 0 };
  const app = bindApplication(policy, carrier, {
    originRoot, full: () => true, capabilities: () => ["thread_navigation", "thread_detail"], directory: () => [], resourceCheckoutProtocol: () => undefined,
    routing: { local: "owner", revoked: () => false, source: () => grants },
    dependencies: async () => [{
      id: "dep", mode: "all", onFailure: "wait", conditions: [
        { threadId: "a", backend: "codex" }, { threadId: "", subject: "operator" },
        { threadId: "remote", backend: "codex", target: { scope: "remote", instanceId: "other" } }, { threadId: "a", backend: "claude" },
      ],
    }],
    todos: async () => {
      work.todos++;
      return ["a", "b", "c"].map(id => ({ id, title: id, status: "open" }));
    },
  } as unknown as Parameters<typeof bindApplication>[2]);
  const controller = new AbortController();
  const responses: Pwf3Frame[] = [];
  const session = {
    peer: "hop", sessionBindingId: Buffer.alloc(32), signal: controller.signal, scopes: 8191n, receiveScopes: 8191n, features: 15n,
    profiles: new Map([[1, 1], [3, 1], [4, 1]]), close: () => controller.abort(), send: (frame: Pwf3Frame) => responses.push(frame),
  } as unknown as Session;
  carrier.adaptClient!(session, { onEnvelope: vi.fn() });
  onTestFinished(() => {
    app.dispose();
    source.mockReset();
    rmSync(originRoot, { recursive: true, force: true });
  });
  let streamId = 0;
  async function read(request: CollectionRead, viewer = "viewer") {
    const params = requestMap(request);
    const payload = encodeCbor(tuple("collection.read", 5000, params, undefined, tuple("owner", [viewer, "hop"], 8191)));
    await delegate.mock.calls[0][0]({ lane: 2, streamId: ++streamId, frameType: 1, flags: 0, payload }, session.signal, session);
    const response = responses.shift()!;
    if (response.frameType === 3) {
      const error = decodeWireError(response.payload);
      if (!error.ok) throw new Error("Invalid error");
      return error.value.code;
    }
    const result = decodeCollectionResponse(response.payload.subarray(2));
    if (!result.ok || result.value.kind !== "Page") throw new Error("Expected page");
    return result.value;
  }
  function publish(size: number) {
    source.mockResolvedValue({ directories: [], threads: Array.from({ length: size }, (_, i) => ({
      id: String(i), source: "codex", linkedDirectories: [], inbox: { inInbox: false },
      get title() { work.rows++; return String(i); },
    })) });
  }
  return { publish, read, work, grant: (next: string[]) => { grants = next; } };
}

const todos = { collection_id: Id.THREAD_TODOS, scope_params: tuple("thread", tuple("0", "codex")), page_limit: 1 };

it("retains a routed detail snapshot for the same viewer across interleaved reads", async () => {
  const { publish, read, work, grant } = relay();
  publish(2);
  const first = await read(todos);
  if (typeof first === "number") throw new Error(String(first));
  expect(first.next_cursor).toBeDefined();
  const next = { ...todos, cursor: first.next_cursor };
  expect(await read(next, "other")).toBe(WireErrorCode.ERR_CURSOR_EXPIRED);
  await read(todos, "other");
  grant(["thread_detail", "thread_navigation"]);
  expect(await read(next)).toMatchObject({ items: [tuple("b", "b", "open", tuple("0", "codex"))] });
  expect(work.todos).toBe(2);
  grant(["thread_navigation"]);
  expect(await read(next)).toBe(WireErrorCode.ERR_CURSOR_EXPIRED);
  expect(await read(todos)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
});

async function scan(read: ReturnType<typeof relay>["read"], size: number, limit: number, viewer = "viewer") {
  let cursor: Uint8Array | undefined;
  const ids: unknown[] = [];
  do {
    const page = await read({ collection_id: Id.THREAD_LIST, scope_params: tuple("lens", "full", tuple("inventory")), page_limit: limit, cursor }, viewer);
    if (typeof page === "number") throw new Error(String(page));
    for (const item of page.items) ids.push(item instanceof Map && item.get(1));
    cursor = page.next_cursor;
  } while (cursor && ids.length <= size);
  expect(ids).toEqual(Array.from({ length: size }, (_, i) => String(i)));
}

it("projects each immutable list once per routed viewer across pages and refreshes", async () => {
  const { publish, read, work } = relay();
  publish(4);
  await scan(read, 4, 1);
  await scan(read, 4, 2, "other");
  await scan(read, 4, 4);
  publish(3);
  await scan(read, 3, 1);
  expect(work.rows).toBe(11);
});

it("evicts the least recently read routed viewer without rebuilding a hot list", async () => {
  const { publish, read, work } = relay();
  publish(1);
  for (let i = 0; i < 16; i++) await scan(read, 1, 1, String(i));
  await scan(read, 1, 1, "0");
  await scan(read, 1, 1, "16");
  await scan(read, 1, 1, "0");
  expect(work.rows).toBe(17);
  await scan(read, 1, 1, "1");
  expect(work.rows).toBe(18);
});

it("pages each owner-local prerequisite as a distinct native edge of the same dependency", async () => {
  const { publish, read, grant } = relay();
  publish(1);
  grant(["thread_navigation", "turn_control"]);
  const request = { ...todos, collection_id: Id.THREAD_DEPENDENCIES };
  const first = await read(request);
  if (typeof first === "number") throw new Error(String(first));
  expect(first.items).toEqual([tuple("dep", "all", "wait", tuple("0", "codex"), tuple("a", "codex"))]);
  expect(first.next_cursor).toBeDefined();
  expect(await read({ ...request, cursor: first.next_cursor })).toMatchObject({
    items: [tuple("dep", "all", "wait", tuple("0", "codex"), tuple("a", "claude"))],
  });
});
