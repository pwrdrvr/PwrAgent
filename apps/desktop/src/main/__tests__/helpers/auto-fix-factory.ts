import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { factoryLaunchAuthority } from "../../factory/factory-launch-authority";
import { projectSetupSnapshot } from "../../factory/factory-project-setup";
import * as leases from "../../runtime-lease-manager";
import { DesktopConfigStore } from "../../settings/config-store/desktop-config-store";
import { MemoryDesktopSecretStore } from "../../settings/desktop-secret-store";
import { DesktopSettingsService } from "../../settings/desktop-settings-service";
import * as settings from "../../settings/desktop-settings-singleton";
import type { autoFixFixture } from "./auto-fix-owner";

export const project = "directory:/fixture/project";
export const threadRef = buildThreadUrl({ backend: "codex", threadId: "repair" });
type Fixture = Awaited<ReturnType<typeof autoFixFixture>>;
type Owner = Pick<Fixture, "service" | "coordinator" | "registry">;
type Automation = "none" | "observe" | "live" | "paused" | "excluded";
export type Row = { tracked?: boolean; workflow: "pr-late" | "pr-early"; automation: Automation; semiAuto: boolean; costs?: string };
export type RecoveryPorts = Parameters<Fixture["service"]["installFactoryLaunchRecovery"]>[0];

export function toml(row: Row, projectKey = project): string {
  return [
    "[[factory.projects]]",
    `project_key = "${projectKey}"`,
    ...row.tracked === undefined ? [] : [`tracked = ${row.tracked}`],
    `workflow = "${row.workflow}"`,
    ...row.semiAuto ? ['autopilot_mode = "semi_auto"'] : [],
    ...row.automation === "none" ? [] : [
      `automation_mode = "${row.automation === "observe" ? "observe" : "live"}"`,
      `automation_paused = ${row.automation === "paused"}`,
      `excluded_thread_refs = [${row.automation === "excluded" ? `"${threadRef}"` : ""}]`,
      'repair_authority = "auto_push"', 'merge_authority = "observe"', "automation_spend_usd = 5",
    ],
    ...row.costs ? [`attested_plan_digest = "${row.costs}"`, "turn_max_usd = 0.5", "jev_max_usd = 0.02"] : [],
    "",
  ].join("\n");
}

export function useConfig(root: string, text?: string) {
  const configPath = path.join(root, "factory-hold.toml");
  if (text !== undefined) writeFileSync(configPath, text);
  const config = new DesktopConfigStore({ configPath });
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue(config);
  vi.spyOn(settings, "getDesktopSettingsService").mockReturnValue(new DesktopSettingsService({
    configPath, configStore: config, env: {}, secretStore: new MemoryDesktopSecretStore(),
  }));
  return { config, read: () => readFileSync(configPath, "utf8") };
}

export const plan = "d".repeat(64);
export const live: Row = { tracked: true, workflow: "pr-late", automation: "live", semiAuto: true };

/**
 * The real launch authority and recovery engine over an owner whose accounts,
 * peers and lease a test can move. `seam` runs on both sides of the reading, so
 * a schedule can land it late or change the owner before it looks.
 */
export function liveFactory(service: Fixture["service"], seam: () => Promise<void> = async () => {}) {
  const state = {
    leaseHeld: true, unreadable: false, digest: plan, holds: [] as string[], refs: [threadRef], observeOnly: false,
    ownership: { complete: true, warnings: [] as string[] } as { complete: boolean; warnings: string[]; heldThreads?: Record<string, string> },
  };
  const readSetup = vi.fn(async () => {
    await seam();
    if (state.unreadable) throw new Error("Git could not start.");
    const config = settings.getExistingDesktopConfigStore()!.read("factory");
    const parsed = parseFactoryPolicy(undefined, { ref: "refs/remotes/origin/main", commitOid: "b".repeat(40), found: false },
      config.projectPolicies?.[project]);
    if (state.observeOnly) parsed.policy.autopilot.mode = "observe";
    const setup = projectSetupSnapshot(project, {
      owner: { instanceId: "local", label: "Fixture" }, ownership: state.ownership, localThreadRefs: state.refs,
      config, localOnly: false, modelPlan: () => ({ digest: state.digest, summaries: [], holds: [...state.holds] }),
    }, parsed);
    await seam();
    return setup;
  });
  vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue(
    { snapshot: () => ({ leaseHeld: state.leaseHeld }) } as unknown as ReturnType<typeof leases.getExistingRuntimeLeaseManager>,
  );
  const authority = factoryLaunchAuthority({
    readSetup, leaseHeld: () => state.leaseHeld, primaryRepository: async () => "fixture/project",
    store: {} as Parameters<typeof factoryLaunchAuthority>[0]["store"],
  });
  service.installFactoryLaunchRecovery(authority as unknown as RecoveryPorts);
  return { state, readSetup };
}

export function observeOwner({ service, coordinator, registry }: Owner, pr: Fixture["pr"]) {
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
