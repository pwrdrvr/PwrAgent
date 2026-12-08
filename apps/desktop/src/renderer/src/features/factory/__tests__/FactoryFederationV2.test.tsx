import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";
import { FactoryLocalAutopilotPanel } from "../FactoryPolicyPanel";
import { FactoryViewBar } from "../FactoryViewBar";

afterEach(() => {
  cleanup();
});

describe("Federated Factory v2 UI", () => {
  it("displays tracked and untracked remote-only peer repositories with WCAG 2.5.3 labels and tracks them without a local path", () => {
    const onTrackProject = vi.fn();
    const remoteTracked: FactoryProjectOption = {
      key: "repo:github.com/pwrdrvr/remote-tracked",
      label: "remote-tracked",
      path: "",
      tracked: true,
      remoteOnly: true,
      origin: { owner: "pwrdrvr", repository: "remote-tracked" },
      repositoryKey: "github.com/pwrdrvr/remote-tracked",
      peers: [{ instanceId: "m2-max", instanceLabel: "M2 Max", status: "connected" }],
    };
    const remoteOffline: FactoryProjectOption = {
      key: "repo:github.com/pwrdrvr/remote-offline",
      label: "remote-offline",
      path: "",
      tracked: true,
      remoteOnly: true,
      origin: { owner: "pwrdrvr", repository: "remote-offline" },
      repositoryKey: "github.com/pwrdrvr/remote-offline",
    };
    const remoteUntracked: FactoryProjectOption = {
      key: "repo:github.com/pwrdrvr/outpost-app",
      label: "outpost-app",
      path: "",
      tracked: false,
      requiresRegistration: true,
      remoteOnly: true,
      origin: { owner: "pwrdrvr", repository: "outpost-app" },
      repositoryKey: "github.com/pwrdrvr/outpost-app",
      peers: [{ instanceId: "outpost-1", instanceLabel: "Linux Outpost", status: "connected" }],
    };

    render(
      <FactoryViewBar
        scope="all"
        selectedProjectKeys={undefined}
        projects={[remoteTracked, remoteOffline, remoteUntracked]}
        projectItemCounts={new Map([[remoteTracked.key, 4]])}
        projectReadErrors={new Map()}
        totalItemCount={4}
        scopeOpen
        onToggleScopeMenu={() => {}}
        onSelectScope={() => {}}
        onTrackProject={onTrackProject}
        homeView="queue"
        onSelectHomeView={() => {}}
        queueCount={4}
        backlogCount={0}
        boardViewMode="kanban"
        onSelectBoardViewMode={() => {}}
        busy={false}
        online
        onRefresh={() => {}}
        onOpenShortcuts={() => {}}
      />,
    );

    const menu = document.querySelector<HTMLElement>(".factory-scope-menu");
    expect(menu).not.toBeNull();
    const scoped = within(menu!);

    expect(scoped.getByText("Remote · M2 Max")).toBeInTheDocument();
    expect(scoped.getByText("Remote · offline")).toBeInTheDocument();
    expect(scoped.getByText("On Linux Outpost")).toBeInTheDocument();

    // WCAG 2.5.3: every scope row checkbox/button aria-label must start with its visible text.
    for (const row of menu!.querySelectorAll<HTMLElement>(".factory-scope-row")) {
      const aria = row.getAttribute("aria-label");
      const visible = (row.textContent ?? "").replace(/\s+/g, " ").trim();
      if (aria && visible) {
        expect(aria.toLowerCase().startsWith(visible.toLowerCase())).toBe(true);
      }
    }

    // Clicking the untracked remote-only repo invokes onTrackProject directly with the repo: project.
    const offerBtn = scoped.getByText("outpost-app").closest("button");
    expect(offerBtn).not.toBeNull();
    fireEvent.click(offerBtn!);
    expect(onTrackProject).toHaveBeenCalledTimes(1);
    expect(onTrackProject).toHaveBeenCalledWith(remoteUntracked);
  });

  it("renders Connected peers Semi-auto toggles and Singleton Refinery host controls in FactoryLocalAutopilotPanel", () => {
    const onSetPeerAutopilotMode = vi.fn();
    const onSetRefineryHost = vi.fn();

    const remoteProject: FactoryProjectOption = {
      key: "repo:github.com/pwrdrvr/outpost-app",
      label: "outpost-app",
      path: "",
      tracked: true,
      remoteOnly: true,
      origin: { owner: "pwrdrvr", repository: "outpost-app" },
      repositoryKey: "github.com/pwrdrvr/outpost-app",
      peers: [{ instanceId: "outpost-1", instanceLabel: "Linux Outpost", status: "connected" }],
    };

    const federationPolicySummary: FactoryFederationRepositoryPolicySummary = {
      repositoryKey: "github.com/pwrdrvr/outpost-app",
      hosts: [
        {
          instanceId: "viewer-mac",
          instanceLabel: "M5 Max",
          isLocal: true,
          status: "connected",
          supportsRemotePolicy: true,
          canTogglePolicy: false,
          refineryEligible: false,
          hasCheckout: false,
          effectiveMode: "off",
          refineryRole: "standby",
        },
        {
          instanceId: "outpost-1",
          instanceLabel: "Linux Outpost",
          isLocal: false,
          status: "connected",
          supportsRemotePolicy: true,
          canTogglePolicy: true,
          refineryEligible: true,
          isAlwaysOn: true,
          hasCheckout: true,
          ownerProjectKey: "directory:/srv/repos/outpost-app",
          tracked: true,
          effectiveMode: "observe",
          localMode: "observe",
          policySource: "local",
          repoPolicyFound: false,
          refineryRole: "primary",
          refineryAuthorized: true,
        },
      ],
      assignment: {
        repositoryKey: "github.com/pwrdrvr/outpost-app",
        mode: "pinned",
        hostInstanceId: "outpost-1",
        hostLabel: "Linux Outpost",
        epoch: 2,
        updatedAt: 1_790_000_000_000,
      },
      authority: {
        repositoryKey: "github.com/pwrdrvr/outpost-app",
        authorized: false,
        role: "standby",
        reason: "pinned_remote",
        mode: "pinned",
        epoch: 2,
        activeHostInstanceId: "outpost-1",
        activeHostLabel: "Linux Outpost",
        detail: "Refinery is pinned to Linux Outpost. This host is in standby.",
      },
    };

    const { getByText, getByRole } = render(
      <FactoryLocalAutopilotPanel
        projects={[remoteProject]}
        selectedProject={remoteProject}
        onSelectProject={() => {}}
        onUpdateLocalPolicy={() => {}}
        onOpenBacklog={() => {}}
        federationPolicySummary={federationPolicySummary}
        onSetPeerAutopilotMode={onSetPeerAutopilotMode}
        onSetRefineryHost={onSetRefineryHost}
      />,
    );

    expect(getByText(/Remote-only repository/i)).toBeInTheDocument();
    expect(getByText(/Connected peers · Semi-auto/i)).toBeInTheDocument();
    expect(getByText(/Singleton Refinery host/i)).toBeInTheDocument();
    expect(getByText("Linux Outpost")).toBeInTheDocument();

    // Toggle Linux Outpost from Observe -> Semi-auto.
    const outpostGroup = getByRole("radiogroup", { name: "Autopilot mode on Linux Outpost" });
    fireEvent.click(within(outpostGroup).getByRole("radio", { name: "Semi-auto" }));
    expect(onSetPeerAutopilotMode).toHaveBeenCalledWith({
      repositoryKey: "github.com/pwrdrvr/outpost-app",
      instanceId: "outpost-1",
      mode: "semi_auto",
      ownerProjectKey: "directory:/srv/repos/outpost-app",
    });

    // Change Singleton Refinery host to Disabled via the custom Select component.
    const selectTrigger = getByRole("combobox", { name: "Singleton Refinery host" });
    fireEvent.click(selectTrigger);
    const disabledOption = getByRole("option", { name: /Disabled \(no autonomous merges\)/i });
    fireEvent.click(disabledOption);
    expect(onSetRefineryHost).toHaveBeenCalledWith({
      repositoryKey: "github.com/pwrdrvr/outpost-app",
      mode: "disabled",
    });
  });
});
