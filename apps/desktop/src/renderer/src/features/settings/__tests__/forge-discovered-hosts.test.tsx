import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { GhToolSection } from "../CommandToolsSettings";

function makeSnapshot(overrides: {
  ghHostSelection?: "all" | "selected";
  ghAllowedHosts?: string[];
  githubEnterpriseHosts?: string[];
} = {}): DesktopSettingsSnapshot {
  return {
    git: {
      githubEnterpriseHosts: {
        value: overrides.githubEnterpriseHosts ?? [],
        source: overrides.githubEnterpriseHosts ? "config" : "default",
        revision: "rev-1",
      },
    },
    applications: {
      editors: [],
      terminals: [],
      preferredEditorId: { value: "", source: "default" },
      preferredTerminalId: { value: "", source: "default" },
      git: {
        path: { value: "", source: "default" },
        discovery: { candidates: [] },
      },
      gh: {
        enabled: { value: true, source: "default" },
        path: { value: "", source: "default" },
        hostSelection: {
          value: overrides.ghHostSelection ?? "all",
          source: overrides.ghHostSelection ? "config" : "default",
        },
        allowedHosts: {
          value: overrides.ghAllowedHosts ?? [],
          source: overrides.ghAllowedHosts ? "config" : "default",
        },
        discovery: {
          selectedCommand: "/opt/homebrew/bin/gh",
          candidates: [
            {
              source: "path",
              command: "/opt/homebrew/bin/gh",
              executable: true,
              selected: true,
              version: "2.89.0",
            },
          ],
        },
      },
    },
  } as unknown as DesktopSettingsSnapshot;
}

describe("GhToolSection discovered hosts", () => {
  it("lists discovered gh hosts enabled by default and switches to selected mode when one is turned off", async () => {
    const onSaveHostSelection = vi.fn().mockResolvedValue(undefined);
    const desktopApi = {
      getGhStatus: vi.fn().mockResolvedValue({
        installed: true,
        loggedIn: true,
        account: "huntharo",
        scopes: ["repo"],
        discovery: makeSnapshot().applications.gh.discovery,
      }),
      discoverForgeHosts: vi.fn().mockResolvedValue({
        state: "ready",
        hosts: [
          {
            kind: "github",
            host: "github.com",
            accounts: ["huntharo"],
            activeLogin: "huntharo",
            scopes: ["repo"],
          },
          {
            kind: "github",
            host: "github.shuttercorp.net",
            accounts: ["hhunt"],
            activeLogin: "hhunt",
            scopes: ["repo"],
          },
          {
            kind: "github",
            host: "acme.ghe.com",
            accounts: ["harold"],
            activeLogin: "harold",
          },
        ],
      }),
    };

    render(
      <GhToolSection
        provider="github"
        desktopApi={desktopApi as never}
        saving={false}
        snapshot={makeSnapshot()}
        onSaveEnabled={vi.fn().mockResolvedValue(undefined)}
        onSaveGhPath={vi.fn().mockResolvedValue(undefined)}
        onSaveHostSelection={onSaveHostSelection}
      />,
    );

    const gheSwitch = await screen.findByRole<HTMLInputElement>("switch", {
      name: "Check pull request status on github.shuttercorp.net",
    });
    expect(gheSwitch.checked).toBe(true);
    expect(
      screen.getByRole<HTMLInputElement>("switch", { name: "Check pull request status on github.com" }).checked,
    ).toBe(true);
    expect(
      screen.getByRole<HTMLInputElement>("switch", { name: "Check pull request status on acme.ghe.com" }).checked,
    ).toBe(true);

    fireEvent.click(gheSwitch);

    await waitFor(() => {
      expect(onSaveHostSelection).toHaveBeenCalledWith({
        hostSelection: "selected",
        allowedHosts: ["github.com", "acme.ghe.com"],
      });
    });
  });

  it("includes saved git.github_enterprise_hosts when materializing allowedHosts on opt-out", async () => {
    const onSaveHostSelection = vi.fn().mockResolvedValue(undefined);
    const desktopApi = {
      getGhStatus: vi.fn().mockResolvedValue({
        installed: true,
        loggedIn: true,
        account: "huntharo",
        scopes: ["repo"],
        discovery: makeSnapshot().applications.gh.discovery,
      }),
      discoverForgeHosts: vi.fn().mockResolvedValue({
        state: "ready",
        hosts: [
          { kind: "github", host: "github.com", accounts: ["huntharo"], activeLogin: "huntharo" },
          { kind: "github", host: "acme.ghe.com", accounts: ["harold"], activeLogin: "harold" },
        ],
      }),
    };

    render(
      <GhToolSection
        provider="github"
        desktopApi={desktopApi as never}
        saving={false}
        snapshot={makeSnapshot({ githubEnterpriseHosts: ["saved-ghe.corp.net"] })}
        onSaveEnabled={vi.fn().mockResolvedValue(undefined)}
        onSaveGhPath={vi.fn().mockResolvedValue(undefined)}
        onSaveHostSelection={onSaveHostSelection}
      />,
    );

    const savedRowSwitch = await screen.findByRole<HTMLInputElement>("switch", {
      name: "Check pull request status on saved-ghe.corp.net",
    });
    expect(savedRowSwitch.checked).toBe(true);

    const acmeSwitch = screen.getByRole<HTMLInputElement>("switch", {
      name: "Check pull request status on acme.ghe.com",
    });
    fireEvent.click(acmeSwitch);

    await waitFor(() => {
      expect(onSaveHostSelection).toHaveBeenCalledWith({
        hostSelection: "selected",
        allowedHosts: ["github.com", "saved-ghe.corp.net"],
      });
    });
  });
});
