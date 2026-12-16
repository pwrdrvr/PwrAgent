// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AgentMemoryRequest, AgentMemoryResult } from "@pwragent/shared/contracts/agent-memory";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../../lib/desktop-api";
import { DetailsAgentSection } from "../DetailsAgentSection";

afterEach(cleanup);

it("sends Thread memory requests without a scope and names the Project a thread shares", async () => {
  const accessAgentMemory = vi.fn(async (request: AgentMemoryRequest): Promise<AgentMemoryResult> =>
    request.operation.action === "list"
      ? { noteIds: [] }
      : { content: `${request.scope ?? "thread"} index`, revision: "r1", exists: true });
  const thread = {
    id: "thread-1",
    source: "codex",
    executionMode: "guarded",
    projectKey: "/Users/operator/src/pwragent/",
    linkedDirectories: [],
    agent: { name: "Release captain", instructionLineCount: 2, instructionsTooLong: false, updatedAt: 1 },
  } as unknown as NavigationThreadSummary;
  render(<DetailsAgentSection thread={thread} backends={[]}
    desktopApi={{ accessAgentMemory } as unknown as DesktopApi} />);

  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  await waitFor(() => expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("thread index"));
  for (const [request] of accessAgentMemory.mock.calls) {
    expect(request).not.toHaveProperty("scope");
    expect(request).toMatchObject({ threadId: "thread-1", backend: "codex" });
  }

  fireEvent.click(screen.getByRole("radio", { name: "Role" }));
  await waitFor(() => expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("role index"));
  expect(screen.getByText("Shared across runs of this assigned role.")).toBeTruthy();

  fireEvent.click(screen.getByRole("radio", { name: "Project" }));
  await waitFor(() => expect((screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement).value).toBe("project index"));
  expect(screen.getByText("Shared by Agent threads in pwragent.")).toBeTruthy();
  expect(accessAgentMemory).toHaveBeenCalledWith(expect.objectContaining({
    scope: "project",
    threadId: "thread-1",
    operation: { action: "read_index" },
  }));
});

/**
 * An owner whose Project memory follows the thread's current checkout, as
 * main resolves it per request. Thread and Role memory never move.
 */
function createMovingOwner() {
  const owner = {
    project: "alpha",
    projects: {
      alpha: { index: "alpha index", revision: 1 },
      beta: { index: "beta index", revision: 1 },
    } as Record<string, { index: string; revision: number }>,
    /** Holds the next project write until the test settles it. */
    heldWrite: undefined as PromiseWithResolvers<AgentMemoryResult> | undefined,
  };
  const accessAgentMemory = vi.fn(async (request: AgentMemoryRequest): Promise<AgentMemoryResult> => {
    const operation = request.operation;
    if (operation.action === "list") return { noteIds: [] };
    if (request.scope !== "project") {
      if (operation.action === "read_index") return { content: `${request.scope ?? "thread"} index`, revision: "r1", exists: true };
      throw new Error(`Unexpected ${operation.action}`);
    }
    const name = owner.project;
    const store = owner.projects[name];
    const document = () => ({ content: store.index, revision: `${name}-${store.revision}`, exists: true });
    switch (operation.action) {
      case "read_index":
        return document();
      case "write_index": {
        if (owner.heldWrite) return await owner.heldWrite.promise;
        if (operation.revision !== `${name}-${store.revision}`) {
          throw new Error("Error invoking remote method: Error: Agent memory changed. Reload this file before saving.");
        }
        store.index = operation.content;
        store.revision += 1;
        return document();
      }
      case "consolidate":
        return { ...document(), plan: { applied: false, changes: [{ file: "index.md", reason: "compacted", beforeBytes: 20, afterBytes: 10 }] } };
      default:
        throw new Error(`Unexpected ${operation.action}`);
    }
  });
  return { owner, accessAgentMemory };
}

function memoryThread(project: string): NavigationThreadSummary {
  return {
    id: "thread-1",
    source: "codex",
    executionMode: "guarded",
    projectKey: `/Users/operator/src/${project}`,
    linkedDirectories: [],
    agent: { name: "Release captain", instructionLineCount: 2, instructionsTooLong: false, updatedAt: 1 },
  } as unknown as NavigationThreadSummary;
}

const indexBox = () => screen.getByRole("textbox", { name: "Index" }) as HTMLTextAreaElement;
/** Lets the note listing a scope refreshes each time it opens settle. */
const listingSettled = () => act(async () => {});

it("starts the Project editor over when the thread moves to another project, keeping Thread and Role drafts", async () => {
  const { owner, accessAgentMemory } = createMovingOwner();
  const desktopApi = { accessAgentMemory } as unknown as DesktopApi;
  const { rerender } = render(<DetailsAgentSection thread={memoryThread("alpha")} backends={[]} desktopApi={desktopApi} />);
  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  await waitFor(() => expect(indexBox().value).toBe("thread index"));
  fireEvent.change(indexBox(), { target: { value: "Thread draft" } });

  fireEvent.click(screen.getByRole("radio", { name: "Role" }));
  await waitFor(() => expect(indexBox().value).toBe("role index"));
  fireEvent.change(indexBox(), { target: { value: "Role draft" } });

  fireEvent.click(screen.getByRole("radio", { name: "Project" }));
  await waitFor(() => expect(indexBox().value).toBe("alpha index"));
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByRole("button", { name: "Apply" });
  fireEvent.change(indexBox(), { target: { value: "alpha draft" } });

  owner.project = "beta";
  rerender(<DetailsAgentSection thread={memoryThread("beta")} backends={[]} desktopApi={desktopApi} />);
  expect(screen.getByText("Shared by Agent threads in beta.")).toBeTruthy();
  await waitFor(() => expect(indexBox().value).toBe("beta index"));
  // Nothing from alpha survives: no draft, no preview, and nothing to save.
  expect(screen.queryByRole("button", { name: "Discard edits" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  expect(owner.projects.beta.index).toBe("beta index");

  fireEvent.click(screen.getByRole("radio", { name: "Role" }));
  expect(indexBox().value).toBe("Role draft");
  await listingSettled();
  fireEvent.click(screen.getByRole("radio", { name: "Thread" }));
  expect(indexBox().value).toBe("Thread draft");
  await listingSettled();
});

it("ignores a Project save that settles after the thread moved to another project", async () => {
  const { owner, accessAgentMemory } = createMovingOwner();
  const desktopApi = { accessAgentMemory } as unknown as DesktopApi;
  const { rerender } = render(<DetailsAgentSection thread={memoryThread("alpha")} backends={[]} desktopApi={desktopApi} />);
  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  await waitFor(() => expect(indexBox().value).toBe("thread index"));
  fireEvent.click(screen.getByRole("radio", { name: "Project" }));
  await waitFor(() => expect(indexBox().value).toBe("alpha index"));
  fireEvent.change(indexBox(), { target: { value: "alpha draft" } });
  owner.heldWrite = Promise.withResolvers<AgentMemoryResult>();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(accessAgentMemory).toHaveBeenCalledWith(expect.objectContaining({
    scope: "project", operation: expect.objectContaining({ action: "write_index", content: "alpha draft" }),
  })));

  owner.project = "beta";
  rerender(<DetailsAgentSection thread={memoryThread("beta")} backends={[]} desktopApi={desktopApi} />);
  await waitFor(() => expect(indexBox().value).toBe("beta index"));
  await act(async () => owner.heldWrite!.resolve({ content: "alpha draft", revision: "alpha-2", exists: true }));
  expect(indexBox().value).toBe("beta index");
  expect(screen.queryByRole("button", { name: "Discard edits" })).toBeNull();
});

/** A thread handed off to a worktree: its project key and row label stay put while the checkout moves. */
function handoffThread(worktreePath: string, label = "alpha"): NavigationThreadSummary {
  return {
    ...memoryThread("alpha"),
    linkedDirectories: [{
      id: "pwragent-handoff:codex:thread-1",
      path: worktreePath,
      worktreePath,
      label,
    }],
  } as unknown as NavigationThreadSummary;
}

it("starts the Project editor over when a committed handoff moves the checkout under the same project key and label", async () => {
  const { owner, accessAgentMemory } = createMovingOwner();
  const desktopApi = { accessAgentMemory } as unknown as DesktopApi;
  const { rerender } = render(<DetailsAgentSection thread={handoffThread("/Users/operator/worktrees/one")} backends={[]} desktopApi={desktopApi} />);
  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  await waitFor(() => expect(indexBox().value).toBe("thread index"));
  fireEvent.click(screen.getByRole("radio", { name: "Project" }));
  await waitFor(() => expect(indexBox().value).toBe("alpha index"));
  fireEvent.change(indexBox(), { target: { value: "alpha draft" } });

  owner.project = "beta";
  rerender(<DetailsAgentSection thread={handoffThread("/Users/operator/worktrees/two")} backends={[]} desktopApi={desktopApi} />);
  expect(screen.getByText("Shared by Agent threads in alpha.")).toBeTruthy();
  await waitFor(() => expect(indexBox().value).toBe("beta index"));
  expect(screen.queryByRole("button", { name: "Discard edits" })).toBeNull();
});

it("keeps the Project draft when only the directory label changes", async () => {
  const { accessAgentMemory } = createMovingOwner();
  const desktopApi = { accessAgentMemory } as unknown as DesktopApi;
  const { rerender } = render(<DetailsAgentSection thread={handoffThread("/Users/operator/worktrees/one")} backends={[]} desktopApi={desktopApi} />);
  fireEvent.click(screen.getByRole("button", { name: "Memory" }));
  await waitFor(() => expect(indexBox().value).toBe("thread index"));
  fireEvent.click(screen.getByRole("radio", { name: "Project" }));
  await waitFor(() => expect(indexBox().value).toBe("alpha index"));
  fireEvent.change(indexBox(), { target: { value: "alpha draft" } });

  rerender(<DetailsAgentSection thread={handoffThread("/Users/operator/worktrees/one", "alpha (renamed)")} backends={[]} desktopApi={desktopApi} />);
  expect(screen.getByText("Shared by Agent threads in alpha (renamed).")).toBeTruthy();
  expect(indexBox().value).toBe("alpha draft");
  expect(screen.getByRole("button", { name: "Discard edits" })).toBeTruthy();
});
