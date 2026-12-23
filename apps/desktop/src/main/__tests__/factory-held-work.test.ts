import { expect, it, vi } from "vitest";
import type { FactoryDeliveryLoopIssueInput } from "@pwragent/shared/factory-delivery-loop";
import { createEmptyDeliveryLoopAttempts } from "@pwragent/shared/factory-delivery-loop";
import { createFactoryHeldWork, factoryProjectKeysHere } from "../factory/factory-held-work";

const REPO = "github.com/acme/orchard";

function issue(id: string, over: Partial<FactoryDeliveryLoopIssueInput> = {}): FactoryDeliveryLoopIssueInput {
  return {
    id, key: id, title: id, state: "todo", labels: [], updatedAt: 1, blockedBy: [], preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(), owningThreadId: `pwragent://thread/t-${id}?backend=codex`, ...over,
  };
}

function setup(projects: Record<string, FactoryDeliveryLoopIssueInput[]>) {
  let visited = 0;
  const held = createFactoryHeldWork({
    localInstanceId: () => "mini",
    projectKeys: async () => Object.keys(projects).map((projectKey) => ({ repositoryKey: REPO, projectKey })),
    listIssues: (key) => {
      visited += projects[key]!.length;
      return projects[key]!;
    },
    readIssue: (key, id) => {
      visited += 1;
      return projects[key]!.find((entry) => entry.id === id);
    },
  });
  return { held, visited: () => visited };
}

it.each([50, 100, 200])("reads one row for each checkout to find an item among %i", async (count) => {
  const rows = Array.from({ length: count }, (_, index) => issue(`i${index}`));
  const { held, visited } = setup({ "directory:/a": [], "directory:/b": rows });
  await expect(held.ownThread(REPO, `linear:i${count - 1}`)).resolves.toEqual({
    backend: "codex", threadId: `t-i${count - 1}`,
  });
  expect(visited()).toBe(2);
});

it("does not confuse equal ids from two trackers, adopted threads or another machine's thread", async () => {
  const { held } = setup({
    "directory:/a": [issue("7", { source: "github" }), issue("adopted", { adoptedThread: true })],
    "directory:/b": [issue("away", { owningThreadId: "pwragent://thread/t-away?backend=codex&instanceId=large" })],
  });
  await expect(held.ownThread(REPO, "github:7")).resolves.toMatchObject({ threadId: "t-7" });
  await expect(held.ownThread(REPO, "linear:7")).resolves.toBeUndefined();
  await expect(held.ownThread(REPO, "linear:adopted")).resolves.toBeUndefined();
  await expect(held.ownThread(REPO, "linear:away")).resolves.toBeUndefined();
});

it("finds an item whose id contains a colon", async () => {
  const { held } = setup({ "directory:/a": [issue("a:b:c")] });
  await expect(held.ownThread(REPO, "linear:a:b:c")).resolves.toMatchObject({ threadId: "t-a:b:c" });
});

it("lists the local projects once, however many repositories are shared", async () => {
  const listLocalFactoryProjects = vi.fn(async () => [
    { key: "directory:/a", repositoryKey: REPO },
    { key: "directory:/fork", repositoryKey: "github.com/me/orchard" },
    { key: "directory:/b", repositoryKey: REPO },
    { key: "directory:/notes" },
  ]);
  const elsewhere = "github.com/acme/elsewhere";
  await expect(factoryProjectKeysHere({ listLocalFactoryProjects }, [REPO, elsewhere])).resolves.toEqual([
    { repositoryKey: REPO, projectKey: "directory:/a" },
    { repositoryKey: REPO, projectKey: "directory:/b" },
    { repositoryKey: REPO, projectKey: `repo:${REPO}` },
    { repositoryKey: elsewhere, projectKey: `repo:${elsewhere}` },
  ]);
  expect(listLocalFactoryProjects).toHaveBeenCalledTimes(1);
});
