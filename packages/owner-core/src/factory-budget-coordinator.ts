import {
  factoryFleetWorkflowKey,
  type FactoryBudgetShare,
  type FactoryFleetWorkflow,
} from "@pwragent/shared/factory-fleet";
import { planFactoryBudgetShares } from "./factory-fleet";

/** One machine's part in a budget round, as read just now. */
export interface FactoryBudgetHostReading {
  instanceId: string;
  /** False when it did not answer. The other fields are then only what was last known. */
  reachable: boolean;
  /** True when it runs the project and its owner lets it spend. */
  eligible: boolean;
  member: boolean;
  usedUsd: number;
  share?: FactoryBudgetShare;
}

export interface FactoryBudgetCoordinatorPorts {
  /** Undefined when this instance does not coordinate the project now. */
  readAuthority(repositoryKey: string): Promise<{
    workflow: FactoryFleetWorkflow;
    epoch: number;
    coordinatorId: string;
  } | undefined>;
  /**
   * Every member, any other reachable machine that has or had a share, and every
   * other machine known to have the repository that does not answer. A silent
   * machine may have joined or coordinated the project without this one knowing.
   *
   * A machine counts as reachable only once it stored this workflow. Whoever
   * coordinates next then learns the members from any machine that got a share.
   * Undefined when a machine had a newer workflow, which is stored here now.
   */
  readHosts(workflow: FactoryFleetWorkflow): Promise<FactoryBudgetHostReading[] | undefined>;
  /** The share in force after the request, with the spending at that moment. Undefined without an answer. */
  sendShare(
    instanceId: string,
    share: FactoryBudgetShare,
    replacesSequence: number,
    workflow: FactoryFleetWorkflow,
  ): Promise<{ share: FactoryBudgetShare; usedUsd: number } | undefined>;
  now(): number;
}

/** A machine that answered in this round, with the share in force there. */
interface FencedHost {
  eligible: boolean;
  usedUsd: number;
  share: FactoryBudgetShare;
}

interface ProjectState {
  epoch: number;
  /** The last share each machine confirmed to this coordinator, with no later message unanswered. */
  confirmed: Map<string, FactoryBudgetShare>;
}

const MAX_PASSES = 4;

function sameShare(a: FactoryBudgetShare | undefined, b: FactoryBudgetShare | undefined): boolean {
  return !!a && !!b && a.sequence === b.sequence && a.refineryEpoch === b.refineryEpoch
    && a.coordinatorId === b.coordinatorId && a.usd === b.usd;
}

/**
 * Divides one project's daily ceiling across its machines.
 *
 * The first message to a machine only repeats what it reported. After that, no
 * earlier message can take effect there. While any machine does not answer, the
 * answering machines divide only what they already hold together: another
 * coordinator may have given out the rest.
 */
export function createFactoryBudgetCoordinator(ports: FactoryBudgetCoordinatorPorts) {
  const projects = new Map<string, ProjectState>();
  const running = new Map<string, { promise: Promise<void>; again: boolean }>();

  /** True when the round has to start again with a newer workflow. */
  async function round(repositoryKey: string): Promise<boolean> {
    const authority = await ports.readAuthority(repositoryKey);
    if (!authority) {
      projects.delete(repositoryKey);
      return false;
    }
    const { workflow, epoch, coordinatorId } = authority;
    let state = projects.get(repositoryKey);
    if (!state || state.epoch !== epoch) {
      state = { epoch, confirmed: new Map() };
      projects.set(repositoryKey, state);
    }
    const { confirmed } = state;
    const readings = await ports.readHosts(workflow);
    if (!readings) return true;
    const budgetUsd = workflow.dailyBudgetUsd;
    let ceilingUsd = Math.max(budgetUsd, ...readings.map((reading) => reading.share?.ceilingUsd ?? 0));
    const fenced = new Map<string, FencedHost>();
    /** Spent today by machines that left. */
    let goneUsd = 0;

    async function send(
      instanceId: string,
      usd: number,
      before: { eligible: boolean; share?: FactoryBudgetShare },
    ): Promise<void> {
      const replaces = before.share?.sequence ?? 0;
      const share: FactoryBudgetShare = {
        repositoryKey, usd, ceilingUsd, refineryEpoch: epoch, sequence: Math.max(ports.now(), replaces + 1), coordinatorId,
      };
      // Without an answer the share may or may not be in force. The next round starts over with this machine.
      confirmed.delete(instanceId);
      fenced.delete(instanceId);
      const answer = await ports.sendShare(instanceId, share, replaces, workflow).catch(() => undefined);
      if (!answer || !sameShare(answer.share, share)) return;
      confirmed.set(instanceId, share);
      fenced.set(instanceId, { eligible: before.eligible, usedUsd: answer.usedUsd, share });
    }

    await Promise.all(readings.map(async ({ instanceId, reachable, member, eligible, usedUsd, share }) => {
      if (!reachable) return;
      // A machine that knows it left gave its share up, and refuses any other amount.
      if (!share?.usd && !member) {
        goneUsd += usedUsd;
        return;
      }
      if (share && sameShare(confirmed.get(instanceId), share)) fenced.set(instanceId, { eligible, usedUsd, share });
      else await send(instanceId, share?.usd ?? 0, { eligible, ...(share ? { share } : {}) });
    }));

    const everyMachineAnswered = readings.every((reading) => (
      fenced.has(reading.instanceId) || (reading.reachable && !reading.member && !reading.share?.usd)
    ));
    const heldUsd = [...fenced.values()].reduce((sum, host) => sum + Math.max(host.share.usd, host.usedUsd), goneUsd);
    const elsewhereUsd = everyMachineAnswered ? 0 : Math.max(0, ceilingUsd - heldUsd);
    // From here the total can only shrink towards the ceiling, so the next coordinator can rely on this.
    ceilingUsd = Math.max(budgetUsd, heldUsd + elsewhereUsd);

    // A change sent without an answer keeps the larger of both amounts reserved.
    const mayHold = new Map<string, number>();
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      const lost = [...mayHold.keys()].filter((id) => !fenced.has(id));
      const changes = planFactoryBudgetShares(budgetUsd, [
        { instanceId: "", eligible: false, confirmed: false, heldUsd: elsewhereUsd + goneUsd, usedUsd: 0 },
        ...[...fenced].map(([instanceId, host]) => ({
          instanceId, eligible: host.eligible, confirmed: true, heldUsd: host.share.usd, usedUsd: host.usedUsd,
        })),
        ...lost.map((instanceId) => ({
          instanceId, eligible: false, confirmed: false, heldUsd: mayHold.get(instanceId)!, usedUsd: 0,
        })),
      ]);
      if (!changes.length) return false;
      const lowered = changes.filter((change) => change.direction === "lower");
      // The plan raises only from what is free. Lowering first saves a second message to the same machine.
      await Promise.all((lowered.length ? lowered : changes).map(async ({ instanceId, usd }) => {
        const host = fenced.get(instanceId)!;
        mayHold.set(instanceId, Math.max(host.share.usd, usd));
        await send(instanceId, usd, host);
      }));
    }
    return false;
  }

  return {
    /** Safe to call often. One round runs per project, and a call during it adds one more. */
    async run(repositoryKey: string): Promise<void> {
      const active = running.get(repositoryKey);
      if (active) {
        active.again = true;
        return await active.promise;
      }
      const entry = { again: false, promise: Promise.resolve() };
      running.set(repositoryKey, entry);
      entry.promise = (async () => {
        try {
          do {
            entry.again = false;
            if (await round(repositoryKey)) entry.again = true;
          } while (entry.again);
        } finally {
          running.delete(repositoryKey);
        }
      })();
      await entry.promise;
    },
  };
}

export type FactoryBudgetCoordinator = ReturnType<typeof createFactoryBudgetCoordinator>;

/** The owner's side: whether this share may replace the one in force. */
export function factoryBudgetShareApplies(
  request: { share: FactoryBudgetShare; replacesSequence: number; workflowKey: string },
  record: { workflow: FactoryFleetWorkflow; share?: FactoryBudgetShare },
  localInstanceId: string,
): boolean {
  const { share, replacesSequence, workflowKey } = request;
  return workflowKey === factoryFleetWorkflowKey(record.workflow)
    && (record.workflow.members.includes(localInstanceId) || share.usd === 0)
    && (record.share?.sequence ?? 0) === replacesSequence
    && share.sequence > replacesSequence
    && share.refineryEpoch >= (record.share?.refineryEpoch ?? 0);
}

/**
 * The owner's side: gives the share up on learning that this machine left the project.
 * The new sequence keeps a delayed raise from matching if the machine joins again.
 */
export function retireFactoryBudgetShare(share: FactoryBudgetShare | undefined): FactoryBudgetShare | undefined {
  return share && share.usd > 0 ? { ...share, usd: 0, sequence: share.sequence + 1 } : share;
}
