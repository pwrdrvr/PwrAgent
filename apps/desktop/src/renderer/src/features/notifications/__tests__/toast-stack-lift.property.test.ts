import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { toastStackLift } from "../useToastStackLift";

describe("toastStackLift", () => {
  it("leaves 8px between the lowest card and the tray, and never lowers the stack", () => {
    fc.assert(fc.property(
      fc.integer({ min: 400, max: 2_000 }),
      fc.integer({ min: 0, max: 2_000 }),
      fc.integer({ min: 0, max: 40 }),
      (viewportHeight, trayTop, edge) => {
        const lift = toastStackLift({ trayTop, viewportHeight, edge });
        const stackBottom = viewportHeight - edge - lift;
        expect(lift).toBeGreaterThanOrEqual(0);
        expect(stackBottom).toBeLessThanOrEqual(trayTop - 8);
        if (lift > 0) expect(stackBottom).toBe(trayTop - 8);
      },
    ));
    expect(toastStackLift({ trayTop: undefined, viewportHeight: 800, edge: 16 })).toBe(0);
  });
});
