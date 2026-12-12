import { createOverlayStoreMock, discoverCodexBackendForTest, MockBackendClient } from "./helpers/backend-registry-fixture";
import { expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import * as storage from "../storage/desktop-runtime-storage";
import * as backend from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { disposeDesktopAppServerService, initializeDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { getPrStatusKey } from "../app-server/thread-pull-request-summaries";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

const parent = { backend: "codex", threadId: "parent" } as const;

// The provider accepts steers. Hold dispatch so every wake shares a FIFO
// window and the owner's PR observation can change before the provider reads it.
async function replay(running: boolean, count: number, moved: number[]) {
  const client = new MockBackendClient({
    initializeResult: { methods: ["turn/start", "turn/steer", "thread/resume"] },
    startTurnResults: [{ threadId: "parent", turnId: "wake" }],
  });
  const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null });
  const owner = vi.spyOn(backend, "getDesktopBackendRegistry").mockReturnValue(registry);
  const service = initializeDesktopAppServerService();
  try {
    await discoverCodexBackendForTest(registry);
    const steers = vi.spyOn(client, "steerTurn").mockImplementation(async (params) =>
      ({ threadId: params.threadId, turnId: params.expectedTurnId }));
    if (running) await registry.publishLocalEvent({ backend: "codex", notification: {
      method: "turn/started", params: { threadId: "parent", turnId: "running", turn: { id: "running" } },
    } });
    service["backgroundPrPollingEnabled"] = true;
    const prs = service["prStatusRegistry"];
    // The checkout has no tracked stack. Checking whether another PR is
    // its base must not walk the whole registry for every ready wait.
    service["prStackDirectories"] = () => ["/fixture"];
    const catalogs = vi.spyOn(service["stackReader"], "preflightCatalogs").mockResolvedValue([]);
    const scans = vi.spyOn(prs, "values");
    const byUrl = new Map<string, string>();
    const store = new MemoryThreadDependencyStore();
    const stackHold = vi.fn((...args: Parameters<typeof service["dependencyCiHold"]>) => service["dependencyCiHold"](...args));
    const agent = new ThreadDependencyCoordinator({
      store, stackHold,
      currentCiHold: (...args) => service["currentDependencyCiHold"](...args),
      readThread: async (condition) => {
        const status = prs.get(byUrl.get(condition.prUrl ?? "") ?? "");
        return { turns: [], prs: status ? [status] : [] };
      },
      submit: async (request) => service["submitDependencyWakeup"](request),
      changed: async () => undefined,
    });
    service["threadDependencyCoordinator"] = agent;
    registry.onEvent((event) => {
      if (event.notification.method !== "thread/turnQueue/updated") return;
      const mode = vi.spyOn(storage, "getAppStateMode").mockReturnValue("active-profile");
      try {
        service.handleAgentEventForDependencies(event);
      } finally {
        mode.mockRestore();
      }
    });
    const resume = registry.suspendTurnQueueDispatch(parent);
    const keys: string[] = [];
    for (let i = 0; i < count; i++) {
      const pr: PrSummary = {
        provider: "github.com", org: "fixture", repo: "repo", number: i + 1,
        url: "https://github.com/fixture/repo/pull/" + (i + 1), lifecycleState: "open",
        baseRefName: "main", headRefName: "work-" + i, state: "passing", checkState: "passing", headSha: "a".repeat(40),
      };
      const key = getPrStatusKey(pr);
      prs.set(key, { pr, fetchedAt: Date.now() });
      keys.push(key);
      byUrl.set(pr.url, key);
      await agent.manage({
        ...parent, action: "create", continuation: "Inspect result [" + i + "]",
        conditions: [{ backend: "codex", threadId: "worker-" + i, when: "ci_passed", prUrl: pr.url }],
      });
    }
    for (const i of moved) {
      const key = keys[i]!;
      prs.set(key, { pr: { ...prs.get(key)!.pr, headSha: "b".repeat(40), state: "pending", checkState: "pending" }, fetchedAt: Date.now() });
    }
    resume();
    for (let attempt = 0; attempt < 30; attempt++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await agent["work"];
      if (![...store.rows.values()].some((item) => item.status === "dispatching")) break;
    }
    const inputs = [...steers.mock.calls.map(([request]) => request.input), client.lastStartTurnParams?.input ?? []];
    const text = inputs.flat().flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
    const expected = keys.map((_, i) => i).filter((i) => !moved.includes(i));
    const sent = [...text.matchAll(/Inspect result \[(\d+)\]/g)].map((match) => Number(match[1]));
    expect({ steers: steers.mock.calls.length, starts: client.startTurnCallCount, sent })
      .toEqual({ steers: running ? 1 : 0, starts: running ? 0 : 1, sent: expected });
    expect([...store.rows.values()].map(({ status, turnId }) => [status, turnId]))
      .toEqual(keys.map((_, i) => moved.includes(i) ? ["waiting", undefined] : ["delivered", running ? "running" : "wake"]));
    expect(stackHold.mock.calls.length).toBeLessThanOrEqual(count * 3);
    expect(catalogs.mock.calls.length).toBeLessThanOrEqual(count * 3);
    expect(scans.mock.calls.length).toBeLessThanOrEqual(1);
    if (!running) {
      const availability = vi.spyOn(agent, "handleThreadEvent");
      await registry["threadTurnQueue"].releaseThread({ ...parent, turnId: "wake", status: "completed" });
      await agent["work"];
      expect(availability).toHaveBeenCalledTimes(1);
    }
  } finally {
    owner.mockRestore();
    vi.restoreAllMocks();
    disposeDesktopAppServerService();
    await registry.close();
  }
}

it("combines ready CI waits into one steer during a parent turn", () => replay(true, 6, []));
it("starts one turn for waiting CI siblings when idle", () => replay(false, 3, []));
it("returns just the superseded CI claim to waiting before a combined steer", () => replay(true, 3, [1]));
