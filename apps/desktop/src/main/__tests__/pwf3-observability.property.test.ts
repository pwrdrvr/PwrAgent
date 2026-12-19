import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import { FederationTrafficHistory } from "../federation/federation-traffic-capture";
import { Pwf3ObservabilityHub } from "../federation/pwf3-observability";

describe("property: bounded telemetry & traffic summarization invariants", () => {
  it("rolling 60s summary matches filtered byte totals and respects topTalkersLimit", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            peerId: fc.constantFrom("peer-a", "peer-b", "peer-c"),
            direction: fc.constantFrom("sent" as const, "received" as const),
            lane: fc.constantFrom("rpc", "events", "realtime", "bulk"),
            frameType: fc.constantFrom("RPC_REQ", "RPC_OK", "EVENT_BATCH", "SUB_RESET", "PTY_DATA"),
            wireBytes: fc.integer({ min: 0, max: 50_000 }),
            uncompressedDelta: fc.integer({ min: 0, max: 50_000 }),
            ageMs: fc.integer({ min: 0, max: 90_000 }),
          }),
          { minLength: 1, maxLength: 60 },
        ),
        fc.integer({ min: 1, max: 10 }),
        (records, limit) => {
          const base = 1_000_000;
          const history = new FederationTrafficHistory(4096, 4 * 1024 * 1024);
          // Insert in chronological order as real traffic arrives.
          const ordered = [...records].sort((a, b) => b.ageMs - a.ageMs);
          for (const rec of ordered) {
            history.record(
              rec.direction,
              {
                protocol: "pwf3",
                peerId: rec.peerId,
                lane: rec.lane,
                frameType: rec.frameType,
                wireBytes: rec.wireBytes,
                uncompressedBytes: rec.wireBytes + rec.uncompressedDelta,
                compressed: rec.uncompressedDelta > 0,
              },
              base - rec.ageMs,
            );
          }

          const summary = history.summarize(base, { limit });
          const inWindow = ordered.filter((rec) => base - rec.ageMs > base - 60_000);
          const expectedSent = inWindow
            .filter((rec) => rec.direction === "sent")
            .reduce((acc, rec) => acc + rec.wireBytes, 0);
          const expectedRecv = inWindow
            .filter((rec) => rec.direction === "received")
            .reduce((acc, rec) => acc + rec.wireBytes, 0);

          expect(summary.recordCount).toBe(inWindow.length);
          expect(summary.totalWireBytesSent).toBe(expectedSent);
          expect(summary.totalWireBytesReceived).toBe(expectedRecv);
          expect(summary.topTalkers.length).toBeLessThanOrEqual(limit);
          for (let i = 1; i < summary.topTalkers.length; i += 1) {
            expect(summary.topTalkers[i - 1].wireBytes).toBeGreaterThanOrEqual(
              summary.topTalkers[i].wireBytes,
            );
          }
        },
      ),
    );
  });

  it("caps peer compression and refusal cardinality under adversarial unique keys", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 160 }), {
          minLength: 160,
          maxLength: 180,
          size: "max",
        }),
        (keys) => {
          const hub = new Pwf3ObservabilityHub({
            onTrafficRecord: () => {},
          });
          for (const key of keys) {
            hub.recordRefusal({ peerId: key, reason: `${key}\n\x00`, surface: "router" });
          }
          const health: FederationHealthStatus = {
            enabled: true,
            role: "gateway",
            status: "listening",
            peers: keys.map((id) => ({
              id,
              label: id,
              role: "client",
              status: "connected",
              capabilities: [],
            })),
          };
          const snapshot = hub.snapshotTelemetry({ health, includeCounters: false });
          expect(snapshot.peers.length).toBeLessThanOrEqual(64);
          expect(snapshot.peersTruncated).toBe(true);
          expect(Object.keys(snapshot.resetsAndRefusals.refusalsByReason).length).toBeLessThanOrEqual(65);
          for (const reason of Object.keys(snapshot.resetsAndRefusals.refusalsByReason)) {
            expect(reason.length).toBeLessThanOrEqual(64);
            expect(reason).not.toMatch(/[\r\n\x00-\x1f]/);
          }
        },
      ),
      { numRuns: 5 },
    );
  });
});
