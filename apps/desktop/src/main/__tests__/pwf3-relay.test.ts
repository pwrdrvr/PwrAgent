import { expect, it, vi } from "vitest";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { decodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { StreamRelay, validPath } from "../federation/pwf3-stream-relay";

it("admits exactly a simple path of at most eight links ending at the authenticated neighbor", () => {
  for (let length = 1; length <= 9; length++) {
    const path = Array.from({ length }, (_, i) => String(i));
    const from = path[length - 1];
    expect(validPath(path, "local", from, "target")).toBe(length <= 8);
    expect(validPath(path, "local", "other", "target")).toBe(false);
    for (const visited of path) {
      expect(validPath(path, visited, from, "target")).toBe(false);
      expect(validPath(path, "local", from, visited)).toBe(false);
      expect(validPath([visited, ...path], "local", from, "target")).toBe(false);
    }
  }
});

function fixture() {
  const signal = new AbortController();
  const send = vi.fn<(frame: Pwf3Frame) => void>();
  const session = { peer: "C", features: 128n, scopes: 64n, signal: signal.signal,
    streamSignal: () => signal.signal, send } as unknown as Session;
  let authorized = true;
  const clear = vi.fn();
  const relay = new StreamRelay({
    routing: { local: "D", next: () => "C", revoked: () => false,
      source: () => authorized ? ["remote_pty"] : [] },
    direct: () => session, full: () => true, upstream: () => true, clear,
  });
  const id = 0x40000002;
  const open = (target: string) => relay.handle(session, {
    lane: 2, flags: 0, streamId: 1, frameType: 1, payload: fields("relay.pty", 5000, tuple(target, ["B", "A", "C"], id)),
  }, signal.signal);
  const data = (frameType: number) => relay.forward(session, {
    lane: 4, flags: 0, streamId: id, frameType, payload: Buffer.alloc(0),
  });
  return { open, send, data, clear, revoke: () => { authorized = false; }, disconnect: () => signal.abort() };
}

it.each(["reset", "disconnect", "revoke"])("retires the binding once after %s and drops late bytes", async reason => {
  const fixtureState = fixture();
  await fixtureState.open("D");
  expect(await fixtureState.data(1)).toBe("B");
  if (reason === "reset") await fixtureState.data(6);
  if (reason === "disconnect") fixtureState.disconnect();
  if (reason === "revoke") fixtureState.revoke();
  expect(await fixtureState.data(1)).toBeUndefined();
  fixtureState.disconnect();
  expect(fixtureState.clear).toHaveBeenCalledTimes(1);
});

it.each(["split horizon", "missing source capability"])("denies %s before stream admission", async reason => {
  const { open, revoke, send, data } = fixture();
  if (reason !== "split horizon") revoke();
  await open(reason === "split horizon" ? "E" : "D");
  expect(decodeWireError(send.mock.calls[0][0].payload)).toMatchObject({
    ok: true, value: { code: WireErrorCode.ERR_SCOPE_DENIED },
  });
  expect(await data(1)).toBeUndefined();
});
