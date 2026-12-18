import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryReturnState } from "@pwragent/shared/factory-settings-return";
import { FactoryReturnBar } from "../FactoryReturnBar";

afterEach(cleanup);

/**
 * The promise: once every IPC reply has arrived, the Settings bar shows the
 * place main still holds, and nothing when main holds none. A Back or Stay
 * click must not come back from a read that was already in flight.
 *
 * Main is modelled by its contract (`main/shell/factory-settings-return.ts`):
 * `begin` holds a place, Back and Stay drop it. Electron answers invokes in
 * the order they were sent, so main handles each call when it is sent and the
 * replies arrive in that order, one `deliver` at a time.
 */
type Command =
  | { kind: "focus" }
  | { kind: "connect"; place: 0 | 1 }
  | { kind: "deliver" }
  | { kind: "back" }
  | { kind: "stay" };

const PLACES: readonly FactoryReturnState[] = [
  { projectKey: "directory:/work/acme-app", projectLabel: "acme-app", view: "backlog", tracker: "linear" },
  { projectKey: "directory:/work/acme-app", projectLabel: "acme-app", view: "queue", tracker: "github" },
];

function harness() {
  let held: FactoryReturnState | null = null;
  const replies: Array<() => void> = [];
  let reroute: (() => void) | undefined;
  function invoke<T>(handle: () => T): Promise<T> {
    const value = handle();
    return new Promise<T>((resolve) => {
      replies.push(() => resolve(value));
    });
  }
  const api = {
    readFactorySettingsReturn: () => invoke(() => (held ? { ...held } : null)),
    completeFactorySettingsReturn: (_returnToFactory: boolean) => invoke(() => {
      held = null;
    }),
    onOpenSettingsRequested: (listener: () => void) => {
      reroute = listener;
      return () => {
        reroute = undefined;
      };
    },
  };
  return {
    api,
    held: () => held,
    pending: () => replies.length,
    async deliver() {
      const reply = replies.shift();
      if (!reply) return;
      await act(async () => {
        reply();
      });
    },
    connect(place: FactoryReturnState) {
      // Factory's Connect: main holds the place, then re-routes Settings.
      held = { ...place };
      act(() => {
        reroute?.();
      });
    },
  };
}

async function replay(commands: readonly Command[]) {
  const main = harness();
  render(<FactoryReturnBar desktopApi={main.api as never} />);
  try {
    for (const cmd of commands) {
      if (cmd.kind === "focus") {
        act(() => {
          window.dispatchEvent(new Event("focus"));
        });
      } else if (cmd.kind === "connect") {
        main.connect(PLACES[cmd.place]!);
      } else if (cmd.kind === "deliver") {
        await main.deliver();
      } else {
        const name = cmd.kind === "back" ? /Back to Factory/ : "Stay in Settings";
        const button = screen.queryByRole("button", { name });
        if (button) {
          act(() => {
            fireEvent.click(button);
          });
        }
      }
    }
    while (main.pending() > 0) await main.deliver();
    const bar = screen.queryByTestId("settings-factory-return");
    const shown = bar ? (bar.textContent?.includes("Queue") ? "queue" : "backlog") : null;
    expect({ shown }).toEqual({ shown: main.held()?.view ?? null });
  } finally {
    cleanup();
  }
}

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.constant({ kind: "focus" as const }),
  fc.record({ kind: fc.constant("connect" as const), place: fc.constantFrom(0 as const, 1 as const) }),
  fc.constant({ kind: "deliver" as const }),
  fc.constant({ kind: "back" as const }),
  fc.constant({ kind: "stay" as const }),
);

describe("Settings Back to Factory bar model (I5)", () => {
  // Shrunk counterexample: clicking into the main window fires focus, whose
  // read is still in flight when Back drops the place. (The first deliver
  // answers the read the bar makes on mount; the second answers Connect's.) The late reply put the
  // bar back for a place main had already handed to Factory.
  it("keeps the bar closed when a read sent before Back replies after it", () =>
    replay([
      { kind: "connect", place: 0 },
      { kind: "deliver" },
      { kind: "deliver" },
      { kind: "focus" },
      { kind: "back" },
    ]));

  it("keeps the bar closed when a read sent before Stay replies after it", () =>
    replay([
      { kind: "connect", place: 1 },
      { kind: "deliver" },
      { kind: "deliver" },
      { kind: "focus" },
      { kind: "stay" },
    ]));

  it("shows the newer place when Connect re-routes after Back", () =>
    replay([
      { kind: "connect", place: 0 },
      { kind: "deliver" },
      { kind: "deliver" },
      { kind: "back" },
      { kind: "connect", place: 1 },
    ]));

  it("agrees with main's held place once replies settle", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 12 }), replay),
      { numRuns: 5 },
    );
  });
});
