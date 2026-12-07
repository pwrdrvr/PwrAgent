import { useCallback, useRef, useState } from "react";
import type {
  FactoryBranchSelection, FactoryChangeSummary, FactoryEvidenceSnapshot, FactoryProjectProjection, FactoryProjectReadRequest,
} from "@pwragent/shared/factory-projection";
import type { FactoryScope } from "./FactoryProjectForm";
import type { FactoryBranchRow, FactoryRevision } from "./factory-board";

type BranchRead = FactoryBranchRow & { request: FactoryBranchSelection };
type PrInputs = {
  expected?: FactoryRevision;
  checks: string[];
  retryCandidate?: FactoryBranchSelection;
};
type PrRead = Pick<PrInputs, "expected" | "checks"> & {
  evidence?: FactoryEvidenceSnapshot;
  /** The selected PR's changed files and visual proof, the inputs to its landing risk. */
  change?: FactoryChangeSummary;
  observedAt?: number;
  unavailable?: "missing" | "mismatch" | "revision_changed";
};
type Repository = FactoryProjectProjection["repository"];
type BoardRead = {
  scope: FactoryScope;
  repository: Repository;
  inventory?: FactoryProjectProjection;
  branch?: BranchRead;
  details: Map<number, PrRead>;
};
type VerifiedInputs = {
  scope: FactoryScope;
  repositoryId: string;
  prs: Map<number, PrInputs>;
};
type ReadProject = (request: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;

function sameScope(left: FactoryScope, right: FactoryScope): boolean {
  return left.projectKey === right.projectKey && left.repository.toLowerCase() === right.repository.toLowerCase();
}

function forRepository(current: BoardRead | undefined, scope: FactoryScope, repository: Repository): BoardRead {
  const previous = current?.repository;
  if (!current || !previous || !sameScope(current.scope, scope) || previous.host !== repository.host
    || previous.owner.toLowerCase() !== repository.owner.toLowerCase()
    || previous.name.toLowerCase() !== repository.name.toLowerCase()
    || (previous.id && repository.id && previous.id !== repository.id)) {
    return { scope, repository, details: new Map() };
  }
  return { ...current, repository: { ...repository, id: repository.id ?? previous.id } };
}

function sameBranchSubject(previous: FactoryBranchRow | undefined, next: FactoryBranchRow["branch"]): boolean {
  const branch = previous?.branch;
  return !!branch && branch.outcomeId === next.outcomeId && branch.branch === next.branch && branch.baseRef === next.baseRef
    && branch.authority.runtimeInstanceId === next.authority.runtimeInstanceId && branch.authority.profile === next.authority.profile
    && branch.headOid === next.headOid && branch.baseOid === next.baseOid;
}

function withoutPublication(local: BranchRead): BranchRead {
  const branch = local.branch;
  return {
    ...local, linked: undefined, compared: undefined,
    branch: { ...branch, publication: "unobserved" },
  };
}

function supersedesRevision(current: FactoryRevision | null | undefined, observed: FactoryRevision | undefined): boolean {
  if (current === undefined) return false;
  if (current === null) return observed !== undefined;
  return current.headOid !== observed?.headOid || current.baseOid !== observed?.baseOid;
}

/**
 * Reconcile the displayed page and linked outcome on every new open inventory.
 * Read evidence survives only while GitHub reports the same check rollup and
 * review decision for its PR: a newer list must never be outranked by older
 * evidence of the same head.
 */
function withInventory(previous: BoardRead, inventory: FactoryProjectProjection): BoardRead {
  const before = new Map(previous.inventory?.pullRequests.map((pr) => [pr.number, pr.activity]));
  const moved = (pr: FactoryProjectProjection["pullRequests"][number]) => {
    const earlier = before.get(pr.number);
    return earlier?.checks !== pr.activity?.checks || earlier?.review !== pr.activity?.review;
  };
  const details = new Map<number, PrRead>();
  let branch = previous.branch;
  const linked = branch?.linked?.pullRequest;
  let linkedRow: FactoryEvidenceSnapshot["pullRequest"] | undefined;
  for (const pr of inventory.pullRequests) {
    if (pr.number === linked?.number) linkedRow = pr;
    const prior = previous.details.get(pr.number);
    const observed = prior?.evidence?.pullRequest;
    if (prior && observed?.firstParty === pr.firstParty && observed.lifecycle === pr.lifecycle
      && !supersedesRevision(pr.revision, prior.evidence?.revision) && !moved(pr)) {
      details.set(pr.number, prior);
    }
  }
  if (branch && linked) {
    const retainLink = linkedRow
      ? linkedRow.firstParty && linked.lifecycle === linkedRow.lifecycle
      : (inventory.truncated || linked.lifecycle !== "open")
        && !inventory.terminalPullRequestNumbers?.includes(linked.number);
    if (!retainLink || (linkedRow && moved(linkedRow))) {
      branch = withoutPublication(branch);
    } else if (supersedesRevision(linkedRow?.revision, branch.linked?.revision)) {
      branch = {
        ...withoutPublication(branch), compared: linkedRow?.revision ?? undefined,
        branch: { ...branch.branch, publication: linkedRow?.revision ? "revision_changed" : "unobserved" },
      };
    } else {
      const prior = previous.details.get(linked.number);
      if (prior) details.set(linked.number, prior);
    }
  }
  return { ...previous, inventory, branch, details };
}

export function useFactoryReads(read: ReadProject) {
  const [board, setBoard] = useState<BoardRead>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const busy = useRef(false);
  const inventoryReadSeq = useRef(0);
  const succeededInventorySeq = useRef(0);
  // Operator inputs are independent of the disposable evidence page. Only explicit
  // PR reads create entries, and a newly verified repository starts with no inputs.
  const verifiedInputs = useRef<VerifiedInputs>(undefined);

  async function request(
    args: FactoryProjectReadRequest,
    decorate: (before: BoardRead, result: FactoryProjectProjection) => BoardRead,
  ): Promise<void> {
    if (busy.current) return;
    busy.current = true;
    const updatesInventory = !args.candidate || !!args.selection;
    const readSeq = updatesInventory ? ++inventoryReadSeq.current : 0;
    setPending(true);
    setError("");
    const scope = { projectKey: args.projectKey, repository: args.repository };
    try {
      const result = await read(args);
      const repositoryId = result.inventory === "observed" && result.authority.source === "local_owner_github"
        ? result.repository.id : undefined;
      if (args.selection && args.selection.repositoryId !== repositoryId) {
        throw new Error("The selected project repository could not be confirmed by GitHub.");
      }
      if (repositoryId && (verifiedInputs.current?.repositoryId !== repositoryId
        || !sameScope(verifiedInputs.current.scope, scope))) {
        verifiedInputs.current = { scope, repositoryId, prs: new Map() };
      }
      if (updatesInventory && result.inventory === "observed") {
        succeededInventorySeq.current = readSeq;
      }
      setBoard(decorate(forRepository(board, scope, result.repository), result));
    } catch (error) {
      // A failed GitHub read cannot revalidate receipts or a publication link.
      if (board && sameScope(board.scope, scope) && (!args.candidate || args.selection)) {
        setBoard({ ...board, details: new Map(), branch: board.branch && withoutPublication(board.branch) });
      }
      setError(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") : "Could not read Factory evidence.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function readScope(
    scope: FactoryScope,
    candidate?: FactoryBranchSelection,
    refreshOrOptions: boolean | { refresh?: boolean; waitForReviewCoverage?: boolean } = false,
  ) {
    const refresh = typeof refreshOrOptions === "boolean" ? refreshOrOptions : refreshOrOptions.refresh === true;
    const waitForReviewCoverage = typeof refreshOrOptions === "boolean" ? undefined : refreshOrOptions.waitForReviewCoverage;
    return request({
      ...scope,
      candidate,
      ...(refresh ? { refresh } : {}),
      ...(waitForReviewCoverage === false ? { waitForReviewCoverage: false } : {}),
    }, (before, result) => {
      const branch = result.candidate;
      const previous = before.branch;
      if (candidate && branch) {
        const linked = sameBranchSubject(previous, branch) ? previous?.linked : undefined;
        if (linked || !previous?.linked) {
          return { ...before, branch: { key: branch.outcomeId, branch, request: candidate, linked } };
        }
        const details = new Map(before.details);
        details.delete(previous.linked.pullRequest.number);
        return { ...before, details, branch: { key: branch.outcomeId, branch, request: candidate } };
      }
      return withInventory(before, result);
    });
  }

  function readPr(number: number, compare: boolean, {
    checks, repositoryId = board?.inventory?.repository.id, refresh,
  }: { checks?: string[]; repositoryId?: string; refresh?: boolean } = {}) {
    if (busy.current || !board || !repositoryId) return;
    const verified = verifiedInputs.current;
    const inputs = board.inventory?.repository.id === repositoryId && verified?.repositoryId === repositoryId
      && sameScope(verified.scope, board.scope) ? verified.prs : undefined;
    const previous = inputs?.get(number);
    const local = board.branch;
    const bound = local && (compare || local.linked?.pullRequest.number === number || previous?.retryCandidate === local.request)
      ? local : undefined;
    const expected = previous?.expected;
    const requiredChecks = checks ?? previous?.checks ?? [];
    inputs?.set(number, { expected, checks: requiredChecks, retryCandidate: bound?.request });

    return request({
      ...board.scope,
      candidate: bound?.request,
      ...(refresh ? { refresh } : {}),
      selection: { repositoryId, number, expected, requiredChecks },
    }, (current, result) => {
      const observed = result.selected?.kind === "observed" ? result.selected.evidence : undefined;
      const next = withInventory(current, result);
      const baseline = expected ?? observed?.revision;
      verifiedInputs.current?.prs.set(number, { expected: baseline, checks: requiredChecks });
      const detail = result.selected?.kind === "observed" ? result.selected : undefined;
      next.details.set(number, {
        evidence: observed, observedAt: detail && (detail.observedAt ?? result.authority.observedAt),
        change: detail?.change,
        expected: baseline, checks: requiredChecks,
        unavailable: observed ? undefined : result.selected?.kind === "revision_changed" ? "revision_changed"
          : result.candidate?.publication === "mismatch" ? "mismatch" : "missing",
      });
      if (bound && result.candidate) {
        const candidate = result.candidate;
        const oldLink = next.branch?.linked?.pullRequest.number;
        if (oldLink !== undefined && oldLink !== number && !sameBranchSubject(next.branch, candidate)) {
          next.details.delete(oldLink);
        }
        next.branch = {
          key: candidate.outcomeId, branch: candidate, request: bound.request,
          linked: candidate.publication === "confirmed" ? observed : undefined,
          compared: candidate.publication === "revision_changed" ? observed?.revision : undefined,
        };
      }
      return next;
    });
  }

  const isBusy = useCallback(() => busy.current, []);
  const currentInventoryReadSeq = useCallback(() => inventoryReadSeq.current, []);
  const lastSucceededInventorySeq = useCallback(() => succeededInventorySeq.current, []);

  return { board, pending, error, isBusy, currentInventoryReadSeq, lastSucceededInventorySeq, readScope, readPr };
}
