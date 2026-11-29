import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { ManagedRuntimeProgress } from "../../../../../shared/managed-runtime-progress";
import type { DesktopApi } from "../../../lib/desktop-api";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../../lib/useBackendSummaries";
import { GuidedSetupLaunchProvider } from "../guided-setup/GuidedSetupLauncher";
import { ModelsSettings } from "../ModelsSettings";

afterEach(cleanup);

function codexSnapshot(installed: boolean): DesktopSettingsSnapshot {
  return {
    models: {
      defaultBackend: { value: "codex", source: "default" },
      defaultModel: { value: "", source: "default" },
      defaultReasoningEffort: { value: "medium", source: "default" },
      providerDefaults: {},
      helperModels: { value: {}, source: "default" },
      decisionModels: { value: {}, source: "default" },
      audioTranscriptionEnabled: { value: true, source: "default" },
      codex: {
        path: { value: "", source: "default" },
        profile: { value: "", source: "default" },
        managedBuilds: { value: false, source: "default" },
        managedBuildChannel: { value: "stable", source: "default" },
        fastAllowed: { value: true, source: "default" },
        openAiProviderEnabled: { value: true, source: "default" },
        providers: [],
        discovery: installed
          ? {
              selectedCommand: "/opt/homebrew/bin/codex",
              candidates: [{
                command: "/opt/homebrew/bin/codex",
                source: "path",
                executable: true,
                selected: true,
                version: "0.165.0",
              }],
            }
          : { candidates: [] },
        profiles: {
          profileRoot: "/Users/me/.codex/profiles",
          effectiveCodexHome: "/Users/me/.codex",
          profiles: [{
            name: "",
            displayName: "System default",
            codexHome: "/Users/me/.codex",
            source: "default",
            exists: true,
            selected: true,
            hasAuthFile: false,
            hasConfigFile: false,
          }],
        },
      },
    },
    acpAgents: {
      gemini: { cliPath: { value: "", source: "default" }, enabled: true },
      grok: { cliPath: { value: "", source: "default" }, enabled: true },
      kimi: { cliPath: { value: "", source: "default" }, enabled: true },
      qwen: { cliPath: { value: "", source: "default" }, enabled: true },
      antigravity: { cliPath: { value: "", source: "default" }, enabled: true },
    },
    runtime: {
      tokenMiser: { enabled: false },
    },
    experimental: {},
  } as unknown as DesktopSettingsSnapshot;
}

function renderCodexSettings(params: {
  installed: boolean;
  desktopApi: Partial<DesktopApi>;
  onRefresh?: () => Promise<void>;
}) {
  const onRefresh = params.onRefresh ?? vi.fn(async () => undefined);
  const props = {
    focus: "codex",
    snapshot: codexSnapshot(params.installed),
    desktopApi: params.desktopApi as DesktopApi,
    cachedBackends: [],
    saving: false,
    onRefresh,
  } as unknown as ComponentProps<typeof ModelsSettings>;
  render(
    <GuidedSetupLaunchProvider launch={() => undefined}>
      <ModelsSettings {...props} />
    </GuidedSetupLaunchProvider>,
  );
  return { onRefresh };
}

describe("Settings Codex one-click install and sign-in refresh", () => {
  it("renders only one OpenAI Codex progress strip and shows install errors inside Setup", async () => {
    const progressListeners = new Set<(event: ManagedRuntimeProgress) => void>();
    const refreshCodexDiscovery = vi.fn(async () => {
      throw new Error("Download server unreachable");
    });
    const listBackends = vi.fn(async () => ({ backends: [] as BackendSummary[], fetchedAt: 1 }));
    await act(async () => {
      renderCodexSettings({
        installed: false,
        desktopApi: {
          refreshCodexDiscovery,
          listBackends,
          readManagedRuntimeProgress: vi.fn(async () => []),
          onManagedRuntimeProgress: vi.fn((listener) => {
            progressListeners.add(listener);
            return () => progressListeners.delete(listener);
          }),
        },
      });
    });

    // When a progress event arrives, only the checklist renders the strip (no duplicate in codexSection).
    await act(async () => {
      for (const listener of progressListeners) {
        listener({
          runtime: "openai-codex",
          phase: "downloading",
          tag: "rust-v0.165.0",
          receivedBytes: 50,
          totalBytes: 100,
          updatedAt: Date.now(),
        });
      }
    });
    expect(screen.getAllByTestId("managed-progress-openai-codex")).toHaveLength(1);

    // Clear progress and trigger an immediate install rejection before progress emits:
    // the error renders inside the checklist with no duplicate OpenAI Codex section.
    await act(async () => {
      for (const listener of progressListeners) {
        listener({
          runtime: "openai-codex",
          phase: "idle",
          updatedAt: Date.now(),
        });
      }
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install Codex" }));
    });
    expect(screen.getAllByText("Download server unreachable")).toHaveLength(1);
    expect(screen.queryByText("OpenAI Codex")).toBeNull();
  });

  it("notifies shell backend summaries after one-click Codex install refreshes models", async () => {
    const refreshEvents: Event[] = [];
    const onRefreshEvent = (event: Event) => refreshEvents.push(event);
    window.addEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshEvent);
    try {
      const listBackends = vi.fn(async () => ({
        backends: [{ kind: "codex", available: true } as BackendSummary],
        fetchedAt: 1,
      }));
      const listAcpAgents = vi.fn(async () => ({
        entries: [],
        fetchedAt: 1,
      }));
      const refreshCodexDiscovery = vi.fn(async () => ({
        snapshot: codexSnapshot(true),
      }));
      await act(async () => {
        renderCodexSettings({
          installed: false,
          desktopApi: {
            refreshCodexDiscovery,
            listBackends,
            listAcpAgents,
            readManagedRuntimeProgress: vi.fn(async () => []),
            onManagedRuntimeProgress: vi.fn(() => () => undefined),
          },
        });
      });

      refreshEvents.length = 0;
      listBackends.mockClear();
      listAcpAgents.mockClear();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Install Codex" }));
      });
      expect(listBackends).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ refreshModels: "codex" }),
      );
      expect(listAcpAgents).not.toHaveBeenCalled();
      expect(refreshEvents).toHaveLength(1);
    } finally {
      window.removeEventListener(BACKEND_SUMMARIES_REFRESH_EVENT, onRefreshEvent);
    }
  });

  it("surfaces catalog refresh errors after Codex sign-in instead of swallowing them", async () => {
    const onRefresh = vi.fn(async () => undefined);
    const listBackends = vi.fn(async (request?: { refreshModels?: unknown }) => {
      if (request?.refreshModels === "codex") {
        throw new Error("Model catalog failed after sign-in");
      }
      return { backends: [] as BackendSummary[], fetchedAt: 1 };
    });
    await act(async () => {
      renderCodexSettings({
        installed: true,
        onRefresh,
        desktopApi: {
          listBackends,
          startCodexAuthProfileLogin: vi.fn(async () => ({
            profile: "",
            codexHome: "/Users/me/.codex",
            started: false,
            authenticated: true,
          })),
          checkCodexAuthProfileStatus: vi.fn(async () => ({
            profile: "",
            codexHome: "/Users/me/.codex",
            authenticated: true,
            status: "authenticated" as const,
            email: "dev@example.com",
          })),
          readManagedRuntimeProgress: vi.fn(async () => []),
          onManagedRuntimeProgress: vi.fn(() => () => undefined),
        },
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));
    });
    expect(await screen.findByText(/Model catalog failed after sign-in/)).toBeVisible();
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  });

  it("keeps a newer sign-in catalog failure when an earlier cache read resolves late", async () => {
    const staleCacheRead = Promise.withResolvers<{ backends: BackendSummary[]; fetchedAt: number }>();
    let cacheReadCount = 0;
    const listBackends = vi.fn((request?: { refreshModels?: unknown }) => {
      if (request?.refreshModels === "codex") {
        return Promise.reject(new Error("Model catalog failed after sign-in"));
      }
      cacheReadCount += 1;
      if (cacheReadCount === 1) {
        return Promise.resolve({ backends: [] as BackendSummary[], fetchedAt: 1 });
      }
      return staleCacheRead.promise;
    });
    const loginStatus = Promise.withResolvers<{
      profile: string;
      codexHome: string;
      authenticated: boolean;
      status: "authenticated";
      email: string;
    }>();
    await act(async () => {
      renderCodexSettings({
        installed: true,
        desktopApi: {
          listBackends,
          startCodexAuthProfileLogin: vi.fn(async () => ({
            profile: "",
            codexHome: "/Users/me/.codex",
            started: false,
            authenticated: true,
          })),
          checkCodexAuthProfileStatus: vi.fn(() => loginStatus.promise),
          readManagedRuntimeProgress: vi.fn(async () => []),
          onManagedRuntimeProgress: vi.fn(() => () => undefined),
        },
      });
    });

    // User clicks Sign in; while sign-in is settling, an external refresh
    // event starts a slow cache-only read.
    fireEvent.click(screen.getByRole("button", { name: "Sign in with browser" }));
    await act(async () => {
      window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
    });
    expect(cacheReadCount).toBe(2);

    // Sign-in completes and its live Codex catalog refresh fails.
    await act(async () => {
      loginStatus.resolve({
        profile: "",
        codexHome: "/Users/me/.codex",
        authenticated: true,
        status: "authenticated",
        email: "dev@example.com",
      });
    });
    expect(await screen.findByText(/Model catalog failed after sign-in/)).toBeVisible();

    // The earlier cache read settles late; it must not clear the newer failure.
    await act(async () => {
      staleCacheRead.resolve({ backends: [], fetchedAt: 2 });
    });
    expect(screen.getByText(/Model catalog failed after sign-in/)).toBeVisible();
  });
});
