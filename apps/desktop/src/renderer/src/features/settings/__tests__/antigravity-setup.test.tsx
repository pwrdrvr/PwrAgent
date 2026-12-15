import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../../../../shared/antigravity-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { antigravityPlanCommand } from "../acp-agent-copy";
import { AntigravitySetup } from "../AntigravitySetup";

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
  it.each(["consumer_oauth", "unknown"] as const)("does not derive an automation warning from %s billing metadata", async (billingMode) => {
    const desktopApi = setupApi();
    desktopApi.antigravitySetup.mockResolvedValueOnce({
      ok: true,
      runtime: { status: "installed", runtime: { command, version: "1.5.15" } },
      billing: { billingMode, source: "none" },
    });
    render(
      <AntigravitySetup
        desktopApi={desktopApi}
        entry={entry()}
        onChanged={vi.fn()}
      >{null}</AntigravitySetup>,
    );
    await screen.findByRole("button", { name: "Update to 1.5.16" });
    expect(screen.queryByText(/Consumer Google plans restrict automated handoffs/)).not.toBeInTheDocument();
    expect(screen.queryByText(/restricted by default/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Disable.*restriction/ })).not.toBeInTheDocument();
  });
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

describe("Antigravity supported harness terms", () => {
  afterEach(cleanup);

  it("keeps account, privacy, enterprise, usage cost, and third-party model limitations visible", async () => {
    const desktopApi = setupApi();
    render(<AntigravitySetup desktopApi={desktopApi} entry={entry()} onChanged={vi.fn()}>{null}</AntigravitySetup>);
    await screen.findByRole("button", { name: "Update to 1.5.16" });
    expect(screen.getByText(/Google permits the unmodified Antigravity harness/)).toBeInTheDocument();
    expect(screen.getByText(/Interactions may be reviewed/)).toBeInTheDocument();
    expect(screen.getByText(/Enterprise and Workspace access/)).toHaveTextContent(/charges still apply/);
    expect(screen.getByText(/Reusing its credentials outside that runtime/)).toBeInTheDocument();
    expect(desktopApi.antigravitySetup).not.toHaveBeenCalledWith({ action: "refresh-billing-mode" });
  });
});

describe("Antigravity Plan row", () => {
  afterEach(cleanup);

  function planApi(plans: AntigravitySetupResult[]) {
    const desktopApi = setupApi("1.5.15");
    const base = desktopApi.antigravitySetup.getMockImplementation()!;
    desktopApi.antigravitySetup.mockImplementation(async (request) => request.action === "check-plan"
      ? plans.shift() ?? { ok: false, message: "unexpected check" }
      : await base(request));
    return desktopApi;
  }

  it("reads the plan once a usable account is on the page, and Check plan asks again", async () => {
    const now = Date.now();
    const desktopApi = planApi([
      { ok: true, plan: { state: "active", name: "Google AI Ultra", checkedAt: now } },
      { ok: true, plan: { state: "active", name: "Gemini Enterprise Standard", checkedAt: now } },
    ]);
    const onChanged = vi.fn();
    render(
      <AntigravitySetup desktopApi={desktopApi} entry={entry({ lastDiscoveredAt: now })} onChanged={onChanged}>
        {null}
      </AntigravitySetup>,
    );
    expect(await screen.findByText("Google AI Ultra")).toBeInTheDocument();
    expect(desktopApi.antigravitySetup).toHaveBeenCalledWith({ action: "check-plan", force: false });
    expect(screen.getByText("checked just now")).toBeInTheDocument();
    expect(screen.getByText("Change plan or account")).toBeInTheDocument();
    // Changing a chosen plan signs out first, through the Antigravity PwrAgent runs.
    expect(screen.getByText(`'${command}' logout && '${command}' login`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check plan" }));
    expect(await screen.findByText("Gemini Enterprise Standard")).toBeInTheDocument();
    expect(desktopApi.antigravitySetup).toHaveBeenCalledWith({ action: "check-plan", force: true });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("turns discovery's plan refusal into the plan to choose, not a sign-in", async () => {
    const desktopApi = planApi([]);
    render(
      <AntigravitySetup
        desktopApi={desktopApi}
        entry={entry({
          lastDiscoveredAt: Date.now(),
          lastDiscoveryError: "json-rpc error (-32000): billing plan selection is required; run 'agy login' or launch interactively to select a plan",
          unavailableReason: "Antigravity needs a plan for this Google account.",
        })}
        onChanged={vi.fn()}
      >{null}</AntigravitySetup>,
    );
    expect(await screen.findByText("Signed in with Google. Choose a plan under Plan to finish.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in with Google" })).not.toBeInTheDocument();
    expect(screen.getByText(/Choose a plan before Antigravity can start threads/)).toBeInTheDocument();
    expect(screen.getByText("Choose a plan").closest("details")).toHaveAttribute("open");
    // A first choice needs only `agy login`.
    expect(screen.getByText(`'${command}' login`)).toBeInTheDocument();
    expect(screen.getByText(/Other plan options, then Gemini Enterprise or Gemini platform API/)).toBeInTheDocument();
    await screen.findByRole("button", { name: "Check for updates" });
    expect(desktopApi.antigravitySetup).not.toHaveBeenCalledWith(expect.objectContaining({ action: "check-plan" }));
  });

  it("names the project an administrator requires", async () => {
    // Discovery ran before this reading. A refusal read before a later
    // successful discovery is stale and read again, so the order is fixed
    // here rather than left to two Date.now() calls landing in one tick.
    const discoveredAt = Date.now() - 60_000;
    const desktopApi = planApi([
      { ok: true, plan: { state: "project-not-permitted", requiredProject: "acme-gemini-enterprise", checkedAt: discoveredAt + 1 } },
    ]);
    render(
      <AntigravitySetup desktopApi={desktopApi} entry={entry({ lastDiscoveredAt: discoveredAt })} onChanged={vi.fn()}>
        {null}
      </AntigravitySetup>,
    );
    expect(await screen.findByText("acme-gemini-enterprise")).toBeInTheDocument();
    expect(screen.getByText(/Your administrator requires the Google Cloud project/)).toBeInTheDocument();
    expect(screen.getByText("Choose a plan").closest("details")).toHaveAttribute("open");
  });

  it("keeps the Plan row on the page before Antigravity is installed", async () => {
    // Settings search sends "Gemini Enterprise" here whatever the install state.
    const desktopApi = planApi([]);
    render(<AntigravitySetup desktopApi={desktopApi} entry={entry({ installed: false })} onChanged={vi.fn()}>{null}</AntigravitySetup>);
    expect(await screen.findByText("Install Antigravity to see your plan.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check plan" })).not.toBeInTheDocument();
  });

  it("reads the plan again, past the owner's cache, when a refusal predates a successful check", async () => {
    // The operator chose a plan in `agy login` and clicked Check again in
    // Setup: discovery opened a session after the owner's refusal reading.
    const desktopApi = planApi([
      { ok: true, plan: { state: "active", name: "Gemini Enterprise Standard", checkedAt: Date.now() } },
    ]);
    const base = desktopApi.antigravitySetup.getMockImplementation()!;
    desktopApi.antigravitySetup.mockImplementation(async (request) => request.action === "read"
      ? { ...(await base(request)), plan: { state: "selection-required", checkedAt: Date.now() - 60_000 } }
      : await base(request));
    const discoveredAt = Date.now();
    render(
      <AntigravitySetup desktopApi={desktopApi} entry={entry({ lastDiscoveredAt: discoveredAt })} onChanged={vi.fn()}>
        {null}
      </AntigravitySetup>,
    );
    expect(await screen.findByText("Gemini Enterprise Standard")).toBeInTheDocument();
    // Past the owner's cache, but any reading newer than that discovery will do.
    expect(desktopApi.antigravitySetup).toHaveBeenCalledWith({ action: "check-plan", force: true, notBefore: discoveredAt });
    expect(screen.queryByText(/Choose a plan before Antigravity can start threads/)).not.toBeInTheDocument();
    expect(screen.getByText("Antigravity access verified.")).toBeInTheDocument();
  });

  it("keeps auto-update off when the guide runs PwrAgent's managed Antigravity", async () => {
    const desktopApi = planApi([{ ok: true, plan: { state: "active", name: "Google AI Ultra", checkedAt: Date.now() } }]);
    render(
      <AntigravitySetup
        desktopApi={desktopApi}
        entry={entry({ lastDiscoveredAt: Date.now(), pwrAgentManagedRuntime: true })}
        onChanged={vi.fn()}
      >{null}</AntigravitySetup>,
    );
    expect(await screen.findByText(
      `AGY_CLI_DISABLE_AUTO_UPDATE=true '${command}' logout && AGY_CLI_DISABLE_AUTO_UPDATE=true '${command}' login`,
    )).toBeInTheDocument();
  });

  it("asks for sign-in before it talks about a plan", async () => {
    const desktopApi = planApi([]);
    render(<AntigravitySetup desktopApi={desktopApi} entry={entry()} onChanged={vi.fn()}>{null}</AntigravitySetup>);
    expect(await screen.findByText("Sign in with Google to see your plan.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check plan" })).not.toBeInTheDocument();
  });
});

describe("Antigravity plan command", () => {
  it("quotes the selected Antigravity and keeps a managed install's auto-update off in each shell", () => {
    const agy = "/Users/o'neil/agy";
    expect(antigravityPlanCommand(agy, false, false)).toBe(`'/Users/o'"'"'neil/agy' login`);
    expect(antigravityPlanCommand(agy, true, true)).toBe(`& '/Users/o''neil/agy' logout; & '/Users/o''neil/agy' login`);
    expect(antigravityPlanCommand(agy, true, true, true)).toBe(
      `$env:AGY_CLI_DISABLE_AUTO_UPDATE='true'; & '/Users/o''neil/agy' logout; & '/Users/o''neil/agy' login`,
    );
    expect(antigravityPlanCommand(undefined, false, false, true)).toBe(`AGY_CLI_DISABLE_AUTO_UPDATE=true 'agy' login`);
  });
});
