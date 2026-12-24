import fc from "fast-check";
import { expect, it } from "vitest";
import { defaultLimits, type Usage } from "../contract";
import { readUsage, relayStopped, servicePage } from "../usage";

const origin = "https://connect.example.com";
const base = (bytes = 0): Usage => ({
  limits: defaultLimits, devices: 2, sessions: 1, relay: { month: "2026-12", bytes, reserved: 0 },
  turn: { day: "2026-12-24", issued: 3, bytesMeasured: false },
});
const billing = {
  status: "trialing", trialEndsAt: 1_800_000_000_000, currentPeriodEnd: 1_800_000_000_000, upgradeUrl: origin + "/billing",
  turnMinutesUsed: 12, turnMinutesLimit: 60, relayBytesLimit: 5_000_000_000, relayEnabled: true,
};

it("reads an answer without the later fields exactly as it was sent", () => {
  expect(readUsage(base(), origin)).toEqual(base());
});

it("reads the later fields, and drops only those that are not what the contract says", () => {
  const { turn, ...rest } = base();
  const sent = { ...rest, turn: { ...turn, minutesUsed: 12, minutesLimit: 60 }, billing };
  expect(readUsage(sent, origin)).toEqual(sent);
  const names = Object.keys(billing) as (keyof typeof billing)[];
  const junk = fc.oneof(fc.constantFrom(null, -1, NaN, "", "Not A Code", "https://evil.example/billing"), fc.array(fc.nat()), fc.object());
  fc.assert(fc.property(fc.subarray(names), fc.subarray(names), junk, junk, (absent, wrong, value, minutes) => {
    const fields: Record<string, unknown> = { ...billing };
    for (const name of wrong) fields[name] = value;
    for (const name of absent) delete fields[name];
    const read = readUsage({ ...base(), turn: { ...base().turn, minutesUsed: minutes }, billing: fields }, origin);
    const expected = names.filter(name => !absent.includes(name) && !wrong.includes(name));
    expect(read).toEqual({ ...base(), billing: Object.fromEntries(expected.map(name => [name, billing[name]])) });
  }));
  for (const wrong of [null, "active", [], 1]) expect(readUsage({ ...base(), billing: wrong }, origin)).toEqual(base());
});

it("refuses an answer that lacks what version 1 always had", () => {
  for (const wrong of [undefined, null, {}, { ...base(), relay: {} }, { ...base(), limits: undefined }, { ...base(), turn: 1 }]) {
    expect(() => readUsage(wrong, origin)).toThrow("protocol");
  }
});

it("opens only pages of the service itself", () => {
  expect(servicePage(origin, origin + "/billing?plan=year")).toBe(origin + "/billing?plan=year");
  for (const other of [undefined, 1, "", "/billing", "Not a page", "//evil.example/x", "http://connect.example.com/billing", "javascript:alert(1)",
    "https://connect.example.com.evil.example/", "https://connect.example.com@evil.example/", "https://u:p@connect.example.com/",
    `blob:${origin}/x`, "file:///etc/hosts", "https://connect.example.com:8443/"]) {
    expect(servicePage(origin, other)).toBeUndefined();
  }
});

it("says that the relay stopped only when it is off or its bytes are used up", () => {
  const { relayBytesPerMonth: limit } = defaultLimits;
  expect([0, limit - 1, limit, limit + 1].map(bytes => relayStopped(base(bytes))))
    .toEqual([undefined, undefined, "relay_used_up", "relay_used_up"]);
  // The plan's own limit counts before the service's default.
  expect(relayStopped({ ...base(10), billing: { relayBytesLimit: 10 } })).toBe("relay_used_up");
  expect(relayStopped({ ...base(limit), billing: { relayBytesLimit: limit * 2 } })).toBeUndefined();
  expect(relayStopped({ ...base(), billing: { relayEnabled: false } })).toBe("relay_off");
  // PwrAgent does not need TURN.
  expect(relayStopped({ ...base(), billing: { turnMinutesUsed: 60, turnMinutesLimit: 60 } })).toBeUndefined();
});
