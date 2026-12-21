import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PersonaDirectory } from "@pwragent/shared/persona-directory";
import { AgentsPanel } from "../PersonaPanels";

const role = {
  id: "role", updatedAt: 42, createdAt: 1, name: "Coordinator", slug: "coordinator", instructionsTemplateId: "private", description: "Triage",
  mode: "singleton", scope: "profile", defaultBackend: "codex", defaultModel: "fixture",
  defaultReasoningEffort: "medium", toolAllowlist: ["role_limit"],
} as const;
const directory: PersonaDirectory = {
  instanceId: "local", machine: "Test", defaults: role, queueDepth: { role: 2 }, backends: [],
  roles: [{ ...role, toolAllowlist: [...role.toolAllowlist] }], projects: [], relationships: [],
  presets: [{ name: "Example", id: "template" }],
  workers: [
    { name: "First", backend: "codex", threadId: "1", status: "idle", roleId: "role",
      grants: ["grant_b", "grant_a"], fullAccess: false },
    { name: "Second", backend: "claude", threadId: "1", status: "idle", agentName: "Other",
      grants: [], fullAccess: true },
    { name: "Third", backend: "codex", threadId: "3", status: "idle", agentName: "Viewer",
      grants: [], fullAccess: false },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(snapshot = directory) {
  const mutate = vi.fn(async () => directory);
  const onOpenThread = vi.fn();
  vi.stubGlobal("pwragent", { readPersonaDirectory: async () => snapshot, mutatePersona: mutate });
  render(<AgentsPanel onOpenThread={onOpenThread} />);
  fireEvent.click(await screen.findByText("Coordinator"));
  return { mutate, onOpenThread };
}

it("keeps Full access, effective grants and role limits separate across backend identities", async () => {
  const { onOpenThread } = await open();
  expect(screen.getByText("Viewer")).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "Agent thread filters" })).toBeNull();
  expect(screen.getByText("Allowlist · 1").closest("header")).toHaveTextContent("Allowlist · 1");
  expect(screen.getByText("Other")).toBeInTheDocument();
  expect(screen.getByText("Effective grants").parentElement?.textContent).toBe("Effective grantsgrant_bgrant_a");
  expect(screen.getByText("role_limit")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Open thread"));
  fireEvent.click(screen.getByText("Other"));
  fireEvent.click(screen.getByText("Open thread"));
  expect(onOpenThread.mock.calls).toEqual([["codex", "1"], ["claude", "1"]]);
});

it("duplicates role defaults without copying identity or authority", async () => {
  const { mutate } = await open();
  fireEvent.click(screen.getByText("Duplicate"));
  expect(screen.getByText("No owner tools")).toBeInTheDocument();
  expect(screen.getByText(/The copy starts with no owner tools/)).toBeInTheDocument();
  const slug = screen.getByLabelText("Slug");
  expect(slug).toHaveValue("coordinator-copy");
  fireEvent.change(slug, { target: { value: "coordinator" } });
  expect(screen.getByRole("button", { name: "Create role" })).toBeDisabled();
  fireEvent.change(slug, { target: { value: "other" } });
  fireEvent.click(screen.getByRole("button", { name: "Create role" }));
  await waitFor(() => expect(mutate).toHaveBeenCalledWith({
    action: "create", definition: {
      name: "Coordinator copy", slug: "other", description: "Triage", scope: "profile", mode: "singleton",
      defaultBackend: "codex", defaultModel: "fixture", defaultReasoningEffort: "medium", toolAllowlist: [],
    },
  }));
});

it("sends the revision presented for confirmation only after explicit narrowing", async () => {
  const { mutate } = await open();
  fireEvent.click(screen.getByText("Revoke…"));
  expect(mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Revoke"));
  await waitFor(() => expect(mutate).toHaveBeenCalledWith({
    action: "revoke", id: role.id, updatedAt: 42, grant: "role_limit",
  }));
});

it.each([
  { tools: undefined, chip: "No role limit", body: "No role limit. Worker permissions still apply." },
  { tools: [], chip: "No owner tools", body: "None. Workers can’t call PwrAgent owner tools." },
  { tools: ["second", "first"], chip: "Allowlist · 2", body: undefined },
])("preserves the owner limit in detail and read-only edit: $chip", async ({ tools, chip, body }) => {
  const { mutate } = await open({ ...directory, roles: [{ ...role, toolAllowlist: tools }] });
  function checkLimit() {
    expect(screen.getByText(chip)).toBeInTheDocument();
    if (body) expect(screen.getByText(body)).toBeInTheDocument();
    else expect(screen.getAllByText(/^(first|second)$/, { selector: "code" }).map((node) => node.textContent)).toEqual(tools);
  }
  checkLimit();
  fireEvent.click(screen.getByText("Edit"));
  checkLimit();
  expect(screen.queryByText("Revoke…")).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("Save"));
  await waitFor(() => expect(mutate).toHaveBeenCalledWith({
    action: "edit", id: role.id, updatedAt: role.updatedAt, name: role.name, description: role.description,
  }));
});

it("starts created roles with an explicit empty list", async () => {
  const { mutate } = await open();
  fireEvent.click(screen.getByText("Create"));
  expect(screen.getByText("No owner tools")).toBeInTheDocument();
  expect(screen.getByText("Add owner tools from the role’s page after creating it.")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Tester" } });
  fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Fixture" } });
  fireEvent.click(screen.getByRole("button", { name: "Create role" }));
  await waitFor(() => expect(mutate).toHaveBeenCalledWith({
    action: "create", definition: expect.objectContaining({ toolAllowlist: [] }),
  }));
});

it("shows only the selected Agent's actual grants, links and access", async () => {
  const worker = { backend: "claude", threadId: "1" } as const;
  const target = { backend: "codex", threadId: "2" } as const;
  const { onOpenThread } = await open({
    ...directory,
    workers: directory.workers.map((item) => item.backend === "claude" ? { ...item, grants: ["effective"] } : item),
    relationships: [
      { worker, kind: "automation", label: "Nightly", target },
      { worker, kind: "workflow", label: "Review" },
    ],
  });
  fireEvent.click(screen.getByText("Other"));
  const detail = within(screen.getByRole("article"));
  expect(detail.getByLabelText("Agent thread")).toBeInTheDocument();
  expect(detail.getByText("Full access")).toBeInTheDocument();
  expect(detail.getByText("effective")).toBeInTheDocument();
  expect(detail.getByText("Relationships")).toBeInTheDocument();
  expect(detail.getByText(/Started by/)).toBeInTheDocument();
  expect(detail.getByText(/Workflow steps · Review/)).toBeInTheDocument();
  expect(detail.queryByRole("button", { name: "Review" })).toBeNull();
  fireEvent.click(detail.getByRole("button", { name: "Nightly" }));
  expect(onOpenThread).toHaveBeenCalledWith("codex", "2");
  expect(detail.queryByText(/Tool allowlist|Pause|Duplicate|Edit/)).toBeNull();
  fireEvent.click(screen.getByText("Viewer"));
  const other = within(screen.getByRole("article"));
  expect(other.queryByText(/Relationships|Full access|Effective grants|Tool allowlist|Pause|Duplicate|Edit/)).toBeNull();
  fireEvent.click(other.getByText("Open thread"));
  expect(onOpenThread).toHaveBeenLastCalledWith("codex", "3");
});

it("omits the Agent threads heading when there are only role workers", async () => {
  await open({ ...directory, workers: directory.workers.slice(0, 1) });
  expect(screen.queryByText("Agent threads")).toBeNull();
});

it.each([
  ["unknown", ""], ["null", ""], ["newEnum", ""], ["idle", "Idle"], ["active", "Active"],
  ["systemError", "System error"], ["notLoaded", "Not loaded"],
])("presents only recognized status labels for an unscoped thread (%s)", async (status, label) => {
  await open({ ...directory, workers: [{ ...directory.workers[1], status, blockedReason: "Thread unavailable" }] });
  fireEvent.click(screen.getByText("Other"));
  const detail = within(screen.getByRole("article"));
  expect(detail.getByText(label ? "Second · " + label : "Second")).toBeInTheDocument();
  expect(detail.queryByText(/All projects|unknown|null|newEnum/)).toBeNull();
  expect(detail.getByText("Thread unavailable")).toBeInTheDocument();
  expect(detail.queryByRole("button", { name: "Open thread" })).toBeNull();
});

it("resolves only directory-listed projects and preserves unresolved keys in detail", async () => {
  await open({ ...directory, projects: ["directory:/work/App"], workers: [
    { ...directory.workers[1], projectKey: "directory:/work/App" },
    { ...directory.workers[2], projectKey: "directory:/missing/App" },
  ] });
  const known = screen.getByRole("button", { name: /Other/ });
  expect(within(known).getByText("App")).toHaveAttribute("data-tooltip", "/work/App");
  fireEvent.click(known);
  expect(within(screen.getByRole("article")).getByText("App")).toHaveAttribute("data-tooltip", "/work/App");
  const missing = screen.getByRole("button", { name: /Viewer/ });
  expect(missing).toHaveTextContent("Unknown project");
  expect(missing).not.toHaveTextContent("directory:");
  fireEvent.click(missing);
  expect(screen.getByRole("article")).toHaveTextContent("Unknown project directory:/missing/App");
  expect(screen.getByText("directory:/missing/App").tagName).toBe("CODE");
});

it("uses the catalog labels throughout and offers name, description, and instructions for editing", async () => {
  const backend = {
    kind: "codex", available: true, label: "Fixture provider",
    launchpadOptions: { models: [{ id: "fixture", label: "Fixture model" }] },
  } as PersonaDirectory["backends"][number];
  await open({ ...directory, backends: [backend] });
  expect(screen.getByRole("article")).toHaveTextContent("Fixture provider · Fixture model");
  fireEvent.click(screen.getByText("Edit"));
  expect(screen.getByRole("form")).toHaveTextContent("Fixture provider · Fixture model");
  expect(screen.getAllByRole("textbox")).toEqual([
    screen.getByLabelText("Name"),
    screen.getByLabelText("Description"),
    screen.getByLabelText("Instructions"),
  ]);
  expect(screen.getByText("coordinator").tagName).toBe("CODE");
  fireEvent.click(screen.getByText("Cancel"));
  for (const action of ["Duplicate", "Create"]) {
    fireEvent.click(screen.getByText(action));
    const form = within(screen.getByRole("form"));
    for (const label of ["Mode", "Scope", "Owner tools"]) expect(form.getByText(label)).toBeVisible();
    for (const label of ["Provider", "Model", "Effort"]) expect(form.getByRole("combobox", { name: label })).toBeInTheDocument();
    if (action === "Create") expect(screen.getByRole("button", { name: /Coordinator/ })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(form.getByText("Cancel"));
  }
});

it("prefers a supplied display name only for registered keys", async () => {
  const key = "directory:/work/App";
  await open({ ...directory, projects: [key], projectLabels: { [key]: "Team project" },
    workers: [{ ...directory.workers[1], projectKey: key }] });
  fireEvent.click(screen.getByText("Other"));
  expect(within(screen.getByRole("article")).getByText("Team project")).toHaveAttribute("data-tooltip", "/work/App");
});
