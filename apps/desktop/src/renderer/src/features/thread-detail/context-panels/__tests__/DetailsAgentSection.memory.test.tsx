// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
