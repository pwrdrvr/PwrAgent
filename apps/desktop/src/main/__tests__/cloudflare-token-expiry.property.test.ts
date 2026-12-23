import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudflareSetupState } from "../federation/cloudflare-setup-service";
import { CloudflareTokenExpiryWatch } from "../federation/cloudflare-token-expiry";

const day = 86_400_000;
const hour = 3_600_000;
type Token = { days: number; revoked: boolean };
type Command =
  | { kind: "wait"; hours: number }
  | { kind: "renew" | "revoke"; pick: number }
  | { kind: "enabled"; on: boolean }
  | { kind: "unreadable"; on: boolean };

afterEach(() => { vi.useRealTimers(); });

async function replay(gate: "oauth" | "service-token" | "mtls", own: number, clients: Token[], commands: Command[]) {
  vi.useFakeTimers();
  const at = (days: number) => new Date(Date.now() + days * day).toISOString();
  const token = (label: string, days: number, revoked = false) => ({ id: label, label, expiresAt: at(days), revoked });
  const state = { gate, dnsId: "dns", verifier: token("Endpoint validator", own),
    clients: clients.map(({ days, revoked }, index) => token(`Computer ${index}`, days, revoked)) } as unknown as CloudflareSetupState;
  let enabled = true;
  let unreadable = false;
  let published = 0;
  const watch = new CloudflareTokenExpiryWatch({
    load: async () => {
      if (unreadable) throw new Error("synthetic");
      return structuredClone(state);
    },
    enabled: () => enabled,
    changed: () => { published++; },
  });
  // The promise, from the dates alone: named two weeks ahead, until renewed or revoked.
  const due = () => !enabled || gate === "mtls" ? [] : [{ ...state.verifier, label: undefined }, ...state.clients]
    .filter(entry => !entry.revoked && Date.parse(entry.expiresAt) - Date.now() < 14 * day)
    .map(entry => `${entry.label ?? "own"} ${entry.expiresAt} ${Date.parse(entry.expiresAt) <= Date.now()}`).sort();
  const shown = () => watch.expiring.map(entry => `${entry.label ?? "own"} ${entry.expiresAt} ${entry.expired}`).sort();
  try {
    watch.start();
    await vi.advanceTimersByTimeAsync(0);
    let last = shown();
    expect(last).toEqual(due());
    expect(published).toBe(last.length ? 1 : 0);
    for (const command of commands) {
      published = 0;
      if (command.kind === "wait") await vi.advanceTimersByTimeAsync(command.hours * hour);
      else if (command.kind === "enabled") enabled = command.on;
      else if (command.kind === "unreadable") unreadable = command.on;
      else {
        const entry = [state.verifier, ...state.clients][command.pick % (state.clients.length + 1)];
        if (command.kind === "renew") entry.expiresAt = at(90);
        else if (entry !== state.verifier) entry.revoked = true;
      }
      if (command.kind !== "wait") await watch.refresh();
      // A setup that cannot be read keeps the last warning.
      expect(shown()).toEqual(unreadable && enabled ? last : due());
      // Every window redraws on a change, and only then.
      expect(published > 0).toBe(JSON.stringify(shown()) !== JSON.stringify(last));
      last = shown();
    }
  } finally {
    watch.stop();
    expect(watch.expiring).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  }
}

it("warns two weeks before a token lapses while the app keeps running", () =>
  replay("service-token", 90, [{ days: 20, revoked: false }], [{ kind: "wait", hours: 24 * 7 }, { kind: "wait", hours: 24 * 14 }]));

it("warns about exactly the admitted tokens that are due, through any order of time and repairs", async () => {
  const days = fc.integer({ min: -30, max: 90 }).map(value => value + 0.5);
  const command = fc.oneof(
    fc.record({ kind: fc.constant("wait" as const), hours: fc.constantFrom(1, 24, 24 * 7, 24 * 30) }),
    fc.record({ kind: fc.constantFrom("renew" as const, "revoke" as const), pick: fc.nat(8) }),
    fc.record({ kind: fc.constant("enabled" as const), on: fc.boolean() }),
    fc.record({ kind: fc.constant("unreadable" as const), on: fc.boolean() }),
  );
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("oauth" as const, "service-token" as const, "mtls" as const), days,
    fc.array(fc.record({ days, revoked: fc.boolean() }), { maxLength: 4 }),
    fc.array(command, { maxLength: 8 }), replay,
  ), { numRuns: Number(process.env.MBT_RUNS ?? 15) });
}, process.env.MBT_RUNS ? 600_000 : undefined);
