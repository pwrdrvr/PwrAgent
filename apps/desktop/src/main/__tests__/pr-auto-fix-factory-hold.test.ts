import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ForgeRoutingSummary } from "@pwragent/shared/forge-routing";
import type { FactoryRecoveryOwnerPorts } from "../factory-launch-recovery";
import * as navigationIndex from "../app-server/navigation-directory-index";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import * as settings from "../settings/desktop-settings-singleton";
import { createFactoryRecoveryStorage } from "../storage/factory-recovery-storage";
import { WorkflowService } from "../workflows/workflow-service";
import { autoFixFixture } from "./helpers/auto-fix-owner";

const project = "directory:/fixture/project";
const threadRef = buildThreadUrl({ backend: "codex", threadId: "repair" });
/** Guidance that tells an agent a new failure will be repaired. */
const promise = /will start a repair turn when a new failure|will receive its own repair turn/;

type Fixture = Awaited<ReturnType<typeof autoFixFixture>>;
type Owner = Pick<Fixture, "service" | "coordinator" | "registry">;
type Automation = "none" | "observe" | "live" | "paused" | "excluded";
type Row = { tracked?: boolean; workflow: "pr-late" | "pr-early"; automation: Automation; semiAuto: boolean };

function toml(row: Row): string {
  return [
    "[[factory.projects]]",
    `project_key = "${project}"`,
    ...row.tracked === undefined ? [] : [`tracked = ${row.tracked}`],
    `workflow = "${row.workflow}"`,
    ...row.semiAuto ? ['autopilot_mode = "semi_auto"'] : [],
    ...row.automation === "none" ? [] : [
      `automation_mode = "${row.automation === "observe" ? "observe" : "live"}"`,
      `automation_paused = ${row.automation === "paused"}`,
      `excluded_thread_refs = [${row.automation === "excluded" ? `"${threadRef}"` : ""}]`,
      'repair_authority = "auto_push"', 'merge_authority = "observe"', "automation_spend_usd = 5",
    ],
    "",
  ].join("\n");
}

/** The rule, restated from the operator's side rather than from the implementation. */
function expectedRoute({ tracked, workflow, automation, semiAuto }: Row): "ordinary" | "recovery" | "held" {
  // Semi-auto counted as opting in before `tracked` was written.
  const enrolled = tracked ?? semiAuto;
  if (automation === "none") return enrolled && workflow === "pr-late" ? "held" : "ordinary";
  return automation === "live" && enrolled && semiAuto ? "recovery" : "held";
}

function useConfig(root: string, text?: string) {
  const configPath = path.join(root, "factory-hold.toml");
  if (text !== undefined) writeFileSync(configPath, text);
  const config = new DesktopConfigStore({ configPath });
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue(config);
  vi.spyOn(settings, "getDesktopSettingsService").mockReturnValue(new DesktopSettingsService({
    configPath, configStore: config, env: {}, secretStore: new MemoryDesktopSecretStore(),
  }));
  return { read: () => readFileSync(configPath, "utf8") };
}

function observeOwner({ service, coordinator, registry }: Owner, pr: Fixture["pr"]) {
  service["threadForgeDirectoryKey"] = () => project;
  coordinator["options"].getCurrentPr = () => pr;
  coordinator["options"].getBudgetConfig = () => ({ capacity: 1000, refillPerMinute: 1000, pauseWhenEmpty: false });
  return {
    wake: vi.spyOn(registry, "submitTurnIfIdle").mockResolvedValue(
      { status: "started", turnId: "repair-turn" } as Awaited<ReturnType<typeof registry.submitTurnIfIdle>>,
    ),
    activity: vi.spyOn(service["prActivity"], "record"),
    poll: async () => await service["handlePrAutoDispatchSnapshots"]([pr], Date.now()),
  };
}

it("repairs, routes or visibly holds every saved Factory policy", async () => {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, identity, pr, root } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  const handle = vi.fn(async () => ({ phase: "published" }));
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  service["launchRecovery"] = { receipt: () => undefined, observe: vi.fn(), handle } as unknown as typeof service["launchRecovery"];

  for (const tracked of [true, false, undefined]) for (const workflow of ["pr-late", "pr-early"] as const)
    for (const automation of ["none", "observe", "live", "paused", "excluded"] as const) for (const semiAuto of [true, false]) {
      const row: Row = { tracked, workflow, automation, semiAuto };
      const label = JSON.stringify(row);
      const route = expectedRoute(row);
      useConfig(root, toml(row));
      await coordinator.resetForOperator(identity);
      for (const mock of [wake, activity, handle]) mock.mockClear();

      await poll();
      const pending = await store.getThreadPrAutoDispatchPending(identity);
      expect.soft(Boolean(pending), `scheduled ${label}`).toBe(route !== "held");
      const [state] = await service["listThreadPrAutoFixStates"](identity);
      const status = await service.getThreadPullRequestAutomationStatus(identity, identity);
      if (pending) await coordinator.sendPendingNow({ ...identity, fingerprint: pending.pending.fingerprint });
      expect.soft({ wakes: wake.mock.calls.length, recoveries: handle.mock.calls.length }, `dispatched ${label}`)
        .toEqual({ wakes: route === "ordinary" ? 1 : 0, recoveries: route === "recovery" ? 1 : 0 });

      // Owning the monitoring never depends on the policy. What starts a repair does.
      expect.soft(status.autoFixActive, `owns monitoring ${label}`).toBe(true);
      expect.soft(promise.test(status.guidance), `guidance promises ${label}`).toBe(route !== "held");
      expect.soft(Boolean(status.autoFixHold), `status hold ${label}`).toBe(route === "held");
      expect.soft(state, `listed ${label}`).toMatchObject({ state: "active" });
      expect.soft(state?.hold, `listed hold ${label}`).toBe(status.autoFixHold);
      if (route === "held") {
        expect.soft(status.guidance, `guidance reason ${label}`).toContain(status.autoFixHold);
        expect.soft(activity.mock.calls.map(([event]) => event.message), `activity reason ${label}`)
          .toContainEqual(expect.stringContaining(status.autoFixHold ?? "a hold reason"));
      }
    }
});

it("keeps the stack blocker beside the Factory hold in activity and guidance", async () => {
  const fixture = await autoFixFixture();
  const { service, store, identity, pr, root, stack } = fixture;
  const { activity, poll } = observeOwner(fixture, pr);
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));
  stack.mockResolvedValue("Held by #41: checks failing");
  const line = "#42 is held. #41 checks failing. Don't rebase, fix CI, or push this layer now.";
  service["threadStackGuidance"] = async () => [{ text: line, held: true }];

  await poll();
  const status = await service.getThreadPullRequestAutomationStatus(identity, identity);
  expect(status.autoFixHold).toMatch(/observe/);
  const [message] = activity.mock.calls.map(([event]) => event.message).filter((text) => /held/i.test(text));
  expect(message).toContain(status.autoFixHold);
  expect(message).toContain("Held by #41: checks failing");
  expect(status.guidance).toContain(line);
  expect(status.guidance).toContain(status.autoFixHold);
});

it("says no repair is needed for a healthy PR in a held project", async () => {
  const fixture = await autoFixFixture();
  const { pr, root, stack } = fixture;
  const { activity, poll } = observeOwner(fixture, pr);
  useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "observe", semiAuto: true }));
  Object.assign(pr, { state: "passing", checkState: "passing", mergeState: "mergeable" });
  await poll();
  expect(activity.mock.calls.map(([event]) => event.message))
    .toEqual(["No repair needed: no settled failure or merge conflict"]);
  expect(stack).not.toHaveBeenCalled();
});

it("shows the hold in Forge Automation's routing summary instead of a repair thread", async () => {
  const fixture = await autoFixFixture();
  const { service, registry, pr, root } = fixture;
  observeOwner(fixture, pr);
  vi.spyOn(service as unknown as { workflowProject: () => string }, "workflowProject").mockReturnValue("/fixture/project");
  const original = service["workflows"];
  const workflows = new WorkflowService(registry, vi.fn(), () => false, String);
  service["workflows"] = workflows;
  const ciRoute = async () => {
    const summary = await service.workflow({ operation: "workflow_forge_routing", args: { project: "/fixture/project" } });
    return (summary as ForgeRoutingSummary).routes.find(({ event }) => event === "ci-failure");
  };
  try {
    useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));
    expect(await ciRoute()).toMatchObject({ action: "none", reason: expect.stringMatching(/^PR Late recovery held in observe mode/) });
    useConfig(root, toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }));
    expect(await ciRoute()).toMatchObject({ action: "thread", thread: { threadId: "repair" } });
  } finally {
    workflows.stop();
    service["workflows"] = original;
  }
});

it("wakes a CI watch for a failure that a Factory hold keeps Auto-fix from repairing", async () => {
  const fixture = await autoFixFixture();
  const { service, identity, pr, root } = fixture;
  observeOwner(fixture, pr);
  Object.assign(pr, { state: "pending", checkState: "pending", checksStillRunning: true });
  // The real read resolves the repository from a Git checkout this fixture has no need for.
  const overlay = await fixture.store.setThreadPullRequests({ ...identity, prs: [pr] });
  service["readPrimaryAttachedPrs"] = async () => ({ overlay, prs: [pr], primaryRepoKey: "github.com/fixture/project" });
  const watch = async () => {
    const response = await service["armThreadPrWatch"]({ ...identity, url: pr.url, createdBy: "agent" });
    if (!response.ok) throw new Error(response.error.message);
    return response.result.coveredByAutoFix;
  };
  useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));
  expect(await watch()).toEqual([]);
  useConfig(root, toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }));
  expect(await watch()).toEqual(["failure"]);
});

it("returns a project to ordinary Auto-fix once when the operator turns tracking off, across a restart", async () => {
  const fixture = await autoFixFixture();
  const { service, store, identity, pr, root } = fixture;
  const first = observeOwner(fixture, pr);
  vi.spyOn(navigationIndex, "readLocalNavigationDirectoryIndex").mockResolvedValue([]);
  const config = useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));

  await first.poll();
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();

  await service.setFactoryProjectTracking(project, false, () => {});
  // Untracking keeps the workflow preference, exactly as the operator's profile showed.
  expect(config.read()).toContain("tracked = false");
  expect(config.read()).toContain('workflow = "pr-late"');
  expect(config.read()).not.toContain("automation_mode");
  await first.poll();
  const scheduled = await store.getThreadPrAutoDispatchPending(identity);
  expect(scheduled).toBeDefined();

  const owner = await fixture.restart();
  const second = observeOwner(owner, pr);
  useConfig(root);
  await second.poll();
  const restored = await owner.store.getThreadPrAutoDispatchPending(identity);
  expect(restored?.pending.fingerprint).toBe(scheduled!.pending.fingerprint);
  await owner.coordinator.sendPendingNow({ ...identity, fingerprint: restored!.pending.fingerprint });
  await second.poll();
  expect(first.wake).not.toHaveBeenCalled();
  expect(second.wake).toHaveBeenCalledOnce();
  expect(await owner.store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
});

it("cancels a counting-down repair with the reason when tracking turns back on", async () => {
  const fixture = await autoFixFixture();
  const { coordinator, store, identity, pr, root } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  useConfig(root, toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }));
  await poll();
  const pending = await store.getThreadPrAutoDispatchPending(identity);
  useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));
  await coordinator.sendPendingNow({ ...identity, fingerprint: pending!.pending.fingerprint });
  expect(wake).not.toHaveBeenCalled();
  expect(activity.mock.calls.map(([event]) => event.message))
    .toContainEqual(expect.stringMatching(/^Cancelled: PR Late recovery held in observe mode/));
});

it("honors a head PR Late already claimed after tracking is turned off and the owner restarts", async () => {
  const fixture = await autoFixFixture();
  const { identity, pr, prKey, root } = fixture;
  const claimId = createHash("sha256").update(JSON.stringify([prKey, pr.headSha])).digest("hex");
  const claim = {
    claimId, projectKey: project, threadRef, head: pr.headSha, base: "b".repeat(40), phase: "claimed", started: 0,
    detail: "claimed", models: [], counters: { interventions: 0, failedJobRetries: 0, repairTurns: 0, pushes: 0, reservedUsd: 0 },
  };
  expect(createFactoryRecoveryStorage().replace(claimId, undefined, JSON.stringify(claim))).toBe(true);
  useConfig(root, toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }));

  const owner = await fixture.restart();
  const { wake, poll } = observeOwner(owner, pr);
  useConfig(root);
  owner.service.installFactoryLaunchRecovery({ readAutomation: async () => undefined } as unknown as FactoryRecoveryOwnerPorts);
  await poll();
  await poll();
  expect(await owner.store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
  expect(wake).not.toHaveBeenCalled();
  // The interrupted claim still settles for the operator instead of staying "claimed" forever.
  await vi.waitFor(() => expect(JSON.parse(createFactoryRecoveryStorage().read(claimId)!)).toMatchObject({ phase: "held" }));
});
