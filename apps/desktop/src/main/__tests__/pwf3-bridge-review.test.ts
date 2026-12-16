import { expect, it, vi } from "vitest";
import { blobFrame, blobFrames } from "@pwragent/federation/pwf3-streams/bulk-blob";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { BlobBridge } from "../federation/pwf3-blob-bridge";
import { pairingAuthorities } from "../federation/pwf3-production-policy";

function fixture() {
  const send = vi.fn();
  const session = { send, features: 0n } as unknown as Session;
  const open = vi.fn(() => { throw new Error("Unexpected staging"); });
  const bridge = new BlobBridge(open);
  const controller = new AbortController();
  const handle = (type: number) => bridge.handle(blobFrame(1, type, Buffer.alloc(8)), new AbortController().signal, session);
  return { session, bridge, controller, handle, send, open };
}

it("accepts only concrete listener and advertised authorities", () => {
  expect(pairingAuthorities("ws://0.0.0.0:4512", ["ws://machine:4512", "wss://example.org", "ssh://jump"]))
    .toEqual(["machine:4512", "example.org"]);
  expect(pairingAuthorities("ws://127.0.0.1:4512", [])).toEqual(["127.0.0.1:4512"]);
});

it("does not send an abort before OPEN", async () => {
  const { session, controller, bridge, send } = fixture();
  controller.abort();
  await expect(bridge.push(session, 1, Buffer.alloc(1), controller.signal)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

it.each(["cancel", "timeout"])("isolates one late ACK after %s", async mode => {
  vi.useFakeTimers();
  try {
    const { session, controller, bridge, handle, send } = fixture();
    const push = bridge.push(session, 1, Buffer.alloc(1), controller.signal);
    if (mode === "cancel") controller.abort();
    else vi.advanceTimersByTime(30000);
    await expect(push).rejects.toThrow();
    expect(send.mock.calls.map(([frame]) => frame.frameType)).toEqual([1, 5]);
    await expect(handle(3)).resolves.toBeUndefined();
    await expect(handle(3)).rejects.toThrow();
  } finally {
    vi.useRealTimers();
  }
});

it("refuses an unnegotiated resume before opening a stage or sending a suffix", async () => {
  const { session, controller, bridge, send, open } = fixture();
  const bytes = Buffer.alloc(2);
  const push = bridge.push(session, 1, bytes, controller.signal, 1);
  controller.abort();
  await expect(push).rejects.toThrow(/resume/i);
  expect(send).not.toHaveBeenCalled();
  const [frame] = blobFrames(1, bytes, 1);
  await bridge.handle(frame, new AbortController().signal, session);
  expect(open).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledWith(blobFrame(1, 5));
});
