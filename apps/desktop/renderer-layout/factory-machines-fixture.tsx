import { createRoot } from "react-dom/client";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { defaultFactoryAvailabilityPlan, type FactoryAvailabilityPlan } from "@pwragent/shared/factory-availability";
import type { FactoryFleetHostView, FactoryFleetView } from "@pwragent/shared/factory-fleet";
import type { FactoryPlacementHostSummary } from "@pwragent/shared/factory-placement";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FactoryBacklogView } from "../src/renderer/src/features/factory/FactoryBacklogView";
import { FactoryMachinesPanel } from "../src/renderer/src/features/factory/FactoryMachinesPanel";
import { useUnsavedSettingsGuard } from "../src/renderer/src/features/settings/UnsavedSettingsChanges";
import {
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";
import "../src/renderer/src/features/factory/factory.css";
import "../src/renderer/src/features/factory/factory-guided-setup.css";

declare global {
  interface Window {
    __factoryMachinesAudit?: (selector: string, surface: string) => {
      violations: InvariantViolation[];
      checkedControls: number;
    };
  }
}

window.__factoryMachinesAudit = (selector, surface) => {
  const root = document.querySelector<HTMLElement>(selector)!;
  const overflow = checkNoHorizontalOverflow(root, { surface });
  return {
    violations: [
      ...overflow.violations,
      ...checkInteractiveHitTests(root, { surface, probeCorners: true }).violations,
    ],
    checkedControls: overflow.checkedControls,
  };
};

const params = new URLSearchParams(window.location.search);
document.documentElement.dataset.theme = params.get("theme") === "light" ? "light" : "dark";
document.documentElement.dataset.themePreset = "tangerine";
document.body.style.margin = "0";
document.body.style.background = "var(--bg-app)";
document.body.style.color = "var(--text-primary)";

const NOW = Date.now();
const HOUR = 60 * 60_000;
const KEY = "github.com/acme-labs/acme-api";
const PROJECT: FactoryProjectOption = {
  key: "directory:/repos/acme-api",
  label: "acme-api",
  path: "/repos/acme-api",
  origin: { owner: "acme-labs", repository: "acme-api" },
  repositoryKey: KEY,
};
const OFFLINE = "pwr_00000000-0000-4000-8000-000000000005";

function host(
  id: string,
  label: string,
  plan: Partial<FactoryAvailabilityPlan>,
  more: Partial<FactoryFleetHostView> = {},
): FactoryFleetHostView {
  return {
    instanceId: id, label, isLocal: false, isContainedOutpost: false, reach: "ready",
    status: {
      instanceId: id, instanceLabel: label, sampledAt: NOW,
      availability: { plan: { ...defaultFactoryAvailabilityPlan(), ...plan }, conditions: { sampledAt: NOW } },
      enrollment: { grants: ["track_project", "pr_late", "open_ready_pr"], dailySpendUsd: 40, costsConfirmed: true },
      projects: [{
        repositoryKey: KEY, ownerProjectKey: `directory:/${id}`,
        settings: {
          applied: ["track_project", "pr_late"],
          remaining: id === "studio" ? [{ grant: "open_ready_pr", reason: "GitHub is not signed in on this machine." }] : [],
        },
        spend: { day: "2026-09-21", usedUsd: 4.2, limitUsd: 20 },
      }],
    },
    ...more,
  };
}

const { status: _silent, ...silentHost } = host("outpost-2", "outpost-x86-02", {}, { isContainedOutpost: true });
const VIEW: FactoryFleetView = {
  readAt: NOW,
  hosts: [
    host("mini", "Office Mini", {}, { isLocal: true, machineId: "mach-mini" }),
    host("studio", "Home Studio", {}),
    host("travel", "Travel MacBook with a long descriptive machine name", {
      mode: "draining",
      note: "Leaving for the airport",
      periods: [{ id: "trip", kind: "departure", startsAt: NOW + HOUR, endsAt: NOW + 9 * HOUR, label: "Flight" }],
    }, { reach: "disconnected", reachDetail: "Travel MacBook is not connected." }),
    host("outpost-1", "outpost-arm-01", {}, { isContainedOutpost: true }),
    { ...silentHost, reach: "unsupported", reachDetail: "It runs a version without shared Factory projects." },
  ],
  projects: [{
    repositoryKey: KEY,
    desired: {
      repositoryKey: KEY, revision: 3, updatedAt: NOW, updatedByInstanceId: "mini",
      members: ["mini", "studio", "travel"], grants: ["track_project", "pr_late", "open_ready_pr"],
      dailyBudgetUsd: 60,
    },
    coordinator: { instanceId: "mini", label: "Office Mini", isLocal: true, detail: "Office Mini coordinates this project." },
    budget: { dailyBudgetUsd: 60, usedUsd: 12.6, sharedUsd: 60, staleHosts: ["travel"] },
  }],
  costSources: [{ projectKey: PROJECT.key, label: PROJECT.label }],
};

function Machines() {
  const guard = useUnsavedSettingsGuard();
  return guard.provide(
    <main className="factory-window">
      <FactoryMachinesPanel
        send={async (command) => (command.action === "read" ? { ok: true, fleet: VIEW } : { ok: true })}
        projects={[{ repositoryKey: KEY, projectKey: PROJECT.key, label: PROJECT.label }]}
        confirmLeave={guard.confirmLeave}
        onClose={() => undefined}
        onChangeCoordinator={() => undefined}
      />
      {guard.dialog}
    </main>,
  );
}

const placementHost = (id: string, label: string, more: Partial<FactoryPlacementHostSummary> = {}): FactoryPlacementHostSummary => ({
  instanceId: id, instanceLabel: label, isLocal: false, status: "connected", hasCheckout: true,
  canDispatchThreads: true, isAlwaysOn: true, isOutpost: false, effectiveRole: "full",
  isContainedOutpost: false, cpuAvailable: true, activeLeaseCount: 0, ...more,
});

const heldIssue = (
  id: string,
  title: string,
  more: Partial<FactoryDeliveryLoopSnapshot["issues"][number]>,
): FactoryDeliveryLoopSnapshot["issues"][number] => ({
  id, key: `#${id}`, title, source: "github", state: "todo", labels: ["factory"], updatedAt: NOW,
  blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(), ...more,
});

const LOOP: FactoryDeliveryLoopSnapshot = {
  projectKey: PROJECT.key,
  linearConnected: false,
  githubConnected: true,
  liveExecutionAvailable: true,
  config: { ...defaultFactoryDeliveryLoopConfig(PROJECT.key, { now: NOW }), enrolled: true, mode: "live" },
  issues: [
    heldIssue("401", "Repair the retry backoff test", {
      placementBlockedReason: "owning_host_unavailable",
      placementBlockedDetail: "Travel MacBook still owns this item and is not connected.",
      owningThreadId: `pwragent://thread/t-1?backend=codex&instanceId=${OFFLINE}`,
    }),
    heldIssue("402", "Bound the session cleanup batch", {
      placementBlockedReason: "hosts_not_accepting_work",
      placementBlockedDetail: "Home Studio is finishing current work because it is on battery power.",
    }),
  ],
  placementHosts: [
    placementHost("mini", "Office Mini", { isLocal: true }),
    placementHost("studio", "Home Studio", {
      availability: {
        state: "draining", reason: "on_battery", detail: "On battery power.", avoid: false, overridable: true,
      },
    }),
    placementHost(OFFLINE, "Travel MacBook", { status: "disconnected" }),
  ],
  lastTick: {
    dryRun: false,
    evaluatedAt: NOW,
    actions: [{
      kind: "place_blocked",
      issueId: "402",
      issueKey: "#402",
      reason: "No machine accepts new work.",
      placementExplanations: [
        { instanceId: "mini", instanceLabel: "Office Mini", outcome: "excluded", detail: "No free CPU slot." },
        { instanceId: "studio", instanceLabel: "Home Studio", outcome: "excluded", detail: "On battery power." },
      ],
    }],
  } as unknown as FactoryDeliveryLoopSnapshot["lastTick"],
};

function Held() {
  return (
    <main style={{ maxWidth: 1120, boxSizing: "border-box", margin: "0 auto", padding: 20 }}>
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        localInstanceId="mini"
        localMachineLabel="Office Mini"
        startHostOptions={[]}
        deliveryLoopSnapshot={LOOP}
        deliveryLoopProject={PROJECT}
        onDeliveryLoopCommand={async () => undefined}
        onOpenThread={() => undefined}
      />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(params.get("surface") === "held" ? <Held /> : <Machines />);
