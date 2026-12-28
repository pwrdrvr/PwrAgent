import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { deliverCommand, prepareCommand, threadCreation } from "@pwragent/federation/pwf3-client/commands";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { createThreadDispatch, createThreadLookup, ReadError, startViewerThread, tuple } from "../../../../../packages/federation/relay/viewer";
import { ConnectActions, type ConnectActionsPort } from "../federation/connect-actions";
import { connectPhone } from "./helpers/connect-phone";
import { memoryActionReceipts } from "./helpers/connect-receipts";
import { link, topology } from "./helpers/connect-topology";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const id = "10000000-0000-4000-8000-000000000002";
it.each([false, true])("starts once and looks up the same principal across a replaced link, remote %s", async routed => {
  const graph = await topology();
  const { gateway, owners: [first, other], reads } = graph;
  const owner = routed ? first! : gateway;
  const connect = async () => {
    gateway.grants.set(first!.id, 7);
    first!.grants.set(gateway.id, 7);
    const linked = await link(gateway, first!, 16);
    onTestFinished(linked.close);
    graph.refresh();
    return linked;
  };
  const old = await connect();
  let phone = await connectPhone(gateway, reads, 15n);
  const initial = phone;
  onTestFinished(() => { initial.close(); phone.close(); });
  const calls: string[] = [];
  type Reader = Parameters<typeof startViewerThread>[0]["selected"];
  let active: Reader = {
    async read(method, params, remote) {
      calls.push(method);
      const page = await phone.viewer.read(method, params, remote);
      expect(page.get(4)).toBe("completed");
      throw new ReadError(E.ERR_PEER_DISCONNECTED);
    },
  };
  const result = await startViewerThread({ selected: active, current: () => active, remote: routed ? owner.id : undefined }, {
    kind: "foreground", visible: () => true, starting: vi.fn(), followLoss: true, pause: async () => {
      expect(owner.created).toEqual(["A"]);
      if (routed) {
        old.close();
        await connect();
        expect(phone.session.signal.aborted).toBe(false);
      } else {
        phone.close();
        phone = await connectPhone(gateway, reads, 15n, initial.user);
      }
      active = { read(method, params, remote) {
        calls.push(method);
        return phone.viewer.read(method, params, remote);
      } };
    },
  }, owner.id, id, Date.now(), "codex", "scratch", "m", "A", { access: "default" });
  expect(calls).toEqual(["command.dispatch", "command.receipt"]);
  expect(result).toEqual({ backend: "codex", threadId: "new-1", executionMode: "default" });
  expect(owner.created).toEqual(["A"]);
  expect(other!.created).toEqual([]);
  expect((routed ? gateway : first!).created).toEqual([]);
});

it("honors a previously accepted phone claim on upgrade, including target, digest and gateway", async () => {
  const owner = "studio", created = Date.now(), target = tuple(owner);
  const { actionReceipts, counts } = memoryActionReceipts();
  // Original v10 tuple and storage key. This oracle does not call the current builder.
  const options = tuple("codex", "scratch", "m", "A", "default").set(8, false);
  const digest = createHash("sha256").update(encodeCbor(tuple("thread.create", owner, undefined, undefined, undefined, target, options))).digest();
  const principal = "phone:a@gateway";
  const original = JSON.stringify(["connect", owner, principal, "thread.create", id]);
  const claimed = actionReceipts().claim(original, { tag: "thread.create", owner, requestId: id, target: { owner } }, digest, created, created);
  const effect = vi.fn();
  const caller = { owner, receipts: principal, allows: (mask: bigint) => mask === 15n };
  const actions = new ConnectActions({ actionReceipts, prepareThread: effect, backends: () => [] } as unknown as ConnectActionsPort, vi.fn());
  const attempt = await createThreadDispatch(owner, id, created, "codex", "scratch", "m", "A", { access: "default", speed: "standard" });
  expect(Buffer.from(attempt.get(5) as Uint8Array)).toEqual(digest);
  const lookup = createThreadLookup(owner, id);
  await expect(actions.command("thread.create", true, attempt, caller)).rejects.toMatchObject({ wireCode: E.ERR_INTERNAL });
  await expect(actions.command("thread.create", false, lookup, { ...caller, receipts: "phone:a@other" }))
    .rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect(counts.writes).toBe(1);
  actionReceipts().complete(claimed.work!, { result: tuple("new", "codex", "default") });
  const answer = await actions.command("thread.create", false, lookup, caller);
  expect(answer.get(9)).toEqual(tuple("new", "codex", "default"));
  expect(await actions.command("thread.create", true, attempt, caller)).toEqual(answer);
  expect(counts.writes).toBe(2);
  expect(effect).not.toHaveBeenCalled();
});

const steps = fc.record({ elapsed: fc.integer({ min: 0, max: 3 }), narrow: fc.boolean(), switched: fc.boolean(), corrupt: fc.boolean() });
it("binds one prepared command to one receipt while caller inputs, route and permissions change", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), steps, async (scheduler, { elapsed, switched, narrow, corrupt }) => {
    const mutable = { backend: "codex" as const, projectKey: "alpha", mcpConnectionIds: ["first"] };
    const pending = prepareCommand(threadCreation({ owner: "owner", requestId: id, createdAtMs: 1n }, mutable));
    mutable.projectKey = "beta";
    mutable.mcpConnectionIds[0] = "second";
    const request = await pending;
    const digest = createHash("sha256").update(encodeCbor(tuple("thread.create", "owner", undefined, undefined, undefined,
      tuple("owner"), tuple("codex", "alpha").set(18, ["first"])))).digest();
    expect(Buffer.from(request.payloadHash)).toEqual(digest);
    const leaf = (label: string) => scheduler.schedule(Promise.resolve(), label);
    let sends = 0, calls = 0, finished = false, route = 1, grant = true;
    const response: Receipt = {
      owner: "owner", requestId: id, tag: "thread.create", target: { owner: "owner" }, state: "completed", outcome: "completed",
      payloadHash: new Uint8Array(digest), acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 3n, snapshot: { epoch: 1n, seq: 1n },
      result: { threadId: "new", backend: "codex", executionMode: "default" },
    };
    if (corrupt) response.payloadHash[0] = response.payloadHash[0]! ^ 1;
    const events = [leaf("replace").then(() => { if (switched) route++; }), leaf("policy").then(() => { if (narrow) grant = false; })];
    let answered = false;
    const run = deliverCommand(request, {
      async dispatch(command) {
        expect(command).toMatchObject({ typedInput: { projectKey: "alpha", mcpConnectionIds: ["first"] } });
        sends++;
        await leaf("effect");
        return { ok: false, error: { code: E.ERR_PEER_DISCONNECTED, retryable: true } };
      },
      async receipt(key) {
        expect(key).toEqual({ owner: "owner", tag: "thread.create", target: { owner: "owner" }, requestId: id });
        const then = route;
        await leaf("answer");
        if (!grant || then !== route) return { ok: false, error: { code: E.ERR_SCOPE_DENIED, retryable: false } };
        if (calls++ < elapsed) return { ok: true, value: { ...response, state: "dispatching", outcome: undefined, result: undefined } };
        answered = true;
        return { ok: true, value: response };
      },
    }, { kind: "foreground", visible: () => true, starting: () => {}, pause: () => leaf("yield"), followLoss: true });
    const done = Promise.all([run, ...events]).finally(() => { finished = true; });
    void done.catch(() => {});
    await drainSchedulerUntil(scheduler, () => finished);
    await done;
    expect((await run).ok).toBe(answered && !corrupt);
    expect(sends).toBe(1);
    expect(calls).toBeLessThanOrEqual(elapsed + 1);
  }), { numRuns: dstRunCount(6) });
});

it("keeps creation and receipt recovery in the portable operation package", () => {
  const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../..");
  const read = (name: string) => readFileSync(join(root, name), "utf8");
  const portable = "packages/federation/src/pwf3-client";
  for (const name of readdirSync(join(root, portable)).filter(name => name.endsWith(".ts"))) {
    expect(read(portable + "/" + name)).not.toMatch(/from ["'](?:node:|electron|react|[^"']*apps\/)/);
  }
  for (const file of ["packages/federation/relay/viewer.ts", "apps/desktop/src/main/federation/pwf3-desktop-engine.ts"]) {
    const source = read(file);
    expect(source).toContain("deliverCommand(");
    expect(source).toContain("threadCreation(");
    expect(source).toContain("messageCommand(");
    expect(source).not.toMatch(/tag: "turn\.(?:start|steer|queue)"(?: as const)?, typedInput:/);
    expect(source).not.toMatch(/(?:tuple|commandDispatch)\("thread\.create"/);
  }
  expect(read("apps/ios/client.ts")).not.toMatch(/\.read\("command\.(dispatch|receipt)"/);
});

it("does not send to a new selection that appears while hashing", async () => {
  const first = { read: vi.fn() }, replacement = { read: vi.fn() };
  let selected = first;
  const pending = startViewerThread({ selected, current: () => selected, remote: "owner" }, {
    kind: "foreground", visible: () => true, starting: vi.fn(), pause: vi.fn(), followLoss: true,
  }, "owner", id, Date.now(), "codex", "scratch");
  selected = replacement;
  await expect(pending).rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
  expect(first.read).not.toHaveBeenCalled();
  expect(replacement.read).not.toHaveBeenCalled();
});

it.each([[4, 4], [4, 8], [4, 16], [8, 4], [16, 4], [8, 8], [16, 16]])(
  "bounds work for %i initial sends with %i unrelated receipts", async (sends, unrelated) => {
    const { actionReceipts, counts, records } = memoryActionReceipts();
    let starts = 0, dispatched = 0, queries = 0, waits = 0;
    const actions = new ConnectActions({
      actionReceipts, backends: () => [{ id: "codex", label: "Codex" }],
      prepareThread: async () => async () => ({ backend: "codex", threadId: String(++starts), executionMode: "default" }),
    } as unknown as ConnectActionsPort, vi.fn());
    const caller = { owner: "studio", receipts: "phone:test", allows: () => true };
    const viewer: Parameters<typeof startViewerThread>[0]["selected"] = {
      async read(method, args) {
        if (method === "command.receipt") {
          queries++;
          return actions.command("thread.create", false, args, caller);
        }
        dispatched++;
        await actions.command("thread.create", true, args, caller);
        throw new ReadError(E.ERR_PEER_DISCONNECTED);
      },
    };
    for (let i = 0; i < unrelated; i++) {
      const old = await createThreadDispatch("studio", crypto.randomUUID(), Date.now(), "codex");
      await actions.command("thread.create", true, old, { ...caller, receipts: "other" });
    }
    const { reads, writes } = counts;
    for (let i = 0; i < sends; i++) {
      const result = await startViewerThread({ selected: viewer, current: () => viewer }, {
        kind: "foreground", visible: () => true, starting: vi.fn(), followLoss: true, pause: async () => { waits++; },
      }, "studio", crypto.randomUUID(), Date.now(), "codex", "scratch");
      expect(result.threadId).toBe(String(unrelated + i + 1));
    }
    expect({ starts, dispatched, queries, waits }).toEqual({ starts: unrelated + sends, dispatched: sends, queries: sends, waits: sends });
    expect(records.size).toBe(unrelated + sends);
    expect(counts.writes - writes).toBe(2 * sends);
    expect(counts.reads - reads).toBe(4 * sends);
  });
