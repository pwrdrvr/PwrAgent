import {
  defaultFactoryAvailabilityPlan,
  type FactoryAvailabilityPlan,
  type FactoryAvailabilitySnapshot,
  type FactoryHostConditions,
} from "@pwragent/shared/factory-availability";
import type { FactoryPeerReachState } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryWorkHolder } from "@pwragent/shared/factory-dispatch";
import {
  MAX_FACTORY_FLEET_REPOSITORIES,
  factoryFleetGrants,
  factoryFleetWorkflowKey,
  type FactoryConfigureRefusal,
  type FactoryFleetBlocker,
  type FactoryFleetEnrollment,
  type FactoryFleetGrant,
  type FactoryFleetHostView,
  type FactoryFleetProjectStatus,
  type FactoryFleetRecord,
  type FactoryFleetSnapshot,
  type FactoryFleetWorkflow,
  type FactoryFleetWorkflowInput,
  type FactoryFleetWorkflowResult,
  type FactoryPeerConfigureRequest,
  type FactoryPeerConfigureResponse,
  type FactoryPeerStatusRequest,
  type FactoryPeerStatusResponse,
} from "@pwragent/shared/factory-fleet";
import {
  createFactoryBudgetCoordinator,
  factoryBudgetShareApplies,
  retireFactoryBudgetShare,
  type FactoryBudgetHostReading,
} from "./factory-budget-coordinator";
import {
  compareFactoryFleetWorkflows,
  factoryFleetSpendLimit,
  newestFactoryFleetWorkflow,
  splitFactoryFleetGrants,
} from "./factory-fleet";
import {
  createFactoryWorkHolders,
  type FactoryPlacedWork,
  type FactoryWorkHolderStore,
} from "./factory-work-holders";
import { mapLimited } from "./map-limited";

/** Authorities that can be taken back without stopping work that is already running. */
export const WITHDRAWABLE_FACTORY_GRANTS = [
  "semi_auto", "open_ready_pr", "repair_push",
] as const satisfies readonly FactoryFleetGrant[];

export interface FactoryFleetState {
  availability?: FactoryAvailabilityPlan;
  enrollment?: FactoryFleetEnrollment;
  fleet?: Readonly<Record<string, FactoryFleetRecord>>;
}

export interface FactoryFleetPeer {
  instanceId: string;
  label: string;
  machineId?: string;
  isContainedOutpost: boolean;
}

interface ListedPeer extends FactoryFleetPeer {
  /** From this listing only. No status RPC is possible for this peer. */
  unavailable?: Exclude<FactoryFleetPeerRead, { reach: "ready" }>;
}

export type FactoryFleetPeerRead =
  | { reach: "ready"; status: FactoryPeerStatusResponse }
  | { reach: Exclude<FactoryPeerReachState, "ready">; detail: string };

export interface FactoryFleetOwnerPorts {
  /** Undefined until this instance has a Federation identity. */
  local(): (FactoryFleetPeer & { instanceId: string }) | undefined;
  readState(): FactoryFleetState;
  write(
    patch:
      | { availability: FactoryAvailabilityPlan }
      | { fleetRecord: FactoryFleetRecord }
      | { enrollment: FactoryFleetEnrollment | null },
  ): Promise<void>;
  /** The checkout that carries out the workflow. With `ownerProjectKey`, that one or none. */
  findCheckout(
    repositoryKey: string, ownerProjectKey?: string,
  ): Promise<{ projectKey: string; label: string } | undefined>;
  /** Spent or reserved today. */
  usedUsd(projectKey: string): number;
  /** Authorities not in force for one checkout, and why. */
  readMissingSettings(projectKey: string): Promise<FactoryFleetBlocker[]>;
  applySettings(input: {
    projectKey: string;
    apply: FactoryFleetGrant[];
    withdraw: FactoryFleetGrant[];
    /** Automatic work was applied before this enrollment, so its costs may have to be saved again. */
    renewCosts: boolean;
    enrollment: FactoryFleetEnrollment;
  }): Promise<void>;
  readAuthority(repositoryKey: string): Promise<{
    authorized: boolean; epoch: number; activeHostInstanceId?: string; activeHostLabel?: string; detail: string;
  }>;
  /** Why the caller is not accepted as the project's coordinator. */
  coordinatorRefusal(repositoryKey: string, coordinatorId: string, epoch: number): Promise<string | undefined>;
  conditions(): FactoryHostConditions;
  peers(): ListedPeer[];
  /** Whether each known peer has a checkout, as last seen. */
  repositoryHosts(repositoryKey: string): ReadonlyMap<string, "yes" | "no" | "unknown">;
  readPeer(instanceId: string, request: FactoryPeerStatusRequest): Promise<FactoryFleetPeerRead>;
  configurePeer(instanceId: string, request: FactoryPeerConfigureRequest): Promise<FactoryPeerConfigureResponse>;
  workHolders: FactoryWorkHolderStore;
  /** Items this instance's own Factory has already placed. */
  placedWork(repositoryKeys: readonly string[]): Promise<FactoryPlacedWork[]>;
  now(): number;
  onError(message: string, error: unknown): void;
}

const WITHOUT_ANSWER = "This machine did not answer.";

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refuse(reason: FactoryConfigureRefusal, detail: string): FactoryPeerConfigureResponse {
  return { ok: false, reason, detail };
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * One instance's part in a shared Factory project: it answers for its own
 * checkouts, carries requests to the other machines, and divides the project's
 * daily ceiling while it is the coordinator.
 *
 * No request can widen what this machine's enrollment allows.
 */
export function createFactoryFleetOwner(ports: FactoryFleetOwnerPorts) {
  const chains = new Map<string, Promise<unknown>>();
  /** The last answer of each machine. `order` is that of the request, so a late answer replaces nothing newer. */
  const seen = new Map<string, {
    order: number;
    at: number;
    status: FactoryPeerStatusResponse;
    projects: Map<string, { order: number; project?: FactoryFleetProjectStatus }>;
  }>();
  let lastRead = 0;
  const reads = new Map<string, Map<string, Promise<FactoryFleetPeerRead>>>();
  const settingsErrors = new Map<string, string>();
  /** `instanceId repositoryKey` pairs whose owner answered that it has neither checkout nor record. */
  const absent = new Set<string>();

  /** Runs one read-compare-write at a time, so a late message cannot overwrite a newer one. */
  async function serialize<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = chains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    chains.set(key, next);
    try {
      return await next;
    } finally {
      if (chains.get(key) === next) chains.delete(key);
    }
  }

  const recordFor = (repositoryKey: string) => ports.readState().fleet?.[repositoryKey];
  const localId = () => ports.local()?.instanceId;
  const isManager = (callerId: string) => callerId === localId()
    || ports.readState().enrollment?.managers.includes(callerId) === true;

  function localAvailability(): FactoryAvailabilitySnapshot {
    return {
      plan: ports.readState().availability ?? defaultFactoryAvailabilityPlan(),
      conditions: ports.conditions(),
    };
  }

  async function readSettings(record: FactoryFleetRecord): Promise<NonNullable<FactoryFleetProjectStatus["settings"]>> {
    const { workflow, ownerProjectKey, settled } = record;
    const wanted = workflow.members.includes(localId() ?? "") ? workflow.grants : [];
    if (!wanted.length) return { applied: [], remaining: [] };
    if (!ownerProjectKey) {
      return { applied: [], remaining: wanted.map((grant) => ({ grant, reason: "This machine has no checkout of the project." })) };
    }
    const { withheld } = splitFactoryFleetGrants(wanted, ports.readState().enrollment);
    const missing = await ports.readMissingSettings(ownerProjectKey);
    const applied: FactoryFleetGrant[] = [];
    const remaining: FactoryFleetBlocker[] = [];
    for (const grant of wanted) {
      const found = missing.find((entry) => entry.grant === grant);
      if (!found) applied.push(grant);
      else if (settled?.includes(grant)) {
        remaining.push({ grant, reason: `Changed on this machine after it was applied. ${found.reason}` });
      } else remaining.push(withheld.find((entry) => entry.grant === grant) ?? found);
    }
    return { applied, remaining };
  }

  async function projectStatus(repositoryKey: string, includeSettings = false): Promise<FactoryFleetProjectStatus | undefined> {
    const record = recordFor(repositoryKey);
    const state = ports.readState();
    const errors: string[] = [];
    const checkout = await ports.findCheckout(repositoryKey, record?.ownerProjectKey).catch((error: unknown) => {
      errors.push(text(error));
      return undefined;
    });
    // An unreadable inventory is not the same answer as no checkout.
    if (!record && !checkout && !errors.length) return undefined;
    const projectKey = record?.ownerProjectKey ?? checkout?.projectKey;
    if (record?.ownerProjectKey && !checkout && !errors.length) errors.push("The managed checkout is missing on this machine.");
    const failed = settingsErrors.get(repositoryKey);
    if (failed) errors.push(failed);
    const settings = includeSettings && record
      ? await readSettings(record).catch((error: unknown) => {
        errors.push(text(error));
        return undefined;
      })
      : undefined;
    return {
      repositoryKey,
      ...(projectKey ? { ownerProjectKey: projectKey } : {}),
      ...(checkout ? { label: checkout.label } : {}),
      ...(record ? { desired: record.workflow } : {}),
      ...(record?.share ? { share: record.share } : {}),
      ...(settings ? { settings } : {}),
      spend: {
        day: utcDay(ports.now()),
        usedUsd: projectKey ? ports.usedUsd(projectKey) : 0,
        limitUsd: record?.ownerProjectKey
          ? factoryFleetSpendLimit(state, { projectKey: record.ownerProjectKey }, localId() ?? "") ?? 0
          : 0,
      },
      ...(errors.length ? { error: errors.join(" ") } : {}),
    };
  }

  async function status(request: FactoryPeerStatusRequest, callerId: string): Promise<FactoryPeerStatusResponse> {
    const me = ports.local();
    if (!me) throw new Error("This instance has no Federation identity yet.");
    const { enrollment } = ports.readState();
    const projects = me.isContainedOutpost
      ? []
      : await mapLimited(request.repositoryKeys, async (key) => await projectStatus(key, request.includeSettings));
    return {
      instanceId: me.instanceId,
      instanceLabel: me.label,
      sampledAt: ports.now(),
      availability: localAvailability(),
      ...(enrollment && isManager(callerId)
        ? {
          enrollment: {
            grants: enrollment.grants, dailySpendUsd: enrollment.dailySpendUsd, costsConfirmed: !!enrollment.costs,
          },
        }
        : {}),
      projects: projects.filter((project) => project !== undefined),
    };
  }

  /** Puts allowed authorities in force once. A later local change is the operator's and stays. */
  async function applySettings(repositoryKey: string, withdrawUnwanted: boolean, enrolled = false): Promise<void> {
    await serialize(`settings:${repositoryKey}`, async () => {
      const record = recordFor(repositoryKey);
      const { enrollment } = ports.readState();
      if (!record?.ownerProjectKey || !enrollment) return;
      const { workflow, ownerProjectKey, settled = [] } = record;
      const wanted = workflow.members.includes(localId() ?? "") ? workflow.grants : [];
      const { allowed } = splitFactoryFleetGrants(wanted, enrollment);
      const apply = allowed.filter((grant) => !settled.includes(grant));
      const withdraw = withdrawUnwanted
        ? WITHDRAWABLE_FACTORY_GRANTS.filter((grant) => enrollment.grants.includes(grant) && !wanted.includes(grant))
        : [];
      const renewCosts = enrolled && allowed.includes("semi_auto") && settled.includes("semi_auto");
      if (!apply.length && !withdraw.length && !renewCosts) return;
      try {
        await ports.applySettings({ projectKey: ownerProjectKey, apply, withdraw, renewCosts, enrollment });
        settingsErrors.delete(repositoryKey);
      } catch (error) {
        settingsErrors.set(repositoryKey, text(error));
      }
      const missing = await ports.readMissingSettings(ownerProjectKey).catch(() => undefined);
      if (!missing) return;
      const reached = apply.filter((grant) => !missing.some((entry) => entry.grant === grant));
      if (!reached.length) return;
      await serialize(repositoryKey, async () => {
        const current = recordFor(repositoryKey);
        if (!current || factoryFleetWorkflowKey(current.workflow) !== factoryFleetWorkflowKey(workflow)) return;
        const next = factoryFleetGrants.filter((grant) => current.settled?.includes(grant) || reached.includes(grant));
        await ports.write({ fleetRecord: { ...current, settled: next } });
      });
    });
  }

  async function configureWorkflow(workflow: FactoryFleetWorkflow, callerId: string): Promise<FactoryPeerConfigureResponse> {
    const { repositoryKey } = workflow;
    const me = localId()!;
    const outcome = await serialize(repositoryKey, async (): Promise<FactoryPeerConfigureResponse | "stored" | "same"> => {
      const { enrollment, fleet } = ports.readState();
      const current = fleet?.[repositoryKey];
      const member = workflow.members.includes(me);
      // Without enrollment nothing can run or spend here, so any manager's list may drop this machine.
      if (!isManager(callerId) && (enrollment || !current || member)) {
        return refuse("not_enrolled", "This machine's operator has not allowed this instance to manage Factory projects.");
      }
      const order = current ? compareFactoryFleetWorkflows(workflow, current.workflow) : 1;
      if (order < 0) return refuse("stale", "This machine has a newer version of the project's workflow.");
      if (order === 0 && (current?.ownerProjectKey || !member)) return "same";
      if (!current && Object.keys(fleet ?? {}).length >= MAX_FACTORY_FLEET_REPOSITORIES) {
        return refuse("no_checkout", `This machine already keeps ${MAX_FACTORY_FLEET_REPOSITORIES} managed projects.`);
      }
      const kept = current?.ownerProjectKey;
      // Moving to another checkout would forget what the first one spent today, so only a lost, unused one is replaced.
      const lost = member && kept !== undefined && ports.usedUsd(kept) === 0
        && await ports.findCheckout(repositoryKey, kept).then((checkout) => !checkout, () => false);
      const found = member && (!kept || lost) ? (await ports.findCheckout(repositoryKey))?.projectKey : undefined;
      const ownerProjectKey = found ?? kept;
      if (order === 0 && !ownerProjectKey) return "same";
      const share = member ? current?.share : retireFactoryBudgetShare(current?.share);
      // Settings belong to a checkout, so another one starts without any.
      const settled = ownerProjectKey === kept
        ? current?.settled?.filter((grant) => member && workflow.grants.includes(grant))
        : undefined;
      await ports.write({
        fleetRecord: {
          workflow,
          ...(ownerProjectKey ? { ownerProjectKey } : {}),
          ...(share ? { share } : {}),
          ...(settled?.length ? { settled } : {}),
        },
      });
      return "stored";
    });
    if (typeof outcome === "object") return outcome;
    if (outcome === "stored") await applySettings(repositoryKey, true);
    const project = await projectStatus(repositoryKey);
    return { ok: true, ...(project ? { project } : {}) };
  }

  async function configureShare(
    request: Extract<FactoryPeerConfigureRequest, { operation: "share" }>, callerId: string,
  ): Promise<FactoryPeerConfigureResponse> {
    const { share } = request;
    const { repositoryKey } = share;
    if (share.coordinatorId !== callerId) return refuse("not_coordinator", "Only the project's coordinator can set its shares.");
    const refusal = await ports.coordinatorRefusal(repositoryKey, callerId, share.refineryEpoch);
    if (refusal) return refuse("not_coordinator", refusal);
    let raised = false;
    const refused = await serialize(repositoryKey, async (): Promise<FactoryPeerConfigureResponse | undefined> => {
      const record = recordFor(repositoryKey);
      if (!record) return refuse("stale", "This machine does not have the project's workflow yet.");
      const heldUsd = record.share?.usd ?? 0;
      // Taking a share back is always safe.
      if (share.usd > heldUsd) {
        if (!isManager(callerId)) return refuse("not_enrolled", "This machine's operator has not allowed this instance to manage Factory projects.");
        if (!record.ownerProjectKey) return refuse("no_checkout", "This machine has no checkout of the project.");
      }
      // The answer shows the share in force, so the coordinator sees when its own did not apply.
      if (!factoryBudgetShareApplies(request, record, localId()!)) return undefined;
      await ports.write({ fleetRecord: { ...record, share } });
      raised = share.usd > 0 && heldUsd === 0;
      return undefined;
    });
    if (refused) return refused;
    // Automatic work is held without a budget, so it can only be switched on now.
    if (raised) void applySettings(repositoryKey, false).catch((error: unknown) => ports.onError("Factory fleet settings failed", error));
    const project = await projectStatus(repositoryKey);
    return { ok: true, ...(project ? { project } : {}) };
  }

  function configureHolders(
    repositoryKey: string, holders: readonly FactoryWorkHolder[], callerId: string,
  ): FactoryPeerConfigureResponse {
    const workflow = recordFor(repositoryKey)?.workflow;
    if (!workflow) return refuse("stale", "This machine does not have the project's workflow yet.");
    if (!workflow.members.includes(callerId) && !isManager(callerId)) {
      return refuse("not_enrolled", "Only a machine of this project can say where its work runs.");
    }
    workHolders.receive(holders.filter((holder) => holder.repositoryKey === repositoryKey));
    return { ok: true };
  }

  async function configure(request: FactoryPeerConfigureRequest, callerId: string): Promise<FactoryPeerConfigureResponse> {
    const me = ports.local();
    if (!me) return refuse("stale", "This instance has no Federation identity yet.");
    if (request.operation === "availability") {
      if (!isManager(callerId)) {
        return refuse("not_enrolled", "This machine's operator has not allowed this instance to change its availability.");
      }
      return await serialize("availability", async () => {
        const current = localAvailability().plan;
        if (current.revision !== request.expectedRevision) {
          return refuse("stale", "The availability plan changed. Refresh and try again.");
        }
        const plan = { ...request.plan, revision: current.revision + 1, updatedAt: ports.now() };
        await ports.write({ availability: plan });
        return { ok: true, availability: plan };
      });
    }
    if (me.isContainedOutpost) return refuse("contained", "An isolated Outpost does not run Factory projects.");
    if (request.operation === "share") return await configureShare(request, callerId);
    if (request.operation === "holders") return configureHolders(request.repositoryKey, request.holders, callerId);
    const { repositoryKey } = request.workflow;
    const before = recordFor(repositoryKey);
    const answer = await configureWorkflow(request.workflow, callerId);
    const after = recordFor(repositoryKey);
    const changed = !!after
      && (!before || factoryFleetWorkflowKey(before.workflow) !== factoryFleetWorkflowKey(after.workflow));
    // A round repeats the workflow to machines without a share. If that started a round here too,
    // two instances that both believe they coordinate would answer each other without end.
    if (answer.ok && (changed || request.announce || before?.ownerProjectKey !== after?.ownerProjectKey)) {
      runBudgets(repositoryKey);
    }
    if (changed) offerWork(repositoryKey);
    return answer;
  }

  function indexProjects(status: FactoryPeerStatusResponse | undefined) {
    const index = new Map<string, FactoryFleetProjectStatus>();
    for (const project of status?.projects ?? []) {
      const key = project.repositoryKey;
      if (!index.has(key)) index.set(key, project);
    }
    return index;
  }

  function remember(
    instanceId: string, request: FactoryPeerStatusRequest, status: FactoryPeerStatusResponse, order: number,
  ): void {
    const last = seen.get(instanceId);
    const projects = new Map(last?.projects);
    const reported = indexProjects(status);
    for (const repositoryKey of request.repositoryKeys) {
      const known = projects.get(repositoryKey);
      if (known && known.order > order) continue;
      let project = reported.get(repositoryKey);
      if (project) absent.delete(`${instanceId} ${repositoryKey}`);
      else absent.add(`${instanceId} ${repositoryKey}`);
      // A budget round does not ask for the settings, so the ones read for the same workflow stay known.
      if (project?.desired && !request.includeSettings && known?.project?.settings && known.project.desired
        && factoryFleetWorkflowKey(known.project.desired) === factoryFleetWorkflowKey(project.desired)) {
        project = { ...project, settings: known.project.settings };
      }
      projects.delete(repositoryKey);
      projects.set(repositoryKey, { order, ...(project ? { project } : {}) });
    }
    const kept = [...projects].slice(-MAX_FACTORY_FLEET_REPOSITORIES);
    const newest = last && last.order > order ? last : { order, at: ports.now(), status };
    seen.set(instanceId, {
      ...newest,
      status: { ...newest.status, projects: kept.map(([, entry]) => entry.project).filter((project) => project !== undefined) },
      projects: new Map(kept),
    });
  }

  async function readPeer(peer: ListedPeer, request: FactoryPeerStatusRequest): Promise<FactoryFleetPeerRead> {
    const { instanceId } = peer;
    // Once disconnected, none of the outstanding requests can attest to
    // the next connection, even if the old response is still in flight.
    if (peer.unavailable) {
      reads.delete(instanceId);
      return peer.unavailable;
    }
    const pending = reads.get(instanceId) ?? new Map<string, Promise<FactoryFleetPeerRead>>();
    const key = JSON.stringify(request);
    const active = pending.get(key);
    if (active) return await active;
    lastRead += 1;
    const order = lastRead;
    const read = ports.readPeer(instanceId, request).then((answer): FactoryFleetPeerRead => {
      if (reads.get(instanceId) !== pending) {
        return { reach: "disconnected", detail: "The connection changed before this machine answered." };
      }
      if (answer.reach === "ready") remember(instanceId, request, answer.status, order);
      return answer;
    });
    pending.set(key, read);
    reads.set(instanceId, pending);
    try {
      return await read;
    } finally {
      pending.delete(key);
      if (!pending.size && reads.get(instanceId) === pending) reads.delete(instanceId);
    }
  }

  async function configureHost(instanceId: string, request: FactoryPeerConfigureRequest): Promise<FactoryPeerConfigureResponse> {
    return instanceId === localId()
      ? await configure(request, instanceId)
      : await ports.configurePeer(instanceId, request);
  }

  function involvedPeers(repositoryKey: string, members: readonly string[]): ListedPeer[] {
    const hosts = ports.repositoryHosts(repositoryKey);
    return ports.peers().filter((peer) => !peer.isContainedOutpost
      && (members.includes(peer.instanceId)
        || hosts.get(peer.instanceId) === "yes"
        || (hosts.get(peer.instanceId) !== "no" && !absent.has(`${peer.instanceId} ${repositoryKey}`))));
  }

  const workHolders = createFactoryWorkHolders({
    store: ports.workHolders,
    localId,
    isShared: (repositoryKey) => {
      const members = recordFor(repositoryKey)?.workflow.members;
      return !!members?.some((member) => member !== localId());
    },
    audience: (repositoryKey) => {
      const members = recordFor(repositoryKey)?.workflow.members;
      return members ? involvedPeers(repositoryKey, members).map((peer) => peer.instanceId) : [];
    },
    async send(instanceId, repositoryKey, holders) {
      const answer = await ports.configurePeer(instanceId, { operation: "holders", repositoryKey, holders });
      return answer.ok || answer.reason !== "stale";
    },
    placedWork: (repositoryKeys) => ports.placedWork(repositoryKeys),
    now: () => ports.now(),
    onError: (message, error) => ports.onError(message, error),
  });

  function budgetReading(
    instanceId: string,
    workflow: FactoryFleetWorkflow,
    project: FactoryFleetProjectStatus | undefined,
    enrollment: FactoryPeerStatusResponse["enrollment"],
  ): FactoryBudgetHostReading {
    const member = workflow.members.includes(instanceId);
    return {
      instanceId,
      reachable: true,
      member,
      eligible: member && !!project?.ownerProjectKey && !project.error
        && !!enrollment?.costsConfirmed && enrollment.dailySpendUsd > 0,
      usedUsd: project?.desired ? project.spend.usedUsd : 0,
      ...(project?.share ? { share: project.share } : {}),
    };
  }

  async function readBudgetHosts(workflow: FactoryFleetWorkflow): Promise<FactoryBudgetHostReading[] | undefined> {
    const me = localId();
    if (!me) return undefined;
    const { repositoryKey, members } = workflow;
    let newer = false;
    const silent = (instanceId: string): FactoryBudgetHostReading => {
      const project = seen.get(instanceId)?.status.projects.find((entry) => entry.repositoryKey === repositoryKey);
      return {
        instanceId, reachable: false, eligible: false, member: members.includes(instanceId),
        usedUsd: project?.spend.usedUsd ?? 0, ...(project?.share ? { share: project.share } : {}),
      };
    };
    const peers = involvedPeers(repositoryKey, members);
    const readings = await Promise.all(peers.map(async (peer) => {
      const { instanceId } = peer;
      const member = members.includes(instanceId);
      const read = await readPeer(peer, { repositoryKeys: [repositoryKey] })
        .catch((error: unknown): FactoryFleetPeerRead => ({ reach: "stale", detail: text(error) }));
      if (read.reach !== "ready") {
        // A machine that cannot hold a share cannot be waited for either.
        return !member && (read.reach === "unsupported" || read.reach === "denied") ? undefined : silent(instanceId);
      }
      let project = read.status.projects.find((entry) => entry.repositoryKey === repositoryKey);
      if (!project && !member) return undefined;
      const theirs = project?.desired;
      const order = theirs ? compareFactoryFleetWorkflows(theirs, workflow) : -1;
      if (order > 0) {
        const adopted = await configureWorkflow(theirs!, instanceId);
        if (adopted.ok || adopted.reason === "stale") newer = true;
        return silent(instanceId);
      }
      // A member without a budget may have gained its checkout since. Repeating a stored workflow writes nothing.
      if (order < 0 || (member && !project?.share?.usd)) {
        const answer = await ports.configurePeer(instanceId, { operation: "workflow", workflow }).catch(() => undefined);
        if (!answer?.ok) {
          // Only a stored workflow can carry a share. A machine that has none and just refused one holds nothing,
          // so an owner who has not enrolled it yet does not stop the others. "stale" means one arrived meanwhile.
          return answer && !theirs && answer.reason !== "stale" ? undefined : silent(instanceId);
        }
        project = answer.project;
      }
      return budgetReading(instanceId, workflow, project, read.status.enrollment);
    }));
    if (newer) return undefined;
    if (members.includes(me) && !recordFor(repositoryKey)?.ownerProjectKey) await configureWorkflow(workflow, me);
    const { enrollment } = ports.readState();
    const known = new Set([me, ...peers.map((peer) => peer.instanceId)]);
    return [
      budgetReading(me, workflow, await projectStatus(repositoryKey), enrollment && {
        grants: enrollment.grants, dailySpendUsd: enrollment.dailySpendUsd, costsConfirmed: !!enrollment.costs,
      }),
      ...readings.filter((reading) => reading !== undefined),
      ...members.filter((id) => !known.has(id)).map(silent),
    ];
  }

  const budgets = createFactoryBudgetCoordinator({
    async readAuthority(repositoryKey) {
      const me = ports.local();
      const record = recordFor(repositoryKey);
      if (!me || me.isContainedOutpost || !record) return undefined;
      const authority = await ports.readAuthority(repositoryKey);
      return authority.authorized
        ? { workflow: record.workflow, epoch: authority.epoch, coordinatorId: me.instanceId }
        : undefined;
    },
    readHosts: readBudgetHosts,
    async sendShare(instanceId, share, replacesSequence, workflow) {
      const answer = await configureHost(instanceId, {
        operation: "share", share, replacesSequence, workflowKey: factoryFleetWorkflowKey(workflow),
      });
      return answer.ok && answer.project?.share
        ? { share: answer.project.share, usedUsd: answer.project.spend.usedUsd }
        : undefined;
    },
    now: () => ports.now(),
  });

  function runBudgets(repositoryKey: string): void {
    void budgets.run(repositoryKey).catch((error: unknown) => ports.onError("Factory budget round failed", error));
  }

  /** A changed workflow can bring in machines that have not heard which items are already placed. */
  function offerWork(repositoryKey: string): void {
    const members = recordFor(repositoryKey)?.workflow.members ?? [];
    void workHolders.offer(involvedPeers(repositoryKey, members).map((peer) => peer.instanceId), [repositoryKey])
      .catch((error: unknown) => ports.onError("Factory work holders were not offered", error));
  }

  /** The local operator's change. Machines that leave hear it first, because their share must come back. */
  async function setWorkflow(input: FactoryFleetWorkflowInput): Promise<FactoryFleetWorkflowResult> {
    const me = ports.local();
    if (!me) return { ok: false, detail: "This instance has no Federation identity yet.", hosts: [] };
    if (me.isContainedOutpost) return { ok: false, detail: "An isolated Outpost cannot manage Factory projects.", hosts: [] };
    const { repositoryKey } = input;
    const before = recordFor(repositoryKey)?.workflow;
    const peers = involvedPeers(repositoryKey, [...input.members, ...before?.members ?? []]);
    const reached = new Map<string, FactoryFleetPeerRead>();
    await Promise.all(peers.map(async (peer) => {
      const { instanceId } = peer;
      reached.set(instanceId, await readPeer(peer, { repositoryKeys: [repositoryKey] })
        .catch((error: unknown): FactoryFleetPeerRead => ({ reach: "stale", detail: text(error) })));
    }));
    const newest = newestFactoryFleetWorkflow([before, ...[...reached.values()].map((read) => read.reach === "ready"
      ? read.status.projects.find((project) => project.repositoryKey === repositoryKey)?.desired
      : undefined)]);
    if ((newest && factoryFleetWorkflowKey(newest)) !== input.expectedKey) {
      return {
        ok: false, detail: "The project's workflow changed. Refresh and try again.", hosts: [],
        ...(newest ? { workflow: newest } : {}),
      };
    }
    const workflow: FactoryFleetWorkflow = {
      repositoryKey,
      revision: (newest?.revision ?? 0) + 1,
      updatedAt: ports.now(),
      updatedByInstanceId: me.instanceId,
      members: [...new Set(input.members)].sort(),
      grants: factoryFleetGrants.filter((grant) => input.grants.includes(grant)),
      dailyBudgetUsd: input.dailyBudgetUsd,
    };
    const labels = new Map(peers.map((peer) => [peer.instanceId, peer.label]));
    const labelFor = (id: string) => labels.get(id) ?? id;
    const tell = async (instanceId: string) => {
      const read = reached.get(instanceId);
      const answer = read && read.reach !== "ready"
        ? { ok: false as const, detail: read.detail }
        : await ports.configurePeer(instanceId, { operation: "workflow", workflow })
          .catch(() => ({ ok: false as const, detail: WITHOUT_ANSWER }));
      return { instanceId, label: labelFor(instanceId), ok: answer.ok, ...(answer.ok ? {} : { detail: answer.detail }) };
    };
    const leaving = (newest?.members ?? []).filter((id) => id !== me.instanceId
      && !workflow.members.includes(id) && !input.forget?.includes(id));
    // One machine that cannot confirm stops the change, so the others must not have made it already.
    const silent = leaving.filter((id) => reached.get(id)?.reach !== "ready");
    if (silent.length) {
      return {
        ok: false, detail: "A machine that leaves the project has to confirm first.",
        hosts: silent.map((instanceId) => {
          const read = reached.get(instanceId);
          return {
            instanceId, label: labelFor(instanceId), ok: false,
            detail: read && read.reach !== "ready" ? read.detail : WITHOUT_ANSWER,
          };
        }),
      };
    }
    const left = await Promise.all(leaving.map(tell));
    if (left.some((host) => !host.ok)) {
      return { ok: false, detail: "A machine that leaves the project has to confirm first.", hosts: left };
    }
    const stored = await configureWorkflow(workflow, me.instanceId);
    if (!stored.ok) return { ok: false, detail: stored.detail, hosts: left };
    const hosts = await Promise.all(peers.map((peer) => peer.instanceId).filter((id) => !leaving.includes(id)).map(tell));
    runBudgets(repositoryKey);
    offerWork(repositoryKey);
    return {
      ok: true, workflow,
      // The others only keep a copy, so their refusal is not the operator's problem.
      hosts: [...left, ...hosts.filter((host) => host.ok || workflow.members.includes(host.instanceId))],
    };
  }

  /**
   * The local operator's permission for managers. Null takes it back.
   *
   * Only code on this machine may call this: `configure` has no way to reach it.
   * `repositoryKeys` are this machine's projects. Managers may have offered a workflow for them before.
   */
  async function setEnrollment(
    enrollment: FactoryFleetEnrollment | null, repositoryKeys: readonly string[] = [],
  ): Promise<void> {
    await serialize("enrollment", async () => await ports.write({ enrollment }));
    const known = Object.keys(ports.readState().fleet ?? {});
    // The workflow may have arrived before this machine allowed any of it.
    if (enrollment) await mapLimited(known, async (repositoryKey) => await applySettings(repositoryKey, true, true));
    for (const repositoryKey of known) runBudgets(repositoryKey);
    await mapLimited(
      ports.peers().filter((peer) => isManager(peer.instanceId)),
      async (peer) => await syncPeer(peer.instanceId, repositoryKeys, true),
    );
  }

  /**
   * Brings a machine that just connected and this one to the same workflows.
   *
   * `announce` sends an equal workflow again, so a coordinator reads this machine and divides the budget anew.
   */
  async function syncPeer(
    instanceId: string, alsoRepositoryKeys: readonly string[] = [], announce = false,
  ): Promise<void> {
    const peer = ports.peers().find((entry) => entry.instanceId === instanceId);
    const fleet = ports.readState().fleet ?? {};
    const repositoryKeys = [...new Set([...Object.keys(fleet), ...alsoRepositoryKeys])]
      .slice(0, MAX_FACTORY_FLEET_REPOSITORIES);
    if (!peer || peer.isContainedOutpost || !repositoryKeys.length) return;
    const read = await readPeer(peer, { repositoryKeys });
    if (read.reach !== "ready") return;
    await mapLimited(repositoryKeys, async (repositoryKey) => {
      const ours = recordFor(repositoryKey)?.workflow;
      const theirs = read.status.projects.find((project) => project.repositoryKey === repositoryKey)?.desired;
      if (!ours && !theirs) return;
      const order = !ours ? 1 : theirs ? compareFactoryFleetWorkflows(theirs, ours) : -1;
      if (order > 0) await configureWorkflow(theirs!, instanceId);
      const current = recordFor(repositoryKey)?.workflow;
      if (current && (order < 0 || announce) && involvedPeers(repositoryKey, current.members).some((entry) => entry.instanceId === instanceId)) {
        await ports.configurePeer(instanceId, {
          operation: "workflow", workflow: current, ...(announce ? { announce } : {}),
        }).catch(() => undefined);
      }
      runBudgets(repositoryKey);
    });
    // Once for all projects, because finding this machine's own work lists every local checkout.
    await workHolders.offer([instanceId], repositoryKeys);
  }

  async function snapshot(repositoryKeys: readonly string[]): Promise<FactoryFleetSnapshot> {
    const me = ports.local();
    const keys = [...new Set([...repositoryKeys, ...Object.keys(ports.readState().fleet ?? {})])]
      .slice(0, MAX_FACTORY_FLEET_REPOSITORIES);
    const request: FactoryPeerStatusRequest = { repositoryKeys: keys, includeSettings: true };
    const own: FactoryFleetHostView[] = me
      ? [{
        ...me, isLocal: true, reach: "ready", statusAt: ports.now(), status: await status(request, me.instanceId),
      }]
      : [];
    const hosts = [...own, ...await Promise.all(ports.peers().map(async (entry): Promise<FactoryFleetHostView> => {
      const { unavailable: _, ...peer } = entry;
      const read = await readPeer(entry, request)
        .catch((error: unknown): FactoryFleetPeerRead => ({ reach: "stale", detail: text(error) }));
      const last = seen.get(peer.instanceId);
      return {
        ...peer, isLocal: false, reach: read.reach,
        ...(read.reach === "ready" ? {} : { reachDetail: read.detail }),
        ...(last ? { statusAt: last.at, status: last.status } : {}),
      };
    }))];
    const today = utcDay(ports.now());
    const byHost = hosts.map(host => indexProjects(host.status));
    const projects = await mapLimited(keys, async (repositoryKey) => {
      const rows = hosts.map((host, i) => ({ host, project: byHost[i]!.get(repositoryKey) }));
      const desired = newestFactoryFleetWorkflow(rows.map(({ project }) => project?.desired));
      const authority = await ports.readAuthority(repositoryKey).catch(() => undefined);
      const active = authority?.authorized ? me?.instanceId : authority?.activeHostInstanceId;
      const label = active === me?.instanceId ? me?.label : authority?.activeHostLabel;
      return {
        repositoryKey,
        ...(desired ? { desired } : {}),
        ...(authority && active
          ? { coordinator: { instanceId: active, ...(label ? { label } : {}), isLocal: active === me?.instanceId, detail: authority.detail } }
          : {}),
        budget: {
          dailyBudgetUsd: desired?.dailyBudgetUsd ?? 0,
          usedUsd: rows.reduce((sum, { project }) => sum
            + (project?.desired && project.spend.day === today ? project.spend.usedUsd : 0), 0),
          sharedUsd: rows.reduce((sum, { project }) => sum + (project?.share?.usd ?? 0), 0),
          staleHosts: rows.filter(({ host, project }) => host.reach !== "ready"
            && (desired?.members.includes(host.instanceId) || project?.share)).map(({ host }) => host.instanceId),
        },
      };
    });
    return { readAt: ports.now(), hosts, projects };
  }

  /** Undefined when the peer has no plan to read. Rejects when it did not answer. */
  async function peerAvailability(peer: ListedPeer | undefined): Promise<(FactoryAvailabilitySnapshot & { enrolled: boolean }) | undefined> {
    if (!peer) throw new Error("This machine is not connected.");
    const read = await readPeer(peer, { repositoryKeys: [] });
    if (read.reach === "ready") return { ...read.status.availability, enrolled: read.status.enrollment !== undefined };
    if (read.reach === "unsupported") return undefined;
    throw new Error(read.detail);
  }

  return {
    status,
    configure,
    setWorkflow,
    setEnrollment,
    configureHost,
    snapshot,
    syncPeer,
    /** Finishes one budget round, when this instance coordinates the project. */
    runBudgets: (repositoryKey: string) => budgets.run(repositoryKey),
    localAvailability,
    workHolders,
    /** A machine that never enrolled keeps the rules it had before projects were shared. */
    admitsCoordinator: (instanceId: string): boolean => !ports.readState().enrollment || isManager(instanceId),
    projectMembers: (repositoryKey: string): readonly string[] | undefined => recordFor(repositoryKey)?.workflow.members,
    localEnrolled: (): boolean => ports.readState().enrollment !== undefined,
    async peerAvailability(instanceId: string) {
      return await peerAvailability(ports.peers().find((entry) => entry.instanceId === instanceId));
    },
    /** Only discovery shares a directory. Each status request still goes through the live owner. */
    placementAvailability(peers: readonly ListedPeer[]) {
      const directory = new Map(peers.map(peer => [peer.instanceId, peer]));
      // Placement skips disconnected peers, so readPeer won't see those losses itself.
      for (const id of reads.keys()) {
        const peer = directory.get(id);
        if (!peer || peer.unavailable) reads.delete(id);
      }
      return (instanceId: string) => peerAvailability(directory.get(instanceId));
    },
  };
}

export type FactoryFleetOwner = ReturnType<typeof createFactoryFleetOwner>;
