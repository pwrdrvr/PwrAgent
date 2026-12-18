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

it("uses current preview grants and incomplete readback without losing a draft", async () => {
  const connectors = (state: "selected" | "not_selected") => [{
    nodeIds: ["load"], slug: "check", version: 1, revision: "b".repeat(64),
    grants: [{ connectionId: "local", toolName: "read_probe", schemaRevision: "script-v1:" + "a".repeat(64), state }],
  }];
  const setup: WorkflowPreview = {
    scope: "agent", revision: 1, version: 2, history: [], valid: true, missing: [],
    schema: { size: { type: "integer", label: "Batch size" } }, values: {}, effective: {},
    availability: { schedule: false, scriptPins: true, turn_completed: false }, connectors: connectors("selected"),
  };
  const save = vi.fn().mockResolvedValueOnce({ ...setup, connectors: connectors("not_selected") })
    .mockResolvedValueOnce({ ...setup, connectors: undefined, connectorsUnavailable: true });
  const { rerender } = render(<SetupForm setup={setup} save={save} busy={false} />);
  const input = screen.getByLabelText("Batch size") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "4" } });
  const preview = screen.getByRole("button", { name: "Preview" });
  fireEvent.click(preview);
  expect(await screen.findByText("Not selected for Agent")).toBeTruthy();
  fireEvent.change(input, { target: { value: "5" } });
  expect(screen.getByText("Not selected for Agent")).toBeTruthy();
  fireEvent.click(preview);
  expect(await screen.findByText(/Couldn’t read all pinned scripts/)).toBeTruthy();
  expect(screen.queryByText("Selected for Agent")).toBeNull();
  // Selection may change without an edit to this workflow's setup.
  rerender(<SetupForm setup={{ ...setup }} save={save} busy={false} />);
  expect(screen.getByText("Selected for Agent")).toBeTruthy();
  expect(input.value).toBe("5");
});

it("shows the exact saved connector pin without claiming approval or changing a setup draft", () => {
  const grant = { connectionId: "local", toolName: "read_probe", schemaRevision: "script-v1:" + "a".repeat(64) };
  const setup: WorkflowPreview = {
    scope: "agent", revision: 1, version: 2, history: [], valid: true, missing: [],
    schema: { size: { type: "integer", label: "Batch size" } }, values: {}, effective: {},
    availability: { schedule: false, scriptPins: true, turn_completed: false },
  };
  const save = vi.fn();
  const open = vi.fn();
  const form = (state: "selected" | "not_selected" | "role_denied") => <SetupForm save={save} busy={false} onOpenAgent={open}
    setup={{ ...setup, connectors: [{ nodeIds: ["load"], slug: "check", version: 1, revision: "b".repeat(64),
      grants: [{ ...grant, state }] }] }} />;
  const { rerender } = render(form("selected"));
  expect(screen.getByText(/Automatic runs and desktop runs/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open Agent thread" }));
  expect(open).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByLabelText("Batch size"), { target: { value: "3" } });
  fireEvent.click(screen.getByText("local · read_probe"));
  expect(screen.getByText(grant.schemaRevision)).toBeTruthy();
  rerender(form("not_selected"));
  expect(screen.getByText("Not selected for Agent")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open Agent thread" }).matches(":disabled")).toBe(true);
  rerender(form("role_denied"));
  expect(screen.getByText("Blocked by role")).toBeTruthy();
  expect((screen.getByLabelText("Batch size") as HTMLInputElement).value).toBe("3");
  expect(save).not.toHaveBeenCalled();
});
