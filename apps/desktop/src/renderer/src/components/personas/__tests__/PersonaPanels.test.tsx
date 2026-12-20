import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

async function open() {
  const mutate = vi.fn(async () => directory);
  const onOpenThread = vi.fn();
  vi.stubGlobal("pwragent", { readPersonaDirectory: async () => directory, mutatePersona: mutate });
  render(<AgentsPanel onOpenThread={onOpenThread} />);
  fireEvent.click(await screen.findByText("Coordinator"));
  return { mutate, onOpenThread };
}

it("keeps Full access, effective grants and role limits separate across backend identities", async () => {
  const { onOpenThread } = await open();
  expect(screen.getByText("Viewer")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Full access" }));
  expect(screen.queryByText("Viewer")).not.toBeInTheDocument();
  expect(screen.getByText("Other")).toBeInTheDocument();
  expect(screen.getByText("Effective grants").parentElement?.textContent).toBe("Effective grantsgrant_bgrant_a");
  expect(screen.getByText("role_limit")).toBeInTheDocument();
  for (const button of screen.getAllByText("Open thread")) fireEvent.click(button);
  expect(onOpenThread.mock.calls).toEqual([["claude", "1"], ["codex", "1"]]);
});

it("duplicates role defaults without copying identity or authority", async () => {
  const { mutate } = await open();
  fireEvent.click(screen.getByText("Duplicate"));
  const slug = screen.getByLabelText("Slug");
  expect(slug).toHaveValue("coordinator-copy");
  fireEvent.change(slug, { target: { value: "coordinator" } });
  expect(screen.getByText("Create role")).toBeDisabled();
  fireEvent.change(slug, { target: { value: "other" } });
  fireEvent.click(screen.getByText("Create role"));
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
