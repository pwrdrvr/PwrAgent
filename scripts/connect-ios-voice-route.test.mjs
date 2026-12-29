import { expect, it, vi } from "vitest";
import { audioStats, VoiceRoute } from "../apps/ios/voice-route";

it("only copies known candidate types, protocols and numeric measurements", () => {
  for (const type of ["host", "relay", "srflx", "prflx", "PRIVATE"]) {
    for (const protocol of ["udp", "tcp", "PRIVATE"]) {
      const pair = { type: "candidate-pair", localCandidateId: "local", remoteCandidateId: "missing", currentRoundTripTime: NaN };
      const stats = new Map([
        ["t", { type: "transport", selectedCandidatePairId: "selected" }],
        ["selected", pair],
        ["local", { candidateType: type, protocol, port: 1234, address: "PRIVATE" }],
        ["a", { type: "inbound-rtp", kind: "audio", packetsReceived: "PRIVATE", packetsLost: 0, jitter: -1 }],
      ]);
      const path = [type, protocol].map(value => value === "PRIVATE" ? "unknown" : value).join("/");
      expect(audioStats(stats)).toBe("WebRTC selected pair: " + path + " → unknown/unknown, RTT unknown\n  Inbound audio: jitter unknown, lost 0, received unknown");
      stats.delete("t");
      expect(audioStats(stats)).toContain("selected pair: unknown,");
    }
  }
});

it("keeps one read in flight, rejects a late sample and reports the actual recovery duration", async () => {
  const route = new VoiceRoute(0);
  route.observe(100, true, false, false);
  const answer = Promise.withResolvers();
  const peer = { getStats: vi.fn(() => answer.promise) };
  const waiting = route.measure(peer, () => 300);
  await route.measure(peer, () => 300);
  expect(peer.getStats).toHaveBeenCalledTimes(1);
  route.observe(150, false, true, false);
  route.observe(200, false, true, false);
  route.observe(250, true, false, false);
  expect(route.describe(250, "direct-lan")).toContain("Control: direct-lan");
  route.remember("direct-wan");
  route.observe(260, false, false, true);
  answer.resolve(new Map());
  await waiting;
  expect(route.describe(300)).toContain("Control: direct-wan (last known)");
  expect(route.describe(300)).toContain("Connected in 100 ms, gaps 1, last recovery 100 ms");
  expect(route.describe(300)).toContain("not measured");
});
