import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import fc from "fast-check";
import { afterEach, expect, it } from "vitest";
import { currentLocalMainOperatorFocusWebContents, publishOperatorFocus, readOperatorFocus, recordOperatorWindowFocus, resetOperatorFocusRegistry } from "../shell/native-voice/operator-focus-registry";

afterEach(resetOperatorFocusRegistry);

function contents(id: number, isDestroyed = () => false) {
  return Object.assign(new EventEmitter(), { id, isDestroyed }) as unknown as WebContents;
}

it("reads the active selection without probing unrelated windows", () => {
  let probes = 0;
  for (let id = 1; id <= 8; id++) {
    const window = contents(id, () => { probes++; return false; });
    recordOperatorWindowFocus(window, "main");
    publishOperatorFocus({ webContents: window, focus: { view: "thread", lens: String(id) } });
  }
  probes = 0;
  expect(readOperatorFocus()?.focus.lens).toBe("8");
  expect(probes).toBeLessThanOrEqual(1);
});

it("follows activation order across updates, destruction and replacement windows", () => {
  const command = fc.tuple(fc.constantFrom("focus", "publish", "close"), fc.integer({ min: 0, max: 5 }));
  fc.assert(fc.property(fc.array(command, { minLength: 1, maxLength: 40, size: "max" }), (steps) => {
    resetOperatorFocusRegistry();
    let sequence = 0;
    const slots = Array.from({ length: 6 }, (_, i) => ({ window: contents(++sequence), order: 0, label: "", factory: i === 0 }));
    for (const [operation, slot] of steps) {
      const entry = slots[slot]!;
      sequence++;
      if (operation === "focus") {
        recordOperatorWindowFocus(entry.window, entry.factory ? "factory" : "main");
        entry.order = sequence;
      } else if (operation === "publish") {
        entry.label = String(sequence);
        publishOperatorFocus({ webContents: entry.window, focus: entry.factory
          ? { view: "factory", factory: { mode: "board", projectKey: entry.label } }
          : { view: "thread", lens: entry.label } });
      } else {
        entry.window.emit("destroyed");
        entry.window = contents(sequence);
        entry.order = 0;
        entry.label = "";
      }
      const ordered = slots.filter((window) => window.order > 0).sort((a, b) => b.order - a.order);
      const focus = readOperatorFocus()?.focus;
      expect(focus?.factory?.projectKey ?? focus?.lens).toBe(ordered[0]?.label || undefined);
      expect(currentLocalMainOperatorFocusWebContents()?.id).toBe(ordered.find((window) => !window.factory)?.window.id);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});
