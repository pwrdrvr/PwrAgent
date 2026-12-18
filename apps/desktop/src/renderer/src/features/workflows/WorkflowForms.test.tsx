import { act, cleanup, fireEvent, render, screen } from "../../test/phase-probes";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkflowPreview } from "@pwragent/shared/workflow-setup";
import * as navigation from "../../lib/useNavigationQueryResource";
import type { DesktopApi } from "../../lib/desktop-api";
import { WorkflowBrowser } from "./WorkflowBrowser";
import { SetupForm, TriggerForm } from "./WorkflowForms";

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

it("pauses the whole workflow when the primary Forge binding has additional event rules", () => {
  const setup: WorkflowPreview = {
    scope: "agent", revision: 2, version: 1, history: [], valid: true, missing: [],
    schema: {}, values: {}, effective: {},
    binding: { kind: "forge", event: "ci-failure", scope: "all", enabled: true, projects: [], input: {} },
    triggers: [{ kind: "turn_completed", turnId: "turn", enabled: true, input: {} }],
    availability: { schedule: false, scriptPins: true, turn_completed: true },
  };
  const save = vi.fn(async () => setup);
  render(<SetupForm setup={setup} save={save} busy={false} />);
  fireEvent.click(screen.getByText("Pause workflow"));
  expect(save).toHaveBeenCalledWith({ action: "pause_all", revision: 2 });
});

it("keeps either trigger draft saveable by locking the other editor until save or discard", () => {
  const setup: WorkflowPreview = {
    scope: "agent", revision: 2, version: 1, history: [], valid: true, missing: [],
    schema: {}, values: {}, effective: {},
    availability: { schedule: true, scriptPins: true, turn_completed: true, inbound_message: true },
  };
  render(<TriggerForm setup={setup} save={vi.fn()} busy={false} run={vi.fn()} graph={{
    slug: "inspect", id: "inspect", version: 1, inputs: { count: "number" }, nodes: [], edges: [],
    limits: { maxStepsPerRun: 1, maxIterations: 1 },
  }} />);
  fireEvent.click(screen.getByText("Edit event rules"));
  const interval = screen.getByLabelText("Repeat interval");
  const add = screen.getByText("Add message rule");
  fireEvent.change(interval, { target: { value: "2" } });
  expect(add.matches(":disabled")).toBe(true);
  expect(screen.getByLabelText("Event rules JSON").matches(":disabled")).toBe(true);
  expect(screen.getByText("Enable trigger").matches(":disabled")).toBe(false);
  fireEvent.click(screen.getByText("Discard trigger edits"));
  fireEvent.click(add);
  expect(interval.matches(":disabled")).toBe(true);
  expect(screen.getByLabelText("count").matches(":disabled")).toBe(true);
  expect(screen.getByText("Validate rules").matches(":disabled")).toBe(false);
  fireEvent.click(screen.getByText("Discard event edits"));
  expect(interval.matches(":disabled")).toBe(false);
});

it("validates exactly the saved opt-in message rule and invalidates preview on edit", async () => {
  const setup: WorkflowPreview = {
    scope: "agent", revision: 2, version: 1, history: [], valid: true, missing: [],
    schema: {}, values: {}, effective: {},
    availability: { schedule: false, scriptPins: true, turn_completed: true, inbound_message: true },
  };
  const save = vi.fn(async () => setup);
  render(<TriggerForm setup={setup} save={save} busy={false} run={vi.fn()} graph={{
    slug: "inspect", id: "inspect", version: 1, inputs: {}, nodes: [], edges: [],
    limits: { maxStepsPerRun: 1, maxIterations: 1 },
  }} />);
  fireEvent.click(screen.getByText("Edit event rules"));
  fireEvent.click(screen.getByText("Add message rule"));
  const enable = screen.getByRole("switch", { name: "Enable rule 1" });
  expect(enable.getAttribute("aria-checked")).toBe("false");
  fireEvent.change(screen.getByLabelText("Cooldown"), { target: { value: "1.25" } });
  fireEvent.click(enable);
  for (const [name, value] of [["Platform", "telegram"], ["Sender ID", "user"], ["Conversation ID", "room"]]) {
    fireEvent.change(screen.getByLabelText(name!), { target: { value } });
  }
  const json = screen.getByLabelText("Event rules JSON") as HTMLTextAreaElement;
  const valid = json.value;
  fireEvent.change(json, { target: { value: valid.slice(0, -1) } });
  expect(json.getAttribute("aria-invalid")).toBe("true");
  const sender = screen.getByLabelText("Sender ID") as HTMLInputElement;
  expect(sender.matches(":disabled")).toBe(true);
  expect(sender.value).toBe("user");
  fireEvent.change(json, { target: { value: valid } });
  const validate = screen.getByText("Validate rules");
  const submit = screen.getByText("Save event rules") as HTMLButtonElement;
  fireEvent.click(validate);
  await screen.findByText("Rules validated.");
  fireEvent.change(screen.getByLabelText("Message prefix (optional)"), { target: { value: "check" } });
  expect(submit.disabled).toBe(true);
  fireEvent.click(validate);
  await screen.findByText("Rules validated.");
  fireEvent.click(submit);
  await screen.findByText("Add message rule");
  expect(save).toHaveBeenLastCalledWith({ action: "bind_events", revision: 2, triggers: [
    { kind: "inbound_message", enabled: true, platform: "telegram", actorId: "user", conversationId: "room",
      prefix: "check", cooldownMs: 1250, input: {} },
  ] });
});

it("only clears saved values after confirmation for the displayed revision", async () => {
  const setup: WorkflowPreview = {
    scope: "agent", revision: 2, version: 1, history: [], valid: true, missing: [],
    schema: {}, values: {}, effective: {}, availability: { schedule: false, scriptPins: false, turn_completed: false },
  };
  const save = vi.fn(async () => setup);
  const form = (revision: number) => <SetupForm setup={{ ...setup, revision }} save={save} busy={false} />;
  const { rerender } = render(form(2));
  fireEvent.click(screen.getByText("Reset setup and remove trigger"));
  const reset = screen.getByText("Reset and remove trigger");
  fireEvent.click(reset);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(reset);
  rerender(form(3));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(reset);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Confirm reset" })); });
  expect(save).toHaveBeenCalledExactlyOnceWith({ action: "reset", revision: 3, values: {} });
});
