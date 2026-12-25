import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { disposeOwnerServicesForBootstrapGraduation, startOwnerServices } from "../owner-services";
import { getOwnerHostServices } from "../owner-host";
import { installTestOwnerHost } from "../shell/testing/owner-host-fixture";
import { getAppStateDb } from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { openFreshStateDb } from "./sqlite-test-utils";
import { AcpSessionStore } from "../storage/acp-session-store";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";

const repository = "Northwind/Aster";
let pwragentHome: string;
let projectPath: string;
let projectKey: string;
const target = "https://github.com/northwind/aster/pull/1";
const sibling = "https://github.com/northwind/other/pull/2";
const active = { backend: "acp:fixture", threadId: "linked-acp" } as const;
const other = { backend: "codex", threadId: "linked-codex" } as const;
let owner: Awaited<ReturnType<typeof startOwnerServices>>;

function pr(url: string, number: number, lifecycleState: "open" | "closed" = "open"): PrSummary {
  return { url, number, provider: "github.com", org: "northwind", repo: "aster", state: "passing", lifecycleState };
}

beforeAll(async () => {
  pwragentHome = await mkdtemp(path.join(os.tmpdir(), "factory-linked-thread-home-"));
  vi.stubEnv("PWRAGENT_HOME", pwragentHome);
  await installTestOwnerHost();
  owner = await startOwnerServices(getOwnerHostServices(), { bootMode: "active-profile", startedAt: Date.now() });
  projectPath = await mkdtemp(path.join(os.tmpdir(), "factory-linked-thread-"));
  projectKey = `directory:${projectPath}`;
  await getDesktopOverlayStore().upsertDirectoryLaunchpad({
    directoryKey: projectKey, directoryKind: "directory", directoryLabel: "Aster", directoryPath: projectPath,
    backend: "codex", executionMode: "default", workMode: "local", prompt: "", createdAt: 1, updatedAt: 1, registeredAt: 1,
  });
  const sessions = new AcpSessionStore(getAppStateDb());
  sessions.upsertSession({
    backendId: active.backend, sessionId: active.threadId, title: "Saved ACP title", createdAt: 1, updatedAt: 2,
    executionMode: "default", status: "idle",
  });
  await getDesktopOverlayStore().setThreadPullRequests({
    ...active, prs: [pr(target.toUpperCase() + "/?tab=checks#commit", 1), pr(target, 1), pr(sibling, 2)],
  });
  await getDesktopOverlayStore().setThreadPullRequests({
    ...other, prs: [pr("https://github.com/northwind/unrelated/pull/3", 3)],
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await disposeOwnerServicesForBootstrapGraduation();
  vi.unstubAllEnvs();
  if (projectPath) await rm(projectPath, { recursive: true, force: true });
  if (pwragentHome) await rm(pwragentHome, { recursive: true, force: true });
});

async function snapshot(key = projectKey, repo = repository) {
  return await owner.factoryAutopilot!.command({ action: "snapshot", projectKey: key, repository: repo }) as FactoryAutopilotProjectSnapshot;
}

function countAcpReads() {
  const db = getAppStateDb().raw;
  const prepare = vi.spyOn(db, "prepare");
  return {
    count: () => prepare.mock.calls.filter(([sql]) => /SELECT payload FROM acp_sessions\s+WHERE backend_id = \? AND session_id = \?/.test(sql)).length,
    restore: () => prepare.mockRestore(),
  };
}

it("reads one cold ACP summary for the title and activity of a linked thread", async () => {
  const reads = countAcpReads();
  try {
    const result = await snapshot();
    expect(result.linkedThreadsByPrUrl?.[target]).toMatchObject({ title: "Saved ACP title", updatedAt: 2 });
    // Title and activity describe the same local observation.
    expect(reads.count()).toBe(1);
  } finally {
    reads.restore();
  }
});

it("resolves a project snapshot without visiting other repositories' threads", async () => {
  const busy = vi.spyOn(owner.registry, "threadSettleBusy");
  try {
    const result = await snapshot();
    // Inventory-only PRs still have live links. Another repository's open PR
    // on the winning thread still prevents closing and settling this one.
    expect(result.linkedThreadsByPrUrl?.[target]).toMatchObject({ openPrCount: 2, canCloseAndSettle: false });
    expect(busy.mock.calls.map(([thread]) => thread.threadId)).toEqual([active.threadId]);
    expect(Object.keys(result.linkedThreadsByPrUrl ?? {})).toEqual([target]);
  } finally {
    busy.mockRestore();
  }
});

it("keeps overlapping owner reads fresh after an external writer changes attachments and ACP metadata", async () => {
  const db = openFreshStateDb(getAppStateDb().raw.name);
  const overlay = new SqliteOverlayStore(db);
  const sessions = new AcpSessionStore(db);
  const challenger = { backend: "codex", threadId: "challenger" } as const;
  const turn = { ...challenger, turnId: "live" };
  const before = await snapshot();
  expect(before.linkedThreadsByPrUrl?.[target]).toMatchObject({ threadId: active.threadId, updatedAt: 2, openPrCount: 2 });
  try {
    const saved = sessions.getSession(active.backend, active.threadId)!;
    sessions.upsertSession({ ...saved, title: "Externally renamed", updatedAt: 3 });
    await overlay.setThreadPullRequests({ ...active, prs: [pr(target, 1)] });
    await overlay.setThreadPullRequests({ ...challenger, prs: [pr(target, 1)] });
    owner.registry.context.turnState.registerTurn(turn);
    owner.registry.context.turnState.acceptExecution(turn, "default");
    expect(owner.registry.threadSettleBusy(challenger)).toBe("running");
    const [running, parallel] = await Promise.all([snapshot(), snapshot()]);
    for (const result of [running, parallel]) {
      expect(result.linkedThreadsByPrUrl?.[target]).toMatchObject({
        threadId: challenger.threadId, running: true, openPrCount: 1, canCloseAndSettle: false,
      });
    }
    overlay.setThreadsSettled({ threads: [challenger], settled: true, at: 4 });
    const settled = await snapshot();
    expect(settled.linkedThreadsByPrUrl?.[target]).toMatchObject({
      threadId: active.threadId, title: "Externally renamed", updatedAt: 3, openPrCount: 1, canCloseAndSettle: true,
    });
    expect(before.linkedThreadsByPrUrl?.[target]).toMatchObject({ title: "Saved ACP title", openPrCount: 2 });
  } finally {
    owner.registry.context.turnState.unregisterTurn(turn);
    await overlay.setThreadPullRequests({ ...challenger, prs: [] });
    await overlay.setThreadPullRequests({ ...active, prs: [pr(target, 1), pr(sibling, 2)] });
    const saved = sessions.getSession(active.backend, active.threadId)!;
    sessions.upsertSession({ ...saved, title: "Saved ACP title", updatedAt: 2 });
    db.close();
  }
});

it("checks the selected thread's open PRs at close time without hydrating display metadata", async () => {
  const lease = vi.spyOn(owner.federationLease, "snapshot");
  lease.mockReturnValue({ ...owner.federationLease.snapshot(), leaseHeld: true });
  const settings = vi.spyOn(owner.settings, "isForgeEnabled").mockReturnValue(true);
  const busy = vi.spyOn(owner.registry, "threadSettleBusy");
  const reads = countAcpReads();
  const forge = vi.spyOn(owner.service.getForgeCiClient(), "requestGithub").mockImplementation(async () => {
    // Action routing needs the single winning identity and its entire open
    // attachment list, including the sibling in another repository.
    expect(busy).not.toHaveBeenCalled();
    expect(reads.count()).toBe(0);
    return undefined;
  });
  try {
    const result = await owner.factoryAutopilot!.command({
      action: "close_pr_and_settle", projectKey, prNumber: 1, prUrl: target, settleThread: true,
    });
    expect(result).toMatchObject({ actionResult: { closed: true, settled: false, settleRefusal: "other-open-prs" } });
    expect(forge).toHaveBeenCalledTimes(1);
  } finally {
    forge.mockRestore();
    reads.restore();
    busy.mockRestore();
    settings.mockRestore();
    lease.mockRestore();
  }
});

it("keeps inventory links when a command returns a snapshot for an older repository's PR", async () => {
  const lease = vi.spyOn(owner.federationLease, "snapshot");
  lease.mockReturnValue({ ...owner.federationLease.snapshot(), leaseHeld: true });
  const settings = vi.spyOn(owner.settings, "isForgeEnabled").mockReturnValue(true);
  const forge = vi.spyOn(owner.service.getForgeCiClient(), "requestGithub").mockResolvedValue(undefined);
  try {
    await snapshot();
    const olderPr = "https://github.com/northwind/unrelated/pull/3";
    const result = await owner.factoryAutopilot!.command({
      action: "close_pr_and_settle", projectKey, prNumber: 3, prUrl: olderPr, settleThread: false,
    }) as FactoryAutopilotProjectSnapshot;
    expect(result.linkedThreadsByPrUrl?.[target]?.threadId).toBe(active.threadId);
    expect(result.runs.find((run) => run.prUrl === olderPr)?.linkedThread?.threadId).toBe(other.threadId);
  } finally {
    forge.mockRestore();
    settings.mockRestore();
    lease.mockRestore();
  }
});

it("snoozes only the runs linked to the selected thread before the snooze clears settlement", async () => {
  const overlay = getDesktopOverlayStore();
  // Higher threadId wins ties once both threads are in the same snoozed tier,
  // while snoozed alternate outranks settled selected before the snooze runs.
  const selected = { backend: "codex", threadId: "snooze-z-selected" } as const;
  const alternate = { backend: "codex", threadId: "snooze-a-alternate" } as const;
  const urls = [10, 11, 12].map((number) => `https://github.com/northwind/aster/pull/${number}`);
  const prs = urls.map((url, index) => pr(url, index + 10));
  const runtime = owner.factoryAutopilot!;
  const lease = vi.spyOn(owner.federationLease, "snapshot");
  lease.mockReturnValue({ ...owner.federationLease.snapshot(), leaseHeld: true });
  try {
    await overlay.setThreadPullRequests({ ...selected, prs });
    await overlay.setThreadPullRequests({ ...alternate, prs: [prs[1]!] });
    overlay.setThreadsSettled({ threads: [selected], settled: true, at: Date.now() });
    overlay.setThreadsSnoozed({ threads: [alternate], snoozedUntil: Date.now() + 7_200_000, at: Date.now() });
    const before = await runtime.command({
      action: "sync_inventory", projectKey, repository, repositoryId: repository,
      // The projection marks thread-attached PRs; only those import under the default policy.
      pullRequests: prs.map(({ url, number }) => ({ prNumber: number, title: `PR ${number}`, url, hasLinkedThread: true })),
    }) as FactoryAutopilotProjectSnapshot;
    expect(urls.map((url) => before.linkedThreadsByPrUrl?.[url]?.threadId))
      .toEqual([selected.threadId, alternate.threadId, selected.threadId]);

    const snoozedUntil = Date.now() + 3_600_000;
    const after = await runtime.command({
      action: "snooze_run", projectKey, prNumber: 10, prUrl: urls[0], snoozedUntil,
    }) as FactoryAutopilotProjectSnapshot;

    expect((await overlay.getThreadOverlayState(selected))?.settledAt).toBeUndefined();
    expect(after.linkedThreadsByPrUrl?.[urls[1]!]?.threadId).toBe(selected.threadId);
    expect(after.runs.filter((run) => run.snoozedUntil === snoozedUntil).map((run) => run.prNumber).sort())
      .toEqual([10, 12]);
  } finally {
    lease.mockRestore();
  }
});
