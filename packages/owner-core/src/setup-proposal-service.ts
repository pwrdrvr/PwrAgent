import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import {
  approvableSetupGrants, factorySetupGrants, missingSetupInputs, offeredSetupGrants, replaceableSetupWorker,
  setupNeedsInput, setupSpendingError,
  type FactorySetupBlocker, type FactorySetupGrant, type FactorySetupOutcome, type FactorySetupPlan,
  type FactorySpendingApproval, type SetupAppliedChanges, type SetupCaller,
  type SetupProposal, type SetupProposalDecision, type SetupProposalOperator, type SetupProposalRequester,
  type SetupThread, type SetupWorkerIssue,
} from "@pwragent/shared/setup-proposal";

type Candidate = NonNullable<SetupProposal["agent"]> & { stamp: string };
export interface SetupRecord {
  proposal: SetupProposal;
  machineId: string;
  turnId?: string;
  stamp?: string;
  originStamp?: string;
  sequence: number;
  applyingPid?: number;
  applicationId?: string;
  applicationLease?: string;
}

export interface SetupStore {
  get(id: string): SetupRecord | undefined;
  historical?(id: string, version: number): SetupProposal | undefined;
  /** The archived versions of one request in [from, before), oldest first. */
  history?(id: string, from: number, before: number): SetupProposal[];
  list(): SetupRecord[];
  latest(origin: SetupThread, project: string, turnId?: string): SetupRecord | undefined;
  /** Compare-and-set. Only one applying receipt per project, including across hosts. */
  write(record: SetupRecord, enqueueReport?: boolean): boolean;
}

/** The project has a recorded Setup Agent, and it cannot be used now. */
export class SetupWorkerUnusable extends Error {
  constructor(readonly worker: SetupWorkerIssue) {
    super(worker.message);
  }
}

/** The provider may have accepted a worker that was never recorded. Nothing clears this. */
export class SetupBootstrapUncertain extends SetupWorkerUnusable {
  constructor() {
    super({ state: "uncertain", message: "Setup Agent creation could not be verified. No additional worker will be created." });
  }
}

/** The owner refused a decision before it changed anything. Any other error leaves the outcome unknown. */
export class SetupDecisionRefused extends Error {}

export interface SetupPorts {
  store: SetupStore;
  now(): number;
  alive(pid: number): boolean;
  owner(): { instanceId: string; machineId: string; leaseId?: string } | undefined;
  origin(thread: SetupThread, project: string, turnId?: string): { title?: string; stamp?: string } | undefined;
  /** Null only if the project has no recorded worker. Throws SetupWorkerUnusable if it has one that cannot be used. */
  candidate(origin: SetupThread, project: string): Promise<Candidate | null>;
  /** Replaces the recorded worker only if the approved proposal names that exact one. */
  create(
    origin: SetupThread, project: string, turnId: string | undefined,
    proposal: SetupProposal, authorize: () => void, revalidate: () => Promise<void>,
  ): Promise<SetupThread>;
  inspect(thread: SetupThread, project: string): Promise<Candidate | null>;
  plan(project: string, preferences?: FactorySetupPlan["preferences"]): Promise<FactorySetupPlan>;
  apply(
    plan: FactorySetupPlan, grants: readonly FactorySetupGrant[], authorize: () => Promise<void>, spending?: FactorySpendingApproval,
  ): Promise<FactorySetupOutcome>;
  resume(proposal: SetupProposal): Promise<void>;
}

function same(a: SetupThread, b: SetupThread) {
  return a.backend === b.backend && a.threadId === b.threadId;
}

function identity(caller: SetupCaller): SetupThread {
  if (!caller || !isAppServerBackendKind(caller.backend) || !caller.threadId?.trim()) {
    throw new Error("A local requesting thread is required.");
  }
  return { backend: caller.backend, threadId: caller.threadId };
}

function open(p: SetupProposal) {
  return p.status === "pending" || p.status === "blocked";
}

function agentRef(agent: Candidate | null) {
  return agent && { backend: agent.backend, threadId: agent.threadId, name: agent.name };
}

function blockedBy(error: SetupWorkerUnusable) {
  return {
    status: "failed" as const, reason: error.message, worker: error.worker,
    ...(error.worker.state === "uncertain" ? { bootstrapUncertain: true } : {}),
  };
}

// Compare the same representation before and after a SQLite round trip.
function jsonPlan(plan: FactorySetupPlan): FactorySetupPlan {
  return JSON.parse(JSON.stringify(plan)) as FactorySetupPlan;
}

function checkPlan(plan: FactorySetupPlan, project: string) {
  if (plan.projectKey !== project || !plan.head || !plan.revision
    || new Set(plan.requiredGrants).size !== plan.requiredGrants.length
    || plan.requiredGrants.some(grant => !factorySetupGrants.includes(grant))
    || plan.changes.some(change => !plan.requiredGrants.includes(change.grant))
    || plan.optIns?.some(change => !factorySetupGrants.includes(change.grant) || plan.requiredGrants.includes(change.grant))) {
    throw new Error("Invalid Factory setup scope or grant set.");
  }
}

function inputKeys(plan: FactorySetupPlan, blockers?: FactorySetupBlocker[]) {
  return missingSetupInputs(plan, blockers).map(({ grant, reason }) => grant + ":" + reason).sort();
}

/**
 * Whether a refresh would only renumber what the operator already sees. An
 * open request compares everything an approval binds. A partial result is no
 * longer approvable, so any offer or changed blocker needs a new version.
 */
function unchanged(record: SetupRecord, next: SetupRecord) {
  const { proposal: p } = record;
  const { proposal: fresh } = next;
  if (p.status === "blocked" || p.status === "pending") {
    return fresh.status === p.status && isDeepStrictEqual(fresh.plan, p.plan) && isDeepStrictEqual(fresh.agent, p.agent)
      && isDeepStrictEqual(fresh.worker, p.worker) && next.stamp === record.stamp && next.originStamp === record.originStamp;
  }
  return p.status === "partial" && setupNeedsInput(fresh.plan) && !fresh.plan.optIns?.length
    && isDeepStrictEqual(inputKeys(fresh.plan), inputKeys(fresh.plan, p.outcome?.remaining ?? []));
}

/** A new version must not lose sight of what the operator already approved and the owner confirmed. */
function appliedChanges(p: SetupProposal): SetupAppliedChanges | undefined {
  if (p.status !== "partial" || !p.outcome) return p.applied;
  const { readback, remaining } = p.outcome;
  const confirmed = p.approvedGrants.filter(grant => !remaining.some(entry => entry.grant === grant));
  if (!confirmed.length) return p.applied;
  return {
    version: p.version, readback, readbackAt: p.readbackAt,
    grants: [...new Set([...p.applied?.grants ?? [], ...confirmed])],
  };
}

const OTHER_REQUEST = "Another setup request is open for this thread and project. Use that request.";

// An application may outlive a viewer or a service wrapper, but not its
// lease. PID liveness alone cannot distinguish a failed save from a live one.
const activeApplications = new Set<string>();

export function createSetupProposalService(ports: SetupPorts): {
  requester: SetupProposalRequester;
  operator: SetupProposalOperator;
} {
  const { store } = ports;
  const listeners = new Set<() => void>();
  function requireOwner(record?: SetupRecord) {
    const owner = ports.owner();
    if (!owner || (record && (owner.machineId !== record.machineId || owner.instanceId !== record.proposal.plan.instanceId))) {
      throw new SetupDecisionRefused("Setup requires the original local Factory owner.");
    }
    return owner;
  }

  function notify() {
    for (const listener of listeners) {
      try { listener(); } catch { /* A closed window cannot interrupt the owner transaction. */ }
    }
  }

  function publish(record: SetupRecord, proposal: SetupProposal, enqueueReport = false, changed = notify) {
    requireOwner(record);
    const next = { ...record, proposal, sequence: record.sequence + 1 };
    if (!store.write(next, enqueueReport)) {
      // The store refuses a replaced record, a second open request for one
      // thread and project, and a second application for one project.
      throw new SetupChanged((store.get(proposal.id)?.sequence ?? 0) !== record.sequence ? "Proposal version changed."
        : proposal.status === "applying" ? "Another setup request for this project is being applied. Try again when it finishes."
          : OTHER_REQUEST);
    }
    changed();
    return next;
  }

  function expired(p: SetupProposal) {
    const now = ports.now();
    return now < p.createdAt || now >= p.expiresAt;
  }

  // Archived versions never change, so a list reads only those archived since the version it last saw.
  const recovered = new Map<string, { version: number; applied?: SetupAppliedChanges }>();

  /**
   * Versions saved before 1.6.36 did not carry earlier applied changes forward, so only their archive
   * has them. Without it, refusing what is left reads as if nothing was ever saved. Reads only.
   */
  function appliedBefore({ id, version }: SetupProposal, seen?: { version: number; applied?: SetupAppliedChanges }) {
    let applied = seen?.applied;
    for (const past of store.history?.(id, seen?.version ?? 1, version) ?? []) {
      applied = appliedChanges({ ...past, applied: past.applied ?? applied });
    }
    return applied;
  }

  function withApplied(record: SetupRecord): SetupRecord {
    const { proposal: p } = record;
    if (p.applied || p.version === 1) return record;
    let found = recovered.get(p.id);
    if (found?.version !== p.version) {
      found = { version: p.version, applied: appliedBefore(p, found && found.version < p.version ? found : undefined) };
      recovered.set(p.id, found);
    }
    return found.applied ? { ...record, proposal: { ...p, applied: structuredClone(found.applied) } } : record;
  }

  function read(id: string) {
    const record = store.get(id);
    if (!record) throw new SetupDecisionRefused("Unknown setup proposal.");
    requireOwner(record);
    return withApplied(record);
  }

  async function finish(record: SetupRecord, changes: Partial<SetupProposal>, changed = notify) {
    // The terminal CAS and its delivery intent must survive or roll back together.
    const terminal = publish({
      ...record, applyingPid: undefined, applicationId: undefined, applicationLease: undefined,
    }, { ...record.proposal, ...changes }, true, changed);
    const { proposal } = terminal;
    try {
      await ports.resume(structuredClone(proposal));
    } catch {
      try {
        return publish(terminal, { ...proposal, deliveryFailed: true }, false, changed).proposal;
      } catch (error) {
        // The result is saved. A later change to it only means this mark is not.
        if (!(error instanceof SetupDecisionRefused)) throw error;
      }
    }
    const latest = store.get(proposal.id)?.proposal;
    return latest?.version === proposal.version ? latest : proposal;
  }

  async function observed(record: SetupRecord, changed = notify) {
    const p = record.proposal;
    // Two observers can see the same abandoned application before either
    // worker lookup completes. Only the CAS winner may queue its report.
    async function reconcile(changes: Partial<SetupProposal>) {
      try {
        return await finish(record, changes, changed);
      } catch (error) {
        if (!(error instanceof SetupChanged)) throw error;
        const winner = read(p.id);
        if (winner.sequence <= record.sequence) throw error;
        return winner.proposal;
      }
    }

    if (open(p) && expired(p)) return reconcile({ status: "expired" });
    if (p.status === "applying") {
      const owner = requireOwner(record);
      if (record.applicationId) {
        if (record.applicationLease === owner.leaseId && activeApplications.has(record.applicationId)) return p;
      } else if (!owner.leaseId && record.applyingPid && ports.alive(record.applyingPid)) {
        return p;
      }
      // The write may have committed before the crash. Never repeat it on recovery.
      if (!p.agent) {
        try {
          await ports.candidate(p.origin, p.plan.projectKey);
        } catch (error) {
          if (error instanceof SetupBootstrapUncertain) return reconcile(blockedBy(error));
          // A recorded worker that cannot be used says nothing about this application.
          if (!(error instanceof SetupWorkerUnusable)) throw error;
        }
      }
      return reconcile({ status: "failed", reason: "Setup was interrupted. Read current settings before approving again." });
    }
    return p;
  }

  async function prepare(caller: SetupCaller, project: string, previous?: SetupRecord, preferences = previous?.proposal.plan.preferences): Promise<SetupRecord> {
    const origin = identity(caller);
    const owner = requireOwner(previous);
    if (!project.startsWith("directory:") || !isAbsolute(project.slice(10)) || project.length > 512
      || !ports.origin(origin, project, caller.turnId)) throw new SetupDecisionRefused("Select an exact linked local project.");
    const plan = jsonPlan(await ports.plan(project, preferences));
    checkPlan(plan, project);
    let candidate: Candidate | null = null;
    let unusable: SetupWorkerUnusable | undefined;
    try {
      candidate = await ports.candidate(origin, project);
    } catch (error) {
      if (!(error instanceof SetupWorkerUnusable)) throw error;
      unusable = error;
    }
    const source = ports.origin(origin, project, caller.turnId);
    if (!source || candidate && same(candidate, origin) || owner.instanceId !== plan.instanceId
      || !isDeepStrictEqual(owner, requireOwner(previous))) throw new SetupDecisionRefused("Setup origin or owner changed.");
    const createdAt = ports.now();
    const applied = previous && appliedChanges(previous.proposal);
    return {
      sequence: previous?.sequence ?? 0,
      turnId: previous?.turnId ?? caller.turnId,
      machineId: owner.machineId,
      stamp: candidate?.stamp,
      originStamp: source.stamp,
      proposal: {
        id: previous?.proposal.id ?? randomUUID(), version: (previous?.proposal.version ?? 0) + 1,
        origin, originTitle: source.title, agent: agentRef(candidate), plan, createdAt,
        expiresAt: createdAt + 15 * 60_000, authority: "one-shot", approvedGrants: [],
        status: plan.prerequisites.length ? "blocked" : "pending",
        ...(applied ? { applied } : {}),
        // The operator may approve a new worker in place of one that is known to be unusable.
        ...(!unusable ? {} : replaceableSetupWorker(unusable.worker) ? { worker: unusable.worker } : blockedBy(unusable)),
      },
    };
  }

  async function request(caller: SetupCaller, project: string, preferences?: FactorySetupPlan["preferences"]) {
    const origin = identity(caller);
    requireOwner();
    if (!ports.origin(origin, project, caller.turnId)) throw new Error("Unknown setup origin.");
    const existing = () => {
      const last = store.latest(origin, project, caller.turnId);
      if (last && (open(last.proposal) || last.proposal.status === "applying" || last.turnId === caller.turnId)) {
        requireOwner(last);
        if (!isDeepStrictEqual(last.proposal.plan.preferences, preferences)) {
          throw new Error("A different proposal already exists. Review it before requesting changed settings.");
        }
        return observed(last);
      }
    };
    const prior = existing();
    if (prior) return prior;
    const record = await prepare(caller, project, undefined, preferences);
    const raced = existing();
    if (raced) return raced;
    try {
      return publish(record, record.proposal).proposal;
    } catch (error) {
      const winner = existing();
      if (winner) return winner;
      throw error;
    }
  }

  async function decide(input: SetupProposalDecision) {
    let record = read(input.id);
    const p = await observed(record);
    if (p !== record.proposal) return p;
    if (p.version !== input.version) throw new SetupDecisionRefused("Proposal version changed.");
    if (input.action === "refresh" || input.action === "retry") {
      if (input.action === "retry" ? p.status !== "failed"
        : p.closedAt === undefined && !["partial", "stale", "expired", "blocked"].includes(p.status)
          // The operator can restore the recorded worker and check again instead of replacing it.
          && !(p.status === "pending" && p.worker)) {
        throw new SetupDecisionRefused("Proposal cannot be refreshed.");
      }
      const other = store.list().find(({ proposal: entry }) => entry.id !== p.id && same(entry.origin, p.origin)
        && entry.plan.projectKey === p.plan.projectKey && (open(entry) || entry.status === "applying"));
      if (other) {
        // Reading an overdue request closes it, which leaves this one free to continue.
        const latest = await observed(other);
        if (open(latest) || latest.status === "applying") throw new SetupDecisionRefused(OTHER_REQUEST);
      }
      const next = await prepare(p.origin, p.plan.projectKey, record);
      if (unchanged(record, next)) {
        const { closedAt, ...reopened } = p;
        if (closedAt !== undefined) return publish(record, reopened).proposal;
        const latest = await observed(read(p.id));
        if (latest.version !== p.version) throw new SetupDecisionRefused("Proposal version changed.");
        return latest;
      }
      return publish(next, next.proposal).proposal;
    }
    if (input.action === "deny" && (p.status === "stale" || p.status === "failed")) {
      // This result already woke the origin. Dismiss without replaying that delivery or discarding readback.
      return publish(record, { ...p, status: "denied", dismissedFrom: p.status }).proposal;
    }
    if (input.action === "deny" && p.status === "partial") {
      // The partial result already woke the origin. Keep its settings, readback and remaining reasons.
      return p.closedAt === undefined ? publish(record, { ...p, closedAt: ports.now() }).proposal : p;
    }
    if (!open(p)) return p;
    if (input.action === "deny") {
      const reason = input.reason?.trim().slice(0, 512);
      // Nothing was up for approval, so closing it is not a refusal.
      return finish(record, setupNeedsInput(p.plan)
        ? { status: "denied", closedAt: ports.now(), reason: reason || "Closed by operator." }
        : { status: "denied", reason: reason || "Denied by operator." });
    }
    if (input.action !== "approve" || !Array.isArray(input.grants)
      || new Set(input.grants).size !== input.grants.length
      || input.grants.some(grant => ![...p.plan.requiredGrants, ...offeredSetupGrants(p.plan)].includes(grant))) {
      throw new SetupDecisionRefused("Invalid setup grants.");
    }
    const grants = [...approvableSetupGrants(p.plan), ...offeredSetupGrants(p.plan)].filter(grant =>
      input.grants.includes(grant) && !p.plan.prerequisites.some(blocker => blocker.grant === grant));
    if (!grants.length && (p.plan.requiredGrants.length || setupNeedsInput(p.plan))) throw new SetupDecisionRefused("Select at least one unblocked grant.");
    const { dailyUsd, decisionMaxUsd, turnMaxUsd, codingBudgetMode } = input.spending ?? {};
    const spending = dailyUsd === undefined && decisionMaxUsd === undefined && turnMaxUsd === undefined && codingBudgetMode === undefined
      ? undefined
      : {
        ...(turnMaxUsd === undefined ? {} : { turnMaxUsd }),
        ...(codingBudgetMode === undefined ? {} : { codingBudgetMode }),
        ...(dailyUsd === undefined ? {} : { dailyUsd }),
        ...(decisionMaxUsd === undefined ? {} : { decisionMaxUsd }),
      };
    // Refuse before claiming the proposal, so a mistyped amount leaves it open.
    const problem = setupSpendingError(p.plan, grants, spending);
    if (problem) throw new SetupDecisionRefused(problem);
    const applicationId = randomUUID();
    const applicationLease = requireOwner(record).leaseId;
    activeApplications.add(applicationId);
    let claimed = false;
    try {
      record = publish({ ...record, applyingPid: process.pid, applicationId, applicationLease }, { ...p, status: "applying" });
      claimed = true;
      return await applyReceipt(record, grants, spending);
    } catch (error) {
      // Settings may be saved by now, so this is no longer a refusal.
      if (claimed && error instanceof SetupDecisionRefused) throw new Error(error.message, { cause: error });
      throw error;
    } finally {
      activeApplications.delete(applicationId);
      // A failed terminal commit can leave this process alive with no task.
      // Let the normal observer reconcile it without resubmitting any save.
      if (claimed && store.get(p.id)?.applicationId === applicationId) notify();
    }
  }

  async function applyReceipt(initial: SetupRecord, grants: FactorySetupGrant[], spending?: FactorySpendingApproval) {
    let record = initial;
    let p = record.proposal;
    let accepted: SetupProposal["agent"] = null;
    const approval = { approvedGrants: grants, ...(spending ? { approvedSpending: spending } : {}) };
    const project = p.plan.projectKey;
    const sameLease = () => {
      if (requireOwner(record).leaseId !== initial.applicationLease) throw new Error("Setup ownership changed.");
    };
    const current = () => {
      sameLease();
      const origin = ports.origin(p.origin, project);
      if (expired(p) || !origin || origin.stamp !== record.originStamp
        || JSON.stringify(read(p.id)) !== JSON.stringify(record)) {
        throw new Stale();
      }
    };
    // The recorded worker may have come back, or changed, since the operator's review.
    const reviewedWorker = async () => {
      let worker: SetupWorkerIssue | undefined;
      try {
        if (await ports.candidate(p.origin, project)) throw new Stale();
      } catch (error) {
        if (!(error instanceof SetupWorkerUnusable) || !replaceableSetupWorker(error.worker)) throw error;
        worker = error.worker;
      }
      if (!isDeepStrictEqual(worker, p.worker)) throw new Stale();
    };
    const authorize = async () => {
      if (!p.agent || same(p.agent, p.origin)) throw new Stale();
      const candidate = await ports.inspect(p.agent, project);
      if (!candidate || !same(candidate, p.agent) || candidate.name !== p.agent.name
        || !record.stamp || candidate.stamp !== record.stamp) throw new Stale();
      current();
    };
    let result: Partial<SetupProposal>;
    try {
      current();
      if (!isDeepStrictEqual(jsonPlan(await ports.plan(project, p.plan.preferences)), p.plan)) throw new Stale();
      if (grants.length && !p.agent) {
        await reviewedWorker();
        current();
        const created = await ports.create(p.origin, project, record.turnId, p, current, async () => {
          current();
          if (!isDeepStrictEqual(jsonPlan(await ports.plan(project, p.plan.preferences)), p.plan)) throw new Stale();
          if (p.worker) await reviewedWorker();
        });
        if (same(created, p.origin)) throw new Stale();
        // The worker is recorded by now, so a failed check names its state instead of an unconfirmed creation.
        const agent = await ports.candidate(p.origin, project);
        if (!agent || !same(agent, created)) throw new SetupBootstrapUncertain();
        accepted = agentRef(agent);
        current();
        record = publish({ ...record, stamp: agent.stamp }, { ...p, agent: accepted, worker: undefined, ...approval });
        p = record.proposal;
      } else if (grants.length) {
        await authorize();
        record = publish(record, { ...p, ...approval });
        p = record.proposal;
      }
      if (grants.length) await authorize();
      current();
      const outcome = await ports.apply(structuredClone(p.plan), [...grants], authorize, spending && { ...spending });
      result = { status: outcome.status, outcome, readbackAt: ports.now() };
    } catch (error) {
      result = error instanceof SetupWorkerUnusable ? blockedBy(error)
        : expired(p) ? { status: "expired" }
        : error instanceof Stale ? { status: "stale", reason: "Scope, settings or Agent changed." }
          // The start may have recorded a replacement, so the reviewed worker issue no longer holds.
          : { status: "failed", worker: undefined, reason: "Unable to verify setup. Check current settings before retrying." };
    }
    sameLease();
    // The external creation is a fact even if the receipt expired before
    // acknowledgement. Recording identity does not issue any permissions.
    if (accepted && !p.agent) Object.assign(result, { agent: accepted, worker: undefined });
    return finish(record, result);
  }

  return {
    requester: {
      recordRefusal(caller, id) {
        const record = store.get(id);
        if (!record) return;
        const p = record.proposal;
        if (!open(p) || p.selfApprovalRefused || expired(p) || !same(identity(caller), p.origin)
          || !caller.turnId || !ports.origin(p.origin, p.plan.projectKey, caller.turnId)) return;
        publish(record, { ...p, selfApprovalRefused: true });
      },
      async discover(caller, project, preferences) {
        const { agent, plan, worker } = (await prepare(caller, project, undefined, preferences)).proposal;
        return { agent, plan, ...(worker ? { worker } : {}) };
      },
      request,
      async status(caller, id, version) {
        const record = read(id);
        if (!same(identity(caller), record.proposal.origin)) throw new Error("Wrong setup origin.");
        if (version !== undefined && (version !== record.proposal.version || record.proposal.dismissedFrom)) {
          const result = store.historical?.(id, version);
          if (!result || !same(result.origin, record.proposal.origin)
            || result.plan.instanceId !== record.proposal.plan.instanceId) throw new Error("Unknown setup proposal version.");
          const applied = result.applied ?? appliedBefore(result);
          return applied ? { ...result, applied } : result;
        }
        return open(record.proposal) && expired(record.proposal) ? { ...record.proposal, status: "expired" } : record.proposal;
      },
    },
    operator: {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async list() {
        const owner = ports.owner();
        if (!owner) return [];
        // Every subscriber rebuilds a projection. Invalidate it once for
        // the entire recovery sweep, including partial progress on error.
        let dirty = false;
        try {
          const rows = store.list().filter(row => row.machineId === owner.machineId
            && row.proposal.plan.instanceId === owner.instanceId).map(withApplied);
          const results = await Promise.allSettled(rows.map(row => observed(row, () => { dirty = true; })));
          if (!isDeepStrictEqual(owner, ports.owner())) return [];
          return results.map(result => {
            if (result.status === "rejected") throw result.reason;
            return result.value;
          });
        } finally {
          if (dirty) notify();
        }
      },
      decide,
    },
  };
}

class SetupChanged extends SetupDecisionRefused {}
class Stale extends Error {}
