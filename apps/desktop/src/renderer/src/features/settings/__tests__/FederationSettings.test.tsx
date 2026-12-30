import "@testing-library/jest-dom/vitest";
import { webcrypto } from "node:crypto";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { chooseSelectOption, selectOptionLabels } from "../../../test/select";
import { useState } from "react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopSettingsConfigPatch,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import type {
  FederationHealthStatus,
  FederationTailscaleStatus,
  ReadFederationDiagnosticsResponse,
} from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { ReceivingFolderRequest, ReceivingFolderResponse } from "../../../../../shared/federation-receiving-folder";
import { FederationCapabilities } from "../FederationCapabilities";
import { FederationSettings } from "../FederationSettings";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function outpostDiagnostics(role: "full" | "contained"): ReadFederationDiagnosticsResponse {
  return { events: [], health: {
    enabled: true, role: "client", status: "connected",
    memberContainment: { configuredRole: "full", gatewayAssignedRole: role, effectiveRole: role },
    peers: [{ id: "outpost", label: "Assembly Outpost", role: "client", status: "connected",
      canRevoke: true, permissionRole: "full", capabilities: ["outpost_host_policy_v1"], host: { outpost: {
        kind: "outpost", role: "remote_agent", persistence: "disk_only", retainUntil: null, threadStorage: "owner",
      } } }],
  } };
}

describe("FederationSettings", () => {
  const folderResponse: ReceivingFolderResponse = {
    directory: "/Users/fixture/Downloads",
    privacySettingsSupported: true,
    privacyPermission: "unknown",
  };

  it("keeps a newer viewer demotion when an older diagnostics poll settles last", async () => {
    vi.useFakeTimers();
    const full = outpostDiagnostics("full");
    const contained = outpostDiagnostics("contained");
    const scheduler = fc.schedulerFor([2, 1]);
    const readFederationDiagnostics = vi.fn()
      .mockResolvedValueOnce(full)
      .mockImplementationOnce(() => scheduler.schedule(Promise.resolve(full), "poll before viewer demotion"))
      .mockImplementationOnce(() => scheduler.schedule(Promise.resolve(contained), "refresh after access change"));
    const readOutpostHostPolicy = vi.fn(async () => ({ policy: {
      federationRole: "contained" as const, effectiveRole: "contained" as const, executionModes: ["default" as const],
      agentNetworkByMode: { default: false, auto: false }, approvals: "never" as const, codexOpenAiProviderEnabled: true,
    } }));
    render(<FederationSettings desktopApi={{
      readFederationDiagnostics, readOutpostHostPolicy,
      setFederationPeerRole: async ({ role }) => ({ peer: { ...full.health.peers[0]!, permissionRole: role } }),
    }} snapshot={settingsSnapshot()} saving={false} onSettingsChanged={async () => {}}
      onClearSecret={async () => true} onReplaceSecret={async () => true} onWriteConfig={async () => true} />);
    await act(async () => {});
    const panel = screen.getByRole("group", { name: "Host policy for Assembly Outpost" });
    expect(panel).toHaveTextContent("Default off");
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    chooseSelectOption(screen.getByRole("combobox", { name: "Peer access for Assembly Outpost" }), "Contained");
    await act(async () => {});
    expect(scheduler.count()).toBe(2);
    await act(async () => { await scheduler.waitOne(); });
    expect(panel).toHaveTextContent("Full viewer access is required.");
    await act(async () => { await scheduler.waitOne(); });
    expect(panel).toHaveTextContent("Full viewer access is required.");
    expect(readOutpostHostPolicy).toHaveBeenCalledTimes(1);
  });

  it.each([16, 32, 64])("keeps one diagnostics read in flight across %i polls", async (polls) => {
    vi.useFakeTimers();
    const held = Promise.withResolvers<ReadFederationDiagnosticsResponse>();
    const readFederationDiagnostics = vi.fn()
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue(outpostDiagnostics("full"));
    render(<FederationSettings desktopApi={{ readFederationDiagnostics }} snapshot={settingsSnapshot()} saving={false}
      onSettingsChanged={async () => {}} onClearSecret={async () => true} onReplaceSecret={async () => true} onWriteConfig={async () => true} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(polls * 2_000); });
    expect(readFederationDiagnostics).toHaveBeenCalledTimes(1);
    await act(async () => { held.resolve(outpostDiagnostics("full")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(readFederationDiagnostics).toHaveBeenCalledTimes(2);
  });

  it("shows receiver-owned peer access and saves a role change through the local API", async () => {
    let role: "full" | "contained" = "contained";
    const peer = () => ({ id: "fixture_outpost", label: "Assembly Outpost", role: "client" as const,
      permissionRole: role, status: "connected" as const, capabilities: [], canRevoke: true });
    const setFederationPeerRole = vi.fn(async (request: { peerId: string; role: "full" | "contained" }) => {
      role = request.role;
      return { peer: peer() };
    });
    render(<FederationSettings desktopApi={{ setFederationPeerRole,
      readFederationHealth: async () => ({ health: { enabled: true, role: "gateway", status: "listening", peers: [peer()] } }),
    }} snapshot={settingsSnapshot()} saving={false} onSettingsChanged={vi.fn(async () => {})}
      onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)} onWriteConfig={vi.fn(async () => true)} />);
    const field = await screen.findByRole("combobox", { name: "Peer access for Assembly Outpost" });
    expect(field).toHaveAttribute("data-value", "contained");
    chooseSelectOption(field, "Full");
    await waitFor(() => expect(setFederationPeerRole).toHaveBeenCalledExactlyOnceWith({ peerId: "fixture_outpost", role: "full" }));
    await waitFor(() => expect(field).toHaveAttribute("data-value", "full"));
  });

  it("says when the gateway contains this instance and which peers refuse it", async () => {
    const peer = (id: string, label: string, assignsLocalRole: "full" | "contained") => ({ id, label,
      role: "gateway" as const, status: "connected" as const, capabilities: [], assignsLocalRole });
    render(<FederationSettings desktopApi={{
      readFederationHealth: async () => ({ health: { enabled: true, role: "client", status: "connected",
        memberContainment: { configuredRole: "full", gatewayAssignedRole: "contained", effectiveRole: "contained" },
        peers: [peer("fixture_gateway", "Harbor Gateway", "contained"), peer("fixture_studio", "Studio Mac", "full")] } }),
    }} snapshot={settingsSnapshot()} saving={false} onSettingsChanged={vi.fn(async () => {})}
      onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)} onWriteConfig={vi.fn(async () => true)} />);
    expect(await screen.findByText("Contained by gateway")).toBeInTheDocument();
    expect(screen.getByText(/The gateway assigns this instance Contained/)).toBeInTheDocument();
    // This instance enforces contained, so a contained assignment is no
    // refusal, and a full one changes nothing.
    expect(screen.getByText("Access for this instance: Contained")).toBeInTheDocument();
    expect(screen.getByText("Access for this instance: Full")).toBeInTheDocument();
    expect(screen.queryByText(/refuses requests from this instance/)).not.toBeInTheDocument();
  });

  it("names a peer that refuses a full instance", async () => {
    render(<FederationSettings desktopApi={{
      readFederationHealth: async () => ({ health: { enabled: true, role: "dual", status: "connected",
        memberContainment: { configuredRole: "full", gatewayAssignedRole: "full", effectiveRole: "full" },
        peers: [{ id: "fixture_studio", label: "Studio Mac", role: "client", status: "connected", capabilities: [],
          assignsLocalRole: "contained" }] } }),
    }} snapshot={settingsSnapshot()} saving={false} onSettingsChanged={vi.fn(async () => {})}
      onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)} onWriteConfig={vi.fn(async () => true)} />);
    expect(await screen.findByText("Access for this instance: Contained · refuses requests from this instance")).toBeInTheDocument();
    expect(screen.queryByText(/The gateway assigns this instance Contained/)).not.toBeInTheDocument();
  });

  it("defaults invitations to contained and sends the operator's selected role before enrollment", async () => {
    const generateFederationInvite = vi.fn(async () => ({ invite: "fixture-invite", expiresAt: 1_000 }));
    render(<FederationSettings desktopApi={{ ...federationHealthApi(), generateFederationInvite }}
      snapshot={settingsSnapshot()} saving={false} onSettingsChanged={vi.fn(async () => {})}
      onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)} onWriteConfig={vi.fn(async () => true)} />);
    fireEvent.click(await screen.findByText("Full invites"));
    const access = await screen.findByRole("combobox", { name: "Invite access" });
    expect(access).toHaveAttribute("data-value", "contained");
    fireEvent.click(screen.getByRole("button", { name: "Generate invite" }));
    await waitFor(() => expect(generateFederationInvite).toHaveBeenCalledExactlyOnceWith({ permissionRole: "contained" }));
    chooseSelectOption(access, "Full");
    fireEvent.click(screen.getByRole("button", { name: "Generate invite" }));
    await waitFor(() => expect(generateFederationInvite).toHaveBeenLastCalledWith({ permissionRole: "full" }));
  });

  it("inspects disabled receiving without writing, and routes Check, Reveal, and privacy actions", async () => {
    const receivingFolder = vi.fn(async (_request: ReceivingFolderRequest) => folderResponse);
    const onWriteConfig = vi.fn(async () => true);
    render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={settingsSnapshot().federation} saving={false} onWriteConfig={onWriteConfig} />);
    await screen.findByRole("button", { name: "Open Files & Folders" });
    expect(receivingFolder).toHaveBeenCalledExactlyOnceWith({ action: "inspect", directory: "" });
    for (const [label, action] of [["Check access", "check"], ["Open folder", "reveal"], ["Open Files & Folders", "privacy"]] as const) {
      fireEvent.click(screen.getByRole("button", { name: label }));
      await waitFor(() => expect(screen.getByRole("button", { name: label })).toHaveAttribute("aria-disabled", "false"));
      expect(receivingFolder).toHaveBeenLastCalledWith({ action, directory: "" });
    }
    expect(onWriteConfig).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("Not checked");
    expect(screen.getByText("Saves to /Users/fixture/Downloads")).toBeInTheDocument();
    expect(screen.getByText("macOS privacy settings can still block this folder.")).toBeInTheDocument();
  });

  it("checks an enabled receiver, distinguishes failed access from unknown privacy, and offers macOS settings", async () => {
    const receivingFolder = vi.fn(async () => ({ ...folderResponse, access: { status: "failed" as const, message: "Write check failed (EPERM). Choose another folder." } }));
    const snapshot = settingsSnapshot();
    render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={{ ...snapshot.federation, allowFilePush: { value: true, source: "config" } }} saving={false} onWriteConfig={vi.fn(async () => true)} />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Write check failed (EPERM)"));
    expect(receivingFolder).toHaveBeenCalledExactlyOnceWith({ action: "check", directory: "" });
    expect(screen.getByRole("status")).toHaveTextContent("Not writable");
    expect(screen.getByText("macOS privacy settings can still block this folder.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Files & Folders" })).toBeEnabled();
  });

  it("saves Browse selections without enabling receiving, and leaves cancellation alone", async () => {
    const receivingFolder = vi.fn(async (request: ReceivingFolderRequest) => request.action === "browse"
      ? { ...folderResponse, directory: "/tmp/chosen" }
      : folderResponse);
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
    const { rerender } = render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={settingsSnapshot().federation} saving={false} onWriteConfig={onWriteConfig} />);
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledExactlyOnceWith({ federation: { filePushDirectory: "/tmp/chosen" } }));
    expect(screen.getByRole("switch", { name: "Allow incoming files" })).not.toBeChecked();
    const snapshot = settingsSnapshot();
    rerender(<FederationCapabilities desktopApi={{ receivingFolder }} federation={{ ...snapshot.federation, filePushDirectory: { value: "/tmp/chosen", source: "config" } }} saving={false} onWriteConfig={onWriteConfig} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Browse…" })).toHaveAttribute("aria-disabled", "false"));
    receivingFolder.mockResolvedValueOnce({ ...folderResponse, canceled: true });
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Browse…" })).toHaveAttribute("aria-disabled", "false"));
    expect(screen.getByRole("textbox", { name: "Incoming files folder" })).toHaveValue("/tmp/chosen");
    expect(onWriteConfig).toHaveBeenCalledTimes(1);
  });

  it("keeps a selected folder draft if saving fails", async () => {
    const receivingFolder = vi.fn(async (request: ReceivingFolderRequest) => request.action === "browse" ? { ...folderResponse, directory: "/tmp/chosen" } : folderResponse);
    render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={settingsSnapshot().federation} saving={false} onWriteConfig={vi.fn(async () => false)} />);
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("textbox", { name: "Incoming files folder" })).toHaveValue("/tmp/chosen");
    expect(screen.getByRole("switch", { name: "Allow incoming files" })).not.toBeChecked();
  });

  it("reports failed folder actions and omits unsupported privacy settings", async () => {
    const receivingFolder = vi.fn(async () => ({ ...folderResponse, privacySettingsSupported: false }));
    render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={settingsSnapshot().federation} saving={false} onWriteConfig={vi.fn(async () => true)} />);
    await screen.findByText("Saves to /Users/fixture/Downloads");
    expect(screen.queryByRole("button", { name: "Open Files & Folders" })).not.toBeInTheDocument();
    expect(screen.queryByText("macOS privacy settings can still block this folder.")).not.toBeInTheDocument();
    receivingFolder.mockRejectedValueOnce(new Error("No file manager available"));
    fireEvent.click(screen.getByRole("button", { name: "Open folder" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No file manager available");
  });

  it("does not display a previous folder's write check after editing the path", async () => {
    const receivingFolder = vi.fn(async () => ({ ...folderResponse, access: { status: "writable" as const, message: "Write check passed" } }));
    render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={settingsSnapshot().federation} saving={false} onWriteConfig={vi.fn(async () => true)} />);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("WritableWrite check passed"));
    fireEvent.change(screen.getByRole("textbox", { name: "Incoming files folder" }), { target: { value: "/tmp/different" } });
    expect(screen.getByRole("status")).toHaveTextContent("Not checked");
    expect(screen.getByRole("status")).not.toHaveTextContent("Write check passed");
    expect(screen.queryByText(/^Saves to/)).not.toBeInTheDocument();
  });

  it("keeps a folder draft while moving focus to actions and saves when leaving the folder controls", async () => {
    const receivingFolder = vi.fn(async () => folderResponse);
    const onWriteConfig = vi.fn(async () => true);
    render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={settingsSnapshot().federation} saving={false} onWriteConfig={onWriteConfig} />);
    const input = screen.getByRole("textbox", { name: "Incoming files folder" });
    const check = screen.getByRole("button", { name: "Check access" });
    fireEvent.change(input, { target: { value: "/tmp/edited" } });
    fireEvent.blur(input, { relatedTarget: check });
    expect(onWriteConfig).not.toHaveBeenCalled();
    fireEvent.click(check);
    await waitFor(() => expect(check).toHaveAttribute("aria-disabled", "false"));
    expect(receivingFolder).toHaveBeenLastCalledWith({ action: "check", directory: "/tmp/edited" });
    fireEvent.blur(check, { relatedTarget: screen.getByRole("switch", { name: "Allow incoming files" }) });
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledExactlyOnceWith({ federation: { filePushDirectory: "/tmp/edited" } }));
  });

  it.each(["Check access", "Open folder"])("retains focus during pending %s and saves a draft when focus leaves", async (label) => {
    let finishAction!: (response: ReceivingFolderResponse) => void;
    const pending = new Promise<ReceivingFolderResponse>((resolve) => { finishAction = resolve; });
    const receivingFolder = vi.fn(async (request: ReceivingFolderRequest) => request.action === "inspect" ? folderResponse : await pending);
    const onWriteConfig = vi.fn(async () => true);
    render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={settingsSnapshot().federation} saving={false} onWriteConfig={onWriteConfig} />);
    await screen.findByRole("button", { name: "Open Files & Folders" });
    const input = screen.getByRole("textbox", { name: "Incoming files folder" });
    const button = screen.getByRole("button", { name: label });
    await act(async () => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: "/tmp/edited" } });
    await act(async () => {
      button.focus();
    });
    fireEvent.click(button);
    expect(button).toHaveFocus();
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(receivingFolder).toHaveBeenCalledTimes(2);
    expect(onWriteConfig).not.toHaveBeenCalled();
    await act(async () => {
      screen.getByRole("switch", { name: "Allow incoming files" }).focus();
    });
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledExactlyOnceWith({ federation: { filePushDirectory: "/tmp/edited" } }));
    await act(async () => { finishAction(folderResponse); });
    expect(button).toHaveAttribute("aria-disabled", "false");
  });

  it("opens Browse and privacy settings even while the folder draft is invalid", async () => {
    const receivingFolder = vi.fn(async () => folderResponse);
    const onWriteConfig = vi.fn(async () => true);
    render(<FederationCapabilities desktopApi={{ receivingFolder }} federation={settingsSnapshot().federation} saving={false} onWriteConfig={onWriteConfig} />);
    await screen.findByRole("button", { name: "Open Files & Folders" });
    fireEvent.change(screen.getByRole("textbox", { name: "Incoming files folder" }), { target: { value: "unfinished-relative-path" } });
    fireEvent.click(screen.getByRole("button", { name: "Open Files & Folders" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open Files & Folders" })).toHaveAttribute("aria-disabled", "false"));
    expect(receivingFolder).toHaveBeenLastCalledWith({ action: "privacy", directory: "" });
    expect(screen.getByRole("status")).toHaveTextContent("Not checked");
    expect(onWriteConfig).not.toHaveBeenCalled();
    receivingFolder.mockResolvedValueOnce({ ...folderResponse, canceled: true });
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Browse…" })).toHaveAttribute("aria-disabled", "false"));
    expect(receivingFolder).toHaveBeenLastCalledWith({ action: "browse", directory: "" });
    expect(screen.getByRole("textbox", { name: "Incoming files folder" })).toHaveValue("unfinished-relative-path");
    expect(screen.getByRole("status")).toHaveTextContent("Not checked");
    expect(onWriteConfig).not.toHaveBeenCalled();
  });

  it("saves the compression toggle with federation settings", async () => {
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
    render(
      <FederationSettings
        desktopApi={{ readFederationHealth: vi.fn(async () => ({
          health: { enabled: false, role: "client", status: "disabled", peers: [] } satisfies FederationHealthStatus,
        })) }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Protocol compression" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Save federation settings" }));
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith(
      expect.objectContaining({ federation: expect.objectContaining({ compressionEnabled: false }) }),
    ));
    expect(onWriteConfig.mock.calls[0][0].federation).not.toHaveProperty("allowFilePush");
    expect(onWriteConfig.mock.calls[0][0].federation).not.toHaveProperty("allowRemoteShells");
    expect(onWriteConfig.mock.calls[0][0].federation).not.toHaveProperty("filePushDirectory");
    expect(onWriteConfig.mock.calls[0][0].federation).not.toHaveProperty("allowFilePull");
    expect(onWriteConfig.mock.calls[0][0].federation).not.toHaveProperty("allowFilePullOutsideThreadDirectories");
    // An unrelated save leaves `member_role` exactly as the file has it.
    expect(onWriteConfig.mock.calls[0][0].federation).not.toHaveProperty("memberRole");
  });

  describe("Contain this instance", () => {
    function renderContainment(memberRole: "full" | "contained") {
      const snapshot = settingsSnapshot();
      snapshot.federation.memberRole = { value: memberRole, source: memberRole === "full" ? "default" : "config" };
      const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
      render(
        <FederationSettings
          desktopApi={federationHealthApi()}
          onClearSecret={vi.fn(async () => true)}
          onReplaceSecret={vi.fn(async () => true)}
          saving={false}
          snapshot={snapshot}
          onSettingsChanged={vi.fn(async () => {})}
          onWriteConfig={onWriteConfig}
        />,
      );
      return { onWriteConfig, toggle: screen.getByRole("switch", { name: "Contain this instance" }) };
    }

    it("asks before containing, says peers keep the declaration, and writes contained", async () => {
      const { onWriteConfig, toggle } = renderContainment("full");
      expect(toggle).not.toBeChecked();
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("button", { name: "Save federation settings" }));
      expect(onWriteConfig).not.toHaveBeenCalled();
      const note = screen.getByRole("note");
      expect(note).toHaveTextContent("only their operators can lift that");
      fireEvent.click(screen.getByRole("button", { name: "Contain and save" }));
      await waitFor(() => expect(onWriteConfig).toHaveBeenCalledTimes(1));
      expect(onWriteConfig.mock.calls[0][0].federation).toMatchObject({ memberRole: "contained" });
    });

    it("says peers still enforce their assigned role when lifting containment, and writes full", async () => {
      const { onWriteConfig, toggle } = renderContainment("contained");
      expect(toggle).toBeChecked();
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("button", { name: "Save federation settings" }));
      expect(screen.getByRole("note")).toHaveTextContent(
        "Each peer still enforces the role it assigned when it invited this instance",
      );
      fireEvent.click(screen.getByRole("button", { name: "Lift containment and save" }));
      await waitFor(() => expect(onWriteConfig).toHaveBeenCalledTimes(1));
      expect(onWriteConfig.mock.calls[0][0].federation).toMatchObject({ memberRole: "full" });
    });

    it("cancels the confirmation without writing, and keeps the edit", async () => {
      const { onWriteConfig, toggle } = renderContainment("full");
      await act(async () => {});
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("button", { name: "Save federation settings" }));
      const save = screen.getByRole("button", { name: "Contain and save" });
      // The Save button itself becomes the confirmation and is described by the note.
      expect(save).toHaveAccessibleDescription(expect.stringContaining("only their operators can lift that"));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(save).toHaveAccessibleName("Save federation settings");
      expect(save).toHaveFocus();
      expect(onWriteConfig).not.toHaveBeenCalled();
      expect(screen.queryByRole("note")).not.toBeInTheDocument();
      expect(toggle).toBeChecked();
    });

    it("says the gateway keeps a gateway-contained instance contained, on the switch and when lifting", async () => {
      const snapshot = settingsSnapshot();
      snapshot.federation.memberRole = { value: "contained", source: "config" };
      const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
      render(
        <FederationSettings
          desktopApi={{ readFederationHealth: async () => ({ health: { enabled: true, role: "client", status: "connected",
            memberContainment: { configuredRole: "contained", gatewayAssignedRole: "contained", effectiveRole: "contained" },
            peers: [] } }) }}
          onClearSecret={vi.fn(async () => true)}
          onReplaceSecret={vi.fn(async () => true)}
          saving={false}
          snapshot={snapshot}
          onSettingsChanged={vi.fn(async () => {})}
          onWriteConfig={onWriteConfig}
        />,
      );
      expect(await screen.findByText("gateway contains this instance")).toBeInTheDocument();
      expect(screen.getByText(/stays contained whatever this switch says/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("switch", { name: "Contain this instance" }));
      fireEvent.click(screen.getByRole("button", { name: "Save federation settings" }));
      const note = screen.getByRole("note");
      expect(note).toHaveTextContent("Its gateway still assigns it Contained, so it stays contained after you save");
      expect(note).not.toHaveTextContent("lifts only");
    });

    it("toggling back to the saved role saves without asking", async () => {
      const { onWriteConfig, toggle } = renderContainment("contained");
      fireEvent.click(toggle);
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("button", { name: "Save federation settings" }));
      await waitFor(() => expect(onWriteConfig).toHaveBeenCalledTimes(1));
      expect(onWriteConfig.mock.calls[0][0].federation).not.toHaveProperty("memberRole");
    });
  });
  it.each([
    ["Share capacity and availability", "sharePhoneCapacity", true],
    ["Share connection type", "sharePhoneConnection", true],
    ["Allow incoming files", "allowFilePush", true],
    ["Allow port forwarding", "allowPortForwarding", true],
    ["Allow remote shells", "allowRemoteShells", false],
    ["Allow file pull", "allowFilePull", true],
  ] as const)("saves %s immediately without connection drafts", async (label, key, value) => {
    const snapshot = settingsSnapshot();
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
    const { rerender } = render(
      <FederationSettings
        desktopApi={federationHealthApi()}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={snapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Advertised endpoints" }), {
      target: { value: "unfinished connection edit" },
    });
    fireEvent.click(screen.getByRole("switch", { name: label }));
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledExactlyOnceWith({ federation: { [key]: value } }));
    await act(async () => {
      rerender(
        <FederationSettings
          desktopApi={federationHealthApi()}
          onClearSecret={vi.fn(async () => true)}
          onReplaceSecret={vi.fn(async () => true)}
          saving={false}
          snapshot={{ ...snapshot, federation: { ...snapshot.federation, [key]: { value, source: "config" } } }}
          onSettingsChanged={vi.fn()}
          onWriteConfig={onWriteConfig}
        />,
      );
    });
    expect(screen.getByRole("switch", { name: label })).toHaveAttribute("aria-checked", String(value));
    expect(screen.getByRole("textbox", { name: "Advertised endpoints" })).toHaveValue("unfinished connection edit");
  });

  it.each([false, new Error("Write failed")])("reports failed capability saves without changing the switch (%s)", async (result) => {
    const onWriteConfig = vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    render(<FederationCapabilities federation={settingsSnapshot().federation} saving={false} onWriteConfig={onWriteConfig} />);
    fireEvent.click(screen.getByRole("switch", { name: "Allow incoming files" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(result instanceof Error ? "Write failed" : "could not be saved");
    expect(screen.getByRole("switch", { name: "Allow incoming files" })).not.toBeChecked();
  });

  it("saves the incoming folder on blur, including clearing it to Downloads", async () => {
    const snapshot = settingsSnapshot();
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
    const { rerender } = render(<FederationCapabilities federation={snapshot.federation} saving={false} onWriteConfig={onWriteConfig} />);
    const input = screen.getByRole("textbox", { name: "Incoming files folder" });
    fireEvent.change(input, { target: { value: "/tmp/incoming" } });
    expect(onWriteConfig).not.toHaveBeenCalled();
    fireEvent.blur(input);
    await waitFor(() => expect(input).not.toBeDisabled());
    expect(onWriteConfig).toHaveBeenCalledExactlyOnceWith({ federation: { filePushDirectory: "/tmp/incoming" } });
    rerender(<FederationCapabilities federation={{ ...snapshot.federation, filePushDirectory: { value: "/tmp/incoming", source: "config" } }} saving={false} onWriteConfig={onWriteConfig} />);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await waitFor(() => expect(input).not.toBeDisabled());
    expect(onWriteConfig).toHaveBeenLastCalledWith({ federation: { filePushDirectory: "" } });
    fireEvent.blur(input);
    expect(onWriteConfig).toHaveBeenCalledTimes(2);
  });

  it.each([false, new Error("Write failed")])("preserves a failed folder draft for retry (%s)", async (result) => {
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true)
      .mockImplementationOnce(async () => {
        if (result instanceof Error) throw result;
        return result;
      });
    render(<FederationCapabilities federation={settingsSnapshot().federation} saving={false} onWriteConfig={onWriteConfig} />);
    const input = screen.getByRole("textbox", { name: "Incoming files folder" });
    fireEvent.change(input, { target: { value: "/tmp/incoming" } });
    fireEvent.blur(input);
    expect(await screen.findByRole("alert")).toHaveTextContent(result instanceof Error ? "Write failed" : "could not be saved");
    expect(input).not.toBeDisabled();
    expect(input).toHaveValue("/tmp/incoming");

    fireEvent.focus(input);
    fireEvent.blur(input);
    await waitFor(() => expect(input).not.toBeDisabled());
    expect(onWriteConfig).toHaveBeenCalledTimes(2);
    expect(onWriteConfig).toHaveBeenNthCalledWith(2, { federation: { filePushDirectory: "/tmp/incoming" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // A successful retry discards the draft, so an unchanged blur does not write again.
    fireEvent.blur(input);
    expect(onWriteConfig).toHaveBeenCalledTimes(2);
  });

  it("gates broader file pull access on the saved file pull permission", async () => {
    const federation = settingsSnapshot().federation;
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
    const { rerender } = render(<FederationCapabilities federation={federation} saving={false} onWriteConfig={onWriteConfig} />);
    const outside = screen.getByRole("switch", { name: "Allow file pull outside thread directories" });
    expect(outside).not.toBeChecked();
    expect(outside).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Allow file pull" }));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Allow file pull" })).not.toBeDisabled());
    expect(outside).toBeDisabled();
    rerender(<FederationCapabilities federation={{ ...federation, allowFilePull: { value: true, source: "config" } }} saving={false} onWriteConfig={onWriteConfig} />);
    expect(outside).toBeEnabled();
    expect(outside).not.toBeChecked();
    fireEvent.click(outside);
    await waitFor(() => expect(outside).not.toBeDisabled());
    expect(onWriteConfig).toHaveBeenLastCalledWith({ federation: { allowFilePullOutsideThreadDirectories: true } });
  });

  // The pane shipped on browser-default controls once. Nothing else here
  // reads a class, so without this the next bare <input> passes every test
  // and only shows up by eye.
  it("keeps every editable control on the settings control classes", async () => {
    const health: FederationHealthStatus = {
      enabled: true,
      role: "gateway",
      status: "listening",
      peers: [
        {
          id: "client_one",
          label: "Studio Mac",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
        },
      ],
    };
    render(
      <FederationSettings
        desktopApi={{ readFederationHealth: vi.fn(async () => ({ health })) }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );
    // The peer row's celestial picker only exists once health resolves.
    expect(
      await screen.findByLabelText("Celestial icon for Studio Mac"),
    ).toBeInTheDocument();

    const controls = Array.from(
      document.querySelectorAll<HTMLElement>("input, select, textarea"),
    ).filter((control) => {
      // Checkboxes and radios are acknowledgements and choices, not fields:
      // they carry their own tinted styling, not `settings-input`.
      const type = control.getAttribute("type");
      return type !== "checkbox" && type !== "radio";
    });
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(
        `${control.tagName.toLowerCase()}[${control.getAttribute("aria-label")}]: ${control.className}`,
      ).toMatch(/\bsettings-(input|select)\b/);
    }
  });

  it.each([
    ["00000000-0000-4000-8000-000000000001", "11E594F4"],
    ["00000000-0000-4000-8000-000000000032", "B0C5AD35"],
    ["pwr_00000000-0000-4000-8000-000000000001", "CF6930EE"],
    ["pwr_é", "6420D939"],
    [undefined, ""],
  ] as const)("shows the read-only computer code for this profile (%s)", async (instanceId, expected) => {
    vi.stubGlobal("crypto", webcrypto);
    try {
      const health: FederationHealthStatus = {
        instanceId, enabled: true, role: "gateway", status: "listening", peers: [], listenUrl: "ws://127.0.0.1:8721",
      };
      const write = vi.fn(async () => true);
      render(<FederationSettings desktopApi={{ readFederationHealth: async () => ({ health }) }}
        snapshot={settingsSnapshot()} saving={false} onSettingsChanged={vi.fn()}
        onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)} onWriteConfig={write} />);
      await screen.findByText(health.listenUrl!);
      const findCode = () => screen.getByRole("textbox", { name: "Computer code" });
      await waitFor(() => expect(findCode()).toHaveValue(expected));
      const code = findCode();
      expect(code).toHaveAttribute("readonly");
      expect(code).toHaveAttribute("placeholder", "Not available");
      if (instanceId) expect(code.outerHTML).not.toContain(instanceId);
      expect(write).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders configured endpoints and sanitized peer health", async () => {
    const health: FederationHealthStatus = {
      instanceId: "pwr_viewer",
      enabled: true,
      role: "gateway",
      status: "listening",
      listenUrl: "ws://127.0.0.1:8765",
      publicUrl: "wss://pwragent.example.com/federation",
      peers: [
        {
          id: "client_one",
          label: "Studio Mac",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
        },
      ],
    };
    const desktopApi: DesktopApi = {
      readFederationHealth: vi.fn(async () => ({ health })),
    };

    render(
      <FederationSettings
        desktopApi={desktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(await screen.findByText("Instance Federation")).toBeInTheDocument();
    expect(screen.getByText("PwrAgent Encrypted Transport")).toBeInTheDocument();
    expect(
      screen.getByText("Noise IK · X25519 · AES-256-GCM · SHA-256"),
    ).toBeInTheDocument();
    expect(screen.getByText("Stored securely")).toBeInTheDocument();
    expect(screen.getByText("ws://127.0.0.1:8765")).toBeInTheDocument();
    expect(
      screen.getByText("wss://pwragent.example.com/federation"),
    ).toBeInTheDocument();
    expect(screen.getByText("Studio Mac")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Instance ID" })).toHaveValue("pwr_viewer");
    expect(screen.getByRole("textbox", { name: "Instance ID" })).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Revoke" }))
      .not.toBeInTheDocument();
    expect(screen.queryByText("secret-public-key")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(desktopApi.readFederationHealth).toHaveBeenCalledWith({}),
    );
  });

  it("explains remote actions and shows current connection timing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-04T21:07:05.000Z"));
    const lastConnectedAt = Date.now() - 65_000;
    const openFederationWindow = vi.fn();
    const health: FederationHealthStatus = {
      enabled: true,
      role: "client",
      status: "connected",
      peers: [
        {
          id: "gateway_one",
          label: "Mac Mini",
          role: "gateway",
          status: "connected",
          capabilities: [
            "remote_window",
            "thread_navigation",
            "turn_control",
            "scheduled_actions",
            "pending_request_control",
          ],
          protocolVersion: 1,
          lastConnectedAt,
          lastActivityAt: lastConnectedAt,
        },
      ],
    };

    render(
      <FederationSettings
        desktopApi={{
          openFederationWindow,
          readFederationDiagnostics: vi.fn(async () => ({
            health,
            events: [],
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText(
      "Choose Browse remote threads to open a separate window for a connected instance. Threads, prompts, approvals, environments, and files stay on that machine.",
    )).toBeInTheDocument();
    expect(screen.getByText(/Current session 1m 5s/)).toBeInTheDocument();
    // The remote actions sit behind a closed disclosure after the peer's
    // actions.
    const capabilities = screen.getByRole("button", {
      name: "Capabilities 5 remote actions",
    });
    expect(capabilities).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(capabilities);
    const actions = screen.getByRole("list", { name: "Capabilities of Mac Mini" });
    expect(within(actions).getByText("Open a remote workspace")).toBeInTheDocument();
    expect(within(actions).getByText("Browse and create threads")).toBeInTheDocument();
    expect(within(actions).getByText("Schedule and manage messages")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", {
      name: "Browse remote threads",
    }));
    // The display label is composed main-side from the peer record; the
    // request carries only the target.
    expect(openFederationWindow).toHaveBeenCalledWith({
      target: { scope: "remote", instanceId: "gateway_one" },
    });
  });

  it("shows locally counted wire transfer for peers that have moved bytes", async () => {
    const health: FederationHealthStatus = {
      enabled: true,
      role: "gateway",
      status: "listening",
      peers: [
        {
          id: "pwr_studio",
          label: "Studio Mac",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
          transfer: {
            bytesSent: 512_000,
            bytesReceived: 209_715_200,
            envelopesSent: 1_200,
            envelopesReceived: 3_400,
            since: Date.parse("2026-08-08T09:00:00.000Z"),
            lastActivityAt: Date.parse("2026-08-08T09:45:00.000Z"),
          },
        },
        {
          id: "pwr_quiet",
          label: "Quiet Mini",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
          transfer: {
            bytesSent: 900,
            bytesReceived: 5_452_595,
            envelopesSent: 4,
            envelopesReceived: 9,
            since: Date.parse("2026-08-08T09:30:00.000Z"),
            lastActivityAt: Date.parse("2026-08-08T09:31:00.000Z"),
          },
        },
        {
          id: "pwr_idle",
          label: "Idle Mini",
          role: "client",
          status: "disconnected",
          capabilities: [],
        },
      ],
    };

    render(
      <FederationSettings
        desktopApi={{
          readFederationDiagnostics: vi.fn(async () => ({
            health,
            events: [],
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    // Whole-number MB once the magnitude carries the signal...
    expect(
      screen.getByText(/^Observed frames ↑ 500 KB · ↓ 200 MB$/),
    ).toBeInTheDocument();
    // ...one decimal while leading digits are scarce.
    expect(
      screen.getByText(/^Observed frames ↑ 900 B · ↓ 5\.2 MB$/),
    ).toBeInTheDocument();
    // Screen readers get worded directions, and the envelope count +
    // counting start live in the long form instead of the visible row.
    expect(
      screen.getByLabelText(/^Sent 500 KB, received 200 MB across 4,600 frames since /),
    ).toBeInTheDocument();
    // A peer with no observed traffic gets no transfer line at all.
    expect(screen.getAllByText(/Observed frames ↑/)).toHaveLength(2);
  });

  it("saves the ordered gateway endpoint list", async () => {
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
    render(
      <FederationSettings
        desktopApi={{
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "client",
              status: "disconnected",
              peers: [],
            } satisfies FederationHealthStatus,
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    const editor = screen.getByLabelText("Gateway endpoints");
    fireEvent.change(editor, {
      target: {
        value: [
          "ws://192.168.1.20:47830",
          "wss://studio.example.ts.net/pwragent-federation",
          "ssh://ops@gateway.lan:2222/?forward=127.0.0.1:47830",
        ].join("\n"),
      },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save federation settings" }),
    );

    await waitFor(() => expect(onWriteConfig).toHaveBeenCalled());
    expect(onWriteConfig.mock.calls[0][0].federation?.gatewayEndpoints).toEqual([
      "ws://192.168.1.20:47830",
      "wss://studio.example.ts.net/pwragent-federation",
      "ssh://ops@gateway.lan:2222/?forward=127.0.0.1:47830",
    ]);
  });

  it("clears legacy gatewayUrl when clearing gateway endpoints", async () => {
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
    render(
      <FederationSettings
        desktopApi={federationHealthApi()}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    const editor = screen.getByLabelText("Gateway endpoints");
    fireEvent.change(editor, { target: { value: "" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Save federation settings" }),
    );

    await waitFor(() => expect(onWriteConfig).toHaveBeenCalled());
    expect(onWriteConfig.mock.calls[0][0].federation).toMatchObject({
      gatewayEndpoints: [],
      gatewayUrl: "",
    });
  });

  it("saves the instance purpose notes", async () => {
    const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
    render(
      <FederationSettings
        desktopApi={{
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "client",
              status: "disconnected",
              peers: [],
            } satisfies FederationHealthStatus,
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    fireEvent.change(screen.getByLabelText("Purpose notes"), {
      target: { value: "Studio Mac — PwrSnap dev + screen recording" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save federation settings" }),
    );

    await waitFor(() => expect(onWriteConfig).toHaveBeenCalled());
    expect(onWriteConfig.mock.calls[0][0].federation?.instanceNotes).toBe(
      "Studio Mac — PwrSnap dev + screen recording",
    );
  });

  it.each([
    ["Gateway endpoints", "https://not-a-federation-endpoint.example"],
    ["Gateway endpoints", "ws://studio.tail1234.ts..net:47830"],
    ["Advertised endpoints", "ws://studio.tail1234.ts..net:47830"],
  ])("rejects invalid %s value %s before saving", async (field, value) => {
    const onWriteConfig = vi.fn(async () => true);
    render(
      <FederationSettings
        desktopApi={{
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "client",
              status: "disconnected",
              peers: [],
            } satisfies FederationHealthStatus,
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    fireEvent.change(screen.getByLabelText(field), {
      target: { value },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save federation settings" }),
    );

    expect(await screen.findByText(
      /must be a ws:\/\/, wss:\/\/, or ssh:\/\/ URL/,
    )).toBeInTheDocument();
    expect(onWriteConfig).not.toHaveBeenCalled();
  });

  it("shows per-endpoint connection status for client mode", async () => {
    const health: FederationHealthStatus = {
      enabled: true,
      role: "client",
      status: "connected",
      gatewayEndpoints: [
        {
          url: "ws://192.168.1.20:47830",
          state: "failed",
          lastError: "connect_failed",
        },
        {
          url: "wss://studio.example.ts.net/pwragent-federation",
          state: "active",
          lastConnectedAt: Date.now(),
        },
        {
          url: "wss://federation.example.com",
          state: "idle",
        },
      ],
      peers: [],
    };
    render(
      <FederationSettings
        desktopApi={{
          readFederationDiagnostics: vi.fn(async () => ({
            health,
            events: [],
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    const endpoints = within(
      screen.getByRole("list", { name: "Gateway endpoint status" }),
    );
    expect(endpoints.getByText("ws://192.168.1.20:47830")).toBeInTheDocument();
    expect(endpoints.getByText("Failed")).toBeInTheDocument();
    expect(endpoints.getByText("connect_failed")).toBeInTheDocument();
    expect(endpoints.getByText("Active")).toBeInTheDocument();
    expect(endpoints.getByText(/^Connected /)).toBeInTheDocument();
    expect(
      endpoints.getByText("wss://federation.example.com"),
    ).toBeInTheDocument();
    expect(endpoints.getByText("Idle")).toBeInTheDocument();
  });

  it("falls back to the settings snapshot when diagnostics are unavailable", () => {
    render(
      <FederationSettings
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(screen.getByText("Federation diagnostics are unavailable."))
      .toBeInTheDocument();
    expect(screen.getAllByText("gateway").length).toBeGreaterThan(0);
    expect(screen.getByText("wss://client.example.com/federation"))
      .toBeInTheDocument();
  });

  it("shows audit diagnostics and revokes peers without opening unavailable ones", async () => {
    const revokeFederationPeer = vi.fn(async () => ({
      peer: {
        id: "client_one",
        label: "Studio Mac",
        role: "client" as const,
        status: "revoked" as const,
        capabilities: [],
      },
    }));
    const openFederationWindow = vi.fn();
    const desktopApi: DesktopApi = {
      openFederationWindow,
      readFederationDiagnostics: vi.fn(
        async (): Promise<ReadFederationDiagnosticsResponse> => ({
          health: {
            enabled: true,
            role: "gateway",
            status: "listening",
            peers: [
              {
                id: "client_one",
                label: "Studio Mac",
                role: "client",
                status: "disconnected",
                capabilities: ["thread_navigation", "turn_control"],
                canRevoke: true,
                protocolVersion: 1,
                unavailableReason: "Transport closed.",
              },
            ],
          },
          events: [
            {
              eventId: 1,
              peerId: "client_one",
              kind: "rejected",
              createdAt: 1_000,
              detail: "bad_signature",
            },
          ],
        }),
      ),
      revokeFederationPeer,
    };

    render(
      <FederationSettings
        desktopApi={desktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(await screen.findByText("bad_signature")).toBeInTheDocument();
    expect(screen.getByText("Transport closed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Browse remote threads" }))
      .toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    // With no pin-impact reader wired (older preload), the confirm stays a
    // plain one — never a silent forget.
    const confirm = await screen.findByRole("button", {
      name: "Confirm revoke",
    });
    expect(
      screen.queryByRole("button", { name: "Revoke and forget threads" }),
    ).toBeNull();
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(revokeFederationPeer).toHaveBeenCalledWith({
        peerId: "client_one",
        pinDisposition: "remember",
      }),
    );
    expect(openFederationWindow).not.toHaveBeenCalled();
  });

  it("renames a machine's short name, hands it back to the gateway, and surfaces a refusal", async () => {
    const health: FederationHealthStatus = {
      enabled: true,
      role: "gateway",
      status: "listening",
      instanceId: "gateway_one",
      localLabel: "Mac-Mini-M4",
      localShortLabel: "M4 Mini",
      localShortLabelSource: "auto",
      peers: [
        {
          id: "client_one",
          label: "DESKTOP-17ISFOI",
          shortLabel: "Win PC",
          shortLabelSource: "auto",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
        },
        {
          id: "client_two",
          label: "Studio-MBP-M5-Max",
          shortLabel: "Studio",
          shortLabelSource: "override",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
        },
        {
          id: "client_gone",
          label: "Old-Linux-Build-Box",
          role: "client",
          status: "revoked",
          revokedAt: 1,
          capabilities: [],
        },
      ],
    };
    const setFederationShortName = vi.fn(async (request: { instanceId: string; shortLabel: string | null }) => {
      if (request.shortLabel === "M4 Mini") throw new Error("Mac-Mini-M4 already uses that name.");
      return { entries: [] };
    });
    const readFederationHealth = vi.fn(async () => ({ health }));
    render(
      <FederationSettings
        desktopApi={{ readFederationHealth, setFederationShortName }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Rename short name for DESKTOP-17ISFOI" }));
    const input = screen.getByLabelText("Short name for DESKTOP-17ISFOI");
    expect(input).toHaveValue("Win PC");
    expect(input).toHaveAccessibleDescription("1 to 12 characters");
    fireEvent.change(input, { target: { value: "a name far too long" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "  Win   VM " } });
    const reads = readFederationHealth.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(setFederationShortName).toHaveBeenLastCalledWith({ instanceId: "client_one", shortLabel: "Win VM" });
    await waitFor(() => expect(readFederationHealth.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.queryByLabelText("Short name for DESKTOP-17ISFOI")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Use the automatic short name for Studio-MBP-M5-Max" }));
    expect(setFederationShortName).toHaveBeenLastCalledWith({ instanceId: "client_two", shortLabel: null });

    fireEvent.click(screen.getByRole("button", { name: "Rename short name for DESKTOP-17ISFOI" }));
    fireEvent.change(screen.getByLabelText("Short name for DESKTOP-17ISFOI"), { target: { value: "M4 Mini" } });
    fireEvent.keyDown(screen.getByLabelText("Short name for DESKTOP-17ISFOI"), { key: "Enter" });
    const refusal = await screen.findByText("Mac-Mini-M4 already uses that name.");
    // The refusal belongs to the peer being renamed, and shows only there.
    expect(screen.getByText("DESKTOP-17ISFOI", { selector: "dt" }).closest("div")).toContainElement(refusal);
    expect(screen.getAllByText("Mac-Mini-M4 already uses that name.")).toHaveLength(1);
    // Escape leaves the editor and hands focus back to Rename.
    fireEvent.keyDown(screen.getByLabelText("Short name for DESKTOP-17ISFOI"), { key: "Escape" });
    expect(screen.queryByLabelText("Short name for DESKTOP-17ISFOI")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rename short name for DESKTOP-17ISFOI" })).toHaveFocus();
    // A revoked instance is out of the short-name map, so it offers no rename.
    expect(screen.queryByRole("button", { name: "Rename short name for Old-Linux-Build-Box" })).not.toBeInTheDocument();
    // The local machine's own short name sits in the Configuration card.
    expect(screen.getByRole("button", { name: "Rename short name for Mac-Mini-M4" })).toBeInTheDocument();
  });

  it("drives the celestial icon pickers: override, reset to auto, pending lock", async () => {
    const health: FederationHealthStatus = {
      enabled: true,
      role: "gateway",
      status: "listening",
      instanceId: "gateway_one",
      localCelestialIcon: "sun",
      peers: [
        {
          id: "client_one",
          label: "Studio Mac",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
          celestialIcon: "moon",
        },
      ],
    };
    let resolveSet: (response: { assignments: [] }) => void = () => undefined;
    const setCelestialIcon = vi.fn(
      () =>
        new Promise<{ assignments: [] }>((resolve) => {
          resolveSet = resolve;
        }),
    );
    const desktopApi: DesktopApi = {
      readFederationHealth: vi.fn(async () => ({ health })),
      setCelestialIcon,
    };

    render(
      <FederationSettings
        desktopApi={desktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    const peerPicker = await screen.findByRole("combobox", {
      name: "Celestial icon for Studio Mac",
    });
    // The field carries a visible label, not just the accessible name.
    expect(
      peerPicker.closest(".settings-field")?.querySelector(".settings-field__label"),
    ).toHaveTextContent("Celestial icon");
    expect(selectOptionLabels(peerPicker)).toEqual([
      "Auto",
      "Sun",
      "Moon",
      "Ringed planet",
      "Steep-ring planet",
      "Black hole",
    ]);
    chooseSelectOption(peerPicker, "Black hole");
    expect(setCelestialIcon).toHaveBeenCalledWith({
      instanceId: "client_one",
      icon: "black-hole",
    });
    // The picker locks while the override request is in flight, then frees.
    expect(peerPicker).toBeDisabled();
    await act(async () => {
      resolveSet({ assignments: [] });
    });
    await waitFor(() => expect(peerPicker).not.toBeDisabled());

    // The Auto option is selectable and clears the override (null icon).
    const localPicker = screen.getByRole("combobox", { name: "Instance icon" });
    chooseSelectOption(localPicker, "Auto");
    expect(setCelestialIcon).toHaveBeenLastCalledWith({
      instanceId: "gateway_one",
      icon: null,
    });
    expect(localPicker).toBeDisabled();
    await act(async () => {
      resolveSet({ assignments: [] });
    });
    await waitFor(() => expect(localPicker).not.toBeDisabled());
  });

  it("disables the celestial icon pickers when the preload cannot set an icon", async () => {
    const health: FederationHealthStatus = {
      enabled: true,
      role: "gateway",
      status: "listening",
      instanceId: "gateway_one",
      peers: [
        {
          id: "client_one",
          label: "Studio Mac",
          role: "client",
          status: "connected",
          capabilities: ["thread_navigation"],
        },
      ],
    };
    render(
      <FederationSettings
        desktopApi={{ readFederationHealth: vi.fn(async () => ({ health })) }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );
    const peerPicker = await screen.findByRole("combobox", {
      name: "Celestial icon for Studio Mac",
    });
    expect(peerPicker).toBeDisabled();
    expect(peerPicker).toHaveTextContent("Auto");
    expect(screen.getByRole("combobox", { name: "Instance icon" })).toBeDisabled();
  });

  it("reports each receiver permission a peer sends, and unknown for each it omits", async () => {
    // Every combination of the two optional file-pull fields, once with the
    // file_pull capability advertised and once without: support for the
    // protocol never stands in for the peer's own permission.
    const states = [true, false, undefined] as const;
    const peers: FederationHealthStatus["peers"] = [];
    for (const filePull of states) {
      for (const filePullOutsideThreadDirectories of states) {
        for (const advertised of [true, false]) {
          peers.push({
            id: `peer_${peers.length}`,
            label: `Peer ${peers.length}`,
            role: "client",
            status: "connected",
            capabilities: advertised
              ? ["thread_navigation", "file_pull"]
              : ["thread_navigation"],
            receiverPermissions: {
              remoteShells: peers.length % 2 === 0,
              filePush: peers.length % 3 === 0,
              ...(filePull === undefined ? {} : { filePull }),
              ...(filePullOutsideThreadDirectories === undefined
                ? {}
                : { filePullOutsideThreadDirectories }),
            },
          });
        }
      }
    }
    const health: FederationHealthStatus = {
      enabled: true,
      role: "gateway",
      status: "listening",
      peers,
    };
    render(
      <FederationSettings
        desktopApi={{ readFederationHealth: vi.fn(async () => ({ health })) }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );
    const word = (allowed: boolean | undefined) =>
      allowed === undefined ? "unknown" : allowed ? "allowed" : "blocked";
    const lines = await screen.findAllByText(/^Remote shells:/);
    expect(lines).toHaveLength(peers.length);
    for (const [index, peer] of peers.entries()) {
      const permissions = peer.receiverPermissions!;
      expect(lines[index]!.textContent, peer.label).toBe(
        `Remote shells: ${word(permissions.remoteShells)}`
          + ` · Port forwarding: ${word(permissions.portForwarding)}`
          + ` · Incoming files: ${word(permissions.filePush)}`
          + ` · File pull: ${word(permissions.filePull)}`
          + ` · File pull outside thread directories: ${word(permissions.filePullOutsideThreadDirectories)}`,
      );
    }
  });

  it("refreshes stale connection health while settings remains open", async () => {
    vi.useFakeTimers();
    const connected: FederationHealthStatus = {
      enabled: true,
      role: "client",
      status: "connected",
      peers: [
        {
          id: "gateway_one",
          label: "Studio Mac",
          role: "gateway",
          status: "connected",
          capabilities: ["remote_window"],
        },
      ],
    };
    const disconnected: FederationHealthStatus = {
      ...connected,
      status: "connecting",
      unavailableReason: "Federation gateway connection closed.",
      peers: connected.peers.map((peer) => ({
        ...peer,
        status: "disconnected",
        unavailableReason: "Federation gateway connection closed.",
      })),
    };
    const readFederationHealth = vi.fn()
      .mockResolvedValueOnce({ health: connected })
      .mockResolvedValue({ health: disconnected });
    const view = render(
      <FederationSettings
        desktopApi={{
          openFederationWindow: vi.fn(),
          readFederationHealth,
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Browse remote threads" }))
      .toBeEnabled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(screen.getByText("Connecting")).toBeInTheDocument();
    expect(screen.getAllByText("Federation gateway connection closed."))
      .toHaveLength(2);
    expect(screen.getByRole("button", { name: "Browse remote threads" }))
      .toBeDisabled();
    view.unmount();
    vi.useRealTimers();
  });

  it("states each edge credential's stored value under its box and asks before clearing them", async () => {
    const onClearSecret = vi.fn(async () => true);
    const snapshot = settingsSnapshot();
    snapshot.federation.cloudflareClientCertificate = { configured: true, source: "keychain", writable: true };
    render(
      <FederationSettings
        onClearSecret={onClearSecret}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={snapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    const certificate = screen.getByLabelText("Client certificate");
    expect(certificate).toHaveAccessibleDescription("Saved in keychain");
    expect(certificate).toHaveAttribute("placeholder", "Paste a new value to replace it");
    const secret = screen.getByLabelText("Access client secret");
    expect(secret).toHaveAccessibleDescription("Not set");
    expect(secret).toHaveAttribute("placeholder", "Paste the value here");
    fireEvent.change(secret, { target: { value: "fixture-secret" } });
    expect(secret).toHaveAccessibleDescription(
      "Not saved yet. Saved in keychain when you save the edge policy.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear credentials" }));
    expect(onClearSecret).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Keep Cloudflare credentials" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Keep Cloudflare credentials" }));
    expect(screen.getByRole("button", { name: "Clear credentials" })).toHaveFocus();
    expect(onClearSecret).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Clear credentials" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear Cloudflare credentials now" }));
    await waitFor(() => expect(onClearSecret).toHaveBeenCalledTimes(4));
  });

  it("offers client sign-in after saving an Access edge policy without reopening Settings", async () => {
    let saved = false;
    const endpoint = "wss://gateway.example.test";
    const api: Partial<DesktopApi> = {
      configureFederationCloudflare: async () => ({
        connected: false, connectorInstalled: true, connectorRunning: false, clients: [],
        signIn: saved ? { state: "signed-out", endpoint } : undefined,
      }),
    };
    render(<FederationSettings desktopApi={api} snapshot={settingsSnapshot()} saving={false}
      onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)}
      onSettingsChanged={async () => {}} onWriteConfig={async patch => {
        saved = patch.federation?.cloudflareAccessOAuthEnabled === true && patch.federation.cloudflareEndpoint === endpoint;
        return true;
      }} />);
    fireEvent.change(screen.getByLabelText("Cloudflare endpoint"), { target: { value: endpoint } });
    fireEvent.click(screen.getByRole("switch", { name: "Access sign-in" }));
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save edge policy" }));
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeEnabled();
  });

  it("stores Cloudflare client credentials before enabling edge policy", async () => {
    const onReplaceSecret = vi.fn(async () => true);
    const onWriteConfig = vi.fn(async () => true);
    const snapshot = settingsSnapshot();
    snapshot.federation.cloudflareMtlsEnabled = { value: false, source: "default" };
    render(
      <FederationSettings
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={onReplaceSecret}
        saving={false}
        snapshot={snapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    const mtls = screen.getByRole("switch", { name: "mTLS" });
    expect(mtls).toHaveAttribute("aria-checked", "false");
    fireEvent.click(mtls);
    expect(mtls).toHaveAttribute("aria-checked", "true");
    fireEvent.change(screen.getByLabelText("Client certificate"), {
      target: { value: "certificate-pem" },
    });
    fireEvent.change(screen.getByLabelText("Client private key"), {
      target: { value: "private-key-pem" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save edge policy" }));

    await waitFor(() =>
      expect(onReplaceSecret).toHaveBeenCalledWith(
        "federationCloudflareClientCertificate",
        "certificate-pem",
      ),
    );
    await waitFor(() => {
      expect(onReplaceSecret).toHaveBeenCalledWith(
        "federationCloudflareClientPrivateKey",
        "private-key-pem",
      );
      expect(onWriteConfig).toHaveBeenCalledWith({
        federation: {
          cloudflareEndpoint: "",
          cloudflareMtlsEnabled: true,
          cloudflareAccessServiceAuthEnabled: false,
          cloudflareAccessOAuthEnabled: false,
        },
      });
    });
  });

  it("keeps Tailscale Funnel behind a disclosure and requires inline confirmation before making public", async () => {
    const status: FederationTailscaleStatus = {
      installed: true,
      connected: true,
      version: "1.98.10",
      dnsName: "studio.example.ts.net",
      tailnetName: "Example Tailnet",
      tailnetIPv4: "100.120.240.52",
      addressSource: "cli",
      magicDnsEnabled: true,
      httpsCertificatesEnabled: true,
      funnelAllowed: true,
      serveConfigured: false,
      funnelConfigured: false,
      gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
      deviceState: "running",
      platform: "darwin",
      serve: { state: "off", funnel: false },
    };
    let currentStatus: FederationTailscaleStatus = status;
    const configureFederationTailscale = vi.fn(async () => {
      currentStatus = {
        ...status,
        serveConfigured: true,
        funnelConfigured: true,
        serve: { state: "on" as const, proxyPort: 8765, funnel: true },
      };
      return {
        status: currentStatus,
        gatewayUrl: status.gatewayUrl,
      };
    });
    const onWriteConfig = vi.fn(async () => true);
    render(
      <FederationSettings
        desktopApi={{
          configureFederationTailscale,
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "gateway" as const,
              status: "listening" as const,
              listenUrl: "ws://127.0.0.1:8765",
              peers: [],
            },
          })),
          readFederationTailscaleStatus: vi.fn(async () => ({ status: currentStatus })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    expect(await screen.findByText("Connected to Example Tailnet")).toBeInTheDocument();
    // Funnel starts collapsed behind the Public internet access disclosure.
    expect(screen.queryByRole("button", { name: "Make public…" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Public internet access/ }));
    fireEvent.click(screen.getByRole("button", { name: "Make public…" }));
    expect(configureFederationTailscale).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^Cancel$/ })).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Make public" }));

    await waitFor(() =>
      expect(configureFederationTailscale).toHaveBeenCalledWith({
        action: "funnel-on",
        listenPort: 8765,
      }),
    );
    // Setting up Serve/Funnel never overwrites Public URL.
    expect(onWriteConfig).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "Make private" })).toBeInTheDocument();
  });

  it("shows macOS App Store permission notice and keeps Direct over tailnet working from interface fallback", async () => {
    const openFederationTailscaleLink = vi.fn(async () => ({ opened: true }));
    const blockedStatus = {
      installed: true,
      connected: false,
      version: "1.104.7",
      serveConfigured: false,
      funnelConfigured: false,
      deviceState: "cli-blocked" as const,
      platform: "darwin" as const,
      appVariant: "app-store" as const,
      cliPath: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      tailnetIPv4: "100.120.240.52",
      addressSource: "interface" as const,
      serve: { state: "off" as const, funnel: false },
      diagnostic: {
        code: "macos-app-data-blocked" as const,
        command: "status" as const,
        checkedAt: "2026-12-08T14:00:00.000Z",
      },
      unavailableReason: "macOS is blocking PwrAgent from reading Tailscale",
    };
    const snapshot = settingsSnapshot();
    const wildcardSnapshot: DesktopSettingsSnapshot = {
      ...snapshot,
      federation: {
        ...snapshot.federation,
        listenHost: { value: "0.0.0.0", source: "config" },
      },
    };
    render(
      <FederationSettings
        desktopApi={{
          openFederationTailscaleLink,
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "gateway" as const,
              status: "listening" as const,
              listenUrl: "ws://0.0.0.0:8765",
              peers: [],
            },
          })),
          readFederationTailscaleStatus: vi.fn(async () => ({ status: blockedStatus })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={wildcardSnapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(
      await screen.findByText("macOS is blocking PwrAgent from reading Tailscale"),
    ).toBeInTheDocument();
    expect(screen.getByText("ws://100.120.240.52:8765")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open Privacy & Security" }));
    expect(openFederationTailscaleLink).toHaveBeenCalledWith({ target: "macos-privacy" });
  });

  it("shows Linux operator remediation notice when Serve setup is refused", async () => {
    const runningStatus = {
      installed: true,
      connected: true,
      version: "1.104.7",
      dnsName: "box.tail.ts.net",
      tailnetName: "Example Tailnet",
      tailnetIPv4: "100.64.0.9",
      magicDnsEnabled: true,
      httpsCertificatesEnabled: true,
      serveConfigured: false,
      funnelConfigured: false,
      gatewayUrl: "wss://box.tail.ts.net/pwragent-federation",
      deviceState: "running" as const,
      platform: "linux" as const,
      serve: { state: "off" as const, funnel: false },
    };
    const configureFederationTailscale = vi.fn(async () => ({
      status: {
        ...runningStatus,
        operatorRequired: true,
        diagnostic: {
          code: "linux-operator-required" as const,
          command: "serve" as const,
          checkedAt: "2026-12-08T14:00:00.000Z",
        },
      },
      diagnosticCode: "linux-operator-required" as const,
      error: "Tailscale refused the change.",
    }));

    render(
      <FederationSettings
        desktopApi={{
          configureFederationTailscale,
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "gateway" as const,
              status: "listening" as const,
              listenUrl: "ws://127.0.0.1:8765",
              peers: [],
            },
          })),
          readFederationTailscaleStatus: vi.fn(async () => ({ status: runningStatus })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    const setupButton = await screen.findByRole("button", { name: "Set up Serve" });
    fireEvent.click(setupButton);

    expect(
      await screen.findByText("Let PwrAgent change Tailscale Serve"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("sudo tailscale set --operator=$USER"),
    ).toBeInTheDocument();
  });

  it("enables Direct over tailnet in one click and keeps unrelated edits", async () => {
    const status = {
      installed: true,
      connected: true,
      version: "1.104.7",
      dnsName: "studio.example.ts.net",
      tailnetName: "Example Tailnet",
      tailnetIPv4: "100.120.240.52",
      addressSource: "cli" as const,
      magicDnsEnabled: true,
      httpsCertificatesEnabled: true,
      serveConfigured: false,
      funnelConfigured: false,
      gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
      deviceState: "running" as const,
      platform: "darwin" as const,
      serve: { state: "off" as const, funnel: false },
    };
    const desktopApi = {
      readFederationHealth: vi.fn(async () => ({
        health: {
          enabled: true,
          role: "gateway" as const,
          status: "listening" as const,
          listenUrl: "ws://127.0.0.1:8765",
          peers: [],
        },
      })),
      readFederationTailscaleStatus: vi.fn(async () => ({
        status,
        advertisedEndpointsPreview: ["ws://studio.example.ts.net:8765"],
      })),
    } as unknown as DesktopApi;
    function Harness() {
      const [snapshot, setSnapshot] = useState(settingsSnapshot());
      return (
        <FederationSettings
          desktopApi={desktopApi}
          onClearSecret={vi.fn(async () => true)}
          onReplaceSecret={vi.fn(async () => true)}
          saving={false}
          snapshot={snapshot}
          onSettingsChanged={vi.fn()}
          onWriteConfig={async (patch) => {
            setSnapshot((current) => withFederationPatch(current, patch));
            return true;
          }}
        />
      );
    }
    render(<Harness />);

    fireEvent.change(await screen.findByLabelText("Purpose notes"), {
      target: { value: "Studio rig" },
    });
    const directButton = await screen.findByRole("button", {
      name: "Use Direct over tailnet",
    });
    fireEvent.click(directButton);

    await waitFor(() =>
      expect(screen.getByLabelText("Listen host")).toHaveValue("0.0.0.0"),
    );
    expect(
      screen.getByRole("button", {
        name: "Copy ws://studio.example.ts.net:8765",
      }),
    ).toBeInTheDocument();
    // A field it did not write keeps the operator's unsaved edit.
    expect(screen.getByLabelText("Purpose notes")).toHaveValue("Studio rig");
  });

  it("shows client Tailscale readiness without gateway setup controls", async () => {
    const base = settingsSnapshot();
    const clientSnapshot: DesktopSettingsSnapshot = {
      ...base,
      federation: {
        ...base.federation,
        mode: { value: "client", source: "config" },
        gatewayEndpoints: {
          value: ["ws://studio.tail.ts.net:47830", "ws://192.168.1.42:47830"],
          source: "config",
        },
      },
    };
    render(
      <FederationSettings
        desktopApi={{
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "client" as const,
              status: "connected" as const,
              gatewayEndpoints: [
                { url: "ws://studio.tail.ts.net:47830", state: "active" as const },
                { url: "ws://192.168.1.42:47830", state: "idle" as const },
              ],
              peers: [],
            },
          })),
          readFederationTailscaleStatus: vi.fn(async () => ({
            status: {
              installed: true,
              connected: true,
              version: "1.104.7",
              dnsName: "laptop.tail.ts.net",
              tailnetName: "Example Tailnet",
              tailnetIPv4: "100.120.240.53",
              serveConfigured: false,
              funnelConfigured: false,
              deviceState: "running" as const,
              platform: "darwin" as const,
              serve: { state: "off" as const, funnel: false },
            },
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={clientSnapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(await screen.findByText("Connected to Example Tailnet")).toBeInTheDocument();
    expect(screen.getByText("Tailnet")).toBeInTheDocument();
    expect(screen.getByText("Local network")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set up Serve" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Go to Mode" })).toBeInTheDocument();
  });

  it("uses magicDnsSuffix rather than display tailnetName in example URLs", async () => {
    const clientSnapshot: DesktopSettingsSnapshot = {
      ...settingsSnapshot(),
      federation: {
        ...settingsSnapshot().federation,
        mode: { value: "client", source: "config" },
        gatewayEndpoints: { value: [], source: "default" },
      },
    };
    render(
      <FederationSettings
        desktopApi={{
          ...federationHealthApi(),
          readFederationTailscaleStatus: vi.fn(async () => ({
            status: {
              installed: true,
              connected: true,
              deviceState: "running" as const,
              platform: "darwin" as const,
              tailnetName: "alice@gmail.com",
              magicDnsSuffix: "tail9c1f.ts.net",
              dnsName: "laptop.tail9c1f.ts.net",
              tailnetIPv4: "100.120.240.52",
              serveConfigured: false,
              funnelConfigured: false,
              serve: { state: "off" as const, funnel: false },
            },
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={clientSnapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(
      await screen.findAllByText("ws://gateway.tail9c1f.ts.net:47830"),
    ).toHaveLength(2);
    expect(
      screen.getByText("wss://gateway.tail9c1f.ts.net/pwragent-federation"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/gateway\.alice@gmail\.com/)).not.toBeInTheDocument();
  });

  it("shows Linux operator remediation in the Funnel panel when Funnel action is refused", async () => {
    const baseStatus: FederationTailscaleStatus = {
      installed: true,
      connected: true,
      version: "1.98.10",
      dnsName: "studio.example.ts.net",
      magicDnsSuffix: "example.ts.net",
      tailnetName: "Example Tailnet",
      tailnetIPv4: "100.120.240.52",
      addressSource: "cli",
      magicDnsEnabled: true,
      httpsCertificatesEnabled: true,
      funnelAllowed: true,
      serveConfigured: false,
      funnelConfigured: false,
      gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
      deviceState: "running",
      platform: "linux",
      serve: { state: "off", funnel: false },
    };
    const configureFederationTailscale = vi.fn(async () => ({
      status: {
        ...baseStatus,
        operatorRequired: true,
        diagnostic: {
          code: "linux-operator-required" as const,
          command: "funnel" as const,
          checkedAt: "2026-12-08T15:00:00.000Z",
        },
      },
      diagnosticCode: "linux-operator-required" as const,
      error: "Tailscale on Linux requires an operator to change Funnel.",
    }));

    render(
      <FederationSettings
        desktopApi={{
          ...federationHealthApi(),
          readFederationTailscaleStatus: vi.fn(async () => ({ status: baseStatus })),
          configureFederationTailscale,
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    const disclosure = await screen.findByRole("button", {
      name: /Public internet access/i,
    });
    fireEvent.click(disclosure);
    fireEvent.click(screen.getByRole("button", { name: "Make public…" }));
    fireEvent.click(screen.getByRole("button", { name: "Make public" }));

    expect(
      await screen.findByText("Let PwrAgent change Tailscale Funnel"),
    ).toBeInTheDocument();
    const funnelPanel = document.getElementById(
      disclosure.getAttribute("aria-controls")!,
    )!;
    fireEvent.click(within(funnelPanel).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(configureFederationTailscale).toHaveBeenCalledTimes(2),
    );
    expect(configureFederationTailscale).toHaveBeenLastCalledWith({
      action: "funnel-on",
      listenPort: 8765,
    });
  });

  it("ignores a stale in-flight status refresh that resolves after a failed Tailscale action", async () => {
    const baseStatus: FederationTailscaleStatus = {
      installed: true,
      connected: true,
      version: "1.98.10",
      dnsName: "studio.example.ts.net",
      magicDnsSuffix: "example.ts.net",
      tailnetName: "Example Tailnet",
      tailnetIPv4: "100.120.240.52",
      addressSource: "cli",
      magicDnsEnabled: true,
      httpsCertificatesEnabled: true,
      funnelAllowed: true,
      serveConfigured: false,
      funnelConfigured: false,
      gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
      deviceState: "running",
      platform: "linux",
      serve: { state: "off", funnel: false },
    };
    let resolveSecondRefresh:
      | ((value: { status: FederationTailscaleStatus }) => void)
      | undefined;
    let statusCalls = 0;
    const readFederationTailscaleStatus = vi.fn(
      () =>
        new Promise<{ status: FederationTailscaleStatus }>((resolve) => {
          statusCalls += 1;
          if (statusCalls === 1) {
            resolve({ status: baseStatus });
          } else {
            resolveSecondRefresh = resolve;
          }
        }),
    );
    const configureFederationTailscale = vi.fn(async () => ({
      status: {
        ...baseStatus,
        operatorRequired: true,
        diagnostic: {
          code: "linux-operator-required" as const,
          command: "serve" as const,
          checkedAt: "2026-12-08T15:00:00.000Z",
        },
      },
      diagnosticCode: "linux-operator-required" as const,
      error: "Tailscale on Linux requires an operator to change Serve.",
    }));

    const view = render(
      <FederationSettings
        desktopApi={{
          ...federationHealthApi(),
          readFederationTailscaleStatus,
          configureFederationTailscale,
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    const setupButton = await screen.findByRole("button", { name: "Set up Serve" });
    // Trigger an in-flight status refresh (e.g. via port change) that stays pending.
    view.rerender(
      <FederationSettings
        desktopApi={{
          ...federationHealthApi(),
          readFederationTailscaleStatus,
          configureFederationTailscale,
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={{
          ...settingsSnapshot(),
          federation: {
            ...settingsSnapshot().federation,
            listenPort: { value: 8766, source: "config" },
          },
        }}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );
    await waitFor(() => expect(resolveSecondRefresh).toBeDefined());

    fireEvent.click(setupButton);
    expect(
      await screen.findByText("Let PwrAgent change Tailscale Serve"),
    ).toBeInTheDocument();

    // Now resolve the earlier in-flight status refresh with stale pre-action status.
    await act(async () => {
      resolveSecondRefresh?.({ status: baseStatus });
    });

    // Diagnostic & operator remediation must survive the stale refresh.
    expect(
      screen.getByText("Let PwrAgent change Tailscale Serve"),
    ).toBeInTheDocument();
    expect(screen.getByText("linux-operator-required")).toBeInTheDocument();
  });

  it("clears stale advertisedEndpointsPreview when mode leaves gateway/dual", async () => {
    const baseStatus: FederationTailscaleStatus = {
      installed: true,
      connected: true,
      version: "1.98.10",
      dnsName: "studio.example.ts.net",
      magicDnsSuffix: "example.ts.net",
      tailnetName: "Example Tailnet",
      tailnetIPv4: "100.120.240.52",
      addressSource: "cli",
      magicDnsEnabled: true,
      httpsCertificatesEnabled: true,
      serveConfigured: false,
      funnelConfigured: false,
      deviceState: "running",
      platform: "darwin",
      serve: { state: "off", funnel: false },
    };
    let currentMode: "gateway" | "client" = "gateway";
    const desktopApi = {
      ...federationHealthApi(),
      readFederationTailscaleStatus: vi.fn(async () => ({
        status: baseStatus,
        ...(currentMode === "gateway"
          ? { advertisedEndpointsPreview: ["ws://studio.example.ts.net:8765"] }
          : {}),
      })),
    };
    const gatewaySnapshot = settingsSnapshot();
    const view = render(
      <FederationSettings
        desktopApi={desktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={gatewaySnapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(
      await screen.findByText(/New invites now carry:/),
    ).toBeInTheDocument();

    currentMode = "client";
    view.rerender(
      <FederationSettings
        desktopApi={desktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={{
          ...gatewaySnapshot,
          federation: {
            ...gatewaySnapshot.federation,
            mode: { value: "client", source: "config" },
          },
        }}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    await waitFor(() =>
      expect(screen.queryByText(/New invites now carry:/)).not.toBeInTheDocument(),
    );
  });

  it("omits macOS firewall prompt copy when enabling Direct over tailnet on Linux", async () => {
    const onWriteConfig = vi.fn(async () => true);
    render(
      <FederationSettings
        desktopApi={{
          ...federationHealthApi(),
          readFederationTailscaleStatus: vi.fn(async () => ({
            status: {
              installed: true,
              connected: true,
              version: "1.98.10",
              dnsName: "box.example.ts.net",
              magicDnsSuffix: "example.ts.net",
              tailnetName: "Example Tailnet",
              tailnetIPv4: "100.120.240.52",
              addressSource: "cli" as const,
              magicDnsEnabled: true,
              httpsCertificatesEnabled: true,
              serveConfigured: false,
              funnelConfigured: false,
              deviceState: "running" as const,
              platform: "linux" as const,
              serve: { state: "off" as const, funnel: false },
            },
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "Use Direct over tailnet" }),
    );
    expect(
      await screen.findByText("Listen host saved as 0.0.0.0."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/If macOS asks/)).not.toBeInTheDocument();
  });

  it("disables fields that do not apply to the selected mode", async () => {
    const gatewaySnapshot = settingsSnapshot();
    const { unmount } = render(
      <FederationSettings
        desktopApi={{
          generateFederationInvite: vi.fn(),
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "gateway" as const,
              status: "listening" as const,
              peers: [],
            },
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={gatewaySnapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(await screen.findByLabelText("Listen host")).toBeEnabled();
    expect(screen.getByLabelText("Listen port")).toBeEnabled();
    expect(screen.getByLabelText("Public URL")).toBeEnabled();
    expect(screen.getByLabelText("Gateway endpoints")).toBeDisabled();
    expect(screen.getByLabelText("Advertised endpoints")).toHaveAttribute(
      "placeholder",
      "Automatic",
    );
    expect(screen.getByText(
      /Enrolled clients keep their own list/,
    )).toBeInTheDocument();
    fireEvent.click(screen.getByText("Full invites"));
    expect(
      screen.getByRole("button", { name: "Generate invite" }),
    ).toBeEnabled();
    unmount();

    const clientSnapshot: DesktopSettingsSnapshot = {
      ...gatewaySnapshot,
      federation: {
        ...gatewaySnapshot.federation,
        mode: { value: "client", source: "config" },
      },
    };
    render(
      <FederationSettings
        desktopApi={{
          generateFederationInvite: vi.fn(),
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "client" as const,
              status: "connecting" as const,
              peers: [],
            },
          })),
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={clientSnapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(await screen.findByLabelText("Listen host")).toBeDisabled();
    expect(screen.getByLabelText("Listen port")).toBeDisabled();
    expect(screen.getByLabelText("Public URL")).toBeDisabled();
    expect(screen.getByLabelText("Gateway endpoints")).toBeEnabled();
    expect(screen.getByLabelText("Gateway endpoints")).toHaveAttribute(
      "placeholder",
      "ws://gateway.tailnet.ts.net:47830",
    );
    expect(screen.getByText(
      /Change them any time; no new invite needed/,
    )).toBeInTheDocument();
    // Only the listening side issues invites.
    fireEvent.click(screen.getByText("Full invites"));
    expect(
      screen.getByRole("button", { name: "Generate invite" }),
    ).toBeDisabled();
  });

  it("keeps an unsaved edit through a settings refresh and adopts the rest", async () => {
    // The refresh that took the port back: any config write, from any section
    // or window, replaces the snapshot, and the form used to copy all of it
    // back over whatever the operator had typed.
    const onWriteConfig = vi.fn(async () => true);
    const desktopApi = federationHealthApi();
    const saved = settingsSnapshot();
    const view = render(
      <FederationSettings
        desktopApi={desktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={saved}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    const listenPort = await screen.findByLabelText("Listen port");
    fireEvent.change(listenPort, { target: { value: "8766" } });
    expect(screen.getByText("Unsaved")).toBeInTheDocument();

    // Typing the saved value back is not an edit — otherwise every later
    // navigation raises a prompt with nothing to save.
    fireEvent.change(listenPort, { target: { value: "8765" } });
    expect(screen.getByText("Editable")).toBeInTheDocument();
    fireEvent.change(listenPort, { target: { value: "8766" } });

    // Another section's write lands: a new Public URL, and the port as it is
    // still saved on disk.
    const refreshed: DesktopSettingsSnapshot = {
      ...saved,
      federation: {
        ...saved.federation,
        publicUrl: { value: "wss://tailnet.example/federation", source: "config" },
      },
    };
    view.rerender(
      <FederationSettings
        desktopApi={desktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={refreshed}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    expect(screen.getByLabelText("Listen port")).toHaveValue("8766");
    // A field nobody touched still follows what is saved.
    expect(screen.getByLabelText("Public URL")).toHaveValue(
      "wss://tailnet.example/federation",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Save federation settings" }),
    );
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        federation: expect.objectContaining({ listenPort: 8766 }),
      }),
    ));

    // Saved, so the field goes back to following the snapshot.
    const applied: DesktopSettingsSnapshot = {
      ...refreshed,
      federation: {
        ...refreshed.federation,
        listenPort: { value: 9000, source: "config" },
      },
    };
    view.rerender(
      <FederationSettings
        desktopApi={desktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={applied}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Listen port")).toHaveValue("9000"),
    );
    expect(screen.getByText("Editable")).toBeInTheDocument();
  });

  it("creates the Cloudflare endpoint on the listener port it shows", async () => {
    // The incident: the port was edited but not saved, Cloudflare setup showed
    // the edit, and Create ran against the saved port — on a port another
    // profile's gateway already held.
    const configureFederationCloudflare = vi.fn(async () => ({
      connected: true,
      zoneName: "example.com",
      connectorInstalled: true,
      connectorRunning: false,
      clients: [],
    }));
    const onWriteConfig = vi.fn(async () => true);
    render(
      <FederationSettings
        desktopApi={{
          ...federationHealthApi(),
          configureFederationCloudflare,
        } as DesktopApi}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={onWriteConfig}
      />,
    );

    fireEvent.change(await screen.findByLabelText("Listen port"), {
      target: { value: "8766" },
    });
    const statement = await screen.findByText(
      /Creating the endpoint uses this profile.s saved listener/,
    );
    expect(statement).toHaveTextContent("127.0.0.1:8765");

    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), {
      target: { value: "federation.example.com" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Create protected endpoint" }),
    );

    await waitFor(() => expect(configureFederationCloudflare).toHaveBeenCalledWith(
      expect.objectContaining({ action: "provision", listenPort: 8765 }),
    ));
    expect(onWriteConfig).toHaveBeenCalledWith({
      federation: { mode: "gateway", listenHost: "127.0.0.1", listenPort: 8765 },
    });
    // And the edit is still there to save deliberately.
    expect(screen.getByLabelText("Listen port")).toHaveValue("8766");
  });

  it("shows gateway enrollment and forgets it after confirmation", async () => {
    const resetFederationEnrollment = vi.fn(async () => ({ cleared: true }));
    const gatewaySnapshot = settingsSnapshot();
    const clientSnapshot: DesktopSettingsSnapshot = {
      ...gatewaySnapshot,
      federation: {
        ...gatewaySnapshot.federation,
        mode: { value: "client", source: "config" },
      },
    };
    const health: FederationHealthStatus = {
      enabled: true,
      role: "client",
      status: "rejected",
      unavailableReason: "unknown_peer",
      peers: [],
      clientEnrollment: {
        gatewayInstanceId: "pwr_gateway_one",
        gatewayUrl: "ws://192.168.6.163:47830",
        enrolledAt: Date.parse("2026-08-01T12:00:00Z"),
        pendingInvite: false,
      },
    };

    render(
      <FederationSettings
        desktopApi={{
          readFederationDiagnostics: vi.fn(async () => ({
            health,
            events: [],
          })),
          resetFederationEnrollment,
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={clientSnapshot}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    expect(await screen.findByText("Gateway Enrollment")).toBeInTheDocument();
    expect(screen.getByText("pwr_gateway_one")).toBeInTheDocument();
    // Auth-class failures also surface remediation guidance.
    expect(
      screen.getByText(
        "This instance is not enrolled with the gateway anymore. Generate a fresh invite on the gateway and import it here.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Forget gateway" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Confirm forget" }),
    );
    await waitFor(() =>
      expect(resetFederationEnrollment).toHaveBeenCalledWith({
        pinDisposition: "remember",
      }),
    );
  });

  it("offers keep-or-forget only when the revoked peer has pinned threads", async () => {
    const revokeFederationPeer = vi.fn(async () => ({
      peer: {
        id: "client_one",
        label: "Studio Mac",
        role: "client" as const,
        status: "revoked" as const,
        capabilities: [],
      },
    }));
    const readFederationPinImpact = vi.fn(async () => ({
      pinnedThreadCount: 3,
      tombstonedThreadCount: 0,
      instanceLabels: ["Studio Mac"],
    }));

    render(
      <FederationSettings
        desktopApi={{
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "gateway" as const,
              status: "listening" as const,
              peers: [
                {
                  id: "client_one",
                  label: "Studio Mac",
                  role: "client" as const,
                  status: "connected" as const,
                  capabilities: [],
                  canRevoke: true,
                },
              ],
            },
          })),
          revokeFederationPeer,
          readFederationPinImpact,
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));

    // The operator is told what is at stake and that keeping is reversible.
    expect(
      await screen.findByText(
        /3 pinned threads from Studio Mac will stop showing/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/come back automatically if you re-enroll/),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Revoke and forget threads" }),
    );
    await waitFor(() =>
      expect(revokeFederationPeer).toHaveBeenCalledWith({
        peerId: "client_one",
        pinDisposition: "forget",
      }),
    );
  });

  it("skips the keep-or-forget question when nothing is pinned", async () => {
    const revokeFederationPeer = vi.fn(async () => ({
      peer: {
        id: "client_one",
        label: "Studio Mac",
        role: "client" as const,
        status: "revoked" as const,
        capabilities: [],
      },
    }));
    const readFederationPinImpact = vi.fn(async () => ({
      pinnedThreadCount: 0,
      tombstonedThreadCount: 0,
      instanceLabels: [],
    }));

    render(
      <FederationSettings
        desktopApi={{
          readFederationHealth: vi.fn(async () => ({
            health: {
              enabled: true,
              role: "gateway" as const,
              status: "listening" as const,
              peers: [
                {
                  id: "client_one",
                  label: "Studio Mac",
                  role: "client" as const,
                  status: "connected" as const,
                  capabilities: [],
                  canRevoke: true,
                },
              ],
            },
          })),
          revokeFederationPeer,
          readFederationPinImpact,
        }}
        onClearSecret={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        saving={false}
        snapshot={settingsSnapshot()}
        onSettingsChanged={vi.fn()}
        onWriteConfig={vi.fn(async () => true)}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(readFederationPinImpact).toHaveBeenCalled());

    // Nothing pinned means nothing to decide: one plain confirm, no
    // forget-threads button, no scary copy.
    expect(
      await screen.findByRole("button", { name: "Confirm revoke" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Revoke and forget threads" }),
    ).toBeNull();
  });
});

/** Applies a config patch to a snapshot the way the settings writer does. */
function withFederationPatch(
  snapshot: DesktopSettingsSnapshot,
  patch: DesktopSettingsConfigPatch,
): DesktopSettingsSnapshot {
  const federation: Record<string, unknown> = { ...snapshot.federation };
  for (const [key, value] of Object.entries(patch.federation ?? {})) {
    if (value === undefined) continue;
    federation[key] = { value, source: "config" };
  }
  return { ...snapshot, federation } as unknown as DesktopSettingsSnapshot;
}

function federationHealthApi(): DesktopApi {
  return {
    readFederationHealth: vi.fn(async () => ({
      health: {
        enabled: true,
        role: "gateway" as const,
        status: "listening" as const,
        peers: [],
      },
    })),
  } as DesktopApi;
}

// Requests for different peers overlap. Each peer's control must stay
// pending exactly while its own request is in flight, whatever order the
// requests settle in. With two peers and both requests started before
// either settles, the two finish orders are the whole space.
describe("FederationSettings per-peer pending state", () => {
  type Deferred = { promise: Promise<void>; resolve: () => void };
  function deferred(): Deferred {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const PEERS = [
    { id: "peer_alder", label: "Alder relay" },
    { id: "peer_birch", label: "Birch relay" },
  ] as const;
  const health = {
    enabled: true,
    role: "gateway" as const,
    status: "listening" as const,
    peers: PEERS.map(({ id, label }) => ({ id, label, role: "client" as const,
      status: "connected" as const, permissionRole: "contained" as const,
      capabilities: [], canRevoke: true })),
  };

  function renderSettings(desktopApi: DesktopApi) {
    render(<FederationSettings desktopApi={{
      readFederationHealth: vi.fn(async () => ({ health })), ...desktopApi,
    }} snapshot={settingsSnapshot()} saving={false} onSettingsChanged={vi.fn(async () => {})}
      onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)}
      onWriteConfig={vi.fn(async () => true)} />);
  }

  function peerCard(label: string): HTMLElement {
    const card = screen.getByText(label, { selector: "dt" }).closest("div");
    if (!card) throw new Error(`No card for ${label}`);
    return card;
  }

  const actions = {
    role: {
      control: (label: string) => screen.getByRole("combobox", { name: `Peer access for ${label}` }),
      start: (label: string) => chooseSelectOption(actions.role.control(label), "Full"),
    },
    icon: {
      control: (label: string) => screen.getByRole("combobox", { name: `Celestial icon for ${label}` }),
      start: (label: string) => chooseSelectOption(actions.icon.control(label), "Moon"),
    },
  };

  it.each([
    ["role", [0, 1]],
    ["role", [1, 0]],
    ["icon", [0, 1]],
    ["icon", [1, 0]],
  ] as const)("keeps each peer's %s change pending until its own request settles (finish order %j)",
    async (kind, finishOrder) => {
      const requests = new Map<string, Deferred>();
      const begin = (peerId: string) => {
        const request = deferred();
        requests.set(peerId, request);
        return request.promise;
      };
      renderSettings({
        setFederationPeerRole: vi.fn(async ({ peerId }: { peerId: string }) => {
          await begin(peerId);
          return { peer: health.peers.find((peer) => peer.id === peerId)! };
        }),
        setCelestialIcon: vi.fn(async ({ instanceId }: { instanceId: string }) => {
          await begin(instanceId);
          return { assignments: [] };
        }),
      } as unknown as DesktopApi);
      const action = actions[kind];
      await screen.findByText(PEERS[1].label, { selector: "dt" });

      const inFlight = new Set<string>();
      const expectPending = (step: string) => {
        for (const peer of PEERS) {
          expect({ step, peer: peer.label, pending: (action.control(peer.label) as HTMLButtonElement).disabled })
            .toEqual({ step, peer: peer.label, pending: inFlight.has(peer.id) });
        }
      };
      for (const peer of PEERS) {
        action.start(peer.label);
        inFlight.add(peer.id);
        await waitFor(() => expect(requests.has(peer.id)).toBe(true));
        expectPending(`started ${peer.label}`);
      }
      for (const index of finishOrder) {
        const peer = PEERS[index];
        await act(async () => {
          requests.get(peer.id)!.resolve();
        });
        inFlight.delete(peer.id);
        await waitFor(() => expectPending(`settled ${peer.label}`));
      }
    });

  it.each([
    ["while the next peer's confirm is open", false],
    ["while the next peer's revoke is running", true],
  ] as const)("keeps another peer's revoke when an earlier revoke finishes %s", async (_when, confirmNext) => {
    const requests = new Map<string, Deferred>();
    renderSettings({
      revokeFederationPeer: vi.fn(async ({ peerId }: { peerId: string }) => {
        const request = deferred();
        requests.set(peerId, request);
        await request.promise;
        return { revoked: true };
      }),
    } as unknown as DesktopApi);
    await screen.findByText(PEERS[1].label, { selector: "dt" });
    const [alder, birch] = PEERS;
    const inBirch = () => within(peerCard(birch.label));

    fireEvent.click(within(peerCard(alder.label)).getByRole("button", { name: "Revoke" }));
    fireEvent.click(await within(peerCard(alder.label)).findByRole("button", { name: "Confirm revoke" }));
    await waitFor(() => expect(requests.has(alder.id)).toBe(true));

    // The operator moves on to the next peer while the first revoke runs.
    fireEvent.click(inBirch().getByRole("button", { name: "Revoke" }));
    const birchConfirm = await inBirch().findByRole("button", { name: "Confirm revoke" });
    if (confirmNext) {
      fireEvent.click(birchConfirm);
      await waitFor(() => expect(requests.has(birch.id)).toBe(true));
    }
    const birchState = () => confirmNext
      ? inBirch().getByRole("button", { name: "Revoking..." })
      : inBirch().getByRole("button", { name: "Confirm revoke" });
    const before = birchState();

    await act(async () => {
      requests.get(alder.id)!.resolve();
    });
    // Alder settling must leave Birch's confirm, and its progress, alone.
    expect(birchState()).toBe(before);
    if (confirmNext) expect(before).toBeDisabled();
    else expect(before).toBeEnabled();
  });

  // Alder's request fails and Birch's succeeds. Each step can only follow
  // the earlier step for the same peer, so these six orders are every
  // interleaving of the two.
  type Step = "startA" | "failA" | "startB" | "settleB";
  const INTERLEAVINGS: readonly (readonly Step[])[] = [
    ["startA", "failA", "startB", "settleB"],
    ["startA", "startB", "failA", "settleB"],
    ["startA", "startB", "settleB", "failA"],
    ["startB", "startA", "failA", "settleB"],
    ["startB", "startA", "settleB", "failA"],
    ["startB", "settleB", "startA", "failA"],
  ];
  const KINDS = ["role", "icon", "revoke"] as const;

  it.each(KINDS.flatMap((kind) => INTERLEAVINGS.map((steps) => [kind, steps] as const)))(
    "keeps a failed %s change's error on that peer alone (%j)", async (kind, steps) => {
      type Request = { resolve: () => void; reject: (cause: Error) => void };
      const requests = new Map<string, Request>();
      const begin = (peerId: string) => new Promise<void>((resolve, reject) => {
        requests.set(peerId, { resolve, reject });
      });
      renderSettings({
        setFederationPeerRole: vi.fn(async ({ peerId }: { peerId: string }) => {
          await begin(peerId);
          return { peer: health.peers.find((peer) => peer.id === peerId)! };
        }),
        setCelestialIcon: vi.fn(async ({ instanceId }: { instanceId: string }) => {
          await begin(instanceId);
          return { assignments: [] };
        }),
        revokeFederationPeer: vi.fn(async ({ peerId }: { peerId: string }) => {
          await begin(peerId);
          return { revoked: true };
        }),
      } as unknown as DesktopApi);
      await screen.findByText(PEERS[1].label, { selector: "dt" });
      const [alder, birch] = PEERS;
      const failure = `${alder.label} refused the ${kind} change`;

      const start = async (peer: (typeof PEERS)[number]) => {
        const card = within(peerCard(peer.label));
        if (kind === "revoke") {
          fireEvent.click(card.getByRole("button", { name: "Revoke" }));
          fireEvent.click(await card.findByRole("button", { name: "Confirm revoke" }));
        } else {
          actions[kind].start(peer.label);
        }
        await waitFor(() => expect(requests.has(peer.id)).toBe(true));
      };
      let alderFailed = false;
      for (const step of steps) {
        if (step === "startA") await start(alder);
        if (step === "startB") await start(birch);
        if (step === "failA") {
          await act(async () => requests.get(alder.id)!.reject(new Error(failure)));
          alderFailed = true;
        }
        if (step === "settleB") await act(async () => requests.get(birch.id)!.resolve());
        // The failure shows once, in Alder's card, from the moment it fails.
        await waitFor(() => {
          expect({ step, shown: screen.queryAllByText(failure).length })
            .toEqual({ step, shown: alderFailed ? 1 : 0 });
          expect({ step, inAlder: within(peerCard(alder.label)).queryByText(failure) !== null })
            .toEqual({ step, inAlder: alderFailed });
        });
        expect(within(peerCard(birch.label)).queryByRole("alert")).toBeNull();
      }
    });
});

// Model: each (peer, action) is idle or in flight, and holds the failure of
// its last settled request until that action starts again. Requests settle
// in any order, and refreshes drop, restore and reorder peers between steps.
// After every step, each listed peer's control is disabled exactly while its
// own request is in flight, and each failure shows once, in its own card.
describe("FederationSettings peer actions model", () => {
  const PEERS = [
    { id: "peer_alder", label: "Alder relay" },
    { id: "peer_birch", label: "Birch relay" },
  ] as const;
  type PeerIndex = 0 | 1;
  type Kind = "role" | "icon" | "revoke";
  type Op =
    | { op: "start"; peer: PeerIndex; kind: Kind }
    | { op: "settle"; peer: PeerIndex; kind: Kind; ok: boolean }
    | { op: "list"; order: readonly PeerIndex[] };
  const KIND = fc.constantFrom<Kind>("role", "icon", "revoke");
  const PEER = fc.constantFrom<PeerIndex>(0, 1);
  const OP: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ op: fc.constant("start" as const), peer: PEER, kind: KIND }),
    fc.record({ op: fc.constant("settle" as const), peer: PEER, kind: KIND, ok: fc.boolean() }),
    fc.record({ op: fc.constant("list" as const), order: fc.constantFrom<readonly PeerIndex[]>([0, 1], [1, 0], [0], [1]) }),
  );

  function peerRow(id: string, label: string): FederationHealthStatus["peers"][number] {
    return { id, label, role: "client", status: "connected", permissionRole: "contained",
      capabilities: [], canRevoke: true };
  }

  async function replay(ops: readonly Op[]) {
    let listed: readonly PeerIndex[] = [0, 1];
    const health = (): FederationHealthStatus => ({ enabled: true, role: "gateway", status: "listening",
      peers: listed.map((index) => peerRow(PEERS[index].id, PEERS[index].label)) });
    type Request = { resolve: () => void; reject: (cause: Error) => void };
    const requests = new Map<string, Request>();
    const key = (kind: Kind, id: string) => `${kind}:${id}`;
    const begin = (kind: Kind, id: string) => new Promise<void>((resolve, reject) => {
      requests.set(key(kind, id), { resolve, reject });
    });
    const readFederationHealth = vi.fn(async () => ({ health: health() }));
    render(<FederationSettings desktopApi={{
      readFederationHealth,
      setFederationPeerRole: vi.fn(async ({ peerId }: { peerId: string }) => {
        await begin("role", peerId);
        return {};
      }),
      setCelestialIcon: vi.fn(async ({ instanceId }: { instanceId: string }) => {
        await begin("icon", instanceId);
        return { assignments: [] };
      }),
      revokeFederationPeer: vi.fn(async ({ peerId }: { peerId: string }) => {
        await begin("revoke", peerId);
        return { revoked: true };
      }),
    } as unknown as DesktopApi} snapshot={settingsSnapshot()} saving={false} onSettingsChanged={vi.fn(async () => {})}
      onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)}
      onWriteConfig={vi.fn(async () => true)} />);

    const inFlight = new Set<string>();
    const failures = new Map<string, string>();
    let failureCount = 0;
    const card = (label: string) => screen.queryByText(label, { selector: "dt" })?.closest("div") ?? null;
    const control = (kind: Kind, label: string) => {
      const scope = within(card(label)!);
      if (kind === "role") return scope.getByRole("combobox", { name: `Peer access for ${label}` });
      if (kind === "icon") return scope.getByRole("combobox", { name: `Celestial icon for ${label}` });
      return scope.getByRole("button", { name: /^(Revoke|Revoking\.\.\.|Confirm revoke)$/ });
    };
    const shown = async () => {
      const expected = listed.map((index) => PEERS[index].label);
      await waitFor(() => expect(screen.queryAllByText(/ relay$/, { selector: "dt" })
        .map((term) => term.textContent)).toEqual(expected));
    };
    const check = async (step: string) => {
      await waitFor(() => {
        const actual: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        for (const index of listed) {
          const { id, label } = PEERS[index];
          for (const kind of ["role", "icon", "revoke"] as const) {
            actual[`${label} ${kind} pending`] = (control(kind, label) as HTMLButtonElement).disabled;
            expected[`${label} ${kind} pending`] = inFlight.has(key(kind, id));
          }
        }
        for (const [failureKey, message] of failures) {
          const id = failureKey.slice(failureKey.indexOf(":") + 1);
          const index = PEERS.findIndex((peer) => peer.id === id) as PeerIndex;
          const visible = listed.includes(index);
          actual[message] = {
            onPage: screen.queryAllByText(message).length,
            inCard: visible && within(card(PEERS[index].label)!).queryByText(message) !== null,
          };
          expected[message] = { onPage: visible ? 1 : 0, inCard: visible };
        }
        expect({ step, ...actual }).toEqual({ step, ...expected });
      });
    };

    await shown();
    for (const [index, op] of ops.entries()) {
      const step = `${index}: ${JSON.stringify(op)}`;
      if (op.op === "list") {
        listed = op.order;
        await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
        await shown();
      } else {
        const { id, label } = PEERS[op.peer];
        const requestKey = key(op.kind, id);
        if (op.op === "start") {
          // The control is disabled while in flight, and a hidden peer has none.
          if (inFlight.has(requestKey) || !listed.includes(op.peer)) continue;
          if (op.kind === "role") chooseSelectOption(control("role", label), "Full");
          else if (op.kind === "icon") chooseSelectOption(control("icon", label), "Moon");
          else {
            const scope = within(card(label)!);
            const button = control("revoke", label);
            if (button.textContent === "Revoke") fireEvent.click(button);
            fireEvent.click(await scope.findByRole("button", { name: "Confirm revoke" }));
          }
          await waitFor(() => expect(requests.has(requestKey)).toBe(true));
          inFlight.add(requestKey);
          failures.delete(requestKey);
        } else {
          if (!inFlight.has(requestKey)) continue;
          const request = requests.get(requestKey)!;
          requests.delete(requestKey);
          if (op.ok) {
            await act(async () => request.resolve());
            failures.delete(requestKey);
          } else {
            const message = `${label} ${op.kind} failure ${++failureCount}`;
            await act(async () => request.reject(new Error(message)));
            failures.set(requestKey, message);
          }
          inFlight.delete(requestKey);
        }
      }
      await check(step);
    }
  }

  // Shrunk from a mutant whose settle cleared every peer's pending state, as
  // the single-slot state before #5293 did: Birch's revoke lost its pending
  // state the moment Alder's failed.
  it("keeps Birch's revoke pending when Alder's revoke fails first", () => replay([
    { op: "start", peer: 0, kind: "revoke" },
    { op: "start", peer: 1, kind: "revoke" },
    { op: "settle", peer: 0, kind: "revoke", ok: false },
  ]));

  // A peer that leaves and returns while its request is in flight keeps its
  // pending state, and its failure, when the list brings it back.
  it("keeps a hidden peer's pending state and failure across a refresh", () => replay([
    { op: "start", peer: 1, kind: "role" },
    { op: "list", order: [0] },
    { op: "settle", peer: 1, kind: "role", ok: false },
    { op: "list", order: [1, 0] },
  ]));

  // The generated search mounts the whole settings page per run, so CI runs
  // three. Raise numRuns locally to search: 500 runs of up to 12 steps found
  // nothing on #5302, and the single-slot mutant failed within 50.
  it("agrees with the model across starts, settles and refreshes", async () => {
    await fc.assert(fc.asyncProperty(fc.array(OP, { minLength: 1, maxLength: 12, size: "max" }), async (ops) => {
      try {
        await replay(ops);
      } finally {
        cleanup();
      }
    }), { numRuns: 3 });
  });
});

describe("FederationSettings peer capability disclosure across refreshes", () => {
  it("keeps each peer's disclosure with that peer as the list reorders, grows, and drops it", async () => {
    type Peer = FederationHealthStatus["peers"][number];
    const peer = (id: string, label: string): Peer => ({ id, label, role: "client", status: "connected",
      capabilities: ["remote_window", "thread_detail"] });
    const alder = peer("peer_alder", "Alder relay");
    const birch = peer("peer_birch", "Birch relay");
    const cedar = peer("peer_cedar", "Cedar relay");
    let peers: Peer[] = [alder, birch];
    render(<FederationSettings desktopApi={{
      readFederationHealth: vi.fn(async () => ({ health: {
        enabled: true, role: "gateway" as const, status: "listening" as const, peers } })),
    }} snapshot={settingsSnapshot()} saving={false} onSettingsChanged={vi.fn(async () => {})}
      onClearSecret={vi.fn(async () => true)} onReplaceSecret={vi.fn(async () => true)}
      onWriteConfig={vi.fn(async () => true)} />);

    const toggle = (label: string) => within(screen.getByText(label, { selector: "dt" }).closest("div")!)
      .getByRole("button", { name: /^Capabilities/ });
    const expectOpen = async (open: Record<string, boolean>) => {
      await waitFor(() => {
        const shown = Object.fromEntries(Object.keys(open).map((label) =>
          [label, toggle(label).getAttribute("aria-expanded") === "true"]));
        expect(shown).toEqual(open);
      });
    };
    const refreshWith = async (next: Peer[], open: Record<string, boolean>) => {
      peers = next;
      await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await waitFor(() => expect(screen.queryAllByText(/ relay$/, { selector: "dt" }).map((term) => term.textContent))
        .toEqual(next.map((entry) => entry.label)));
      await expectOpen(open);
    };

    await screen.findByText(birch.label, { selector: "dt" });
    fireEvent.click(toggle(alder.label));
    await expectOpen({ [alder.label]: true, [birch.label]: false });
    // A new peer ahead of it and a reorder must not move the open state.
    await refreshWith([cedar, birch, alder], { [alder.label]: true, [birch.label]: false, [cedar.label]: false });
    // A peer that leaves and comes back starts closed again.
    await refreshWith([cedar, birch], { [birch.label]: false, [cedar.label]: false });
    await refreshWith([alder, cedar, birch], { [alder.label]: false, [birch.label]: false, [cedar.label]: false });
  });

  it("preserves fresh Outpost model proxy runtime status across unrelated FederationSettings re-renders", async () => {
    const baseSnapshot = settingsSnapshot();
    const snapshotWithProxy = {
      ...baseSnapshot,
      federation: {
        ...baseSnapshot.federation,
        outpostModelProxies: [
          {
            id: "refuseless",
            name: "Refuseless",
            enabled: true,
            authorizedPeerId: "4f9b407d-2bb9-4893-9b98-28b88952a3de",
            upstreamUrl: "https://api.refuseless.invalid/v1",
            listenHost: "127.0.0.1",
            listenPort: 8787,
            hasApiKey: true,
            hasPlaceholder: true,
          },
        ],
      },
    } as unknown as DesktopSettingsSnapshot;

    const degradedProxy = {
      id: "refuseless",
      name: "Refuseless",
      authorizedPeerId: "4f9b407d-2bb9-4893-9b98-28b88952a3de",
      authorizedPeerLabel: "Docker Research Outpost",
      authorizedPeerRole: "contained" as const,
      upstreamOrigin: "https://api.refuseless.invalid",
      listenHost: "127.0.0.1",
      listenPort: 8787,
      state: "degraded" as const,
      code: "bind_failed" as const,
      actionableMessage: "Port 127.0.0.1:8787 is already in use (EADDRINUSE).",
      requestCount: 0,
      rejectedCount: 0,
    };
    const listeningProxy = {
      ...degradedProxy,
      boundPort: 8787,
      state: "listening" as const,
      code: "listening" as const,
      actionableMessage: "Listening on 127.0.0.1:8787 for Docker Research Outpost.",
    };

    const reconcile = vi.fn(async () => ({ proxies: [listeningProxy] }));
    const desktopApi = {
      readFederationHealth: vi.fn(async () => ({
        health: {
          enabled: true,
          role: "gateway" as const,
          status: "listening" as const,
          peers: [],
          outpostModelProxies: [degradedProxy],
        },
      })),
      reconcileOutpostModelProxies: reconcile,
    };
    const { rerender } = render(
      <FederationSettings
        desktopApi={desktopApi}
        snapshot={snapshotWithProxy}
        saving={false}
        onWriteConfig={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        onClearSecret={vi.fn(async () => true)}
        onSettingsChanged={vi.fn(async () => undefined)}
      />,
    );

    await screen.findByText(/EADDRINUSE/);
    fireEvent.click(screen.getByRole("button", { name: "Retry listeners" }));
    await screen.findByText(/Listening on 127\.0\.0\.1:8787/);

    // Trigger an unrelated parent re-render (e.g. saving toggles) while effectiveHealth
    // still holds the older outpostModelProxies array reference: fresh runtime must stay.
    rerender(
      <FederationSettings
        desktopApi={desktopApi}
        snapshot={snapshotWithProxy}
        saving={true}
        onWriteConfig={vi.fn(async () => true)}
        onReplaceSecret={vi.fn(async () => true)}
        onClearSecret={vi.fn(async () => true)}
        onSettingsChanged={vi.fn(async () => undefined)}
      />,
    );

    expect(screen.getByText(/Listening on 127\.0\.0\.1:8787/)).toBeInTheDocument();
    expect(screen.queryByText(/EADDRINUSE/)).not.toBeInTheDocument();
  });
});

function settingsSnapshot(): DesktopSettingsSnapshot {
  return {
    federation: {
      mode: { value: "gateway", source: "config" },
      protocolMode: { value: "legacy", source: "default" },
      memberRole: { value: "full", source: "default" },
      instanceLabel: { value: "", source: "default" },
      instanceNotes: { value: "", source: "default" },
      listenHost: { value: "127.0.0.1", source: "config" },
      listenPort: { value: 8765, source: "config" },
      compressionEnabled: { value: true, source: "default" },
      resourceCheckoutsEnabled: { value: true, source: "default" },
      allowRemoteShells: { value: true, source: "default" },
      sharePhoneCapacity: { value: false, source: "default" },
      sharePhoneConnection: { value: false, source: "default" },
      allowPortForwarding: { value: false, source: "default" },
      allowFilePush: { value: false, source: "default" },
      allowFilePull: { value: false, source: "default" },
      allowFilePullOutsideThreadDirectories: { value: false, source: "default" },
      filePushDirectory: { value: "", source: "default" },
      publicUrl: {
        value: "wss://pwragent.example.com/federation",
        source: "config",
      },
      gatewayUrl: {
        value: "wss://client.example.com/federation",
        source: "config",
      },
      gatewayEndpoints: {
        value: ["wss://client.example.com/federation"],
        source: "config",
      },
      advertisedEndpoints: { value: [], source: "default" },
      cloudflareEndpoint: { value: "", source: "default" },
      cloudflareMtlsEnabled: { value: true, source: "config" },
      cloudflareAccessServiceAuthEnabled: { value: false, source: "config" },
      cloudflareAccessOAuthEnabled: { value: false, source: "config" },
      instancePrivateKey: {
        configured: true,
        source: "keychain",
        writable: true,
      },
      noiseStaticPrivateKey: {
        configured: true,
        source: "keychain",
        writable: true,
      },
      cloudflareClientCertificate: {
        configured: false,
        source: "unset",
        writable: true,
      },
      cloudflareClientPrivateKey: {
        configured: false,
        source: "unset",
        writable: true,
      },
      cloudflareAccessClientId: {
        configured: false,
        source: "unset",
        writable: true,
      },
      cloudflareAccessClientSecret: {
        configured: false,
        source: "unset",
        writable: true,
      },
    },
  } as unknown as DesktopSettingsSnapshot;
}

it.each(["native_unavailable", "explicit_legacy_override"] as const)("shows the gateway decision and operator action for %s", async state => {
  const diagnostics = outpostDiagnostics("full");
  const blocked = state === "native_unavailable";
  diagnostics.health.gatewayProtocol = blocked
    ? { state, refusal: "migration_pinned" }
    : { state, negotiated: "legacy" };
  const onWriteConfig = vi.fn(async () => true);
  render(<FederationSettings desktopApi={{
    readFederationDiagnostics: async () => {
      if (blocked) throw new Error("Diagnostics unavailable");
      return diagnostics;
    },
    readFederationHealth: async () => ({ health: diagnostics.health }),
  }} snapshot={settingsSnapshot()} saving={false} onSettingsChanged={async () => {}}
    onClearSecret={async () => true} onReplaceSecret={async () => true} onWriteConfig={onWriteConfig} />);
  const action = await screen.findByRole("button", { name: blocked ? "Use legacy for all peers" : "Restore automatic protocol selection" });
  expect(screen.getByText(blocked ? /automatic fallback is blocked/i : /legacy override/i)).toBeInTheDocument();
  fireEvent.click(action);
  await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith({ federation: { protocolMode: blocked ? "legacy" : "auto" } }));
});
