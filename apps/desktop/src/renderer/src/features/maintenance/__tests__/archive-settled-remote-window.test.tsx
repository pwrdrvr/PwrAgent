import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { ArchiveThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useThreadNavigation } from "../../../lib/useThreadNavigation";
import { ARCHIVE_SETTLED_AGE_OPTIONS } from "../../navigation/archive-settled";
import { archiveSettledStatus } from "../ArchiveSettledView";
import {
  useThreadMaintenanceSession,
  type ThreadMaintenanceSessionController,
  type ThreadMaintenanceSessionStatus,
} from "../thread-maintenance-session";
import { ThreadMaintenanceMinimizedNotice } from "../ThreadMaintenanceMinimizedNotice";
import { threadMaintenanceAccess, useThreadMaintenanceArchiveSettled } from "../useArchiveSettledRun";

/**
 * Archive Settled in a window fronting a peer. The sidebar's Archive Settled
 * menu runs there as it does in a local window: in the compact session, which
 * minimizes to a notice while it archives, never in a dialog that drops the
 * run when it closes. The window has no Thread maintenance of its own.
 *
 * Which threads the window may archive is checked in
 * archive-settled-archivable.property.test.ts.
 *
 * Rules:
 * - Its sidebar launches a compact Archive Settled session with no way to
 *   expand into Thread maintenance, and nothing else opens a session there.
 * - That session archives the peer's settled threads and keeps the run
 *   through minimize and restore.
 */

const PEER: FederationRemoteTarget = { scope: "remote", instanceId: "peer-contrived-studio" };
const DAY = 86_400_000;
const NOW = Date.now();

function backend(kind: string, available: boolean, archiveThread: boolean): BackendSummary {
  return {
    kind, label: kind, available, methods: [], capabilities: { archiveThread }, executionModes: [],
  } as unknown as BackendSummary;
}

const CODEX = backend("codex", true, true);
const PROJECT = { key: "/contrived/harbor", kind: "directory", label: "harbor" };

function stamped(
  id: string,
  target: FederationRemoteTarget,
  settledDaysAgo: number | undefined,
  options: { source?: string; peerStatus?: "connected" | "disconnected"; capabilities?: FederationCapability[]; parent?: string } = {},
): NavigationThreadSummary {
  const source = options.source ?? "codex";
  return {
    id, source, title: `Contrived ${id}`, titleSource: "explicit", executionMode: "default",
    createdAt: NOW - 60 * DAY, updatedAt: NOW - 40 * DAY, inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: [], checkoutProject: { key: PROJECT.key, label: PROJECT.label },
    federation: {
      ref: { backend: source, threadId: id, target },
      instanceLabel: "Studio",
      ...(options.peerStatus ? { peerStatus: options.peerStatus } : {}),
      ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    },
    ...(settledDaysAgo !== undefined ? { settledAt: NOW - settledDaysAgo * DAY } : {}),
    ...(options.parent ? { parentThreadId: options.parent, parentThreadBackend: source } : {}),
  } as NavigationThreadSummary;
}

const windowGlobal = window as typeof window & { __pwragentFederationTarget?: FederationRemoteTarget };

afterEach(() => {
  cleanup();
  delete windowGlobal.__pwragentFederationTarget;
});

describe("Archive Settled session in a peer's window", () => {
  const THREADS = [
    stamped("old", PEER, 20, { peerStatus: "connected", capabilities: ["turn_control"] }),
    stamped("tray", PEER, 12, { peerStatus: "connected", capabilities: ["turn_control"] }),
    stamped("tray-a", PEER, undefined, { peerStatus: "connected", capabilities: ["turn_control"], parent: "tray" }),
    stamped("recent", PEER, 1, { peerStatus: "connected", capabilities: ["turn_control"] }),
    stamped("active", PEER, undefined, { peerStatus: "connected", capabilities: ["turn_control"] }),
  ];

  function renderPeerWindow() {
    windowGlobal.__pwragentFederationTarget = PEER;
    const requested: string[] = [];
    const replies: (() => void)[] = [];
    const api: DesktopApi = {
      onAgentEvent: () => () => {},
      archiveThread: ({ threadId }) => new Promise<ArchiveThreadResponse>((resolve) => {
        requested.push(threadId);
        replies.push(() => resolve({ backend: "codex", threadId, archivedAt: 1, cleanup: [] }));
      }),
    };
    const hook = renderHook(() => {
      const navigation = useThreadNavigation(api);
      const session = useThreadMaintenanceSession();
      // App's own derivation, in a window whose target is PEER.
      const settled = useThreadMaintenanceArchiveSettled(session, threadMaintenanceAccess(true), { threads: THREADS, directories: [PROJECT], archiveThreads: navigation.archiveThreads }, [CODEX]);
      return { session, settled };
    });
    const flush = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
    const report = () => act(() => {
      const { session, settled } = hook.result.current;
      if (session.session?.settled) session.report(archiveSettledStatus(settled.archiveSettled));
    });
    return { hook, requested, replies, flush, report };
  }

  it("offers Archive Settled but not Thread maintenance in a peer's window", () => {
    expect(threadMaintenanceAccess(true)).toEqual({ canMaintainThreads: true, canArchiveSettled: true });
    windowGlobal.__pwragentFederationTarget = PEER;
    expect(threadMaintenanceAccess(true)).toEqual({
      canMaintainThreads: false, canArchiveSettled: true, windowInstanceId: PEER.instanceId,
    });
  });

  it("opens no Thread maintenance session of its own", async () => {
    const { hook, flush } = renderPeerWindow();
    act(() => hook.result.current.settled.openThreadMaintenance({}));
    act(() => hook.result.current.settled.openThreadMaintenance({ projectKey: PROJECT.key }));
    await flush();
    expect(hook.result.current.session.session).toBeUndefined();
  });

  it("archives the peer's settled threads from the sidebar and keeps the run while minimized", async () => {
    const { hook, requested, replies, flush, report } = renderPeerWindow();
    const { openArchiveSettled, settledOnly } = hook.result.current.settled;
    expect(settledOnly).toBe(true);
    expect(openArchiveSettled, "the sidebar has an Archive Settled session to open").toBeDefined();

    act(() => openArchiveSettled!(PROJECT, ARCHIVE_SETTLED_AGE_OPTIONS.find((option) => option.id === "7d")!));
    await flush();
    const { session, settled } = hook.result.current;
    expect(session.session?.settled?.compact).toBe(true);
    expect(settled.dialogSettled.onExpand, "a peer's window cannot expand into Thread maintenance").toBeUndefined();
    const review = settled.archiveSettled.state;
    expect(review.phase).toBe("review");
    if (review.phase !== "review") return;
    const plan = review.projects[0]?.plan;
    expect(plan?.skippedCount, "no settled thread stays for want of a backend").toBe(0);
    expect(new Set(plan?.archiveOrder.map((thread) => thread.id))).toEqual(new Set(["old", "tray", "tray-a"]));

    act(() => hook.result.current.settled.archiveSettled.start());
    await flush();
    report();
    act(() => hook.result.current.session.minimize());
    expect(hook.result.current.session.session?.minimized).toBe(true);

    for (let guard = 0; guard < 8 && replies.length; guard += 1) {
      replies.shift()!();
      await flush();
      report();
      const state = hook.result.current.settled.archiveSettled.state;
      expect(state.phase, "minimizing never drops the run").toBe("running");
    }
    expect(new Set(requested)).toEqual(new Set(["old", "tray", "tray-a"]));
    expect(requested.indexOf("tray-a")).toBeLessThan(requested.indexOf("tray"));
    const finished = hook.result.current.settled.archiveSettled.state;
    expect(finished.phase === "running" && finished.run.finished).toBe(true);
    expect(hook.result.current.session.session).toBeDefined();
    act(() => hook.result.current.session.restore());
    expect(hook.result.current.session.session?.minimized).toBe(false);
  });
});

// A peer's window has no File → Thread Maintenance…, and a sidebar launch
// reopens a session only while it scans or runs. Otherwise it starts a new
// search, so the hidden notice must not promise to come back.
describe("Archive Settled notice in a peer's window", () => {
  function controller(status: ThreadMaintenanceSessionStatus): ThreadMaintenanceSessionController {
    return {
      session: { id: 1, minimized: true, noticeHidden: false, settled: { compact: true } },
      status,
      report: () => {}, launch: () => {}, expand: () => {}, minimize: () => {},
      restore: () => {}, hideNotice: () => {}, discard: () => {},
    };
  }

  it.each<[ThreadMaintenanceSessionStatus["phase"], string]>([
    ["scanning", "Hide this notice; Archive Settled in the sidebar reopens the session"],
    ["running", "Hide this notice; Archive Settled in the sidebar reopens the session"],
    ["threads", "Hide this notice; Archive Settled in the sidebar starts a new search"],
    ["finished", "Hide this notice; Archive Settled in the sidebar starts a new search"],
  ])("labels hiding a %s session by what the sidebar will do", (phase, label) => {
    render(<ThreadMaintenanceMinimizedNotice controller={controller({ phase, settled: true })} settledOnly />);
    expect(screen.getByRole("button", { name: label })).toBeTruthy();
  });

  it("keeps the local window's File menu promise", () => {
    render(<ThreadMaintenanceMinimizedNotice controller={controller({ phase: "finished", settled: true })} />);
    expect(screen.getByRole("button", { name: "Hide this notice; File → Thread Maintenance… reopens the session" })).toBeTruthy();
  });
});
