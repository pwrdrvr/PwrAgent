import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { FactoryProjectOption, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryProjectsBatchRequest, FactoryProjectsBatchResult } from "@pwragent/shared/factory-proof";
import { useFactoryFleetReads } from "../useFactoryFleetReads";

function makeProject(index: number): FactoryProjectOption {
  const repo = index === 69 ? "PwrAgent" : `Repo${index}`;
  const label = index === 69 ? "PwrAgnt" : repo;
  return {
    key: `directory:/workspace/${label}`,
    label,
    path: `/workspace/${label}`,
    tracked: true,
    origin: { owner: "pwrdrvr", repository: repo },
    repositoryKey: `github.com/pwrdrvr/${repo}`.toLowerCase(),
  };
}

function makeProjection(projectKey: string, repository: string): FactoryProjectProjection {
  return {
    projectKey,
    repository: {
      host: "github.com",
      id: `R_${repository}`,
      owner: "pwrdrvr",
      name: repository,
      repositoryKey: `github.com/pwrdrvr/${repository}`.toLowerCase(),
    },
    authority: { source: "local_owner_github", observedAt: 1_796_000_000_000 },
    inventory: "observed",
    pullRequests: [],
    truncated: false,
  };
}

describe("useFactoryFleetReads", () => {
  it("chunks fleets larger than 64 projects across readProjectsBatch calls without failing the batch", async () => {
    const projects = Array.from({ length: 70 }, (_, index) => makeProject(index));
    const readProject = vi.fn(async () => {
      throw new Error("should use batch read for multi-project fleets");
    });
    const readProjectsBatch = vi.fn(async (req: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> => {
      if (req.projects.length > 64) {
        throw new Error("Expected a Factory batch of up to 64 projects.");
      }
      return req.projects.map((item) => ({
        projectKey: item.projectKey,
        ok: true as const,
        projection: makeProjection(item.projectKey, item.repository ?? "Unknown"),
      }));
    });

    const { result } = renderHook(() => useFactoryFleetReads({ readProject, readProjectsBatch }));

    let ok = false;
    await act(async () => {
      ok = await result.current.readProjects(projects);
    });

    expect(ok).toBe(true);
    expect(result.current.error).toBe("");
    expect(readProjectsBatch).toHaveBeenCalledTimes(2);
    expect(readProjectsBatch.mock.calls.map(([req]) => req.projects.length)).toEqual([64, 6]);
    expect(result.current.entriesByProject.size).toBe(70);
    expect(result.current.entriesByProject.get("directory:/workspace/PwrAgnt")?.inventory?.repository.name).toBe("PwrAgent");
    expect(readProject).not.toHaveBeenCalled();
  });

  it("uses chunked readProjectsBatch with refresh: true when refreshing multiple projects", async () => {
    const projects = Array.from({ length: 70 }, (_, index) => makeProject(index));
    const readProject = vi.fn(async () => {
      throw new Error("should use batch read when refreshing multi-project fleets");
    });
    const readProjectsBatch = vi.fn(async (req: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> => {
      if (req.projects.length > 64) {
        throw new Error("Expected a Factory batch of up to 64 projects.");
      }
      return req.projects.map((item) => ({
        projectKey: item.projectKey,
        ok: true as const,
        projection: makeProjection(item.projectKey, item.repository ?? "Unknown"),
      }));
    });

    const { result } = renderHook(() => useFactoryFleetReads({ readProject, readProjectsBatch }));

    let ok = false;
    await act(async () => {
      ok = await result.current.readProjects(projects, { refresh: true });
    });

    expect(ok).toBe(true);
    expect(readProjectsBatch).toHaveBeenCalledTimes(2);
    expect(readProjectsBatch.mock.calls.every(([req]) => (req as { refresh?: boolean }).refresh === true)).toBe(true);
    expect(result.current.entriesByProject.size).toBe(70);
    expect(readProject).not.toHaveBeenCalled();
  });
});
