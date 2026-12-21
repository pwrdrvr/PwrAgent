import { resolve } from "node:path";
import { createSetupProposalService, type SetupPorts, type SetupRecord, type SetupStore } from "@pwragent/owner-core/setup-proposal-service";
import type { FactorySetupGrant, FactorySetupPlan, SetupProposal, SetupThread } from "@pwragent/shared/setup-proposal";

export const project = "directory:" + resolve("fixture");
export const caller = { backend: "codex", threadId: "ordinary", turnId: "t" } as const;
export const agent = { backend: "codex", threadId: "worker", name: "Setup Agent", stamp: "original" } as const;
export const approve = (p: SetupProposal, grants: FactorySetupGrant[] = ["pr_late"]) =>
  ({ action: "approve" as const, id: p.id, version: p.version, grants });

function memory(): SetupStore {
  let row: SetupRecord | undefined;
  return {
    get: id => row?.proposal.id === id ? structuredClone(row) : undefined,
    list: () => row ? [structuredClone(row)] : [],
    latest: () => structuredClone(row),
    write(next) {
      if ((row?.sequence ?? 0) + 1 !== next.sequence) return false;
      row = structuredClone(next);
      return true;
    },
  };
}

export function fixture(store = memory()) {
  const plan: FactorySetupPlan = {
    instanceId: "local", projectKey: project, repositoryKey: "github.com/a/b", revision: "r", head: "abc",
    requiredGrants: ["pr_late", "route_jev"], prerequisites: [],
    changes: [{ grant: "pr_late", setting: "workflow", before: null, after: "standard" },
      { grant: "route_jev", setting: "route", before: null, after: "jev" }],
  };
  const effects = { created: 0, applied: [] as FactorySetupGrant[][], wakes: [] as SetupThread[], plans: 0 };
  const ports: SetupPorts = {
    store, now: () => Date.now(), alive: () => true,
    owner: () => ({ machineId: "machine", instanceId: "local" }),
    origin: (ref, key) => ref.threadId === caller.threadId && key === project ? { title: "Origin" } : undefined,
    candidate: async () => effects.created ? agent : null,
    inspect: async () => agent,
    create: async () => { effects.created++; return agent; },
    plan: async () => { effects.plans++; return plan; },
    apply: async (_, grants, authorize) => {
      await authorize();
      effects.applied.push([...grants]);
      return { status: "partial", readback: [{ setting: "workflow", value: "effective" }],
        remaining: [{ grant: "route_jev", reason: "Not approved." }] };
    },
    resume: async p => { effects.wakes.push(p.origin); },
  };
  return { ports, plan, effects, ...createSetupProposalService(ports) };
}
