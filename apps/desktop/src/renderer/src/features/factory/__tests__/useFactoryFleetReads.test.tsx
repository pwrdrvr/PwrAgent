import fc from "fast-check";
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

  it("preserves succeeded chunks and isolates failed chunks when a multi-chunk fleet read partially rejects", async () => {
    const projects = Array.from({ length: 70 }, (_, index) => makeProject(index));
    const readProject = vi.fn(async () => {
      throw new Error("should use batch read");
    });
    let call = 0;
    const readProjectsBatch = vi.fn(async (req: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> => {
      call += 1;
      if (call === 2) throw new Error("IPC timeout on second chunk");
      return req.projects.map((item) => ({
        projectKey: item.projectKey,
        ok: true as const,
        projection: makeProjection(item.projectKey, item.repository ?? "Unknown"),
      }));
    });

    const { result } = renderHook(() => useFactoryFleetReads({ readProject, readProjectsBatch }));

    let ok = true;
    await act(async () => {
      ok = await result.current.readProjects(projects);
    });

    expect(ok).toBe(false);
    // All 64 projects from chunk 1 must remain loaded rather than discarded.
    expect(result.current.entriesByProject.size).toBe(70);
    expect(result.current.entriesByProject.get("directory:/workspace/Repo0")?.inventory?.inventory).toBe("observed");
    expect(result.current.entriesByProject.get("directory:/workspace/Repo63")?.inventory?.inventory).toBe("observed");
    // Projects in the failing second chunk receive isolated per-project errors.
    expect(result.current.entriesByProject.get("directory:/workspace/PwrAgnt")?.error).toContain("IPC timeout on second chunk");
  });

  it("does not overwrite a newer project observation when an older overlapping fleet batch settles later", async () => {
    const projects = [makeProject(0), makeProject(1)];
    const olderHead = "a".repeat(40);
    const newerHead = "b".repeat(40);
    const baseOid = "c".repeat(40);
    const batchGate = Promise.withResolvers<FactoryProjectsBatchResult>();

    const initial = makeProjection(projects[0]!.key, "Repo0");
    initial.authority.observedAt = 1_000;
    const newer = makeProjection(projects[0]!.key, "Repo0");
    newer.authority.observedAt = 2_000;
    newer.pullRequests = [{
      number: 7,
      title: "Fresh PR",
      lifecycle: "open",
      url: "https://github.com/pwrdrvr/Repo0/pull/7",
      draft: false,
      firstParty: true,
      revision: { headOid: newerHead, baseOid },
    }];
    newer.selected = {
      kind: "observed",
      observedAt: 2_000,
      evidence: {
        pullRequest: newer.pullRequests[0]!,
        revision: { headOid: newerHead, baseOid },
        revisionState: "current",
        ci: "passed",
        review: "inconclusive",
        reviewCoverage: "complete",
        candidate: { kind: "none" },
        receipts: [],
        digest: "fixture-digest",
      },
    };
    const older = makeProjection(projects[0]!.key, "Repo0");
    older.authority.observedAt = 1_500;
    older.pullRequests = [{
      number: 7,
      title: "Stale PR",
      lifecycle: "open",
      url: "https://github.com/pwrdrvr/Repo0/pull/7",
      draft: false,
      firstParty: true,
      revision: { headOid: olderHead, baseOid },
    }];

    const readProject = vi.fn(async () => newer);
    let batchCount = 0;
    const readProjectsBatch = vi.fn(async (req: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> => {
      batchCount += 1;
      if (batchCount === 1) {
        return req.projects.map((item) => ({
          projectKey: item.projectKey,
          ok: true as const,
          projection: item.projectKey === projects[0]!.key ? initial : makeProjection(item.projectKey, item.repository ?? "Repo1"),
        }));
      }
      return batchGate.promise;
    });

    const { result } = renderHook(() => useFactoryFleetReads({ readProject, readProjectsBatch }));

    await act(async () => {
      await result.current.readProjects(projects);
    });

    let slowBatch!: Promise<boolean>;
    act(() => {
      slowBatch = result.current.readProjects(projects, { refresh: true });
    });

    // While the slower fleet batch is still in flight, a PR detail read observes a newer snapshot.
    await act(async () => {
      const ok = await result.current.readPrDetail({ project: projects[0]!, prNumber: 7 });
      expect(ok).toBe(true);
    });

    await act(async () => {
      batchGate.resolve([
        { projectKey: projects[0]!.key, ok: true, projection: older },
        { projectKey: projects[1]!.key, ok: true, projection: makeProjection(projects[1]!.key, "Repo1") },
      ]);
      await slowBatch;
    });

    const entry = result.current.entriesByProject.get(projects[0]!.key);
    expect(entry?.inventory?.authority.observedAt).toBe(2_000);
    expect(entry?.details.get(7)?.evidence?.revision?.headOid).toBe(newerHead);
  });

  it("commits every succeeded chunk and isolates every failing chunk across multi-chunk fleets", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 65, max: 140 }),
        fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
        async (fleetSize, chunkShouldFail) => {
          const projects = Array.from({ length: fleetSize }, (_, index) => makeProject(index));
          const readProject = vi.fn(async () => {
            throw new Error("should use batch read");
          });
          let chunkIdx = 0;
          const readProjectsBatch = vi.fn(async (req: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> => {
            const idx = chunkIdx++;
            if (chunkShouldFail[idx]) throw new Error(`chunk ${idx} transport error`);
            return req.projects.map((item) => ({
              projectKey: item.projectKey,
              ok: true as const,
              projection: makeProjection(item.projectKey, item.repository ?? "Unknown"),
            }));
          });

          const { result, unmount } = renderHook(() => useFactoryFleetReads({ readProject, readProjectsBatch }));
          try {
            let ok = false;
            await act(async () => {
              ok = await result.current.readProjects(projects);
            });
            const chunkCount = Math.ceil(fleetSize / 64);
            const failedFlags = chunkShouldFail.slice(0, chunkCount);
            const anyFailed = failedFlags.some(Boolean);
            const allFailed = failedFlags.every(Boolean);

            expect(ok).toBe(!anyFailed);
            expect(result.current.entriesByProject.size).toBe(fleetSize);
            if (allFailed) {
              expect(result.current.error).toContain("transport error");
            } else {
              expect(result.current.error).toBe("");
            }
            for (let i = 0; i < fleetSize; i += 1) {
              const cIdx = Math.floor(i / 64);
              const entry = result.current.entriesByProject.get(projects[i]!.key);
              if (failedFlags[cIdx]) {
                expect(entry?.error).toContain(`chunk ${cIdx} transport error`);
              } else {
                expect(entry?.error).toBeUndefined();
                expect(entry?.inventory?.inventory).toBe("observed");
              }
            }
          } finally {
            unmount();
          }
        },
      ),
      { numRuns: 5 },
    );
  });
});
