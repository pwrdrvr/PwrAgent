import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { AcpQuotaHolds, recoveredAntigravityQuotaPools } from "../acp/acp-quota-holds";

const scopes = [
  { backend: "acp:antigravity", account: undefined },
  { backend: "acp:antigravity", account: "second-account" },
  { backend: "acp:gemini", account: undefined },
] as const;

type Operation =
  | { kind: "report"; scope: number; delay: number }
  | { kind: "advance"; delay: number };

function replay(operations: Operation[]): void {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const entered: number[] = [];
  const store = new AcpQuotaHolds((change) => {
    if (change.entered) {
      entered.push(scopes.findIndex((scope) => scope.backend === change.backend && scope.account === change.account));
    }
  });
  const deadlines = new Map<number, number>();
  const expectedEntries: number[] = [];
  let time = 0;
  vi.setSystemTime(time);
  try {
    for (const operation of operations) {
      if (operation.kind === "advance") {
        time += operation.delay;
        vi.advanceTimersByTime(operation.delay);
        for (const [scope, deadline] of deadlines) {
          if (deadline <= time) deadlines.delete(scope);
        }
      } else {
        const oldDeadline = deadlines.get(operation.scope);
        if (oldDeadline === undefined) expectedEntries.push(operation.scope);
        const expectedDeadline = Math.max(oldDeadline ?? 0, time + operation.delay);
        deadlines.set(operation.scope, expectedDeadline);
        const { backend, account } = scopes[operation.scope]!;
        expect(store.record(backend, account, operation.delay)).toBe(expectedDeadline);
      }
      // Each account needs one queue pass per continuous cooldown window.
      // Redeliveries and extensions can change its expiry without another pass.
      expect(entered).toEqual(expectedEntries);
      expect(scopes.map(({ backend, account }) => store.until(backend, account)))
        .toEqual(scopes.map((_, index) => deadlines.get(index)));
    }
  } finally {
    store.close();
    vi.useRealTimers();
  }
}

it("enters once per continuous cooldown on each ACP account", () => {
  const delay = fc.integer({ min: 1, max: 12 });
  const operation: fc.Arbitrary<Operation> = fc.oneof(
    fc.record({ kind: fc.constant("advance" as const), delay }),
    fc.record({ kind: fc.constant("report" as const), scope: fc.nat(scopes.length - 1), delay }),
  );
  fc.assert(fc.property(fc.array(operation, { minLength: 16, maxLength: 48, size: "max" }), replay), {
    numRuns: Number(process.env.MBT_RUNS ?? 5),
  });
});

it("opens each reported pool only when every reported window in that pool has capacity", () => {
  const window = fc.constantFrom(0, 17, 99.9, 100, undefined);
  fc.assert(fc.property(fc.array(window, { maxLength: 2 }), fc.array(window, { maxLength: 2 }), (gemini, claude) => {
    const limits = (pool: string, windows: Array<number | undefined>) => windows.map((usedPercent, i) => ({
      name: `${i === 0 ? "5h" : "Weekly"} ${pool} limit`, usedPercent,
    }));
    const recovered = recoveredAntigravityQuotaPools([...limits("Gemini", gemini), ...limits("Claude/GPT", claude)]);
    const open = (windows: Array<number | undefined>) => windows.length > 0 && !windows.includes(100) && !windows.includes(undefined);
    expect(recovered.has("gemini")).toBe(open(gemini));
    expect(recovered.has("claude-gpt")).toBe(open(claude));
    expect(recovered.has(undefined)).toBe(open(gemini) && open(claude));
  }));
});

it("cancels the recovered pool's timer without publishing a second expiry", () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const changed = vi.fn();
  const holds = new AcpQuotaHolds(changed);
  const backend = "acp:antigravity";
  try {
    holds.record(backend, undefined, 10, undefined, "gemini");
    holds.record(backend, undefined, 20, undefined, "claude-gpt");
    const observed = holds.snapshot(backend, undefined);
    changed.mockClear();
    holds.clear(backend, undefined, observed.filter(row => row.pool === "gemini"));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(10);
    expect(changed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(holds.until(backend, undefined)).toBeUndefined();
  } finally {
    holds.close();
    vi.useRealTimers();
  }
});

it("publishes a sibling's durable clear while an owner with a restored hold is idle", () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  let raw: string | undefined;
  const storage = {
    read: () => raw,
    update: (fn: (previous: string | undefined) => string | undefined) => { raw = fn(raw) ?? raw; },
  };
  const writer = new AcpQuotaHolds(() => {}, storage);
  const changed = vi.fn();
  const reader = new AcpQuotaHolds(changed, storage);
  const backend = "acp:antigravity";
  try {
    writer.record(backend, undefined, 7 * 86_400_000, undefined, "gemini");
    reader.restore();
    writer.clear(backend, undefined, writer.snapshot(backend, undefined));
    vi.advanceTimersByTime(60_000);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ backend, account: undefined, entered: false });
    expect(reader.until(backend, undefined)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    writer.close();
    reader.close();
    vi.useRealTimers();
  }
});

it("keeps a rejection with the same reset until a later usage read confirms recovery", () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const holds = new AcpQuotaHolds(() => {});
  const backend = "acp:antigravity";
  try {
    const deadline = holds.record(backend, undefined, 60_000, undefined, "gemini");
    const before = holds.snapshot(backend, undefined);
    holds.record(backend, undefined, 60_000, undefined, "gemini");
    holds.clear(backend, undefined, before);
    expect(holds.until(backend, undefined, "gemini")).toBe(deadline);
    holds.clear(backend, undefined, holds.snapshot(backend, undefined));
    expect(holds.until(backend, undefined, "gemini")).toBeUndefined();
  } finally {
    holds.close();
    vi.useRealTimers();
  }
});
