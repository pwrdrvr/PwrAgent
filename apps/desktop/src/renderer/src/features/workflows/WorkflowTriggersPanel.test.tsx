import { afterEach, expect, it, vi } from "vitest";
import type { WorkflowPreview } from "@pwragent/shared/workflow-setup";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { act, cleanup, fireEvent, render, screen, within } from "../../test/phase-probes";
import { chooseSelectOption } from "../../test/select";
import { SetupForm, TriggerForm } from "./WorkflowForms";

afterEach(cleanup);

const graph: WorkflowGraph = {
  slug: "triage", id: "triage", version: 2, inputs: {}, nodes: [], edges: [],
  limits: { maxStepsPerRun: 1, maxIterations: 1 },
};
const setup: WorkflowPreview = {
  version: 2, revision: 3, scope: "agent", valid: true, schema: {}, missing: [], effective: {}, values: {}, history: [],
  availability: { schedule: true, forge: true, turn_completed: true, inbound_message: true, events: true, scriptPins: true },
  binding: { kind: "forge", enabled: true, event: "ci-failure", scope: "only", projects: ["/app"], input: {} },
  triggers: [{ kind: "turn_completed", turnId: "prior", input: {}, enabled: true }],
};
const click = (name: string) => fireEvent.click(screen.getByText(name));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it("only commits the ordered rules that the owner validated, without replacing the primary binding", async () => {
  const save = vi.fn(async () => setup);
  render(<TriggerForm setup={setup} save={save} busy={false} graph={graph} run={vi.fn()} />);
  click("Edit event rules");
  click("Add event rule");
  const submit = screen.getByText("Save event rules") as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByRole("switch", { name: "Enable rule 2" }));
  click("Validate rules");
  await screen.findByText("Rules validated.");
  const triggers = [...setup.triggers!, { kind: "event", eventName: "webhook", enabled: true, input: {}, cooldownMs: 0 }];
  expect(save.mock.calls).toEqual([[{ action: "preview", revision: 3, triggers }]]);
  click("Move rule 2 up");
  expect(submit.disabled).toBe(true);
  click("Validate rules");
  await screen.findByText("Rules validated.");
  await act(async () => click("Save event rules"));
  expect(save).toHaveBeenLastCalledWith({ action: "bind_events", revision: 3, triggers: triggers.reverse() });
});

it("edits a weekly schedule without changing its days or requiring JSON", async () => {
  const save = vi.fn(async () => setup);
  const schedule = { kind: "weekly", daysOfWeek: ["tuesday", "friday"], timeOfDay: { hour: 9, minute: 0 } } as const;
  render(<TriggerForm setup={{ ...setup, binding: { kind: "schedule", enabled: true, input: {},
    schedule: { ...schedule, daysOfWeek: [...schedule.daysOfWeek] } } }} save={save} busy={false} graph={graph} run={vi.fn()} />);
  change("Local time", "09:35");
  await act(async () => click("Replace trigger"));
  expect(save).toHaveBeenCalledWith({ action: "bind", revision: 3, binding: {
    kind: "schedule", enabled: true, input: {}, schedule: { ...schedule, timeOfDay: { hour: 9, minute: 35 } },
  } });
  chooseSelectOption(screen.getByLabelText("Schedule format"), "Weekdays");
});

it("uses nested controls for run and Forge arrays, keeping incomplete numbers out of requests", async () => {
  const run = vi.fn();
  const props = { setup, busy: false, save: vi.fn(), graph: { ...graph, inputs: { batches: "array" as const } } };
  render(<TriggerForm {...props} run={run} />);
  const batches = within(screen.getByRole("group", { name: "batches" }));
  fireEvent.click(batches.getByRole("button", { name: "Add item" }));
  chooseSelectOption(batches.getByRole("combobox", { name: "batches 1 type" }), "number");
  const item = batches.getByRole("spinbutton", { name: "batches 1" });
  fireEvent.change(item, { target: { value: "" } });
  click("Run now");
  expect(run).not.toHaveBeenCalled();
  fireEvent.change(item, { target: { value: "1" } });
  click("Run now");
  expect(run).toHaveBeenCalledWith({ batches: [1] });
  cleanup();
  render(<SetupForm {...props} />);
  const fixed = within(screen.getByRole("group", { name: "batches" }));
  fireEvent.click(fixed.getByText("Add item"));
  change("batches 1", "first");
  await act(async () => click("Preview applicability"));
  expect(props.save).toHaveBeenCalledWith(expect.objectContaining({
    action: "preview", binding: { ...setup.binding, input: { batches: ["first"] } },
  }));
});

it("tests an unsaved webhook through a read-only preview and keeps sample data out of validation and binding", async () => {
  const save = vi.fn(async () => ({ ...setup, eventTest: { matched: true, index: 0, inputs: ["issue"] } }));
  render(<TriggerForm setup={{ ...setup, triggers: [] }} graph={{ ...graph, inputs: { issue: "number" } }}
    busy={false} save={save} run={vi.fn()} />);
  click("Edit event rules");
  click("Add event rule");
  click("Add payload field");
  change("Payload field name 1", "issue.id");
  chooseSelectOption(screen.getByLabelText("Type of issue.id"), "number");
  click("Add header filter");
  change("Header filter name 1", "X-Event");
  change("Header value for X-Event", "opened");
  click("Add body filter");
  change("Body filter name 1", "issue.label");
  change("Equals issue.label", "bug");
  chooseSelectOption(screen.getByLabelText("Source for issue"), "Payload path");
  chooseSelectOption(screen.getByLabelText("Choose field for issue"), "issue.id");
  change("Cooldown", "60");
  fireEvent.click(screen.getByRole("switch", { name: "Enable rule 1" }));
  click("Try with example");
  click("Paste example payload");
  change("Example payload JSON", '{"issue":{"id":42,"label":"bug"}}');
  click("Use payload");
  const triggers = [{
    kind: "event", eventName: "webhook", enabled: true, input: {}, cooldownMs: 60000,
    headers: { "X-Event": "opened" }, schema: { "issue.id": "number" },
    match: { where: { "issue.label": "bug" } }, mapping: { issue: "issue.id" },
  }];
  const sample = { eventName: "webhook", headers: { "X-Event": "opened" }, payload: { issue: { id: 42, label: "bug" } } };
  expect(save).not.toHaveBeenCalled();
  await act(async () => click("Test preview"));
  expect(save.mock.calls).toEqual([[{ action: "preview", revision: 3, triggers, sample }]]);
  expect(screen.getByText(/Rule 1 would start/)).toBeTruthy();
  expect(screen.getByText("Save event rules").matches(":disabled")).toBe(true);
  change("Example X-Event", "closed");
  expect(screen.queryByText(/Rule 1 would start/)).toBeNull();
  await act(async () => click("Validate rules"));
  await act(async () => click("Save event rules"));
  expect(save.mock.calls.slice(1)).toEqual([
    [{ action: "preview", revision: 3, triggers }], [{ action: "bind_events", revision: 3, triggers }],
  ]);
});

it("never auto-binds a version and drops validation when the setup revision changes", async () => {
  const saved = { ...setup, triggers: [], priorTriggersVersion: 1, priorTriggers: setup.triggers };
  const save = vi.fn(async () => saved);
  const form = (data: WorkflowPreview) => <TriggerForm setup={data} graph={graph} busy={false} save={save} run={vi.fn()} />;
  const { rerender } = render(form({ ...saved, priorBinding: true }));
  expect(screen.getByText("Copy into v2 as paused").matches(":disabled")).toBe(true);
  rerender(form(saved));
  click("Copy into v2 as paused");
  expect(save).not.toHaveBeenCalled();
  await act(async () => click("Validate rules"));
  expect(save).toHaveBeenCalledWith({ action: "preview", revision: 3, triggers: [{ ...setup.triggers![0], enabled: false }] });
  rerender(form({ ...saved, revision: 4 }));
  expect(screen.getByText("Save event rules").matches(":disabled")).toBe(true);
  click("Keep event edits");
  expect(screen.getByText("Save event rules").matches(":disabled")).toBe(true);
  await act(async () => click("Validate rules"));
  expect(screen.getByText("Save event rules").matches(":disabled")).toBe(true);
  expect(save).toHaveBeenCalledTimes(2);
});

it("keeps agent-wide key issuance explicit, scoped and absent from previews, even after a denied call", async () => {
  const secret = "whsec_private";
  const endpoint = vi.fn(async (action: string) => {
    if (action === "rotate") return { enabled: true, url: "http://127.0.0.1:8001/events/abc", signingKey: secret };
    if (action === "disable") throw new Error(secret);
    return { enabled: true };
  });
  const save = vi.fn(async () => setup);
  const renderTab = (visible: boolean) => <TriggerForm {...{ setup, graph, visible, endpoint, save }} busy={false} run={vi.fn()} />;
  const { rerender } = render(renderTab(true));
  expect(endpoint).not.toHaveBeenCalled();
  await act(async () => click("Manage signed webhook"));
  click("Rotate signing key");
  expect(endpoint.mock.calls).toEqual([["read"]]);
  await act(async () => click("Create URL and key"));
  expect(document.body.innerHTML).not.toContain(secret);
  click("Reveal key");
  expect(screen.getByText(secret)).toBeTruthy();
  click("Edit event rules");
  click("Add event rule");
  await act(async () => click("Validate rules"));
  expect(JSON.stringify(save.mock.calls)).not.toContain(secret);
  rerender(renderTab(false));
  rerender(renderTab(true));
  expect(document.body.innerHTML).not.toContain(secret);
  await act(async () => click("Manage signed webhook"));
  click("Disable webhook");
  await act(async () => click("Confirm disable"));
  expect(endpoint.mock.calls).toEqual([["read"], ["rotate"], ["read"], ["disable"]]);
  expect(document.body.innerHTML).not.toContain(secret);
  expect(screen.getByText(/owner declined/)).toBeTruthy();
});
