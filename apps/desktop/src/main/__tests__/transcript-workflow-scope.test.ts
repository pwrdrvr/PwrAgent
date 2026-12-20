import { afterEach, expect, it, vi } from "vitest";
import { getDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { readForgeRepositoryRemotes } from "../pr-status/git-remote";

vi.mock("../pr-status/git-remote", async (original) => ({
  ...await original<typeof import("../pr-status/git-remote")>(),
  readForgeRepositoryRemotes: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  resetAppServerServiceForTests();
});

it("resolves a burst of workflow links once per thread without reusing authority on the next turn", async () => {
  resetAppServerServiceForTests();
  const service = getDesktopAppServerService();
  const checkout = vi.fn(async (_backend: string, threadId: string) => ({
    thread: {}, directories: Array.from({ length: 4 }, (_, i) => threadId + i),
  }));
  Object.assign(service, { resolveForgeThreadCheckoutScope: checkout });
  const remote = vi.mocked(readForgeRepositoryRemotes).mockImplementation(async cwd =>
    [{ host: "github.com", owner: "example", repo: cwd.startsWith("linked") ? "app" : "other" }]);
  const read = vi.fn(async () => ({}));
  Object.assign(service, { workflowReads: { read } });
  const url = "https://github.com/example/app/actions/runs/";
  const requests = Array.from({ length: 32 }, (_, i) => service.readTranscriptWorkflow("codex", "linked", url + (i + 1)));
  const denied = service.readTranscriptWorkflow("codex", "other", url + 1);
  await expect(denied).rejects.toMatchObject({ code: "forbidden" });
  await Promise.all(requests);
  expect(read).toHaveBeenCalledTimes(32);
  expect(checkout).toHaveBeenCalledTimes(2);
  expect(remote).toHaveBeenCalledTimes(8);
  remote.mockResolvedValue([{ host: "github.com", owner: "example", repo: "other" }]);
  await expect(service.readTranscriptWorkflow("codex", "linked", url + 1)).rejects.toMatchObject({ code: "forbidden" });
  expect(read).toHaveBeenCalledTimes(32);
});
