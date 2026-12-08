// Routes into Settings from outside it (the ⌘K palette's results, App's deep
// links) against the unsaved-changes prompt. The promise: the newest request
// wins. A request that would leave unsaved Federation edits asks first; one
// that stays on the page showing drops any question still open, so answering
// it later never carries the operator to a page they have since moved past.
import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SettingsScreen } from "../SettingsScreen";
import type { SettingsOpenRequest } from "../settings-search";
import type { DesktopSettingsState } from "../useDesktopSettings";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";

type Page = "federation" | "general";
type Op =
  | { kind: "request"; page: Page; reveal: boolean }
  | { kind: "section"; page: Page }
  | { kind: "edit" }
  | { kind: "discard" }
  | { kind: "keep" };

const QUIT = "Confirm quit when threads or terminals are active";
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("request" as const), page: fc.constantFrom<Page>("federation", "general"), reveal: fc.boolean() }),
  fc.record({ kind: fc.constant("section" as const), page: fc.constantFrom<Page>("federation", "general") }),
  fc.constant({ kind: "edit" as const }),
  fc.constant({ kind: "discard" as const }),
  fc.constant({ kind: "keep" as const }),
);

function settingsState(): DesktopSettingsState {
  const snapshot = createSettingsSnapshot();
  return {
    clearSecret: vi.fn(async () => true), composerImplementation: snapshot.experimental.chatReplyComposer.value,
    loading: false, refresh: vi.fn(async () => undefined), replaceSecret: vi.fn(async () => true), saving: false,
    snapshot, writeConfig: vi.fn(async () => true), writeConfigWithSnapshot: vi.fn(async () => snapshot),
  };
}

async function replay(ops: Op[]) {
  const settings = settingsState();
  let id = 0;
  let props: { initialSection?: Page; openRequest?: SettingsOpenRequest } = { initialSection: "federation" };
  const view = () => <SettingsScreen settings={settings} onClose={() => undefined} {...props} />;
  const { rerender, unmount } = render(view());
  // Model.
  let page: Page = "federation";
  let dirty = false;
  let pending: Page | undefined;
  const log: string[] = [];
  const check = async (label: string) => {
    await waitFor(() => {
      expect({ label, prompt: screen.queryByRole("alertdialog") !== null }).toEqual({ label, prompt: pending !== undefined });
      expect({ label, page: screen.queryByLabelText("Instance name") ? "federation" : screen.queryByRole("switch", { name: QUIT }) ? "general" : "?" })
        .toEqual({ label, page });
    });
    if (page === "federation") {
      expect({ label, value: (screen.getByLabelText("Instance name") as HTMLInputElement).value }).toEqual({ label, value: dirty ? "Edited" : "" });
    }
  };
  try {
    await check("start");
    for (const [step, cmd] of ops.entries()) {
      const label = `${step}: ${JSON.stringify(cmd)} | ${log.join(" ")}`;
      if (cmd.kind === "request" || cmd.kind === "section") {
        id += 1;
        const before = props;
        props = cmd.kind === "request"
          ? {
              initialSection: cmd.page,
              openRequest: {
                id,
                ...(cmd.reveal
                  ? { reveal: cmd.page === "general"
                      ? { kind: "field" as const, label: QUIT, sectionSlug: "quit-confirmation" }
                      : { kind: "field" as const, label: "Instance name", sectionSlug: "configuration" } }
                  : {}),
              },
            }
          : { initialSection: cmd.page };
        // App's openSettingsSection keeps the same section and clears the
        // request; with no change at all React re-runs nothing.
        rerender(view());
        // Settings follows only a change: a repeated deep link to the same
        // section re-renders nothing, as in App.
        const changed = before.initialSection !== props.initialSection
          || before.openRequest !== props.openRequest;
        if (!changed) { /* nothing re-runs */ }
        else if (cmd.page === page) pending = undefined;
        else if (dirty) pending = cmd.page;
        else page = cmd.page;
      } else if (cmd.kind === "edit") {
        if (page !== "federation" || pending) continue;
        fireEvent.change(screen.getByLabelText("Instance name"), { target: { value: "Edited" } });
        dirty = true;
      } else {
        if (!pending) continue;
        const dialog = screen.getByRole("alertdialog");
        fireEvent.click(within(dialog).getByRole("button", { name: cmd.kind === "discard" ? "Discard changes" : "Keep editing" }));
        if (cmd.kind === "discard") {
          page = pending;
          dirty = false;
        }
        pending = undefined;
      }
      log.push(cmd.kind === "request" || cmd.kind === "section" ? `${cmd.kind}:${cmd.page}` : cmd.kind);
      await check(label);
    }
  } finally {
    unmount();
  }
}

// Shrunk from the property before the fix: a deep link to General asked about
// the Federation edits, then a palette result on Federation stayed put, and the
// prompt stayed open pointing at General.
it("drops the prompt when a newer request stays on the page", () => replay([
  { kind: "edit" },
  { kind: "section", page: "general" },
  { kind: "request", page: "federation", reveal: false },
  { kind: "edit" },
  { kind: "section", page: "federation" },
]));

it("follows the newest request around the unsaved prompt", async () => {
  // Raise numRuns locally to search wider (300 runs took about 20 s).
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 3, maxLength: 10 }), replay), {
    numRuns: 5,
  });
});
