import { expect, it, vi } from "vitest";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import { placementReport } from "@pwragent/shared/contracts/pwf3-phone-placement";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { placementReply } from "../federation/connect-placement";
import { observedConnection, readPlacement } from "../federation/connect-placement-owner";

const signal = new AbortController().signal;
const pool = { capacity: 8, granted: 3, queued: 1 };
const sources = () => ({
  settings: () => ({ sharePhoneCapacity: true, sharePhoneConnection: true }),
  cpu: vi.fn(() => ({ ...pool, requester: "private" })),
  plan: vi.fn(() => ({ ...defaultFactoryAvailabilityPlan(), note: "private", mode: "draining" as const })),
  connection: vi.fn(async () => "wifi" as const),
});

it("#5988 #5989 disclose only individually approved fields to a managing caller", async () => {
  for (const grant of [0n, 3n, 7n, 15n]) {
    for (const sharePhoneCapacity of [false, true]) for (const sharePhoneConnection of [false, true]) {
      const source = sources();
      source.settings = () => ({ sharePhoneCapacity, sharePhoneConnection });
      const caller = { owner: "owner", receipts: "phone", allows: (mask: bigint) => (grant & mask) === mask };
      const reply = placementReply(s => readPlacement(s, source), caller, signal);
      if (grant === 15n) {
        expect(decodeValue(placementReport, await reply)).toEqual({
          sampledAt: expect.any(Number),
          ...sharePhoneCapacity ? { cpu: pool, availability: "draining" } : {},
          ...sharePhoneConnection ? { connection: "wifi" } : {},
        });
      } else await expect(reply).rejects.toBeDefined();
      expect(source.cpu).toHaveBeenCalledTimes(Number(sharePhoneCapacity && grant === 15n));
      expect(source.plan).toHaveBeenCalledTimes(Number(sharePhoneCapacity && grant === 15n));
      expect(source.connection).toHaveBeenCalledTimes(Number(sharePhoneConnection && grant === 15n));
    }
  }
});

it("#5988 reports only an explicit manual or scheduled state, independent of network policy", async () => {
  const source = sources();
  const plan = { ...defaultFactoryAvailabilityPlan(), meteredOverride: true, onMetered: "decline" as const };
  for (const availability of [undefined, "available", "unavailable"] as const) {
    const report = await readPlacement(signal, { ...source,
      plan: () => !availability ? undefined : { ...plan, mode: availability },
    });
    expect(report.availability).toBe(availability);
  }
  const report = await readPlacement(signal, { ...source, plan: () => ({ ...plan,
    periods: [{ id: "private", label: "private", kind: "offline", startsAt: Date.now() - 1 }],
  }) });
  expect(report.availability).toBe("unavailable");
  expect(JSON.stringify(report)).not.toContain("private");
});

it("#5989 rechecks consent and revocation after a pending observation", async () => {
  let allowed = true;
  const source = sources();
  source.settings = () => ({ sharePhoneCapacity: allowed, sharePhoneConnection: allowed });
  const pending = readPlacement(signal, source);
  const reply = placementReply(s => readPlacement(s, source), { owner: "owner", receipts: "phone", allows: () => allowed }, signal);
  allowed = false;
  expect(await pending).toEqual({ sampledAt: expect.any(Number) });
  await expect(reply).rejects.toBeDefined();
});

it("#5989 maps only a stable observed default interface and never serializes the probe output", async () => {
  const ports = "Hardware Port: Wi-Fi\nDevice: en7\nEthernet Address: private\n\nHardware Port: Ethernet\nDevice: en1\n";
  for (const [first, second, expected] of [["en7", "en7", "wifi"], ["en1", "en1", "wired"],
    ["en7", "en1", undefined], ["utun0", "utun0", undefined], ["en0", "en0", undefined]]) {
    const reads = [first, second];
    expect(await observedConnection("darwin", async command => command.endsWith("/route")
      ? "gateway: private\n  interface: " + reads.shift() : ports)).toBe(expected);
  }
  expect(await observedConnection("linux", async () => "u 1")).toBe("metered");
  expect(await observedConnection("linux", async () => "u 3")).toBeUndefined();
  expect(await observedConnection("win32", async () => "u 1")).toBeUndefined();
  expect(() => decodeValue(placementReport, new Map<number, string | number>([[1, 1], [4, "private"]]))).toThrow();
  expect(() => decodeValue(placementReport, new Map([[1, 1], [5, 2]]))).toThrow();
});
