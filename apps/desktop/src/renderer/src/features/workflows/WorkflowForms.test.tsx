import { cleanup, fireEvent, render, screen } from "../../test/phase-probes";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkflowPreview } from "@pwragent/shared/workflow-setup";
import * as navigation from "../../lib/useNavigationQueryResource";
import type { DesktopApi } from "../../lib/desktop-api";
import { WorkflowBrowser } from "./WorkflowBrowser";
import { SetupForm } from "./WorkflowForms";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("retains the operator draft when the owner returns a newer Agent revision", () => {
  const setup: WorkflowPreview = {
    scope: "agent", revision: 2, version: 1, history: [], valid: true, missing: [],
    schema: { size: { type: "integer", label: "Batch size", default: 1 } },
    values: { size: 2 }, effective: { size: 2 },
    availability: { schedule: false, scriptPins: false, turn_completed: false },
  };
  const save = vi.fn(async () => undefined);
  const { rerender } = render(<SetupForm setup={setup} save={save} busy={false} />);
  const control = screen.getByLabelText("Batch size") as HTMLInputElement;
  fireEvent.change(control, { target: { value: "0" } });
  const next = { ...setup, revision: 3, values: { size: 4 }, effective: { size: 4 } };
  rerender(<SetupForm setup={next} save={save} busy={false} />);
  expect(control.value).toBe("0");
  const submit = screen.getByRole("button", { name: "Save setup" });
  fireEvent.click(submit);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Keep edits on revision 3" }));
  fireEvent.click(submit);
  expect(save).toHaveBeenCalledWith({ action: "patch", revision: 3, values: { size: 0 } });
});

it("locks setup inputs while a submitted draft is being saved or previewed", () => {
  const setup: WorkflowPreview = {
    scope: "agent", revision: 0, version: 1, history: [], valid: true, missing: [],
    schema: { size: { type: "integer", label: "Batch size" }, live: { type: "boolean", label: "Live" } },
    values: {}, effective: {},
    availability: { schedule: false, scriptPins: false, turn_completed: false },
  };
  const save = vi.fn(async () => undefined);
  const { rerender } = render(<SetupForm setup={setup} save={save} busy={false} />);
  for (const busy of [true, false]) {
    rerender(<SetupForm setup={setup} save={save} busy={busy} />);
    for (const label of ["Batch size", "Live"]) {
      expect(screen.getByLabelText(label).matches(":disabled")).toBe(busy);
    }
  }
});

it("offers Agent search even on short continuation pages and refreshes the inventory", () => {
  const refresh = vi.fn(async () => {});
  const hook = vi.spyOn(navigation, "useNavigationQueryResource").mockReturnValue({
    state: { page: { entries: [], nextCursor: "more" } },
    loading: false, refresh, loadMore: vi.fn(),
  } as unknown as ReturnType<typeof navigation.useNavigationQueryResource>);
  const desktopApi = { getNavigationQueryPage: vi.fn() } as unknown as DesktopApi;
  render(<WorkflowBrowser desktopApi={desktopApi} request={() => new Promise(() => {})} threads={[]} />);
  fireEvent.change(screen.getByLabelText("Find local Agent"), { target: { value: "Orchard" } });
  expect(hook.mock.lastCall?.[0].request?.query).toMatchObject({ filter: "Orchard" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(refresh).toHaveBeenCalledOnce();
});
