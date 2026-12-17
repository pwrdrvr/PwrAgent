import { afterEach, expect, it, vi } from "vitest";
import { PeerDirectoryPublisher } from "../directory";

const peer = { peerId: "a", displayName: "A", coreFeatures: 0n, domainProfiles: new Map(), statusFlags: 1 };

afterEach(() => {
  vi.useRealTimers();
});

it("discards unflushed changes and their timer when the publisher is disposed", () => {
  vi.useFakeTimers();
  const publisher = new PeerDirectoryPublisher(1n, [peer]);
  publisher.change(peer.peerId);
  expect(publisher.desiredPeers().size).toBe(0);
  expect(vi.getTimerCount()).toBe(1);
  publisher.dispose();
  expect(vi.getTimerCount()).toBe(0);
  expect(publisher.desiredPeers()).toEqual(publisher.snapshot().peers);
  expect(publisher.currentSeq).toBe(0n);
});

it("stops notifying subscribers if the publisher is disposed during delivery", () => {
  const publisher = new PeerDirectoryPublisher(1n);
  const later = vi.fn();
  publisher.subscribe(() => publisher.dispose());
  publisher.subscribe(later);
  publisher.change(peer);
  publisher.flush();
  expect(publisher.currentSeq).toBe(1n);
  expect(later).not.toHaveBeenCalled();
});
