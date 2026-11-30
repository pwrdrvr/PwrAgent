import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { AcpQuotaHolds } from "../acp/acp-quota-holds";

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
