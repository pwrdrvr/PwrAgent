import { useCallback, useMemo, useRef, useState } from "react";
import {
  FACTORY_PROJECTS_BATCH_LIMIT,
  type FactoryProjectsBatchRequest,
  type FactoryProjectsBatchResult,
} from "@pwragent/shared/factory-proof";
import type {
  FactoryBranchSelection,
  FactoryChangeSummary,
  FactoryEvidenceSnapshot,
  FactoryProjectOption,
  FactoryProjectProjection,
  FactoryProjectReadRequest,
} from "@pwragent/shared/factory-projection";
import type { FactoryBranchRow, FactoryRevision } from "./factory-board";

export interface FactoryPrDetailEntry {
  expected?: FactoryRevision;
  checks: string[];
  evidence?: FactoryEvidenceSnapshot;
  change?: FactoryChangeSummary;
  observedAt?: number;
  unavailable?: "missing" | "mismatch" | "revision_changed";
}

export interface FactoryProjectFleetEntry {
  projectKey: string;
  label: string;
  repository?: FactoryProjectProjection["repository"];
  inventory?: FactoryProjectProjection;
  branch?: FactoryBranchRow & { request: FactoryBranchSelection };
  details: Map<number, FactoryPrDetailEntry>;
  error?: string;
}

type ReadProjectFn = (request: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
type ReadProjectsBatchFn = (request: FactoryProjectsBatchRequest) => Promise<FactoryProjectsBatchResult>;

function formatReadError(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
    : "Could not read Factory evidence.";
}

function supersedesRevision(current: FactoryRevision | null | undefined, observed: FactoryRevision | undefined): boolean {
  if (current === undefined) return false;
  if (current === null) return observed !== undefined;
  return current.headOid !== observed?.headOid || current.baseOid !== observed?.baseOid;
}

function sameRepository(
  a: FactoryProjectProjection["repository"] | undefined,
  b: FactoryProjectProjection["repository"] | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.id && b.id && a.id !== b.id) return false;
  return a.host.toLowerCase() === b.host.toLowerCase()
    && a.owner.toLowerCase() === b.owner.toLowerCase()
    && a.name.toLowerCase() === b.name.toLowerCase();
}

function isOlderSameRepoObservation(
  previous: FactoryProjectFleetEntry | undefined,
  incoming: FactoryProjectProjection,
): boolean {
  return Boolean(
    previous?.inventory?.inventory === "observed"
    && incoming.inventory === "observed"
    && sameRepository(previous.repository, incoming.repository)
    && previous.inventory.authority.observedAt > incoming.authority.observedAt,
  );
}

function sameBranchSubject(
  previous: FactoryProjectFleetEntry["branch"],
  next: FactoryBranchRow["branch"],
): boolean {
  const branch = previous?.branch;
  return Boolean(
    branch
    && branch.outcomeId === next.outcomeId
    && branch.branch === next.branch
    && branch.baseRef === next.baseRef
    && branch.authority.runtimeInstanceId === next.authority.runtimeInstanceId
    && branch.authority.profile === next.authority.profile
    && branch.headOid === next.headOid
    && branch.baseOid === next.baseOid,
  );
}

function withoutPublication(
  branch: FactoryProjectFleetEntry["branch"],
): FactoryProjectFleetEntry["branch"] {
  if (!branch) return undefined;
  return {
    key: branch.key,
    request: branch.request,
    branch: { ...branch.branch, publication: "unobserved" },
  };
}

function reconcileProjectEntry(
  previous: FactoryProjectFleetEntry | undefined,
  inventory: FactoryProjectProjection,
): { details: Map<number, FactoryPrDetailEntry>; branch: FactoryProjectFleetEntry["branch"] } {
  const details = new Map<number, FactoryPrDetailEntry>();
  if (!previous || (previous.repository && !sameRepository(previous.repository, inventory.repository))) {
    return { details, branch: undefined };
  }
  const before = new Map(previous.inventory?.pullRequests.map((pr) => [pr.number, pr.activity]));
  const moved = (pr: FactoryProjectProjection["pullRequests"][number]) => {
    const earlier = before.get(pr.number);
    return earlier?.checks !== pr.activity?.checks || earlier?.review !== pr.activity?.review;
  };
  let branch = previous.branch;
  const linked = branch?.linked?.pullRequest;
  let linkedRow: FactoryEvidenceSnapshot["pullRequest"] | undefined;
  for (const pr of inventory.pullRequests) {
    if (pr.number === linked?.number) linkedRow = pr;
    const prior = previous.details.get(pr.number);
    if (!prior) continue;
    const observed = prior.evidence?.pullRequest;
    if (observed?.firstParty === pr.firstParty && observed.lifecycle === pr.lifecycle
      && !supersedesRevision(pr.revision, prior.evidence?.revision) && !moved(pr)) {
      details.set(pr.number, prior);
    }
  }
  if (branch && linked) {
    const retainLink = linkedRow
      ? linkedRow.firstParty && linked.lifecycle === linkedRow.lifecycle
      : (inventory.truncated || linked.lifecycle !== "open")
        && !inventory.terminalPullRequestNumbers?.includes(linked.number);
    if (linked.lifecycle === "open" && inventory.mergedPullRequestHeads?.some((pr) =>
      pr.number === linked.number && pr.headOid === branch?.branch.headOid)) {
      branch = undefined;
    } else if (!retainLink || (linkedRow && moved(linkedRow))) {
      branch = withoutPublication(branch);
    } else if (supersedesRevision(linkedRow?.revision, branch.linked?.revision)) {
      branch = {
        ...withoutPublication(branch)!,
        compared: linkedRow?.revision ?? undefined,
        branch: { ...branch.branch, publication: linkedRow?.revision ? "revision_changed" : "unobserved" },
      };
    } else {
      const prior = previous.details.get(linked.number);
      if (prior) details.set(linked.number, prior);
    }
  }
  return { details, branch };
}

/**
 * Manages Factory project reads across both single-project and All-projects scopes.
 * - Uses `readFactoryProjectsBatch` when available in All-projects mode (bounded concurrency
 *   on the owner, per-project error isolation, zero SQLite writes).
 * - Uses monotonic sequence numbers so late responses from a previous scope or superseded
 *   read never overwrite newer state.
 */
export function useFactoryFleetReads(params: {
  readProject: ReadProjectFn;
  readProjectsBatch?: ReadProjectsBatchFn;
}) {
  const { readProject, readProjectsBatch } = params;
  const [entriesByProject, setEntriesByProject] = useState<ReadonlyMap<string, FactoryProjectFleetEntry>>(() => new Map());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const entriesRef = useRef(entriesByProject);
  entriesRef.current = entriesByProject;
  const inFlightCountRef = useRef(0);
  const fleetSeqRef = useRef(0);
  const succeededSeqRef = useRef(0);
  const prDetailSeqByKeyRef = useRef<Map<string, number>>(new Map());
  /** Operator check policies & PR revision baselines survive transient detail invalidations per (projectKey, repositoryId). */
  const verifiedInputsRef = useRef<Map<string, {
    repositoryId: string;
    prs: Map<number, { expected?: FactoryRevision; checks: string[]; retryCandidate?: FactoryBranchSelection }>;
  }>>(new Map());

  const beginRead = useCallback(() => {
    inFlightCountRef.current += 1;
    setPending(true);
  }, []);

  const endRead = useCallback(() => {
    inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
    setPending(inFlightCountRef.current > 0);
  }, []);

  const readProjects = useCallback(async (
    projects: readonly FactoryProjectOption[],
    options?: {
      refresh?: boolean;
      waitForReviewCoverage?: boolean;
    },
  ): Promise<boolean> => {
    const eligible = projects.filter((project) => !project.requiresRegistration && project.origin);
    if (eligible.length === 0) return false;
    const seq = ++fleetSeqRef.current;
    beginRead();
    setError("");
    const refresh = options?.refresh === true;
    const waitForReviewCoverage = options?.waitForReviewCoverage;
    let succeeded = false;

    try {
      if (eligible.length === 1 || !readProjectsBatch) {
        // Bounded concurrency of 3 when reading a single project or falling back without batch support.
        const concurrency = Math.min(3, eligible.length);
        const results = new Array<
          { project: FactoryProjectOption; ok: true; projection: FactoryProjectProjection }
          | { project: FactoryProjectOption; ok: false; message: string }
        >(eligible.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < eligible.length) {
            const index = cursor++;
            const project = eligible[index]!;
            try {
              const projection = await readProject({
                projectKey: project.key,
                repository: project.origin!.repository,
                ...(refresh ? { refresh: true } : {}),
                ...(waitForReviewCoverage === false ? { waitForReviewCoverage: false } : {}),
              });
              results[index] = { project, ok: true, projection };
            } catch (cause) {
              results[index] = { project, ok: false, message: formatReadError(cause) };
            }
          }
        };
        await Promise.all(Array.from({ length: concurrency }, worker));
        if (fleetSeqRef.current !== seq) return false;
        const next = new Map(entriesRef.current);
        let anyObserved = false;
        let anyFailed = false;
        let singleError = "";
        for (const item of results) {
          if (!item) continue;
          const prev = next.get(item.project.key);
          if (item.ok) {
            if (item.projection.inventory === "observed") anyObserved = true;
            if (isOlderSameRepoObservation(prev, item.projection)) {
              if (prev?.error) next.set(item.project.key, { ...prev, error: undefined });
              continue;
            }
            const reconciled = reconcileProjectEntry(prev, item.projection);
            next.set(item.project.key, {
              projectKey: item.project.key,
              label: item.project.label,
              repository: item.projection.repository,
              inventory: item.projection,
              branch: reconciled.branch,
              details: reconciled.details,
            });
          } else {
            anyFailed = true;
            singleError = item.message;
            next.set(item.project.key, {
              projectKey: item.project.key,
              label: item.project.label,
              repository: prev?.repository,
              inventory: prev?.inventory,
              branch: withoutPublication(prev?.branch),
              details: new Map(),
              error: item.message,
            });
          }
        }
        if (anyObserved) succeededSeqRef.current = seq;
        succeeded = anyObserved && !anyFailed;
        setEntriesByProject(next);
        if (eligible.length === 1 && singleError) setError(singleError);
      } else {
        const batchResults: FactoryProjectsBatchResult = [];
        const multiChunk = eligible.length > FACTORY_PROJECTS_BATCH_LIMIT;
        let succeededChunks = 0;
        let lastChunkError: unknown;
        for (let start = 0; start < eligible.length; start += FACTORY_PROJECTS_BATCH_LIMIT) {
          const chunk = eligible.slice(start, start + FACTORY_PROJECTS_BATCH_LIMIT);
          try {
            const chunkResults = await readProjectsBatch({
              projects: chunk.map((project) => ({
                projectKey: project.key,
                repository: project.origin?.repository,
              })),
              ...(refresh ? { refresh: true } : {}),
              ...(waitForReviewCoverage !== undefined ? { waitForReviewCoverage } : {}),
            });
            if (fleetSeqRef.current !== seq) return false;
            succeededChunks += 1;
            batchResults.push(...chunkResults);
          } catch (cause) {
            if (fleetSeqRef.current !== seq) return false;
            if (!multiChunk) throw cause;
            lastChunkError = cause;
            const message = formatReadError(cause);
            for (const project of chunk) {
              batchResults.push({ projectKey: project.key, ok: false, message });
            }
          }
        }
        const projectByKey = new Map(eligible.map((project) => [project.key, project]));
        const next = new Map(entriesRef.current);
        let anyObserved = false;
        let anyFailed = false;
        for (const result of batchResults) {
          const project = projectByKey.get(result.projectKey);
          if (!project) continue;
          const prev = next.get(result.projectKey);
          if (result.ok) {
            if ("localOnly" in result) {
              next.delete(result.projectKey);
              anyObserved = true;
              continue;
            }
            if (result.projection.inventory === "observed") anyObserved = true;
            if (isOlderSameRepoObservation(prev, result.projection)) {
              if (prev?.error) next.set(result.projectKey, { ...prev, error: undefined });
              continue;
            }
            const reconciled = reconcileProjectEntry(prev, result.projection);
            next.set(result.projectKey, {
              projectKey: project.key,
              label: project.label,
              repository: result.projection.repository,
              inventory: result.projection,
              branch: reconciled.branch,
              details: reconciled.details,
            });
          } else {
            anyFailed = true;
            next.set(result.projectKey, {
              projectKey: project.key,
              label: project.label,
              repository: prev?.repository,
              inventory: prev?.inventory,
              branch: withoutPublication(prev?.branch),
              details: new Map(),
              error: result.message,
            });
          }
        }
        if (anyObserved) succeededSeqRef.current = seq;
        succeeded = anyObserved && !anyFailed;
        setEntriesByProject(next);
        if (multiChunk && succeededChunks === 0 && lastChunkError !== undefined) {
          setError(formatReadError(lastChunkError));
        }
      }
      return succeeded;
    } catch (cause) {
      if (fleetSeqRef.current !== seq) return false;
      setError(formatReadError(cause));
      return false;
    } finally {
      endRead();
    }
  }, [beginRead, endRead, readProject, readProjectsBatch]);

  const readPrDetail = useCallback(async (params: {
    project: FactoryProjectOption;
    prNumber: number;
    repositoryId?: string;
    checks?: string[];
    refresh?: boolean;
    compare?: boolean;
  }): Promise<boolean> => {
    const { project, prNumber, checks, refresh, compare } = params;
    if (!project.origin) return false;
    const entry = entriesRef.current.get(project.key);
    const repositoryId = params.repositoryId ?? entry?.inventory?.repository.id;
    if (!repositoryId) return false;
    const inventoryAtStart = entry?.inventory;
    const detailKey = `${project.key}#${prNumber}`;
    const detailSeq = (prDetailSeqByKeyRef.current.get(detailKey) ?? 0) + 1;
    prDetailSeqByKeyRef.current.set(detailKey, detailSeq);

    const prior = entry?.details.get(prNumber);
    const repoInputs = verifiedInputsRef.current.get(project.key);
    const saved = repoInputs?.repositoryId === repositoryId ? repoInputs.prs.get(prNumber) : undefined;
    const requiredChecks = checks ?? saved?.checks ?? prior?.checks ?? [];
    const expected = saved?.expected ?? prior?.expected;
    const local = entry?.branch;
    const bound = local && (compare || local.linked?.pullRequest.number === prNumber || saved?.retryCandidate === local.request)
      ? local
      : undefined;
    if (checks !== undefined || saved || bound) {
      const bucket = repoInputs?.repositoryId === repositoryId
        ? repoInputs
        : { repositoryId, prs: new Map<number, { expected?: FactoryRevision; checks: string[]; retryCandidate?: FactoryBranchSelection }>() };
      bucket.prs.set(prNumber, { expected, checks: requiredChecks, retryCandidate: bound?.request });
      verifiedInputsRef.current.set(project.key, bucket);
    }

    beginRead();
    try {
      const result = await readProject({
        projectKey: project.key,
        repository: project.origin.repository,
        candidate: bound?.request,
        ...(refresh ? { refresh: true } : {}),
        selection: { repositoryId, number: prNumber, expected, requiredChecks },
      });
      if (prDetailSeqByKeyRef.current.get(detailKey) !== detailSeq) return false;
      const confirmedRepoId = result.inventory === "observed" && result.authority.source === "local_owner_github"
        ? result.repository.id
        : undefined;
      if (confirmedRepoId !== repositoryId) {
        throw new Error("The selected project repository could not be confirmed by GitHub.");
      }
      const observed = result.selected?.kind === "observed" ? result.selected.evidence : undefined;
      const detail = result.selected?.kind === "observed" ? result.selected : undefined;
      const baseline = expected ?? observed?.revision;
      const nextRepoId = confirmedRepoId;
      const existingBucket = verifiedInputsRef.current.get(project.key);
      const bucket = existingBucket?.repositoryId === nextRepoId
        ? existingBucket
        : { repositoryId: nextRepoId, prs: new Map<number, { expected?: FactoryRevision; checks: string[]; retryCandidate?: FactoryBranchSelection }>() };
      bucket.prs.set(prNumber, { expected: baseline, checks: requiredChecks });
      verifiedInputsRef.current.set(project.key, bucket);
      setEntriesByProject((prevMap) => {
        const prevEntry = prevMap.get(project.key);
        // Registry-only updates may share the same inventory timestamp.
        if (isOlderSameRepoObservation(prevEntry, result)
          || (prevEntry?.inventory !== inventoryAtStart
            && prevEntry?.inventory?.authority.observedAt === result.authority.observedAt
            && prevEntry.inventory.terminalPullRequestNumbers?.includes(prNumber))) return prevMap;
        const reconciled = reconcileProjectEntry(prevEntry, result);
        const nextDetails = reconciled.details;
        nextDetails.set(prNumber, {
          evidence: observed,
          observedAt: detail && (detail.observedAt ?? result.authority.observedAt),
          change: detail?.change,
          expected: baseline,
          checks: requiredChecks,
          unavailable: observed ? undefined : result.selected?.kind === "revision_changed" ? "revision_changed"
            : result.candidate?.publication === "mismatch" ? "mismatch" : "missing",
        });
        let nextBranch = reconciled.branch;
        if (bound && result.candidate) {
          const oldLink = nextBranch?.linked?.pullRequest.number;
          if (oldLink !== undefined && oldLink !== prNumber && !sameBranchSubject(nextBranch, result.candidate)) {
            nextDetails.delete(oldLink);
          }
          nextBranch = {
            key: result.candidate.outcomeId,
            branch: result.candidate,
            request: bound.request,
            linked: result.candidate.publication === "confirmed" ? observed : undefined,
            compared: result.candidate.publication === "revision_changed" ? observed?.revision : undefined,
          };
        }
        const nextMap = new Map(prevMap);
        nextMap.set(project.key, {
          projectKey: project.key,
          label: project.label,
          repository: result.repository,
          inventory: result,
          branch: nextBranch,
          details: nextDetails,
        });
        return nextMap;
      });
      return true;
    } catch (cause) {
      if (prDetailSeqByKeyRef.current.get(detailKey) !== detailSeq) return false;
      setEntriesByProject((prevMap) => {
        const prevEntry = prevMap.get(project.key);
        if (!prevEntry) return prevMap;
        const nextMap = new Map(prevMap);
        nextMap.set(project.key, {
          ...prevEntry,
          details: new Map(),
          branch: withoutPublication(prevEntry.branch),
        });
        return nextMap;
      });
      setError(formatReadError(cause));
      return false;
    } finally {
      endRead();
    }
  }, [beginRead, endRead, readProject]);

  const readLocalBranch = useCallback(async (project: FactoryProjectOption, candidate: FactoryBranchSelection) => {
    if (!project.origin) return;
    beginRead();
    setError("");
    try {
      const result = await readProject({
        projectKey: project.key,
        repository: project.origin.repository,
        candidate,
      });
      const branch = result.candidate;
      setEntriesByProject((prevMap) => {
        const prevEntry = prevMap.get(project.key);
        const sameRepo = !prevEntry?.repository || sameRepository(prevEntry.repository, result.repository);
        const nextDetails = sameRepo ? new Map(prevEntry?.details) : new Map<number, FactoryPrDetailEntry>();
        let nextBranch: FactoryProjectFleetEntry["branch"] = sameRepo ? prevEntry?.branch : undefined;
        if (branch) {
          const previousBranch = sameRepo ? prevEntry?.branch : undefined;
          const linked = sameBranchSubject(previousBranch, branch) ? previousBranch?.linked : undefined;
          if (!linked && previousBranch?.linked) {
            nextDetails.delete(previousBranch.linked.pullRequest.number);
          }
          nextBranch = { key: branch.outcomeId, branch, request: candidate, linked };
        }
        const nextMap = new Map(prevMap);
        nextMap.set(project.key, {
          projectKey: project.key,
          label: project.label,
          repository: sameRepo && prevEntry?.repository
            ? { ...result.repository, id: result.repository.id ?? prevEntry.repository.id }
            : result.repository,
          inventory: sameRepo ? prevEntry?.inventory : undefined,
          branch: nextBranch,
          details: nextDetails,
        });
        return nextMap;
      });
    } catch (cause) {
      setError(formatReadError(cause));
    } finally {
      endRead();
    }
  }, [beginRead, endRead, readProject]);

  const isBusy = useCallback(() => inFlightCountRef.current > 0, []);
  const currentInventoryReadSeq = useCallback(() => fleetSeqRef.current, []);
  const lastSucceededInventorySeq = useCallback(() => succeededSeqRef.current, []);

  /** Oldest `observedAt` among the currently displayed projects. */
  const oldestObservedAtFor = useCallback((projectKeys: readonly string[]): number | undefined => {
    let oldest: number | undefined;
    for (const key of projectKeys) {
      const observedAt = entriesByProject.get(key)?.inventory?.authority.observedAt;
      if (observedAt !== undefined && (oldest === undefined || observedAt < oldest)) {
        oldest = observedAt;
      }
    }
    return oldest;
  }, [entriesByProject]);

  return useMemo(() => ({
    entriesByProject,
    pending,
    error,
    isBusy,
    currentInventoryReadSeq,
    lastSucceededInventorySeq,
    readProjects,
    readPrDetail,
    readLocalBranch,
    oldestObservedAtFor,
  }), [
    entriesByProject,
    pending,
    error,
    isBusy,
    currentInventoryReadSeq,
    lastSucceededInventorySeq,
    readProjects,
    readPrDetail,
    readLocalBranch,
    oldestObservedAtFor,
  ]);
}
