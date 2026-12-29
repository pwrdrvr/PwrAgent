import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { GrokSetupRequest, GrokSetupResult } from "../../../../../shared/grok-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../../lib/useBackendSummaries";
import { GrokUpdateSource } from "../GrokUpdateSource";
import { inFederationViewer, recordingStore } from "./update-source-harness";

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

function sourceApi(setup: Setup) {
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

const updateRequests = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls.filter(([request]) => (request as GrokSetupRequest).action === "update-external").length;

describe("Grok update source", () => {
  afterEach(cleanup);

  function mount(api: DesktopApi) {
    const updates = recordingStore("grok");
    const view = render(<GrokUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
    return { ...updates, view };
  }

  it("withholds a cached offer while inspecting the active executable and after it has advanced", async () => {
    const plan = Promise.withResolvers<GrokSetupResult>();
    const { api } = sourceApi(async () => ({ ok: true }));
    api.grokSetup = async (request) => request.action === "read-external-update"
      ? await plan.promise
      : { ok: true };
    const updates = mount(api);
    await act(async () => undefined);
    expect(updates.current()).toBeUndefined();
    await act(async () => plan.resolve({
      ok: true,
      externalUpdate: { canRunUpdate: true, installedVersion: "1.0.96" },
    }));
    expect(updates.published.every((item) => item === undefined)).toBe(true);
  });

  it.each(["snooze", "dismiss"] as const)("keeps a successful %s across an older plan read", async (action) => {
    const { api, grokSetup, setEntry } = sourceApi(async () => ({ ok: true }));
    const entry = xaiEntry("1.0.96");
    const update = {
      ...entry.update!,
      ...(action === "dismiss" ? { dismissedAt: Date.now() } : { snoozedUntil: Date.now() + 86_400_000 }),
    };
    api.acknowledgeAcpAgentUpdate = async () => {
      setEntry({ ...entry, update });
      return { applied: true, update };
    };
    const updates = mount(api);
    await waitFor(() => expect(updates.current()?.action?.kind).toBe("update"));
    const pending = Promise.withResolvers<GrokSetupResult>();
    grokSetup.mockImplementationOnce(async () => await pending.promise);
    await act(async () => window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT)));
    await updates[action]();
    expect(updates.current()).toBeUndefined();
    await act(async () => pending.resolve({ ok: true, externalUpdate: { canRunUpdate: true } }));
    expect(updates.current()).toBeUndefined();
  });

  // The row leaves on the click, before main answers. A refusal has to bring
  // it back, or the operator believes a dismissal that was never stored.
  it.each(["snooze", "dismiss"] as const)("brings the offer back when main refuses the %s", async (action) => {
    const { api } = sourceApi(async () => ({ ok: true }));
    const answer = Promise.withResolvers<{ applied: false }>();
    api.acknowledgeAcpAgentUpdate = async () => await answer.promise;
    const updates = mount(api);
    await waitFor(() => expect(updates.current()?.state).toBe("offer"));
    await updates[action]();
    expect(updates.current()).toBeUndefined();
    await act(async () => answer.resolve({ applied: false }));
    expect(updates.current()?.state).toBe("offer");
  });

  // Caught: a second click before the row re-rendered sent a second
  // request; main refused it as already running, and that refusal turned the
  // row back to an idle offer with an error while the first run continued.
  it("runs one update for a double click and stays in progress until it settles", async () => {
    const run = Promise.withResolvers<GrokSetupResult>();
    const { api, grokSetup } = sourceApi(async (request) => request.action === "update-external"
      ? await run.promise
      : { ok: false, message: "unexpected" });
    const updates = mount(api);
    await waitFor(() => expect(updates.current()?.action?.kind).toBe("update"));
    const offer = updates.current()!;
    await act(async () => {
      offer.action!.run();
      offer.action!.run();
    });
    expect(updateRequests(grokSetup)).toBe(1);
    expect(updates.current()).toMatchObject({ state: "running", strip: { tone: "busy", line: "Running grok update…" } });
    expect(updates.current()?.action).toBeUndefined();
    await act(async () => run.resolve({
      ok: true,
      runtime: { status: "installed", runtime: { command: "/home/op/.grok/bin/grok", version: "1.0.96" } },
    }));
    await waitFor(() => expect(updates.current()).toMatchObject({
      state: "succeeded",
      strip: { eyebrow: "xAI Grok updated", tag: "1.0.96" },
    }));
  });

  // Caught: the error from a failed run for 1.0.96 stayed in state and was
  // shown under the next offer, for 1.0.97, which no run had tried.
  it("shows a failure only under the offer it was for", async () => {
    const { api, setEntry } = sourceApi(async () => ({ ok: false, message: "grok update exited with code 1." }));
    const updates = mount(api);
    await waitFor(() => expect(updates.current()?.action?.kind).toBe("update"));
    await updates.act();
    await waitFor(() => expect(updates.current()).toMatchObject({
      state: "failed",
      strip: { tag: "1.0.96", line: "grok update exited with code 1." },
      action: { kind: "retry" },
    }));
    setEntry(xaiEntry("1.0.97"));
    await act(async () => window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT)));
    await waitFor(() => expect(updates.current()).toMatchObject({ state: "offer", title: "xAI Grok 1.0.97" }));
  });

  // The managed failure used to stay in front of the other install's offer.
  it("gives the row to an external install once the operator picks it", async () => {
    const command = "/home/op/.pwragent/agents/grok/versions/0.3.9/grok";
    const managed = {
      ...xaiEntry("1.0.96"), version: "0.3.9", activeCommand: command, pwrAgentManagedRuntime: true, update: undefined,
    } as AcpAgentSettingsEntry;
    const { api, setEntry } = sourceApi(async () => ({ ok: true }));
    setEntry(managed);
    const runtime = { status: "installed" as const, runtime: { command, version: "0.3.9" } };
    api.grokSetup = async (request) => {
      switch (request.action) {
        case "install": return { ok: false, message: "The download stopped." };
        case "check-update": return { ok: true, runtime, release: { latestVersion: "0.3.12", checkedAt: 1 } };
        case "read-external-update": return { ok: true, externalUpdate: { canRunUpdate: true } };
        default: return { ok: true, runtime };
      }
    };
    const updates = mount(api);
    await waitFor(() => expect(updates.current()?.state).toBe("offer"));
    await updates.act();
    await waitFor(() => expect(updates.current()).toMatchObject({ state: "failed", product: "Grok Build" }));
    setEntry(xaiEntry("1.0.96"));
    await act(async () => window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT)));
    await waitFor(() => expect(updates.current()).toMatchObject({ state: "offer", title: "xAI Grok 1.0.96" }));
    setEntry(managed);
    await act(async () => window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT)));
    await waitFor(() => expect(updates.current()).toMatchObject({ state: "failed", product: "Grok Build" }));
  });

  it("takes its row out of the tray when it unmounts", async () => {
    const { api } = sourceApi(async () => ({ ok: true }));
    const updates = mount(api);
    await waitFor(() => expect(updates.current()?.state).toBe("offer"));
    updates.view.unmount();
    expect(updates.store.getView().rows).toEqual([]);
  });

  it("stays silent and touches no local Grok setup APIs in a federation viewer window", async () => {
    await inFederationViewer(async () => {
      const { api, grokSetup } = sourceApi(async () => ({
        ok: true,
        runtime: { status: "installed", runtime: { command: "/local/grok", version: "1.0.103" } },
        release: { latestVersion: "1.0.104", checkedAt: 1 },
      }));
      const updates = mount(api);
      await act(async () => {
        window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
      });
      expect(api.listAcpAgents).not.toHaveBeenCalled();
      expect(grokSetup).not.toHaveBeenCalled();
      expect(updates.store.getView().rows).toEqual([]);
    });
  });
});
