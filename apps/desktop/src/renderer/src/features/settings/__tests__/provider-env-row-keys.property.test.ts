import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { appendRowKeys, displayRowKeys, removeRowKey } from "../provider-env-row-keys";

/**
 * Replays what the editor does to its rows: add one, add a preset's rows,
 * remove one, Discard (back to the saved rows) and a save from another window
 * while nothing is edited (a new saved row count). Model: an identity per
 * row. Promises: every rendered key is unique, and adding or removing rows
 * keeps the key of every row that stays.
 */
type Command =
  | { kind: "add"; count: number }
  | { kind: "remove"; at: number }
  | { kind: "discard"; savedRows: number }
  | { kind: "savedElsewhere"; savedRows: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("add" as const), count: fc.integer({ min: 1, max: 3 }) }),
  fc.record({ kind: fc.constant("remove" as const), at: fc.nat({ max: 7 }) }),
  fc.record({ kind: fc.constant("discard" as const), savedRows: fc.nat({ max: 5 }) }),
  fc.record({ kind: fc.constant("savedElsewhere" as const), savedRows: fc.nat({ max: 5 }) }),
);

function replay(initialRows: number, commands: readonly Command[]): void {
  let stored: string[] = [];
  let next = 0;
  let rows = initialRows;
  let identities = Array.from({ length: rows }, (_, index) => `saved-${index}`);
  let keyOf = new Map<string, string>();
  const check = (step: number, label: string, mustKeep: boolean) => {
    const keys = displayRowKeys(stored, rows);
    expect({ step, label, length: keys.length, unique: new Set(keys).size }).toEqual({ step, label, length: rows, unique: rows });
    const nextKeyOf = new Map(identities.map((identity, index) => [identity, keys[index]]));
    if (mustKeep) {
      for (const [identity, key] of nextKeyOf) {
        if (keyOf.has(identity)) expect({ step, label, identity, key }).toEqual({ step, label, identity, key: keyOf.get(identity) });
      }
    }
    keyOf = nextKeyOf;
  };
  check(-1, "initial", false);
  for (const [step, cmd] of commands.entries()) {
    const current = displayRowKeys(stored, rows);
    if (cmd.kind === "add") {
      stored = appendRowKeys(current, cmd.count, () => `new-${next++}`);
      identities = [...identities, ...Array.from({ length: cmd.count }, (_, index) => `added-${step}-${index}`)];
      rows += cmd.count;
      check(step, "add", true);
    } else if (cmd.kind === "remove") {
      if (rows === 0) continue;
      const at = cmd.at % rows;
      stored = removeRowKey(current, at);
      identities = identities.filter((_, index) => index !== at);
      rows -= 1;
      check(step, "remove", true);
    } else if (cmd.kind === "discard") {
      // The editor resets its stored keys when it discards.
      stored = [];
      rows = cmd.savedRows;
      identities = Array.from({ length: rows }, (_, index) => `discarded-${step}-${index}`);
      check(step, "discard", false);
    } else {
      // Another window saved: the stored keys stay, the row count changes.
      rows = cmd.savedRows;
      identities = Array.from({ length: rows }, (_, index) => `elsewhere-${step}-${index}`);
      check(step, "savedElsewhere", false);
    }
  }
}

describe("environment editor row keys", () => {
  it("keeps keys unique, and keeps a row's key while other rows come and go", () => {
    fc.assert(fc.property(
      fc.nat({ max: 5 }),
      fc.array(command, { minLength: 1, maxLength: 16, size: "max" }),
      replay,
    ), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });

  // Shrunk from the model: removing the first row stored the second row's
  // position key, and a save from elsewhere brought back two rows that
  // both rendered as `row-1`.
  it("never repeats a key when the row count changes under stored keys", () => {
    replay(2, [{ kind: "remove", at: 0 }, { kind: "savedElsewhere", savedRows: 2 }]);
  });
});
