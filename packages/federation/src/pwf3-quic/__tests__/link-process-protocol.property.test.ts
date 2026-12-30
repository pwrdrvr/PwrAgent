import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  buildStartMessage,
  createLineReader,
  parseHelloFeatures,
  type VpnPreference,
} from "../link-process";

const RUNS = Number(process.env.MBT_RUNS ?? 50);

describe("link-process protocol & framing properties", () => {
  it("gates vpnPreference in start strictly on hello advertising vpn-preference", () => {
    const extraFeature = fc.oneof(
      fc.constantFrom("turn-udp", "stats", "path-policy", "vpn-preference", "future-ext"),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
    );
    const featureList = fc.tuple(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.array(extraFeature, { maxLength: 8 }),
    ).map(([hasStreams, hasExporter, hasVpn, extras]) => [
      ...(hasStreams ? ["streams"] : []),
      ...(hasExporter ? ["exporter"] : []),
      ...(hasVpn ? ["vpn-preference"] : []),
      ...extras,
    ]);

    fc.assert(
      fc.property(
        fc.constantFrom(1, 2, "1", undefined),
        fc.constantFrom("hello", "connected", "error"),
        featureList,
        fc.constantFrom<VpnPreference | undefined>(undefined, "avoid", "prefer"),
        fc.constantFrom<"dial" | "listen">("dial", "listen"),
        (v, type, features, vpnPreference, role) => {
          const parsed = parseHelloFeatures({ v, type, version: "0.3.0", features });
          const validHello = type === "hello" && v === 1 && features.includes("streams") && features.includes("exporter");
          if (!validHello) {
            expect(parsed).toBeUndefined();
            return;
          }
          expect(parsed).toEqual({ supportsVpnPreference: features.includes("vpn-preference") });
          const start = buildStartMessage(
            { role, vpnPreference },
            { certPkcs8: "cert", peerPin: "pin", supportsVpnPreference: parsed!.supportsVpnPreference },
          );
          if (parsed!.supportsVpnPreference) {
            expect(start.vpnPreference).toBe(vpnPreference ?? "avoid");
          } else {
            expect(Object.hasOwn(start, "vpnPreference")).toBe(false);
          }
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("assigns bulk the lowest priority on the five independent QUIC streams", () => {
    const start = buildStartMessage({ role: "dial" }, {
      certPkcs8: "cert", peerPin: "pin", supportsVpnPreference: false,
    });
    expect(start.streams).toBe(5);
    expect(start.streamPriorities).toEqual([40, 30, 20, 25, 0]);
  });

  it("matches reference newline splitting across arbitrary chunk boundaries", () => {
    const lineArb = fc.string({ minLength: 0, maxLength: 64 }).filter(s => !s.includes("\n"));
    const splitPointsArb = fc.array(fc.integer({ min: 0, max: 256 }), { maxLength: 32 });

    fc.assert(
      fc.property(
        fc.array(lineArb, { minLength: 1, maxLength: 12 }),
        splitPointsArb,
        (lines, rawPoints) => {
          const full = Buffer.from(lines.map(l => l + "\n").join(""), "utf8");
          const points = [...new Set(rawPoints.filter(p => p > 0 && p < full.length))].sort((a, b) => a - b);
          const received: string[] = [];
          let overflowed = false;
          const reader = createLineReader(1024, text => received.push(text), () => { overflowed = true; });
          let prev = 0;
          for (const cut of [...points, full.length]) {
            reader.push(full.subarray(prev, cut));
            prev = cut;
          }
          expect(overflowed).toBe(false);
          expect(received).toEqual(lines);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it("rejects an oversized newline-terminated line in a single chunk and drops trailing lines (counterexample)", () => {
    const received: string[] = [];
    let overflows = 0;
    const reader = createLineReader(16, text => received.push(text), () => { overflows += 1; });
    reader.push(Buffer.from("x".repeat(17) + "\n{\"type\":\"hello\"}\n"));
    expect(overflows).toBe(1);
    expect(received).toEqual([]);
  });

  it("stops delivering trailing lines in the same chunk once stopped on a protocol error (counterexample)", () => {
    const received: string[] = [];
    const reader = createLineReader(1024, text => {
      received.push(text);
      reader.stop();
    }, () => {});
    reader.push(Buffer.from("bad-first-line\n{\"type\":\"hello\"}\n"));
    expect(received).toEqual(["bad-first-line"]);
  });

  it("scales linearly without quadratic Buffer.concat across tiny 1-byte chunks", () => {
    // Regression guard: concatenating on every 1-byte chunk calls Buffer.concat
    // O(n) times and copies O(n^2) bytes; buffering chunks until `\n` calls
    // Buffer.concat once per completed line and copies O(n) bytes.
    for (const size of [2048, 4096, 8192]) {
      const payload = Buffer.from("a".repeat(size) + "\n");
      const received: string[] = [];
      let overflowed = false;
      let bytesConcatenated = 0;
      const realConcat = Buffer.concat.bind(Buffer);
      const concatSpy = vi.spyOn(Buffer, "concat").mockImplementation((list, totalLength) => {
        for (const buf of list) bytesConcatenated += buf.length;
        return realConcat(list, totalLength);
      });
      try {
        const reader = createLineReader(size, text => received.push(text), () => { overflowed = true; });
        for (let i = 0; i < payload.length; i += 1) {
          reader.push(payload.subarray(i, i + 1));
        }
        expect(overflowed).toBe(false);
        expect(received).toHaveLength(1);
        expect(received[0]!.length).toBe(size);
        expect(concatSpy).toHaveBeenCalledTimes(1);
        expect(bytesConcatenated).toBe(size);
      } finally {
        concatSpy.mockRestore();
      }
    }
  });
});
