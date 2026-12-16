import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_FEDERATION_PROTOCOL_MODES,
  type DesktopFederationProtocolMode,
  type DesktopSettingsConfigPatch,
  type DesktopSettingsValue,
} from "@pwragent/shared/contracts/settings";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";
import {
  FederationProtocolSettings,
  federationProtocolModeFor,
  isFederationProtocolV3Enabled,
} from "../FederationProtocolSettings";

afterEach(cleanup);

const SWITCH_NAME = "Use Federation protocol v3";

function renderSettings(
  protocolMode: DesktopSettingsValue<DesktopFederationProtocolMode>,
  options: { saving?: boolean } = {},
) {
  const base = createSettingsSnapshot();
  const snapshot = createSettingsSnapshot({ federation: { ...base.federation, protocolMode } });
  const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
  render(
    <FederationProtocolSettings
      saving={options.saving ?? false}
      snapshot={snapshot}
      onWriteConfig={onWriteConfig}
    />,
  );
  return { onWriteConfig, section: screen.getByRole("region", { name: /Federation protocol v3/ }) };
}

function protocolSwitch() {
  return screen.getByRole("switch", { name: SWITCH_NAME });
}

describe("FederationProtocolSettings", () => {
  it("is off by default and shows no source chip", () => {
    const { section } = renderSettings({ value: "legacy", source: "default" });
    expect(protocolSwitch()).not.toBeChecked();
    expect(protocolSwitch()).toBeEnabled();
    expect(section.querySelector(".settings-card__chip")).toHaveTextContent(/^Off$/);
    expect(section.querySelector(".settings-source")).toBeNull();
    expect(screen.queryByText(/config\.toml sets protocol_mode/)).toBeNull();
  });

  it("turning it on writes auto, so legacy-only peers keep working", async () => {
    const { onWriteConfig } = renderSettings({ value: "legacy", source: "default" });
    fireEvent.click(protocolSwitch());
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledTimes(1));
    expect(onWriteConfig).toHaveBeenCalledWith({ federation: { protocolMode: "auto" } });
  });

  it("shows auto from config as on, and turning it off writes legacy", async () => {
    const { onWriteConfig, section } = renderSettings({ value: "auto", source: "config" });
    expect(protocolSwitch()).toBeChecked();
    expect(section.querySelector(".settings-card__chip")).toHaveTextContent(/^On$/);
    expect(section.querySelector(".settings-source")).toHaveTextContent("config");
    fireEvent.click(protocolSwitch());
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledTimes(1));
    expect(onWriteConfig).toHaveBeenCalledWith({ federation: { protocolMode: "legacy" } });
  });

  it("shows a hand-set experimental_v3 as on and names it", async () => {
    const { onWriteConfig } = renderSettings({ value: "experimental_v3", source: "config" });
    expect(protocolSwitch()).toBeChecked();
    expect(screen.getByText(/config\.toml sets protocol_mode = "experimental_v3"/)).toBeInTheDocument();
    fireEvent.click(protocolSwitch());
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledTimes(1));
    expect(onWriteConfig).toHaveBeenCalledWith({ federation: { protocolMode: "legacy" } });
  });

  it("shows a hand-set force_legacy rollback as off and names it", async () => {
    const { onWriteConfig, section } = renderSettings({ value: "force_legacy", source: "config" });
    expect(protocolSwitch()).not.toBeChecked();
    expect(section.querySelector(".settings-card__chip")).toHaveTextContent(/^Off$/);
    expect(screen.getByText(/config\.toml sets protocol_mode = "force_legacy"/)).toBeInTheDocument();
    fireEvent.click(protocolSwitch());
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledTimes(1));
    expect(onWriteConfig).toHaveBeenCalledWith({ federation: { protocolMode: "auto" } });
  });

  it("is disabled while settings are saving", () => {
    const { onWriteConfig } = renderSettings({ value: "legacy", source: "default" }, { saving: true });
    expect(protocolSwitch()).toBeDisabled();
    fireEvent.click(protocolSwitch());
    expect(onWriteConfig).not.toHaveBeenCalled();
  });

  it("maps every protocol mode to a switch position that writes a round-tripping mode", () => {
    // Oracle: only modes that upgrade peers to PWF3 read as on.
    const expected: Record<DesktopFederationProtocolMode, boolean> = {
      legacy: false,
      force_legacy: false,
      auto: true,
      experimental_v3: true,
    };
    for (const mode of DESKTOP_FEDERATION_PROTOCOL_MODES) {
      const enabled = isFederationProtocolV3Enabled(mode);
      expect(enabled, mode).toBe(expected[mode]);
      // Writing the shown position again must not change which way it reads.
      expect(isFederationProtocolV3Enabled(federationProtocolModeFor(enabled)), mode).toBe(enabled);
    }
    expect(federationProtocolModeFor(true)).toBe("auto");
    expect(federationProtocolModeFor(false)).toBe("legacy");
  });
});
