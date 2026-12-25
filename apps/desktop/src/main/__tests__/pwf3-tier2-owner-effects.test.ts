import { decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { expect, it, vi } from "vitest";
import { network } from "./helpers/pwf3-desktop-network";
import { ownerFamilies, type OwnerFamily } from "./helpers/pwf3-owner-families";

// RFC 11.5 asks for owner-visible effects. Every expectation below reads the
// service that owns the state. The families differ only in that service.
type Graph = Awaited<ReturnType<typeof network>>;
const routes = [["direct", false], ["routed", true]] as const;

function command(family: OwnerFamily, requestId: string, text = "one") {
  return { ...family.body(text), requestId, createdAtMs: BigInt(Date.now()) } as Parameters<Graph["client"]["dispatch"]>[0];
}

function lookup(family: OwnerFamily, requestId: string) {
  const { tag, target } = family.body("one");
  return { owner: "owner", tag, target, requestId } as Parameters<Graph["client"]["receipt"]>[0];
}

function receiptRows({ db }: Graph) {
  return db.raw.prepare("SELECT count(*) AS n FROM pwf3_command_events").get() as { n: number };
}

/** Run once, just after the owner stores a receipt in this state. */
function afterReceipt({ owner }: Graph, state: Receipt["state"], run: () => void) {
  const store = owner.desktop.store!;
  const write = store.write.bind(store);
  const spy = vi.spyOn(store, "write").mockImplementation((key, record) => {
    write(key, record);
    if (record.receipt.state !== state) return;
    spy.mockRestore();
    run();
  });
}

it.each(routes)("applies one owner effect per request ID and refuses a changed payload (%s)", async (_, routed) => {
  const graph = await network(routed);
  const { families } = await ownerFamilies(graph);
  const { client, legacy } = graph;
  for (const [name, family] of Object.entries(families)) {
    expect(family.state(), name).not.toEqual(family.applied);
    const request = command(family, name);
    const [first, concurrent] = await Promise.all([client.dispatch(request), client.dispatch(request)]);
    expect(first, name).toMatchObject({ state: "completed", outcome: "completed" });
    expect(concurrent, name).toEqual(first);
    expect(family.state(), name).toEqual(family.applied);
    expect(await client.dispatch(request), name).toEqual(first);
    expect(await client.receipt(lookup(family, name)), name).toEqual(first);
    await expect(client.dispatch(command(family, name, "two")), name).rejects.toMatchObject({ code: E.ERR_CONFLICT });
    expect(family.state(), name).toEqual(family.applied);
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each(routes)("recovers a lost reply after reconnect and ignores the stale one (%s)", async (_, routed) => {
  const graph = await network(routed);
  const { families } = await ownerFamilies(graph);
  const { methods, legacy } = graph;
  let { first, last, client } = graph;
  for (const [name, family] of Object.entries(families)) {
    const held = first.holdReply();
    const request = command(family, name);
    const pending = client.dispatch(request);
    const deliver = await Promise.race([held, pending.then(() => { throw new Error(name + " was not held"); })]);
    expect(family.state(), name).toEqual(family.applied);
    const sent = methods.filter(method => method === "command.dispatch").length;
    const old = [first, last];
    if (routed) {
      const next = await graph.alternate("gateway-" + name);
      next.relay.caps.splice(0, next.relay.caps.length, ...graph.gateway!.caps);
      next.select();
      ({ first, last } = next);
    } else {
      first = last = await graph.reconnect();
    }
    for (const link of old) link.disconnect();
    const receipt = await pending;
    expect(receipt, name).toMatchObject({ state: "completed", outcome: "completed", requestId: name });
    deliver();
    // A client belongs to the session it was opened on.
    client = graph.viewer.engine.client("owner")!;
    // Recovery is a lookup. A second dispatch frame would be a resubmission.
    expect(methods.filter(method => method === "command.dispatch"), name).toHaveLength(sent);
    expect(await client.dispatch(request), name).toEqual(receipt);
    expect(family.state(), name).toEqual(family.applied);
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each(routes)("leaves owner state alone when a grant ends after admission (%s)", async (_, routed) => {
  const graph = await network(routed);
  const { families } = await ownerFamilies(graph);
  const { client, owner } = graph;
  for (const [name, family] of Object.entries(families)) {
    const before = family.state();
    const caps = [...owner.caps];
    afterReceipt(graph, "dispatching", () => {
      owner.caps.splice(0, owner.caps.length, ...caps.filter(cap => cap !== family.capability));
    });
    await client.dispatch(command(family, name)).then(
      receipt => expect(receipt, name).toMatchObject({ state: "completed", outcome: "failed" }),
      // The withheld receipt must not read as a refusal: the command was admitted.
      error => expect(error, name).toMatchObject({ code: E.ERR_INTERNAL }),
    );
    expect(owner.caps, name).not.toContain(family.capability);
    expect(family.state(), name).toEqual(before);
    // A new request is refused before it can leave a receipt.
    const rows = receiptRows(graph);
    await expect(client.dispatch(command(family, name + "-again")), name).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(receiptRows(graph), name).toEqual(rows);
    expect(family.state(), name).toEqual(before);
    owner.caps.splice(0, owner.caps.length, ...caps);
  }
});

it.each(routes)("never repeats an effect whose completion receipt could not commit (%s)", async (_, routed) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  try {
    const graph = await network(routed);
    const { families } = await ownerFamilies(graph);
    const { client, owner } = graph;
    const store = owner.desktop.store!;
    for (const [name, family] of Object.entries(families)) {
      const [write, read] = [store.write.bind(store), store.read.bind(store)];
      const waiting = new AbortController();
      let failed = false;
      const spies = [
        vi.spyOn(store, "write").mockImplementation((key, record) => {
          failed ||= record.receipt.state === "completed";
          if (failed) throw new Error("database or disk is full");
          write(key, record);
        }),
        // The caller now follows the running receipt for a minute. Stop it
        // there, once the owner has answered the first lookup.
        vi.spyOn(store, "read").mockImplementation(key => {
          if (failed) setImmediate(() => waiting.abort());
          return read(key);
        }),
      ];
      const request = command(family, name);
      const outcome = await client.dispatch(request, waiting.signal).catch((error: unknown) => error);
      for (const spy of spies) spy.mockRestore();
      // The effect committed and its receipt did not. No answer may claim completion.
      expect(outcome, name).toMatchObject({ uncertain: true, retryable: false });
      expect(family.state(), name).toEqual(family.applied);
      expect(await client.receipt(lookup(family, name)), name).toMatchObject({ state: "dispatching" });
      expect(await client.dispatch(request), name).toMatchObject({ state: "dispatching" });
    }
    vi.setSystemTime(Date.now() + 5 * 60_000);
    for (const [name, family] of Object.entries(families)) {
      const receipt = await client.receipt(lookup(family, name));
      expect(receipt, name).toMatchObject({ state: "uncertain" });
      expect(receipt.outcome, name).toBeUndefined();
      expect((await client.dispatch({ ...command(family, name), createdAtMs: receipt.acceptedAtMs })).state, name).toBe("uncertain");
      expect(family.state(), name).toEqual(family.applied);
    }
  } finally {
    vi.useRealTimers();
  }
});

/** Replace a marker after the sender's own checks, as a faulty or hostile peer could. */
function tamper(session: Session, marker: string, value: string) {
  const link = session as unknown as { enqueue: (frame: Pwf3Frame, ...rest: unknown[]) => void };
  const enqueue = link.enqueue.bind(session);
  const swap = (item: DetCbor): DetCbor => item === marker ? value
    : Array.isArray(item) ? item.map(swap)
      : item instanceof Map ? new Map([...item].map(([key, entry]) => [key, swap(entry)])) : item;
  const spy = vi.spyOn(link, "enqueue").mockImplementation((frame, ...rest) => {
    const body = frame.lane === 2 && frame.frameType === 1 ? decodeCbor(frame.payload) : undefined;
    enqueue(body?.ok ? { ...frame, payload: encodeCbor(swap(body.value)) } : frame, ...rest);
  });
  return () => spy.mockRestore();
}

it.each(routes)("refuses an oversized field at the owner before dispatch (%s)", async (_, routed) => {
  const graph = await network(routed);
  const { families } = await ownerFamilies(graph);
  const { client, last, methods } = graph;
  // Each hop records a request only after its session accepted the schema.
  const accepted = () => methods.filter(method => method === "command.dispatch").length - (routed ? 1 : 0);
  // The to-do fields allow 262,144 characters. No message can carry that, so
  // the test below covers them.
  const limits = { schedule: 32768, dependency: 32768, queue: 512, checkout: 4096 };
  for (const [name, limit] of Object.entries(limits)) {
    const family = families[name]!;
    const before = family.state();
    const marker = "marker-" + name;
    async function send(size: number) {
      const restore = tamper(last.client, marker, "x".repeat(size));
      methods.length = 0;
      await expect(client.dispatch(command(family, name + size, marker)), name).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
      restore();
      return accepted();
    }
    // The same alteration at the limit reaches the owner's dispatcher, where
    // the payload hash refuses it. Only size stops the larger one.
    expect(await send(limit), name).toBe(1);
    expect(await send(limit + 1), name).toBe(0);
    expect(family.state(), name).toEqual(before);
  }
  expect(receiptRows(graph)).toEqual({ n: 0 });
});

it("fails a command too large for one message without sending it or calling it uncertain", async () => {
  const graph = await network(false);
  const { families } = await ownerFamilies(graph);
  graph.methods.length = 0;
  for (const [name, family] of Object.entries(families)) {
    const before = family.state();
    const error: unknown = await graph.client.dispatch(command(family, name, "x".repeat(262144))).catch((reason: unknown) => reason);
    expect(error, name).toBeInstanceOf(Error);
    expect(error, name).not.toMatchObject({ uncertain: true });
    expect(family.state(), name).toEqual(before);
  }
  expect(graph.methods).toEqual([]);
  expect(receiptRows(graph)).toEqual({ n: 0 });
});

it.each(routes.flatMap(([route, routed]) => (["viewer", "owner"] as const).flatMap(side =>
  ([1, 3] as const).map(connect => ({ route, routed, side, connect })))))(
  "keeps owner state whole for a published CONNECT $connect $side ($route)", async ({ routed, side, connect }) => {
    const graph = await network(routed, false, undefined, undefined, undefined, false, false, { side, connect });
    const { families } = await ownerFamilies(graph);
    const refused: string[] = [];
    for (const [name, family] of Object.entries(families)) {
      const before = family.state();
      const rows = receiptRows(graph);
      const result = await graph.client.dispatch(command(family, name)).catch((error: unknown) => error);
      if (result instanceof Error) {
        refused.push(name);
        expect(family.state(), name).toEqual(before);
        expect(receiptRows(graph), name).toEqual(rows);
      } else {
        expect(result, name).toMatchObject({ state: "completed", outcome: "completed" });
        expect(family.state(), name).toEqual(family.applied);
      }
    }
    // These need commands or fields newer than any published profile. The
    // rest use fields that the published peer also has.
    expect(refused).toEqual(["todo", "review", "dependency", "notification", "checkout"]);
    expect(graph.legacy).not.toHaveBeenCalled();
  });
