import { describe, expect, it, vi } from "vitest";
import { defaultFactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import type { FactoryFleetEnrollment, FactoryFleetHostView, FactoryFleetSnapshot } from "@pwragent/shared/factory-fleet";
import { factoryFleetAgentView } from "../factory/factory-fleet-agent-view";
import {
  createFactoryFleetCommands, validateFactoryFleetCommand, type FactoryFleetCommandDeps,
} from "../factory/factory-fleet-command";

const REPO = "github.com/northwind-labs/aster";
const M4 = "pwr_00000000-0000-4000-8000-000000000004";
const M5 = "pwr_00000000-0000-4000-8000-000000000005";
const OUTPOST = "pwr_00000000-0000-4000-8000-000000000009";
const PROJECT = "directory:/example/aster";

function make(options: { attested?: string; turnMaxUsd?: number; enrollment?: FactoryFleetEnrollment; localId?: string } = {}) {
  const setEnrollment = vi.fn<FactoryFleetCommandDeps["fleet"]["setEnrollment"]>(async () => undefined);
  const configureHost = vi.fn<FactoryFleetCommandDeps["fleet"]["configureHost"]>(async () => ({
    ok: false, reason: "not_enrolled", detail: "Not allowed.",
  }));
  const commands = createFactoryFleetCommands({
    fleet: {
      setEnrollment, configureHost,
      setWorkflow: vi.fn(async () => ({ ok: false, detail: "Changed.", hosts: [] })),
      snapshot: vi.fn(async () => ({ readAt: 1, hosts: [], projects: [] })),
    },
    readFactory: () => ({ enrollment: options.enrollment }),
    readSetup: async () => ({
      assignment: { attestedPlanDigest: options.attested ?? "plan-1" },
      automation: {
        models: { repair: "m" }, modelOptions: { repair: { reasoningEffort: "high" } },
        turnMaxUsd: "turnMaxUsd" in options ? options.turnMaxUsd : 2,
      },
      plan: { digest: "plan-1" },
    }) as unknown as Awaited<ReturnType<FactoryFleetCommandDeps["readSetup"]>>,
    localRepositoryKeys: async () => [REPO],
    localInstanceId: () => options.localId ?? M4,
    isContainedOutpost: (id) => id === OUTPOST,
  });
  return { commands, setEnrollment, configureHost };
}

const enroll = (change: Record<string, unknown> = {}) => ({
  action: "enroll",
  enrollment: { managers: [M4, M5], grants: ["track_project", "pr_late"], dailySpendUsd: 10, costsFromProjectKey: PROJECT, ...change },
});

describe("enrolling this machine", () => {
  it("copies the costs its operator confirmed and offers its own projects", async () => {
    const { commands, setEnrollment } = make();
    expect(await commands.command(enroll())).toEqual({ ok: true });
    expect(setEnrollment).toHaveBeenCalledWith({
      managers: [M5], grants: ["track_project", "pr_late"], dailySpendUsd: 10,
      costs: { planDigest: "plan-1", models: { repair: "m" }, modelOptions: { repair: { reasoningEffort: "high" } }, turnMaxUsd: 2 },
    }, [REPO]);
  });

  it.each([
    ["an old confirmation", { attested: "plan-0" }],
    ["no confirmation", { attested: "" }],
    ["no turn limit", { turnMaxUsd: undefined }],
  ])("does not take %s for confirmed costs", async (_name, options) => {
    const { commands, setEnrollment } = make(options);
    await expect(commands.command(enroll())).rejects.toThrow("not confirmed");
    expect(setEnrollment).not.toHaveBeenCalled();
  });

  it("keeps the confirmed costs when only another setting changes", async () => {
    const costs = { planDigest: "plan-1", models: {}, turnMaxUsd: 3 } as NonNullable<FactoryFleetEnrollment["costs"]>;
    const { commands, setEnrollment } = make({ enrollment: { managers: [], grants: [], dailySpendUsd: 0, costs } });
    await commands.command(enroll({ costsFromProjectKey: undefined }));
    expect(setEnrollment.mock.calls[0]?.[0]).toMatchObject({ costs });
  });

  it("refuses a daily limit that no turn fits in", async () => {
    const { commands, setEnrollment } = make();
    expect(await commands.command(enroll({ dailySpendUsd: 1 }))).toMatchObject({ ok: false });
    expect(await commands.command(enroll({ dailySpendUsd: 0 }))).toEqual({ ok: true });
    expect(setEnrollment).toHaveBeenCalledTimes(1);
  });

  it("never lets an isolated Outpost join or manage", async () => {
    const manager = make();
    expect(await manager.commands.command(enroll({ managers: [M5, OUTPOST] }))).toMatchObject({ ok: false });
    const self = make({ localId: OUTPOST });
    expect(await self.commands.command(enroll())).toMatchObject({ ok: false });
    expect(manager.setEnrollment).not.toHaveBeenCalled();
    expect(self.setEnrollment).not.toHaveBeenCalled();
  });

  it("ends without asking another machine", async () => {
    const { commands, setEnrollment } = make();
    expect(await commands.command({ action: "end_enrollment" })).toEqual({ ok: true });
    expect(setEnrollment).toHaveBeenCalledWith(null);
  });
});

it("passes on why another machine refused", async () => {
  const { revision: _revision, updatedAt: _updatedAt, ...plan } = defaultFactoryAvailabilityPlan();
  const { commands, configureHost } = make();
  expect(await commands.command({ action: "set_availability", instanceId: M5, expectedRevision: 0, plan }))
    .toEqual({ ok: false, detail: "Not allowed." });
  expect(configureHost).toHaveBeenCalledWith(M5, { operation: "availability", expectedRevision: 0, plan });
});

it.each([
  [undefined],
  [{ action: "configure" }],
  [{ action: "read", repositoryKeys: "all" }],
  [enroll({ grants: ["everything"] })],
  [enroll({ dailySpendUsd: -1 })],
  [enroll({ dailySpendUsd: Number.NaN })],
  [enroll({ managers: [7] })],
  [{ action: "set_workflow", workflow: { repositoryKey: REPO, members: "all", grants: [], dailyBudgetUsd: 1 } }],
])("rejects a malformed command %#", (raw) => {
  expect(() => validateFactoryFleetCommand(raw)).toThrow();
});

it("shows an agent each machine's state without the owner's private notes", () => {
  const plan = { ...defaultFactoryAvailabilityPlan(), mode: "draining" as const, note: "PRIVATE at the airport" };
  const host = (instanceId: string, change: Partial<FactoryFleetHostView> = {}): FactoryFleetHostView => ({
    instanceId, label: instanceId.slice(-1), isLocal: false, isContainedOutpost: false, reach: "ready", ...change,
  });
  const fleet: FactoryFleetSnapshot = {
    readAt: 5,
    hosts: [
      host(M4, { isLocal: true }),
      host(M5, {
        reach: "disconnected", reachDetail: "Not connected.", statusAt: 3,
        status: {
          instanceId: M5, instanceLabel: "M5", sampledAt: 3, availability: { plan },
          projects: [{ repositoryKey: REPO, spend: { day: "2026-12-22", usedUsd: 4, limitUsd: 10 } }],
        },
      }),
      host(OUTPOST, { isContainedOutpost: true, reach: "denied" }),
    ],
    projects: [{ repositoryKey: REPO, budget: { dailyBudgetUsd: 30, usedUsd: 4, sharedUsd: 30, staleHosts: [M5] } }],
  };
  const view = factoryFleetAgentView(fleet, REPO, 5);
  expect(view.machines).toMatchObject([
    { instanceId: M4, local: true },
    { instanceId: M5, reach: "disconnected", statusAt: 3, availability: { state: "draining" }, spentTodayUsd: 4 },
    { instanceId: OUTPOST, isolatedOutpost: true, reach: "denied" },
  ]);
  expect(JSON.stringify(view)).not.toContain("PRIVATE");
});
