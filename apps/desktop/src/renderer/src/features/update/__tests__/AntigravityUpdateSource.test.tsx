import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../../../../shared/antigravity-setup";
import type { DesktopApi } from "../../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../../lib/useBackendSummaries";
import { AntigravityUpdateSource } from "../AntigravityUpdateSource";
import { inFederationViewer, recordingStore } from "./update-source-harness";

const ROOT = "/Users/contrived/.pwragent/agents/antigravity";
const managedCommand = (version: string) => `${ROOT}/versions/${version}-${"a".repeat(128)}/agy`;

type Setup = (request: AntigravitySetupRequest) => Promise<AntigravitySetupResult>;

function sourceApi(params: { activeCommand?: string; enabled?: boolean; setup: Setup }) {
  const entry = {
    registryId: "antigravity",
    enabled: params.enabled ?? true,
    installed: true,
    activeCommand: params.activeCommand,
  } as AcpAgentSettingsEntry;
  const antigravitySetup = vi.fn(params.setup);
  const api = {
    antigravitySetup,
    listAcpAgents: vi.fn(async () => ({ entries: [entry] })),
  } as unknown as DesktopApi;
  return { api, antigravitySetup, entry };
}

function installed(version: string): AntigravitySetupResult {
  return { ok: true, runtime: { status: "installed", runtime: { command: managedCommand(version), version } } };
}

describe("Antigravity update source", () => {
  afterEach(cleanup);

  it("asks Google nothing for a user running their own agy, or with Antigravity off", async () => {
    for (const params of [
      { activeCommand: "/opt/contrived/agy" },
      { activeCommand: managedCommand("1.5.15"), enabled: false },
    ]) {
      const { api, antigravitySetup } = sourceApi({
        ...params,
        setup: async (request) => request.action === "check-update"
          ? { ...installed("1.5.15"), release: { latestVersion: "1.5.16", checkedAt: 1 } }
          : installed("1.5.15"),
      });
      const updates = recordingStore("antigravity");
      render(<AntigravityUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
      await waitFor(() => expect(api.listAcpAgents).toHaveBeenCalled());
      await act(async () => undefined);
      expect(antigravitySetup).not.toHaveBeenCalledWith(expect.objectContaining({ action: "check-update" }));
      expect(updates.current()).toBeUndefined();
      cleanup();
    }
  });

  it("offers the newer release when the managed install runs new threads", async () => {
    const { api } = sourceApi({
      activeCommand: `${ROOT}/active`,
      setup: async (request) => request.action === "check-update"
        ? { ...installed("1.5.15"), release: { latestVersion: "1.5.16", checkedAt: 1 } }
        : installed("1.5.15"),
    });
    const updates = recordingStore("antigravity");
    render(<AntigravityUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(updates.current()).toMatchObject({
      state: "offer",
      title: "Antigravity 1.5.16",
      fact: "You have 1.5.15",
      link: { kind: "settings" },
      action: { kind: "update", name: "Update Antigravity to 1.5.16" },
    }));
  });

  it("goes from the running update straight to the success row, never back to the offer", async () => {
    let version = "1.5.15";
    const { api } = sourceApi({
      activeCommand: `${ROOT}/active`,
      setup: async (request) => {
        if (request.action === "install") {
          version = "1.5.16";
          return installed("1.5.16");
        }
        return request.action === "check-update"
          ? { ...installed(version), release: { latestVersion: "1.5.16", checkedAt: 1 } }
          : installed(version);
      },
    });
    const updates = recordingStore("antigravity");
    render(<AntigravityUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(updates.current()?.state).toBe("offer"));
    const clickedAt = updates.published.length;
    await updates.act();
    await waitFor(() => expect(updates.current()).toMatchObject({
      state: "succeeded",
      strip: { eyebrow: "Antigravity updated", tag: "1.5.16" },
    }));
    // Once Update is clicked, the offer does not come back: each return
    // re-grew the row under the pointer before the success.
    expect(updates.published.slice(clickedAt).map((item) => item?.state)).not.toContain("offer");
  });

  // Caught by a scheduled model: two clicks before the row re-rendered asked
  // main for two installs of the same release.
  it("starts one install for a double click", async () => {
    const { api, antigravitySetup } = sourceApi({
      activeCommand: `${ROOT}/active`,
      setup: async (request) => request.action === "install"
        ? await new Promise<never>(() => undefined)
        : request.action === "check-update"
          ? { ...installed("1.5.15"), release: { latestVersion: "1.5.16", checkedAt: 1 } }
          : installed("1.5.15"),
    });
    const updates = recordingStore("antigravity");
    render(<AntigravityUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(updates.current()?.state).toBe("offer"));
    const offer = updates.current()!;
    await act(async () => {
      offer.action!.run();
      offer.action!.run();
    });
    expect(antigravitySetup.mock.calls.filter(([request]) => request.action === "install")).toHaveLength(1);
  });

  it("offers the same release again only as a retry once an install fails", async () => {
    const { api } = sourceApi({
      activeCommand: `${ROOT}/active`,
      setup: async (request) => request.action === "install"
        ? { ok: false, message: "The download stopped." }
        : request.action === "check-update"
          ? { ...installed("1.5.15"), release: { latestVersion: "1.5.16", checkedAt: 1 } }
          : installed("1.5.15"),
    });
    const updates = recordingStore("antigravity");
    render(<AntigravityUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(updates.current()?.state).toBe("offer"));
    await updates.act();
    await waitFor(() => expect(updates.current()).toMatchObject({
      state: "failed",
      strip: { line: "The download stopped." },
      action: { kind: "retry", label: "Try again" },
    }));
    // The failure answers the offer it was for.
    await updates.dismiss();
    expect(updates.current()).toBeUndefined();
  });

  // The rule for a failure: it is on screen exactly while new threads run the
  // install it is about, whatever the operator switches to and back.
  it("shows a failed install only while new threads use it", async () => {
    const { api, entry } = sourceApi({
      activeCommand: `${ROOT}/active`,
      setup: async (request) => request.action === "install"
        ? { ok: false, message: "The download stopped." }
        : request.action === "check-update"
          ? { ...installed("1.5.15"), release: { latestVersion: "1.5.16", checkedAt: 1 } }
          : installed("1.5.15"),
    });
    const updates = recordingStore("antigravity");
    render(<AntigravityUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(updates.current()?.state).toBe("offer"));
    await updates.act();
    await waitFor(() => expect(updates.current()?.state).toBe("failed"));
    for (const [activeCommand, enabled, state] of [
      ["/opt/contrived/agy", true, undefined],
      [`${ROOT}/active`, true, "failed"],
      [`${ROOT}/active`, false, undefined],
      ["/opt/contrived/agy", true, undefined],
      [managedCommand("1.5.15"), true, "failed"],
    ] as const) {
      Object.assign(entry, { activeCommand, enabled });
      await act(async () => window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT)));
      await waitFor(() => expect(updates.current()?.state, `${activeCommand} ${enabled}`).toBe(state));
    }
  });

  it("lets a check begun before an install never restore the old runtime", async () => {
    let version = "1.5.15";
    let releaseStale: (() => void) | undefined;
    let checks = 0;
    const { api } = sourceApi({
      activeCommand: `${ROOT}/active`,
      setup: async (request) => {
        if (request.action !== "check-update") return installed(version);
        checks += 1;
        // The first check reads the runtime, then waits on a slow Google.
        const answer = { ...installed(version), release: { latestVersion: "1.5.16", checkedAt: 1 } };
        if (checks === 1) await new Promise<void>((resolve) => { releaseStale = resolve; });
        return answer;
      },
    });
    const updates = recordingStore("antigravity");
    render(<AntigravityUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
    await waitFor(() => expect(releaseStale).toBeDefined());
    // Another surface installs 1.5.16 and raises a refresh.
    version = "1.5.16";
    await act(async () => {
      window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
    });
    await waitFor(() => expect(checks).toBe(2));
    await act(async () => {
      releaseStale?.();
    });
    await act(async () => undefined);
    expect(updates.published.every((item) => item === undefined)).toBe(true);
  });

  it("stays silent and touches no local Antigravity setup APIs in a federation viewer window", async () => {
    await inFederationViewer(async () => {
      const { api, antigravitySetup } = sourceApi({
        activeCommand: `${ROOT}/active`,
        setup: async (request) => request.action === "check-update"
          ? { ...installed("1.5.15"), release: { latestVersion: "1.5.16", checkedAt: 1 } }
          : installed("1.5.15"),
      });
      const updates = recordingStore("antigravity");
      render(<AntigravityUpdateSource desktopApi={api} store={updates.store} onOpenSettings={vi.fn()} />);
      await act(async () => {
        window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
      });
      expect(api.listAcpAgents).not.toHaveBeenCalled();
      expect(antigravitySetup).not.toHaveBeenCalled();
      expect(updates.store.getView().rows).toEqual([]);
    });
  });
});
