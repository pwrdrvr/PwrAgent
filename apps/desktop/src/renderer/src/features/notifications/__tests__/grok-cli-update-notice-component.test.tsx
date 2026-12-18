import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { GrokSetupRequest, GrokSetupResult } from "../../../../../shared/grok-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../../lib/useBackendSummaries";
import type { AppNoticeToastNotice } from "../AppNoticeToast";
import { GrokCliUpdateNotice } from "../GrokCliUpdateNotice";

type Setup = (request: GrokSetupRequest) => Promise<GrokSetupResult>;

function xaiEntry(latestVersion: string): AcpAgentSettingsEntry {
  return {
    backendId: "acp:grok",
    registryId: "grok",
    enabled: true,
    installed: true,
    version: "1.0.89",
    activeCommand: "/home/op/.grok/bin/grok",
    update: { status: "available", checkedAt: 1, currentVersion: "1.0.89", latestVersion },
  } as Partial<AcpAgentSettingsEntry> as AcpAgentSettingsEntry;
}

function noticeApi(setup: Setup) {
  let entry = xaiEntry("1.0.96");
  const grokSetup = vi.fn(async (request: GrokSetupRequest): Promise<GrokSetupResult> => {
    if (request.action === "read-external-update") {
      return { ok: true, externalUpdate: { canRunUpdate: true, upgradeCommand: "grok update" } };
    }
    if (request.action === "read") return { ok: true, runtime: { status: "not-installed" } };
    return await setup(request);
  });
  const api = {
    grokSetup,
    listAcpAgents: vi.fn(async () => ({ entries: [entry] })),
  } as unknown as DesktopApi;
  return { api, grokSetup, setEntry: (next: AcpAgentSettingsEntry) => { entry = next; } };
}

const lastNotice = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls.at(-1)?.[0] as AppNoticeToastNotice | undefined;
const updates = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls.filter(([request]) => (request as GrokSetupRequest).action === "update-external").length;

describe("xAI Grok CLI update notice", () => {
  afterEach(cleanup);

  it("withholds a cached offer while inspecting the active executable and after it has advanced", async () => {
    const plan = Promise.withResolvers<GrokSetupResult>();
    const { api } = noticeApi(async () => ({ ok: true }));
    api.grokSetup = async (request) => request.action === "read-external-update"
      ? await plan.promise
      : { ok: true };
    const onNoticeChanged = vi.fn();
    await act(async () => {
      render(<GrokCliUpdateNotice desktopApi={api} onNoticeChanged={onNoticeChanged} />);
    });
    expect(lastNotice(onNoticeChanged)).toBeUndefined();
    await act(async () => plan.resolve({
      ok: true,
      externalUpdate: { canRunUpdate: true, installedVersion: "1.0.96" },
    }));
    expect(onNoticeChanged.mock.calls.some(([notice]) => notice !== undefined)).toBe(false);
  });

  it.each(["snooze", "dismiss"] as const)("keeps a successful %s across an older plan read", async (action) => {
    const { api, grokSetup, setEntry } = noticeApi(async () => ({ ok: true }));
    const entry = xaiEntry("1.0.96");
    const update = {
      ...entry.update!,
      ...(action === "dismiss" ? { dismissedAt: Date.now() } : { snoozedUntil: Date.now() + 86_400_000 }),
    };
    api.acknowledgeAcpAgentUpdate = async () => {
      setEntry({ ...entry, update });
      return { applied: true, update };
    };
    const changed = vi.fn();
    render(<GrokCliUpdateNotice desktopApi={api} onNoticeChanged={changed} />);
    await waitFor(() => expect(lastNotice(changed)?.actions?.[0]?.label).toBe("Update to 1.0.96"));
    const pending = Promise.withResolvers<GrokSetupResult>();
    grokSetup.mockImplementationOnce(async () => await pending.promise);
    await act(async () => window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT)));
    await act(async () => {
      const offered = lastNotice(changed)!;
      if (action === "dismiss") offered.onDismiss!();
      else offered.actions!.find((button) => button.label === "Tomorrow")!.onClick();
    });
    expect(lastNotice(changed)).toBeUndefined();
    await act(async () => pending.resolve({ ok: true, externalUpdate: { canRunUpdate: true } }));
    expect(lastNotice(changed)).toBeUndefined();
  });

  // Caught: a second click before the toast re-rendered sent a second
  // request; main refused it as already running, and that refusal turned the
  // toast back to an idle offer with an error while the first run continued.
  it("runs one update for a double click and stays in progress until it settles", async () => {
    const run = Promise.withResolvers<GrokSetupResult>();
    const { api, grokSetup } = noticeApi(async (request) => request.action === "update-external"
      ? await run.promise
      : { ok: false, message: "unexpected" });
    const onNoticeChanged = vi.fn();
    render(<GrokCliUpdateNotice desktopApi={api} onNoticeChanged={onNoticeChanged} />);
    await waitFor(() => expect(lastNotice(onNoticeChanged)?.actions?.[0]?.label).toBe("Update to 1.0.96"));
    const offer = lastNotice(onNoticeChanged)!;
    await act(async () => {
      offer.actions![0]!.onClick();
      offer.actions![0]!.onClick();
    });
    expect(updates(grokSetup)).toBe(1);
    expect(lastNotice(onNoticeChanged)).toMatchObject({ status: { state: "progress" }, actions: [] });
    await act(async () => run.resolve({
      ok: true,
      runtime: { status: "installed", runtime: { command: "/home/op/.grok/bin/grok", version: "1.0.96" } },
    }));
    await waitFor(() => expect(lastNotice(onNoticeChanged)?.id).toBe("grok-update:installed:1.0.96"));
  });

  // Caught: the error from a failed run for 1.0.96 stayed in state and was
  // shown under the next offer, for 1.0.97, which no run had tried.
  it("shows a failure only under the offer it was for", async () => {
    const { api, setEntry } = noticeApi(async () => ({ ok: false, message: "grok update exited with code 1." }));
    const onNoticeChanged = vi.fn();
    render(<GrokCliUpdateNotice desktopApi={api} onNoticeChanged={onNoticeChanged} />);
    await waitFor(() => expect(lastNotice(onNoticeChanged)?.actions?.[0]?.label).toBe("Update to 1.0.96"));
    await act(async () => lastNotice(onNoticeChanged)!.actions![0]!.onClick());
    await waitFor(() => expect(lastNotice(onNoticeChanged)?.body).toBeDefined());
    setEntry(xaiEntry("1.0.97"));
    await act(async () => window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT)));
    await waitFor(() => expect(lastNotice(onNoticeChanged)?.id).toBe("acp-update:acp:grok:1.0.97"));
    expect(lastNotice(onNoticeChanged)?.body).toBeUndefined();
  });

  it("stays silent and touches no local Grok setup APIs in a federation viewer window", async () => {
    const win = window as typeof window & {
      __pwragentFederationTarget?: { scope: "remote"; instanceId: string };
    };
    win.__pwragentFederationTarget = { scope: "remote", instanceId: "pwr_m4_mini" };
    try {
      const { api, grokSetup } = noticeApi(async () => ({
        ok: true,
        runtime: { status: "installed", runtime: { command: "/local/grok", version: "1.0.103" } },
        release: { latestVersion: "1.0.104", checkedAt: 1 },
      }));
      const onNoticeChanged = vi.fn();
      render(<GrokCliUpdateNotice desktopApi={api} onNoticeChanged={onNoticeChanged} />);
      await act(async () => {
        window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
      });
      expect(api.listAcpAgents).not.toHaveBeenCalled();
      expect(grokSetup).not.toHaveBeenCalled();
      expect(onNoticeChanged.mock.calls.some(([notice]) => notice !== undefined)).toBe(false);
    } finally {
      delete win.__pwragentFederationTarget;
    }
  });
});
