import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { onTestFinished, vi } from "vitest";
import { buildPullRequestStatusKey, buildThreadIdentityKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  disposeDesktopBackendRegistry,
  initializeDesktopBackendRegistry,
} from "../../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../../app-server/backend-registry-wiring";
import {
  disposeDesktopAppServerService,
  initializeDesktopAppServerService,
} from "../../app-server/desktop-app-server-service";
import { disposeAppState, initializeAppState } from "../../state/app-state";
import { codexThread } from "../fixtures/thread-read-harness";
import { MockBackendClient } from "./backend-registry-fixture";

const identity = { backend: "codex", threadId: "repair" } as const;

/** The real owner service, coordinator and store, with one Auto-fix thread on one failing PR. */
export async function autoFixFixture() {
  const headSha = "a".repeat(40);
  const pr: PrSummary = {
    provider: "github.com", org: "fixture", repo: "project", number: 42,
    url: "https://github.com/fixture/project/pull/42",
    lifecycleState: "open", state: "failing", checkState: "failing",
    headSha,
  };
  const prKey = buildPullRequestStatusKey(pr);
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-autofix-settle-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  vi.stubEnv("PWRAGENT_PROFILE", "fixture");
  const stop = async () => {
    disposeDesktopAppServerService();
    await disposeDesktopBackendRegistry();
    disposeAppState();
  };
  onTestFinished(async () => {
    await stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function start(firstRun: boolean) {
    const { overlayStore: store } = initializeAppState();
    const rows = [codexThread({ id: identity.threadId })];
    const client = new MockBackendClient({ threads: rows });
    const registry = initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
      codexClient: client, overlayStore: store, threadTitleGenerationService: null,
      mcpConnectionService: null, discoverLocalAcpAgents: async () => [],
    }));
    vi.spyOn(registry, "listThreads").mockResolvedValue(rows);
    if (firstRun) {
      await store.setThreadPrAutoDispatchEnabled({ ...identity, enabled: true });
      await store.syncThreadPrAutoDispatchCandidates({ ...identity, prKeys: [prKey], now: Date.now() });
      const watchNow = Date.now();
      await store.registerThreadPrStatusWatch({
        watch: {
          ...identity, prKey, prNumber: pr.number, prUrl: pr.url, headSha,
          watchId: "merge-watch", kind: "terminal", notifyOn: ["merged"],
          createdAt: watchNow, failureHandledByAutoFix: false,
        },
        now: watchNow,
      });
    }

    const service = initializeDesktopAppServerService();
    service["backgroundPrPollingEnabled"] = true;
    service["prAutoDispatchAllowed"] = true;
    service["setThreadPrAttachment"](buildThreadIdentityKey(identity.backend, identity.threadId), {
      backend: identity.backend, workspace: rows[0]!, primaryRepoKey: "github.com/fixture/project", prs: [pr],
    });
    const probes = service as unknown as {
      prStackHold: typeof service["prStackHold"];
      isPrimaryPrAttached: typeof service["isPrimaryPrAttached"];
      fetchForgePullRequests: typeof service["fetchForgePullRequests"];
    };
    const stack = vi.spyOn(probes, "prStackHold").mockResolvedValue(undefined);
    const attachment = vi.spyOn(probes, "isPrimaryPrAttached").mockResolvedValue(true);
    const coordinator = service["getPrAutoDispatchCoordinator"]();
    onTestFinished(() => coordinator.close());
    return { service, registry, client, coordinator, store, probes, stack, attachment };
  }

  return {
    ...await start(true), identity, pr, prKey, root,
    /** A new process over the same profile: only the database and files survive. */
    restart: async () => {
      await stop();
      return await start(false);
    },
  };
}
