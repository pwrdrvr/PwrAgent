// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AgentMemoryArgs, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import { afterEach, expect, it, vi } from "vitest";
import { AgentMemoryPanel, readAgentMemoryNoteMarker, type AgentMemoryScope } from "../AgentMemoryPanel";

afterEach(cleanup);

const CONFLICT = "Error invoking remote method 'app-server:access-agent-memory': Error: Agent memory changed. Reload this file before saving.";

type Handler = (operation: AgentMemoryArgs, scope: AgentMemoryScope) => AgentMemoryResult | Promise<AgentMemoryResult> | undefined;

/** One owner store per scope; `override` answers first so a test can reject or plan. */
function createStore(override?: Handler) {
  const files: Record<AgentMemoryScope, { index: string; revision: string; notes: Record<string, string> }> = {
    thread: { index: "Thread index", revision: "thread-1", notes: {} },
    role: { index: "Role index", revision: "role-1", notes: { "deploy-steps": "<!-- pinned -->\nTag, then publish." } },
    project: { index: "Project index", revision: "project-1", notes: {} },
  };
  const access = vi.fn(async (operation: AgentMemoryArgs, scope: AgentMemoryScope): Promise<AgentMemoryResult> => {
    const answer = override?.(operation, scope);
    if (answer) return answer;
    const store = files[scope];
    switch (operation.action) {
      case "list":
        return { noteIds: Object.keys(store.notes) };
      case "read_index":
        return { content: store.index, revision: store.revision, exists: true };
      case "read_note":
        return { content: store.notes[operation.noteId] ?? "", revision: store.revision, exists: operation.noteId in store.notes };
      case "write_index":
        store.index = operation.content;
        store.revision = `${scope}-${Number(store.revision.split("-")[1]) + 1}`;
        return { content: store.index, revision: store.revision, exists: true };
      case "delete_note":
        delete store.notes[operation.noteId];
        store.revision = `${scope}-${Number(store.revision.split("-")[1]) + 1}`;
        return { content: "", revision: store.revision, exists: false };
      default:
        throw new Error(`Unexpected ${operation.action}`);
    }
  });
  return { access, files };
}

function scopesCalled(access: ReturnType<typeof createStore>["access"]): AgentMemoryScope[] {
  return access.mock.calls.map(([, scope]) => scope);
}

async function openMemory(store: ReturnType<typeof createStore>, props: { canEdit?: boolean } = {}) {
  render(<AgentMemoryPanel access={store.access} canEdit={props.canEdit ?? true}
    projectLabel="PwrAgnt" />);
  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  return await screen.findByRole("textbox", { name: "Index" }) as HTMLTextAreaElement;
}

async function switchScope(name: "Thread" | "Role" | "Project") {
  fireEvent.click(screen.getByRole("radio", { name }));
  await waitFor(() => expect(screen.getByRole("radio", { name }).getAttribute("aria-checked")).toBe("true"));
}

it("opens Thread memory untouched by default and keeps each scope's draft across switches", async () => {
  const store = createStore();
  const thread = await openMemory(store);
  expect(thread.value).toBe("Thread index");
  expect(screen.getByRole("radiogroup", { name: "Memory scope" })).toBeTruthy();
  expect(screen.getByRole("radio", { name: "Thread" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText("Only this thread reads these notes.")).toBeTruthy();
  // Thread memory never asks the owner for a shared scope until the operator picks one.
  await waitFor(() => expect(scopesCalled(store.access)).toEqual(["thread", "thread"]));
  expect(screen.queryByRole("heading", { name: "Consolidation" })).toBeNull();

  fireEvent.change(thread, { target: { value: "Thread draft" } });
  await switchScope("Role");
  const role = await screen.findByRole("textbox", { name: "Index" }) as HTMLTextAreaElement;
  await waitFor(() => expect(role.value).toBe("Role index"));
  expect(screen.getByText("Shared across runs of this assigned role.")).toBeTruthy();
  expect(store.access).toHaveBeenCalledWith({ action: "read_index" }, "role");

  await switchScope("Project");
  await waitFor(() => expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("Project index"));
  expect(screen.getByText("Shared by Agent threads in PwrAgnt.")).toBeTruthy();

  await switchScope("Thread");
  expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("Thread draft");
  expect(screen.getByRole("button", { name: "Discard edits" })).toBeTruthy();
});

it("explains an unavailable shared scope and retries it", async () => {
  let available = false;
  const store = createStore((operation, scope) => {
    if (scope === "role") throw new Error("Error invoking remote method: Error: Agent memory: this thread has no assigned role.");
    if (scope === "project" && !available) throw new Error("Error invoking remote method: Error: Agent memory: this thread has no project.");
    return undefined;
  });
  await openMemory(store);
  await switchScope("Role");
  expect(await screen.findByText("Role memory is unavailable for this thread.")).toBeTruthy();
  expect(screen.getByText("This thread was not started from an assigned role.")).toBeTruthy();
  await switchScope("Project");
  expect(await screen.findByText("Project memory is unavailable for this thread.")).toBeTruthy();
  expect(screen.getByText("This thread is not linked to a project.")).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Index" })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();

  available = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("Project index"));
  expect(screen.queryByText("Project memory is unavailable for this thread.")).toBeNull();
});

it("can retry a failed index read before the abandoned listing settles", async () => {
  const index = Promise.withResolvers<AgentMemoryResult>();
  const listing = Promise.withResolvers<AgentMemoryResult>();
  let first = true;
  const store = createStore((operation, scope) => {
    if (scope !== "role" || !first) return;
    if (operation.action === "read_index") return index.promise;
    if (operation.action === "list") return listing.promise;
  });
  await openMemory(store);
  await switchScope("Role");
  expect(store.access).toHaveBeenCalledWith({ action: "list" }, "role");
  first = false;
  await act(async () => index.reject(new Error("Disconnected")));
  const retry = await screen.findByRole("button", { name: "Try again" }) as HTMLButtonElement;
  expect(retry.disabled).toBe(false);
  fireEvent.click(retry);
  await screen.findByDisplayValue("Role index");
  await act(async () => listing.resolve({ noteIds: ["obsolete"] }));
  fireEvent.keyDown(screen.getByRole("combobox", { name: "File" }), { key: "ArrowDown" });
  expect(screen.getByRole("option", { name: "deploy-steps" })).toBeTruthy();
  expect(screen.queryByRole("option", { name: "obsolete" })).toBeNull();
});

const PLAN: AgentMemoryResult = {
  content: "# Release captain\n- deploy-steps: tag, then publish",
  revision: "role-snapshot-7",
  exists: true,
  plan: {
    applied: false,
    changes: [
      { file: "note-release-notes-draft.md", reason: "duplicate", beforeBytes: 2048, afterBytes: 0 },
      { file: "index.md", reason: "Dropped links to removed notes", beforeBytes: 1200, afterBytes: 800 },
    ],
  },
};

it("previews consolidation, shows each change, and applies with the preview's revision", async () => {
  const store = createStore((operation) => {
    if (operation.action !== "consolidate") return undefined;
    return operation.dryRun
      ? PLAN
      : { content: "Consolidated role index", revision: "role-snapshot-8", exists: true, plan: { ...PLAN.plan!, applied: true } };
  });
  await openMemory(store);
  await switchScope("Role");
  const role = await screen.findByRole("textbox", { name: "Index" }) as HTMLTextAreaElement;
  await waitFor(() => expect(role.value).toBe("Role index"));

  const plan = screen.getByRole("region", { name: "Consolidation" });
  fireEvent.change(role, { target: { value: "Unsaved role edit" } });
  expect((within(plan).getByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled).toBe(true);
  expect(within(plan).getByText("Save or discard your edits to preview consolidation.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));

  await waitFor(() => expect((within(plan).getByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(plan).getByRole("button", { name: "Preview" }));
  expect(await within(plan).findByText("2 files would change · 2,448 B smaller")).toBeTruthy();
  expect(store.access).toHaveBeenCalledWith({ action: "consolidate", dryRun: true }, "role");
  const changes = within(plan).getAllByRole("listitem");
  expect(changes.map((item) => item.textContent)).toEqual([
    "note-release-notes-draft.mdRemovedRepeats another note · −2,048 B",
    "index.md1,200 B → 800 BDropped links to removed notes · −400 B",
  ]);

  const disclosure = within(plan).getByRole("button", { name: "Show new index" });
  expect(disclosure.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(disclosure);
  expect(within(plan).getByLabelText("Index after consolidation").textContent).toBe(PLAN.content);

  fireEvent.click(within(plan).getByRole("button", { name: "Apply" }));
  expect(await screen.findByText("Consolidated 2 files.")).toBeTruthy();
  expect(store.access).toHaveBeenCalledWith({ action: "consolidate", dryRun: false, revision: "role-snapshot-7" }, "role");
  expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("Consolidated role index");
  expect(within(plan).queryByRole("button", { name: "Apply" })).toBeNull();
  expect(scopesCalled(store.access).filter((scope) => scope === "thread")).toHaveLength(2);
});

it.each(["Index", "deploy-steps"])("protects edits to %s made after a preview", async (name) => {
  const store = createStore((operation) => operation.action === "consolidate" ? PLAN : undefined);
  await openMemory(store);
  await switchScope("Role");
  await screen.findByDisplayValue("Role index");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  const apply = await screen.findByRole("button", { name: "Apply" }) as HTMLButtonElement;
  expect(apply.disabled).toBe(false);
  if (name !== "Index") {
    fireEvent.keyDown(screen.getByRole("combobox", { name: "File" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name }));
  }
  const editor = await screen.findByRole("textbox", { name }) as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: "Draft" } });
  expect(apply.disabled).toBe(true);
  fireEvent.click(apply);
  expect(store.access.mock.calls.some(([op]) => op.action === "consolidate" && !op.dryRun)).toBe(false);
  expect(editor.value).toBe("Draft");
});

it("keeps a committed revision when the subsequent note listing fails", async () => {
  let applied = false;
  const store = createStore((operation) => {
    if (operation.action === "list" && applied) throw new Error("Stale connection");
    if (operation.action !== "consolidate") return;
    if (operation.dryRun) return PLAN;
    applied = true;
    return { content: "Committed", revision: "new", exists: true, plan: { ...PLAN.plan!, applied: true } };
  });
  await openMemory(store);
  await switchScope("Role");
  await screen.findByDisplayValue("Role index");
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/refresh.*note list/i);
  expect(screen.getByText("Consolidated 2 files.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  fireEvent.change(screen.getByDisplayValue("Committed"), { target: { value: "Edited" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(store.access).toHaveBeenCalledWith(
    { action: "write_index", revision: "new", content: "Edited" }, "role"));
});

it("lets a view-only operator preview consolidation but not apply it", async () => {
  const store = createStore((operation) => operation.action === "consolidate" ? PLAN : undefined);
  await openMemory(store, { canEdit: false });
  await switchScope("Project");
  const plan = await screen.findByRole("region", { name: "Consolidation" });
  await waitFor(() => expect((within(plan).getByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(plan).getByRole("button", { name: "Preview" }));
  expect(await within(plan).findByText("2 files would change · 2,448 B smaller")).toBeTruthy();
  expect(within(plan).queryByRole("button", { name: "Apply" })).toBeNull();
  expect(store.access.mock.calls.some(([operation]) => operation.action === "consolidate" && !operation.dryRun)).toBe(false);
});

it("keeps the operator's edits when a save meets a newer revision, then saves against it", async () => {
  let conflicts = 1;
  const store = createStore((operation) => {
    if (operation.action === "write_index" && conflicts-- > 0) throw new Error(CONFLICT);
    return undefined;
  });
  const thread = await openMemory(store);
  await waitFor(() => expect((screen.getByRole("button", { name: "Reload" }) as HTMLButtonElement).disabled).toBe(false));
  store.files.thread.index = "Edited on another machine";
  store.files.thread.revision = "thread-5";
  fireEvent.change(thread, { target: { value: "Operator draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("This file changed since you opened it.");
  expect(screen.getAllByRole("button", { name: "Reload" })).toHaveLength(1);
  fireEvent.click(within(alert).getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(thread.value).toBe("Operator draft");

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(store.files.thread.index).toBe("Operator draft"));
  expect(store.access).toHaveBeenCalledWith({ action: "write_index", content: "Operator draft", revision: "thread-5" }, "thread");
});

it("blocks a stale consolidation and offers a fresh preview", async () => {
  const store = createStore((operation) => {
    if (operation.action !== "consolidate") return undefined;
    if (!operation.dryRun) throw new Error(CONFLICT);
    return PLAN;
  });
  await openMemory(store);
  await switchScope("Role");
  const plan = await screen.findByRole("region", { name: "Consolidation" });
  await waitFor(() => expect((within(plan).getByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(within(plan).getByRole("button", { name: "Preview" }));
  fireEvent.click(await within(plan).findByRole("button", { name: "Apply" }));

  const alert = await within(plan).findByRole("alert");
  expect(alert.textContent).toContain("Memory changed after this preview.");
  expect((within(plan).getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
  const previews = () => store.access.mock.calls.filter(([operation]) => operation.action === "consolidate" && operation.dryRun).length;
  expect(previews()).toBe(1);
  fireEvent.click(within(alert).getByRole("button", { name: "Preview again" }));
  await waitFor(() => expect(previews()).toBe(2));
  await waitFor(() => expect(within(plan).queryByRole("alert")).toBeNull());
  expect((within(plan).getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(false);
});

it("marks a pinned note that consolidation keeps", async () => {
  const store = createStore();
  await openMemory(store);
  await switchScope("Role");
  const picker = screen.getByRole("combobox", { name: "File" }) as HTMLButtonElement;
  await waitFor(() => expect(picker.disabled).toBe(false));
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("option", { name: "deploy-steps" }));
  await waitFor(() => expect((screen.getByRole("textbox", { name: "deploy-steps" }) as HTMLTextAreaElement).value)
    .toBe("<!-- pinned -->\nTag, then publish."));
  expect(screen.getByText("Pinned")).toBeTruthy();
  expect(screen.getByText("Consolidation keeps this note.")).toBeTruthy();
});

it("reads a pinned or locked marker only where the owner's consolidation honours it", () => {
  expect(readAgentMemoryNoteMarker("<!-- pinned -->\nbody")).toBe("pinned");
  expect(readAgentMemoryNoteMarker("<!-- locked -->\r\nbody")).toBe("locked");
  expect(readAgentMemoryNoteMarker("<!-- locked -->")).toBe("locked");
  expect(readAgentMemoryNoteMarker("  <!--PINNED-->\nbody")).toBe("pinned");
  expect(readAgentMemoryNoteMarker("\n<!-- locked -->\nbody")).toBe("locked");
  expect(readAgentMemoryNoteMarker("body\n<!-- pinned -->")).toBeUndefined();
  expect(readAgentMemoryNoteMarker("<!-- pinned: release -->\nbody")).toBeUndefined();
});

const SUGGESTIONS: AgentMemoryResult = {
  content: "Role index",
  revision: "role-1",
  exists: true,
  plan: {
    applied: false,
    changes: [],
    suggestions: [
      { file: "note-deploy-steps.md", similarTo: "note-release-steps.md" },
      { file: "index.md:3", similarTo: "index.md:5" },
    ],
  },
};

it("lists similar notes kept by consolidation for review even when nothing would change", async () => {
  const store = createStore((operation) => operation.action === "consolidate" ? SUGGESTIONS : undefined);
  await openMemory(store);
  await switchScope("Role");
  await screen.findByDisplayValue("Role index");
  const plan = screen.getByRole("region", { name: "Consolidation" });
  fireEvent.click(within(plan).getByRole("button", { name: "Preview" }));

  const similar = await within(plan).findByRole("list", { name: "Similar notes kept" });
  expect(within(plan).getByText("Nothing would change automatically.")).toBeTruthy();
  expect(within(similar).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "note-deploy-steps.md is similar to note-release-steps.md",
    "index.md:3 is similar to index.md:5",
  ]);
  expect(within(plan).queryByRole("list", { name: "Planned changes" })).toBeNull();
  expect((within(plan).getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);

  // A suggestion opens the note it names, keeping the preview up for the next comparison.
  fireEvent.click(within(similar).getByRole("button", { name: "Open note-deploy-steps.md" }));
  await waitFor(() => expect((screen.getByRole("textbox", { name: "deploy-steps" }) as HTMLTextAreaElement).value)
    .toBe("<!-- pinned -->\nTag, then publish."));
  expect(within(plan).getByRole("list", { name: "Similar notes kept" })).toBeTruthy();
  // The index entry reopens the index; a note the store does not list has no button.
  expect(within(similar).queryByRole("button", { name: "Open note-release-steps.md" })).toBeNull();
  fireEvent.click(within(similar).getByRole("button", { name: "Open index.md:3" }));
  await screen.findByRole("textbox", { name: "Index" });
  expect(store.access.mock.calls.some(([operation]) => operation.action === "consolidate" && !operation.dryRun)).toBe(false);
});

function undoStore(options: { conflict?: boolean } = {}) {
  // A hoisted function sees PLAN's declared union, not the document it was initialized with.
  const planned = PLAN as Extract<AgentMemoryResult, { revision: string }>;
  let undo: string | undefined;
  const store = createStore((operation, scope) => {
    if (scope !== "role") return undefined;
    // Any saved edit or delete leaves nothing to undo; the store answers without an undo revision.
    if (operation.action === "write_index" || operation.action === "delete_note") undo = undefined;
    if (operation.action === "read_index" && undo) {
      return { content: store.files.role.index, revision: store.files.role.revision, exists: true, undoRevision: undo };
    }
    if (operation.action === "consolidate") {
      if (operation.dryRun) return PLAN;
      undo = "undo-role-7";
      store.files.role.index = "Consolidated role index";
      store.files.role.revision = "role-snapshot-8";
      delete store.files.role.notes["deploy-steps"];
      store.files.role.notes.handoff = "Hand off to the next captain.";
      return { content: store.files.role.index, revision: "role-snapshot-8", exists: true, undoRevision: undo,
        plan: { ...planned.plan!, applied: true } };
    }
    if (operation.action === "rollback") {
      if (options.conflict) {
        undo = undefined;
        throw new Error(CONFLICT);
      }
      undo = undefined;
      store.files.role.index = "Role index";
      store.files.role.revision = "role-9";
      store.files.role.notes["deploy-steps"] = "<!-- pinned -->\nTag, then publish.";
      return { content: "Role index", revision: "role-9", exists: true };
    }
    return undefined;
  });
  return store;
}

async function applyRolePlan(store: ReturnType<typeof createStore>) {
  await openMemory(store);
  await switchScope("Role");
  await screen.findByDisplayValue("Role index");
  const plan = screen.getByRole("region", { name: "Consolidation" });
  fireEvent.click(within(plan).getByRole("button", { name: "Preview" }));
  fireEvent.click(await within(plan).findByRole("button", { name: "Apply" }));
  await screen.findByText("Consolidated 2 files.");
  return plan;
}

it("undoes the last consolidation only after confirmation and refreshes the note list", async () => {
  const store = undoStore();
  const plan = await applyRolePlan(store);
  const rollbacks = () => store.access.mock.calls.filter(([operation]) => operation.action === "rollback");

  const undo = within(plan).getByRole("button", { name: "Undo last consolidation" }) as HTMLButtonElement;
  fireEvent.change(screen.getByRole("textbox", { name: "Index" }), { target: { value: "Unsaved" } });
  expect(undo.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
  expect(undo.disabled).toBe(false);

  fireEvent.click(undo);
  const confirm = within(plan).getByRole("group", { name: "Undo the last consolidation?" });
  expect(rollbacks()).toHaveLength(0);
  fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
  expect(within(plan).queryByRole("group", { name: "Undo the last consolidation?" })).toBeNull();
  expect(rollbacks()).toHaveLength(0);

  fireEvent.click(within(plan).getByRole("button", { name: "Undo last consolidation" }));
  fireEvent.click(within(plan).getByRole("button", { name: "Restore" }));
  expect(await screen.findByText("Restored memory from before the last consolidation.")).toBeTruthy();
  expect(rollbacks().map(([operation, scope]) => [operation, scope])).toEqual([[{ action: "rollback", revision: "undo-role-7" }, "role"]]);
  expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("Role index");
  // The restore names no earlier consolidation, so there is nothing left to undo.
  expect(within(plan).queryByRole("button", { name: "Undo last consolidation" })).toBeNull();
  // The restored note is back in the picker from a fresh listing.
  fireEvent.keyDown(screen.getByRole("combobox", { name: "File" }), { key: "ArrowDown" });
  expect(screen.getByRole("option", { name: "deploy-steps" })).toBeTruthy();
});

it("offers undo from the index's undo revision but never to a view-only operator", async () => {
  const store = undoStore();
  await applyRolePlan(store);
  cleanup();
  render(<AgentMemoryPanel access={store.access} canEdit projectLabel="PwrAgnt" />);
  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  await switchScope("Role");
  await screen.findByDisplayValue("Consolidated role index");
  expect(await screen.findByRole("button", { name: "Undo last consolidation" })).toBeTruthy();

  cleanup();
  render(<AgentMemoryPanel access={store.access} canEdit={false} projectLabel="PwrAgnt" />);
  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  await switchScope("Role");
  await screen.findByDisplayValue("Consolidated role index");
  expect(screen.queryByRole("button", { name: "Undo last consolidation" })).toBeNull();
});

it("reports an undo that meets newer memory and reloads without the stale undo", async () => {
  const store = undoStore({ conflict: true });
  const plan = await applyRolePlan(store);
  fireEvent.click(within(plan).getByRole("button", { name: "Undo last consolidation" }));
  fireEvent.click(within(plan).getByRole("button", { name: "Restore" }));
  const alert = await within(plan).findByRole("alert");
  expect(alert.textContent).toContain("Memory changed after the last consolidation.");
  expect(within(plan).queryByRole("button", { name: "Undo last consolidation" })).toBeNull();
  fireEvent.click(within(alert).getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(within(plan).queryByRole("alert")).toBeNull());
  expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("Consolidated role index");
  expect(within(plan).queryByRole("button", { name: "Undo last consolidation" })).toBeNull();
});

it.each(["save", "delete"] as const)("stops offering undo once a %s changes memory after consolidation", async (kind) => {
  const store = undoStore();
  const plan = await applyRolePlan(store);
  expect(within(plan).getByRole("button", { name: "Undo last consolidation" })).toBeTruthy();
  if (kind === "save") {
    fireEvent.change(screen.getByRole("textbox", { name: "Index" }), { target: { value: "Edited after consolidation" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(store.files.role.index).toBe("Edited after consolidation"));
  } else {
    const picker = screen.getByRole("combobox", { name: "File" }) as HTMLButtonElement;
    await waitFor(() => expect(picker.disabled).toBe(false));
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "handoff" }));
    await screen.findByDisplayValue("Hand off to the next captain.");
    fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(store.files.role.notes.handoff).toBeUndefined());
  }
  await waitFor(() => expect((screen.getByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled).toBe(false));
  expect(within(plan).queryByRole("button", { name: "Undo last consolidation" })).toBeNull();
  expect(store.access.mock.calls.some(([operation]) => operation.action === "rollback")).toBe(false);
});

it("reloads the current note, not a dirty copy of the old one, after a delete meets a newer revision", async () => {
  let conflicts = 1;
  const store = createStore((operation, scope) => {
    if (scope !== "role" || operation.action !== "delete_note" || conflicts-- <= 0) return undefined;
    // Another machine edited the note first; the owner refuses the delete.
    store.files.role.notes["deploy-steps"] = "<!-- pinned -->\nTag, publish, then announce.";
    store.files.role.revision = "role-4";
    throw new Error(CONFLICT);
  });
  await openMemory(store);
  await switchScope("Role");
  const picker = screen.getByRole("combobox", { name: "File" }) as HTMLButtonElement;
  await waitFor(() => expect(picker.disabled).toBe(false));
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  fireEvent.click(screen.getByRole("option", { name: "deploy-steps" }));
  const note = await screen.findByRole("textbox", { name: "deploy-steps" }) as HTMLTextAreaElement;
  await waitFor(() => expect(note.value).toBe("<!-- pinned -->\nTag, then publish."));
  fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("This file changed since you opened it.");
  // The editor was clean, so there are no edits to keep.
  expect(alert.textContent).not.toContain("Your edits stay here");
  fireEvent.click(within(alert).getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(note.value).toBe("<!-- pinned -->\nTag, publish, then announce."));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Discard edits" })).toBeNull();
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

  // Deleting again names the revision that refused the first attempt.
  fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
  await waitFor(() => expect(store.files.role.notes["deploy-steps"]).toBeUndefined());
  expect(store.access).toHaveBeenLastCalledWith({ action: "delete_note", noteId: "deploy-steps", revision: "role-4" }, "role");
});
