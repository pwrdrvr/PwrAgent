import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { resolveNewThreadBackend } from "@pwragent/shared/backend-selection";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { BackendSummary, ListBackendsResponse } from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useBackendSummaries } from "../../../lib/useBackendSummaries";
import { usePostOnboardingLaunchpad } from "../usePostOnboardingLaunchpad";

afterEach(cleanup);

const codexReady: BackendSummary = {
  kind: "codex", label: "Codex", available: true, methods: [],
  executionModes: [{ mode: "default", label: "Default", available: true }],
  capabilities: {
    listThreads: true, createThread: true, resumeThread: true, renameThread: true,
    readThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
    transcriptPagination: false, toolUse: true, approvalRequests: true, multiDirectoryThreads: true,
  },
  launchpadOptions: { models: [{ id: "gpt-5.4", label: "GPT-5.4" }] },
};
const codexPending: BackendSummary = { ...codexReady, available: false, discoveryPending: true };
const claudeCheckingCatalog: BackendSummary = {
  ...codexReady, kind: "claude", label: "Claude",
  launchpadOptions: { models: [{ id: "sonnet", label: "Sonnet" }] },
};
const claudeWithGatewayCatalog: BackendSummary = {
  ...claudeCheckingCatalog,
  launchpadOptions: { models: [{ id: "company-model", label: "Company model" }] },
};

function mountStartupLanding() {
  let listener: ((event: AgentEvent) => void) | undefined;
  let snapshot: ListBackendsResponse = { fetchedAt: 0, backends: [], providerRefresh: { state: "checking" } };
  const desktopApi: DesktopApi = {
    listBackends: async () => snapshot,
    onAgentEvent: (callback) => {
      listener = callback;
      return () => { listener = undefined; };
    },
  };
  const savedDefaults: Array<{ backend: BackendSummary["kind"]; model?: string }> = [];
  renderHook(() => {
    const backendSummaries = useBackendSummaries(desktopApi);
    usePostOnboardingLaunchpad({
      desktopApi,
      backendSummaries,
      startupBackend: resolveNewThreadBackend(backendSummaries.backends),
      navigation: {
        directories: [],
        loaded: true,
        threadLensesEmpty: true,
        threads: [],
        inboxThreads: [],
        recentThreads: [],
        pendingLaunchpadCreations: [],
        openDirectoryLaunchpad: vi.fn(),
        openWorkspaceLaunchpad: async (backend) => {
          const chosen = resolveNewThreadBackend(snapshot.backends, backend);
          if (chosen) savedDefaults.push({ backend: chosen.kind, model: chosen.launchpadOptions?.models?.[0]?.id });
        },
        updateDirectoryLaunchpad: vi.fn(),
      },
      onboardingCompleted: true,
      onboardingOpen: null,
      mainView: "thread",
      remoteReadsSuspended: false,
      launchpadConnectionsDock: "launchpad",
      launchpadConnectionsDockExplicit: false,
      settingsFailed: false,
      onShowThreadView: vi.fn(),
      setNoAgentLanding: vi.fn(),
      showAppNotice: vi.fn(),
      dismissAppNotice: vi.fn(),
      openSettingsSection: vi.fn(),
      onRunSetup: vi.fn(),
    });
  });
  function deliver(backends: BackendSummary[], providerRefresh: ListBackendsResponse["providerRefresh"], event: AgentEvent) {
    snapshot = { fetchedAt: snapshot.fetchedAt + 1, backends, providerRefresh };
    listener?.(event);
  }
  return {
    savedDefaults,
    async publish(backends: BackendSummary[], providerRefresh: ListBackendsResponse["providerRefresh"], event: AgentEvent) {
      await act(async () => { deliver(backends, providerRefresh, event); });
    },
    async publishCodexAndFinishStartup(backends: BackendSummary[]) {
      await act(async () => {
        deliver(backends, { state: "checking" }, codexUpdated);
        deliver(backends, { state: "ready" }, startupRefreshed);
      });
    },
  };
}

const claudeUpdated: AgentEvent = {
  backend: "claude",
  notification: { method: "backend/providerStatus/updated", params: { backend: "claude" } },
};
const codexUpdated: AgentEvent = {
  backend: "codex",
  notification: { method: "backend/providerStatus/updated", params: { backend: "codex" } },
};
const startupRefreshed: AgentEvent = {
  backend: "codex",
  notification: { method: "navigation/providerThreads/refreshed", params: { failedProviders: 0 } },
};

it("keeps the placeholder model out of startup launchpad defaults while Claude's gateway catalog loads", async () => {
  const landing = mountStartupLanding();
  await landing.publish([claudeCheckingCatalog], { state: "checking" }, claudeUpdated);
  expect(landing.savedDefaults).toEqual([]);
  await landing.publish([claudeWithGatewayCatalog], { state: "ready" }, startupRefreshed);
  expect(landing.savedDefaults).toEqual([{ backend: "claude", model: "company-model" }]);
});

it.each(["checking", "ready"] as const)(
  "waits for pending Codex before saving a startup launchpad fallback when the refresh reads %s",
  async (state) => {
    const landing = mountStartupLanding();
    // The registry can read Codex before the aggregate refresh settles, then
    // read the aggregate status after the asynchronous ACP lookup.
    await landing.publish([codexPending, claudeWithGatewayCatalog], { state }, claudeUpdated);
    expect(landing.savedDefaults).toEqual([]);
    await landing.publish([codexReady, claudeWithGatewayCatalog], { state }, codexUpdated);
    expect(landing.savedDefaults).toEqual([{ backend: "codex", model: "gpt-5.4" }]);
  },
);

it("opens the fallback when the owner finishes checking even if the backend rows stay the same", async () => {
  const landing = mountStartupLanding();
  await landing.publish([claudeCheckingCatalog], { state: "checking" }, claudeUpdated);
  expect(landing.savedDefaults).toEqual([]);
  await landing.publish([claudeCheckingCatalog], { state: "degraded", failedProviders: 1 }, startupRefreshed);
  expect(landing.savedDefaults).toEqual([{ backend: "claude", model: "sonnet" }]);
});

it("keeps the settled startup status paired with its catalogs when both events arrive in one render", async () => {
  const landing = mountStartupLanding();
  await landing.publish([claudeCheckingCatalog], { state: "checking" }, claudeUpdated);
  expect(landing.savedDefaults).toEqual([]);
  await landing.publishCodexAndFinishStartup([codexReady, claudeWithGatewayCatalog]);
  expect(landing.savedDefaults).toEqual([{ backend: "codex", model: "gpt-5.4" }]);
});
