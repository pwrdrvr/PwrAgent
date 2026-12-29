import { expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { replayTail } from "@pwragent/owner-core/history-tail";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { windowReply } from "@pwragent/shared/contracts/pwf3-history-window";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { network } from "./helpers/pwf3-desktop-network";

// The desktop keeps one live transcript and reads the others on demand.
// These cases count message text in decoded replies at the viewer, on the
// same encrypted graph as pwf3-history-wire-measurement.test.ts.
const size = 16384;
const view = { backend: "codex", readReason: "thread-view", display: {
  resource: "transcript", deferActivityDetails: true, deferReasoningBodies: true,
} } as const;

async function desk(routed: boolean, views: number) {
  let returned = 0;
  const graph = await network(routed, false, undefined, (receiver, _, frame) => {
    if (receiver !== "viewer" || frame.lane !== 2 || frame.frameType !== 2) return;
    for (const item of decodeValue(windowReply, body(frame.payload).get(1)).entries) {
      if (item.type === "message") returned += Buffer.byteLength(item.body ?? "");
    }
  });
  // Every thread has its own text on each owner. This list is the oracle.
  const source = new Map<string, AppServerThreadEntry[]>();
  const rows = (peer: string, thread: string) => {
    const key = peer + "/" + thread;
    return source.get(key) ?? source.set(key, []).get(key)!;
  };
  let serial = 0;
  const add = (peer: string, thread: string, bytes = size, text = (peer + " " + thread + " " + ++serial + " ").padEnd(bytes, "x")) =>
    rows(peer, thread).push({ type: "message", role: "assistant", id: "m" + rows(peer, thread).length, text,
      turn: { id: "active", rootTurnId: "root", status: "in_progress" } });
  for (const node of [graph.owner, graph.gateway]) {
    if (node) vi.mocked(node.desktop.registry.readHistoryTail)
      .mockImplementation(async request => replayTail(request, rows(node.identity.id, request.threadId)));
  }
  const threads = Array.from({ length: views }, (_, i) => "t" + i);
  for (const thread of threads) add("owner", thread);
  const backend = (peer: string) => peer === "owner" ? graph.openBackend()
    : new DesktopRemoteBackend(() => graph.viewer.engine.client(peer), () => [], new FederationRpcEndpoint({
      localInstanceId: "viewer", remoteInstanceId: peer, sendEnvelope: graph.legacy,
    }));
  async function read(thread: string, peer = "owner") {
    const before = returned;
    const { replay } = await backend(peer).readThread({ ...view, threadId: thread });
    expect(replay.messages.map(row => row.text)).toEqual(rows(peer, thread).slice(-6).map(row => row.type === "message" && row.text));
    return returned - before;
  }
  async function pass(peer = "owner") {
    let bytes = 0;
    for (const thread of threads) bytes += await read(thread, peer);
    return bytes;
  }
  // A promoted route has a new client. The store behind it is the same one.
  const held = () => graph.viewer.engine.client("owner")!.viewport!()!.windows.pressure();
  return { graph, threads, rows, add, read, pass, held };
}

for (const routed of [false, true]) {
  // With four slots the second pass resent 81,920 bytes at five threads
  // and 131,072 at eight, on both paths.
  it.each([1, 4, 5, 8])(`reopens %i threads in turn without a body (relay=${routed})`, async views => {
    const { graph, pass, held } = await desk(routed, views);
    expect([await pass(), await pass()]).toEqual([views * size, 0]);
    expect(held()).toMatchObject({ bytes: views * size, views });
    // Two requests a thread on each link, and no subscription for any.
    expect(graph.methods).toEqual(Array(2 * views * (routed ? 2 : 1)).fill("thread.window"));
    expect(graph.legacy).not.toHaveBeenCalled();
  });

  it(`sends only an edit or the new text across eight threads (relay=${routed})`, async () => {
    const { graph, threads, rows, add, read, pass, held } = await desk(routed, 8);
    expect(await pass()).toBe(8 * size);
    const edited = rows("owner", "t3");
    edited[0] = { ...edited[0]!, text: "!".repeat(size) } as AppServerThreadEntry;
    for (const thread of threads) expect(await read(thread)).toBe(thread === "t3" ? size : 0);
    // Four small refreshes of every thread carry the new text and no more.
    for (let round = 1; round <= 4; round++) {
      for (const thread of threads) add("owner", thread, 24);
      expect(await pass()).toBe(8 * 24);
      expect(await pass()).toBe(0);
    }
    expect(held()).toMatchObject({ bytes: 8 * (size + 4 * 24), views: 8 });
    expect(graph.legacy).not.toHaveBeenCalled();
  });

  it(`forgets every thread on revocation and asks again once restored (relay=${routed})`, async () => {
    const { graph, pass, held } = await desk(routed, 8);
    expect([await pass(), await pass()]).toEqual([8 * size, 0]);
    const { caps, engine } = graph.viewer;
    const index = caps.indexOf("thread_detail");
    caps.splice(index, 1);
    engine.refreshNative();
    expect(held()).toEqual({ bytes: 0, pieces: 0, pages: 0, positions: 0, views: 0 });
    await expect(pass()).rejects.toThrow();
    caps.push("thread_detail");
    engine.refreshNative();
    expect([await pass(), await pass()]).toEqual([8 * size, 0]);
    expect(graph.legacy).not.toHaveBeenCalled();
  });
}

it.each(["relink", "promotion", "refresh"])("revalidates five threads after %s without resending them", async kind => {
  const { graph, pass, held } = await desk(true, 5);
  expect(await pass()).toBe(5 * size);
  if (kind === "relink") {
    graph.last.disconnect();
    await graph.relinkOwner();
  } else if (kind === "promotion") (await graph.alternate("backup")).select();
  else graph.viewer.engine.retireReads("owner");
  expect(held()).toMatchObject({ bytes: 5 * size, views: 5 });
  expect([await pass(), await pass()]).toEqual([0, 0]);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("holds two owners' threads together and keeps their text apart", async () => {
  const { graph, threads, add, pass, held } = await desk(true, 4);
  for (const thread of threads) add("gateway", thread);
  expect([await pass(), await pass("gateway")]).toEqual([4 * size, 4 * size]);
  expect([await pass(), await pass("gateway")]).toEqual([0, 0]);
  expect(held()).toMatchObject({ bytes: 8 * size, views: 8 });
  expect(graph.legacy).not.toHaveBeenCalled();
});
