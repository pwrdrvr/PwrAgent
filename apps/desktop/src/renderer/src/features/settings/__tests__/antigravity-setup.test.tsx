import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_ATTESTATION_CHECKLIST } from "@pwragent/shared/antigravity-billing";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../../../../shared/antigravity-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { AntigravitySetup, type AntigravityComplianceUpdate } from "../AntigravitySetup";

const command = `/Users/contrived/.pwragent/agents/antigravity/versions/1.5.15-${"a".repeat(128)}/agy`;

function entry(overrides: Partial<AcpAgentSettingsEntry> = {}): AcpAgentSettingsEntry {
  return {
    backendId: "acp:antigravity",
    registryId: "antigravity",
    name: "Antigravity",
    authors: [],
    distributionKind: "local",
    distributionSource: "antigravity",
    installable: false,
    installed: true,
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    enabled: true,
    activeCommand: command,
    version: "1.5.15",
    ...overrides,
  };
}

function setupApi(latestVersion = "1.5.16") {
  let installed = "1.5.15";
  const antigravitySetup = vi.fn(async (request: AntigravitySetupRequest): Promise<AntigravitySetupResult> => {
    const runtime = { status: "installed" as const, runtime: { command, version: installed } };
    switch (request.action) {
      case "read":
        return { ok: true, runtime };
      case "check-update":
        return { ok: true, runtime, release: { latestVersion, checkedAt: Date.now() } };
      case "install":
        installed = latestVersion;
        return { ok: true, runtime: { status: "installed", runtime: { command, version: installed } } };
      default:
        return { ok: true };
    }
  });
  return { antigravitySetup } as unknown as DesktopApi & { antigravitySetup: typeof antigravitySetup };
}

describe("Antigravity Runtime row", () => {
  afterEach(cleanup);
  it("checks Google when the page opens and offers the newer release as the primary action", async () => {
    const desktopApi = setupApi();
    const onChanged = vi.fn();
    render(<AntigravitySetup desktopApi={desktopApi} entry={entry()} onChanged={onChanged}>{null}</AntigravitySetup>);
    const update = await screen.findByRole("button", { name: "Update to 1.5.16" });
    expect(desktopApi.antigravitySetup).toHaveBeenCalledWith({ action: "check-update", force: false });
    expect(screen.getByText(/in use · 1\.5\.16 available from Google · checked just now/)).toBeInTheDocument();
    // Nothing newer would make Reinstall a guess; it waits until there is no update.
    expect(screen.queryByRole("button", { name: "Reinstall" })).not.toBeInTheDocument();

    fireEvent.click(update);
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(await screen.findByText(/in use · up to date/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reinstall" })).toBeInTheDocument();
  });

  it("forces a fresh check from Check for updates", async () => {
    const desktopApi = setupApi("1.5.15");
    render(<AntigravitySetup desktopApi={desktopApi} entry={entry()} onChanged={vi.fn()}>{null}</AntigravitySetup>);
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    await waitFor(() => expect(desktopApi.antigravitySetup).toHaveBeenCalledWith({ action: "check-update", force: true }));
  });

  it("keeps the status line and the manual install guide beside a failed install", async () => {
    const desktopApi = Object.assign(setupApi(), {
      readManagedRuntimeProgress: vi.fn(async () => [{
        runtime: "antigravity" as const,
        phase: "failed" as const,
        error: "Checksum mismatch",
        failedPhase: "verifying" as const,
        updatedAt: Date.now(),
      }]),
    });
    render(<AntigravitySetup desktopApi={desktopApi} entry={entry()} onChanged={vi.fn()}>{null}</AntigravitySetup>);
    expect(await screen.findByText(/Checksum mismatch/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Manual install guide" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Check for updates" })).toBeInTheDocument();
  });

  it("says Antigravity is off instead of naming another install when it is disabled", async () => {
    const desktopApi = setupApi("1.5.15");
    render(<AntigravitySetup desktopApi={desktopApi} entry={entry({ enabled: false })} onChanged={vi.fn()}>{null}</AntigravitySetup>);
    expect(await screen.findByText(/installed · Antigravity is off/)).toBeInTheDocument();
    expect(screen.queryByText(/another Antigravity install is active/)).not.toBeInTheDocument();
  });

  it("says when another Antigravity install runs new threads", async () => {
    const desktopApi = setupApi("1.5.15");
    render(
      <AntigravitySetup desktopApi={desktopApi} entry={entry({ activeCommand: "/Users/contrived/.local/bin/agy" })} onChanged={vi.fn()}>
        {null}
      </AntigravitySetup>,
    );
    expect(await screen.findByText(/not in use, another Antigravity install is active · up to date/)).toBeInTheDocument();
  });
});

describe("Antigravity billing & API-rate attestation UI (PWR-271)", () => {
  afterEach(cleanup);

  it("requires all three attestation checkboxes before saving disabled state and supports on-demand billing refresh", async () => {
    const desktopApi = setupApi("1.5.15");
    desktopApi.antigravitySetup.mockImplementation(async (request: AntigravitySetupRequest) => {
      const runtime = { status: "installed" as const, runtime: { command, version: "1.5.15" } };
      if (request.action === "read") {
        return {
          ok: true,
          runtime,
          billing: {
            billingMode: "unknown",
            source: "none",
            detail: "Antigravity billing mode has not been verified.",
            canRefresh: true,
          },
        };
      }
      if (request.action === "refresh-billing-mode") {
        return {
          ok: true,
          billing: {
            billingMode: "consumer_oauth",
            source: "cli_probe",
            detectedAt: Date.now(),
            detail: "Antigravity CLI reported consumer plan quota windows.",
            canRefresh: true,
          },
        };
      }
      if (request.action === "check-update") {
        return { ok: true, runtime, release: { latestVersion: "1.5.15", checkedAt: Date.now() } };
      }
      return { ok: true };
    });

    const onSaveCompliance = vi.fn(async (_update: AntigravityComplianceUpdate) => true);
    render(
      <AntigravitySetup
        desktopApi={desktopApi}
        entry={entry()}
        onChanged={vi.fn()}
        onSaveAntigravityCompliance={onSaveCompliance}
      >
        {null}
      </AntigravitySetup>,
    );

    expect(await screen.findByText(/Billing mode unknown · restricted by default/)).toBeInTheDocument();
    // Never auto-probes billing mode on mount.
    expect(desktopApi.antigravitySetup).not.toHaveBeenCalledWith({ action: "refresh-billing-mode" });

    // On-demand refresh triggers CLI probe.
    fireEvent.click(screen.getByRole("button", { name: "Refresh billing mode" }));
    expect(await screen.findByText(/Consumer Google OAuth plan/)).toBeInTheDocument();
    expect(desktopApi.antigravitySetup).toHaveBeenCalledWith({ action: "refresh-billing-mode" });

    // Open attestation gate and verify save stays disabled until all 3 boxes are checked.
    fireEvent.click(screen.getByRole("button", { name: "Disable restriction…" }));
    const saveButton = screen.getByRole("button", { name: "Disable restriction" });
    expect(saveButton).toBeDisabled();

    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(ANTIGRAVITY_ATTESTATION_CHECKLIST.length);
    fireEvent.click(checkboxes[0]!);
    expect(saveButton).toBeDisabled();
    fireEvent.click(checkboxes[1]!);
    expect(saveButton).toBeDisabled();
    fireEvent.click(checkboxes[2]!);
    expect(saveButton).toBeEnabled();

    fireEvent.click(saveButton);
    await waitFor(() => expect(onSaveCompliance).toHaveBeenCalledOnce());
    const payload = onSaveCompliance.mock.calls[0]![0];
    expect(payload.automationRestrictionDisabled).toBe(true);
    expect(payload.apiBillingAttestation?.policyVersion).toBe(1);
    expect(payload.apiBillingAttestation?.acknowledgedAt).toBe(
      payload.apiBillingAttestation?.confirmedAt,
    );
    expect(payload.policies?.["acp:antigravity"]?.mode).toBe("allow");
  });

  it("keeps showing the persistent warning with timestamps, Confirm still accurate, and Re-enable restriction while disabled", async () => {
    const desktopApi = setupApi("1.5.15");
    const onSaveCompliance = vi.fn(async (_update: AntigravityComplianceUpdate) => true);
    const attestation = {
      acknowledgedAt: "2026-11-28T09:15:00.000Z",
      confirmedAt: "2026-11-29T14:30:00.000Z",
      policyVersion: 1,
    };

    render(
      <AntigravitySetup
        desktopApi={desktopApi}
        entry={entry()}
        onChanged={vi.fn()}
        automationRestrictionDisabled
        apiBillingAttestation={attestation}
        billingStatus={{ billingMode: "unknown", source: "none", canRefresh: true }}
        providerAutomationPolicies={{
          "acp:antigravity": {
            provider: "acp:antigravity",
            mode: "allow",
            attestation,
          },
        }}
        onSaveAntigravityCompliance={onSaveCompliance}
      >
        {null}
      </AntigravitySetup>,
    );

    expect(
      screen.getByText(/Automated handoffs and sub-agents are enabled under your API-rate billing confirmation/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Agreed:/)).toBeInTheDocument();
    expect(screen.getByText(/Last confirmed:/)).toBeInTheDocument();

    // Confirm still accurate preserves acknowledgedAt and updates confirmedAt.
    fireEvent.click(screen.getByRole("button", { name: "Confirm still accurate" }));
    await waitFor(() => expect(onSaveCompliance).toHaveBeenCalledTimes(1));
    const confirmedUpdate = onSaveCompliance.mock.calls[0]![0];
    expect(confirmedUpdate.automationRestrictionDisabled).toBe(true);
    expect(confirmedUpdate.apiBillingAttestation?.acknowledgedAt).toBe(attestation.acknowledgedAt);
    expect(Date.parse(confirmedUpdate.apiBillingAttestation!.confirmedAt)).toBeGreaterThan(
      Date.parse(attestation.confirmedAt),
    );

    // Re-enable restriction clears attestation and removes allow override.
    fireEvent.click(screen.getByRole("button", { name: "Re-enable restriction" }));
    await waitFor(() => expect(onSaveCompliance).toHaveBeenCalledTimes(2));
    const reEnabledUpdate = onSaveCompliance.mock.calls[1]![0];
    expect(reEnabledUpdate.automationRestrictionDisabled).toBe(false);
    expect(reEnabledUpdate.apiBillingAttestation).toBeNull();
    expect(reEnabledUpdate.policies?.["acp:antigravity"]).toBeUndefined();
  });

  it("clears stale local refresh state when the Settings snapshot invalidates billing mode back to unknown", async () => {
    const desktopApi = setupApi("1.5.15");
    desktopApi.antigravitySetup.mockImplementation(async (request: AntigravitySetupRequest) => {
      const runtime = { status: "installed" as const, runtime: { command, version: "1.5.15" } };
      if (request.action === "read") return { ok: true, runtime };
      if (request.action === "check-update") {
        return { ok: true, runtime, release: { latestVersion: "1.5.15", checkedAt: Date.now() } };
      }
      if (request.action === "refresh-billing-mode") {
        return {
          ok: true,
          billing: {
            billingMode: "api_billing",
            source: "cli_probe",
            detectedAt: Date.now(),
            canRefresh: true,
          },
        };
      }
      return { ok: true };
    });

    const initialSnapshotStatus = {
      billingMode: "unknown" as const,
      source: "none" as const,
      canRefresh: true,
    };
    const { rerender } = render(
      <AntigravitySetup
        desktopApi={desktopApi}
        entry={entry()}
        onChanged={vi.fn()}
        billingStatus={initialSnapshotStatus}
        onSaveAntigravityCompliance={vi.fn(async () => true)}
      >
        {null}
      </AntigravitySetup>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Refresh billing mode" }));
    expect(await screen.findByText(/API-rate billing confirmed/)).toBeInTheDocument();

    // Snapshot updates after CLI path invalidation with `detectedAt: undefined`.
    rerender(
      <AntigravitySetup
        desktopApi={desktopApi}
        entry={entry()}
        onChanged={vi.fn()}
        billingStatus={{ billingMode: "unknown", source: "none", canRefresh: true }}
        onSaveAntigravityCompliance={vi.fn(async () => true)}
      >
        {null}
      </AntigravitySetup>,
    );
    expect(screen.getByText(/Billing mode unknown · restricted by default/)).toBeInTheDocument();
  });
});
