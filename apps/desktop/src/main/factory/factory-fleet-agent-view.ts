import { resolveFactoryAvailability, type FactoryAvailabilitySnapshot } from "@pwragent/shared/factory-availability";
import type { FactoryFleetSnapshot } from "@pwragent/shared/factory-fleet";

/** Notes and period names are the owner's own text, so the reason is worked out without them. */
function publicAvailability(snapshot: FactoryAvailabilitySnapshot, now: number) {
  const { note: _note, periods, ...plan } = snapshot.plan;
  const { state, detail } = resolveFactoryAvailability({
    ...snapshot,
    plan: { ...plan, periods: periods.map(({ label: _label, ...period }) => period) },
  }, now);
  return { state, detail };
}

/** The machines of one project for a read-only Agent tool. Leaves out notes and plans, which are the owner's own text. */
export function factoryFleetAgentView(fleet: FactoryFleetSnapshot, repositoryKey: string, now: number) {
  const project = fleet.projects.find((entry) => entry.repositoryKey === repositoryKey);
  return {
    ...(project?.coordinator
      ? {
        coordinator: {
          instanceId: project.coordinator.instanceId,
          ...(project.coordinator.label ? { label: project.coordinator.label } : {}),
          detail: project.coordinator.detail,
        },
      }
      : {}),
    ...(project?.desired
      ? {
        workflow: {
          revision: project.desired.revision,
          members: project.desired.members,
          grants: project.desired.grants,
          dailyBudgetUsd: project.desired.dailyBudgetUsd,
        },
      }
      : {}),
    ...(project ? { budget: project.budget } : {}),
    machines: fleet.hosts.map((host) => {
      const status = host.status?.projects.find((entry) => entry.repositoryKey === repositoryKey);
      return {
        instanceId: host.instanceId,
        label: host.label,
        ...(host.isLocal ? { local: true } : {}),
        ...(host.isContainedOutpost ? { isolatedOutpost: true } : {}),
        reach: host.reach,
        ...(host.reachDetail ? { reachDetail: host.reachDetail } : {}),
        ...(host.statusAt === undefined ? {} : { statusAt: host.statusAt }),
        ...(host.status ? { availability: publicAvailability(host.status.availability, now) } : {}),
        ...(status
          ? {
            spentTodayUsd: status.spend.usedUsd,
            limitTodayUsd: status.spend.limitUsd,
            ...(status.settings
              ? { applied: status.settings.applied, blocked: status.settings.remaining }
              : {}),
            ...(status.error ? { error: status.error } : {}),
          }
          : {}),
      };
    }),
  };
}
