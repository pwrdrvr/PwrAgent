import { describe, expect, it, vi } from "vitest";
import { describeSendDelivery, resolveEnterDelivery } from "../steer-shortcut";

vi.mock("../../../lib/desktop-api", () => ({
  getDesktopApi: () => ({ platform: "darwin" }),
}));

const flags = [false, true];
const states = flags.flatMap((preferSteer) =>
  flags.flatMap((canSteer) => flags.map((accel) => ({ accel, canSteer, preferSteer }))));

describe("Enter while a turn runs", () => {
  it.each(states)(
    "keeps one key for queueing: prefer=$preferSteer can=$canSteer accel=$accel",
    ({ accel, canSteer, preferSteer }) => {
      const delivery = resolveEnterDelivery({ accel, canSteer, preferSteer });
      // The key that queues is plain Enter by default and the accelerator under
      // the preference. It queues whether or not the turn can take a steer.
      if (accel === preferSteer) expect(delivery).toBe("queue");
      // Under the preference plain Enter never attempts a steer that would fail.
      if (preferSteer && !canSteer) expect(delivery).toBe("queue");
      if (canSteer && accel !== preferSteer) expect(delivery).toBe("steer");
    },
  );

  // A steer cannot be taken back, so neither key may guess at the setting.
  it.each(flags.flatMap((canSteer) => flags.map((accel) => ({ accel, canSteer }))))(
    "queues until the setting loads: can=$canSteer accel=$accel",
    ({ accel, canSteer }) => {
      expect(resolveEnterDelivery({ accel, canSteer, preferSteer: undefined })).toBe("queue");
      expect(describeSendDelivery({ canSteer, preferSteer: undefined, steerFirst: false })).toBeUndefined();
    },
  );

  it.each(states.filter((state) => state.accel))(
    "never offers a steer key that queues: prefer=$preferSteer can=$canSteer",
    ({ canSteer, preferSteer }) => {
      const steerFirst = preferSteer && canSteer;
      const hint = describeSendDelivery({
        canSteer,
        preferSteer,
        steerFirst,
        steerBlockedReason: canSteer ? undefined : "Kimi can't take messages mid-turn",
      });
      const accelerator = resolveEnterDelivery({ accel: true, canSteer: steerFirst, preferSteer });
      if (hint?.includes("to steer it in")) expect(accelerator).toBe("steer");
      if (hint?.includes("to queue after it")) expect(accelerator).toBe("queue");
      if (preferSteer && !canSteer) {
        expect(hint).toBe("Queue after this turn · Kimi can't take messages mid-turn");
      }
    },
  );
});
