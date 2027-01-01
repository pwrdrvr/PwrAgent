import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { NavigationDirectorySummary, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { THREAD_SETTLE_FEDERATION_CAPABILITY } from "@pwragent/shared/contracts/thread-settle";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";

/**
 * The thread menu is a run of sections with one separator between each pair.
 * Whatever a row offers, the menu never opens or closes on a separator,
 * never draws two in a row or an empty section, and files Archive in the
 * same section as Settle, right after it: both put a finished thread away.
 *
 * Each scenario picks a row (this machine's, or a peer's that does or does
 * not take Settle), its state, and which handlers the window wires.
 */

type Scenario = {
  owner: "local" | "peer-settle" | "peer-plain";
  pinned: boolean;
  settled: boolean;
  child: boolean;
  inInbox: boolean;
  handlers: {
    pin: boolean;
    settle: boolean;
    archive: boolean;
    create: boolean;
    fork: boolean;
    markUnread: boolean;
    lock: boolean;
    continueAfter: boolean;
    removeRemotePin: boolean;
    rename: boolean;
  };
};

const scenario: fc.Arbitrary<Scenario> = fc.record({
  owner: fc.constantFrom("local" as const, "peer-settle" as const, "peer-plain" as const),
  pinned: fc.boolean(),
  settled: fc.boolean(),
  child: fc.boolean(),
  inInbox: fc.boolean(),
  handlers: fc.record({
    pin: fc.boolean(),
    settle: fc.boolean(),
    archive: fc.boolean(),
    create: fc.boolean(),
    fork: fc.boolean(),
    markUnread: fc.boolean(),
    lock: fc.boolean(),
    continueAfter: fc.boolean(),
    removeRemotePin: fc.boolean(),
    rename: fc.boolean(),
  }),
});

const capabilities = {
  listThreads: true, createThread: true, resumeThread: true, archiveThread: true, restoreThread: true,
  renameThread: true, readThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
  transcriptPagination: true, toolUse: false, approvalRequests: false, multiDirectoryThreads: true,
};
const backends: BackendSummary[] = [{
  kind: "codex", label: "Codex app server", available: true, methods: ["thread/start"], capabilities,
  executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
}];

const directory = { id: "dir-a", label: "PwrAgent", path: "/fixture/PwrAgent", kind: "local" as const };
function threadsFor(input: Scenario): NavigationThreadSummary[] {
  const granted: FederationCapability[] = ["turn_control", "thread_navigation",
    ...(input.owner === "peer-settle" ? [THREAD_SETTLE_FEDERATION_CAPABILITY as FederationCapability] : [])];
  const peer = input.owner === "local" ? undefined : {
    ref: { backend: "codex" as const, target: { scope: "remote" as const, instanceId: "peer-laptop" }, threadId: "thread-1" },
    instanceLabel: "Laptop",
    peerStatus: "connected" as const,
    capabilities: granted,
  };
  const thread: NavigationThreadSummary = {
    id: "thread-1", title: "Menu target", titleSource: "explicit", source: "codex", updatedAt: 2,
    inbox: input.inInbox ? { inInbox: true, reason: "new-thread" } : { inInbox: false },
    linkedDirectories: [directory],
    ...(input.pinned ? { pinnedRank: "1024" } : {}),
    ...(input.settled && !input.pinned ? { settledAt: 1 } : {}),
    ...(peer ? { federation: peer } : {}),
  };
  const child: NavigationThreadSummary = {
    id: "thread-child", title: "Menu child", titleSource: "explicit", source: "codex", updatedAt: 1,
    inbox: { inInbox: false }, linkedDirectories: [directory], parentThreadId: "thread-1",
    ...(peer ? { federation: { ...peer, ref: { ...peer.ref, threadId: "thread-child" } } } : {}),
  };
  return input.child ? [thread, child] : [thread];
}

type Drawn = { kind: "separator" } | { kind: "section"; items: string[] };

function drawnMenu(menu: HTMLElement): Drawn[] {
  return [...menu.children].flatMap((node): Drawn[] => {
    if (node.getAttribute("role") === "separator") return [{ kind: "separator" }];
    const items = [...node.querySelectorAll<HTMLElement>("[role^='menuitem']")]
      .map((item) => item.querySelector("span")?.textContent?.trim() || item.textContent?.trim() || "");
    return [{ kind: "section", items }];
  });
}

const SETTLE = /^(Settle|Unsettle)$/;
const ARCHIVE = /^Archive Thread/;

async function replay(input: Scenario) {
  cleanup();
  const done = async () => undefined;
  const threads = threadsFor(input);
  const target = threads[0]!;
  const project: NavigationDirectorySummary = {
    key: "directory:/fixture/PwrAgent", kind: "directory", label: directory.label, path: directory.path,
    threadKeys: threads.map(threadSummaryIdentityKey), needsAttentionCount: 0, latestUpdatedAt: 2, settledCollapsed: false,
  };
  render(
    <Sidebar
      backends={backends}
      browseMode={target.settledAt !== undefined ? "directories" : "recents"}
      directories={[project]}
      inboxThreads={threads}
      loading={false}
      selectedItemKey={target.settledAt !== undefined ? threadSummaryIdentityKey(target) : undefined}
      threads={threads}
      onBrowseModeChange={() => undefined}
      onCreateThread={done}
      onOpenLaunchpad={done}
      onSelectThread={() => undefined}
      {...(input.handlers.pin ? { onSetThreadPin: done } : {})}
      {...(input.handlers.settle ? { onSetThreadSettled: done } : {})}
      {...(input.handlers.archive ? { onArchiveThread: done } : {})}
      {...(input.handlers.create ? { onCreateSubthread: done } : {})}
      {...(input.handlers.fork ? { onForkThread: done } : {})}
      {...(input.handlers.markUnread ? { onMarkThreadUnread: done } : {})}
      {...(input.handlers.lock ? { onSetThreadLock: done } : {})}
      {...(input.handlers.continueAfter ? { onContinueAfter: () => undefined } : {})}
      {...(input.handlers.removeRemotePin ? { onRemoveRemoteThreadPin: done } : {})}
      {...(input.handlers.rename ? { onRenameThread: done } : {})}
    />,
  );
  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Menu target/ }), { clientX: 48, clientY: 64 });
  });
  const drawn = drawnMenu(screen.getByRole("menu"));
  const shape = drawn.map((part) => part.kind === "separator" ? "|" : `[${part.items.join(", ")}]`).join(" ");

  // Sections and separators alternate, starting and ending on a section.
  expect({ shape, alternates: drawn.every((part, index) => (index % 2 === 0) === (part.kind === "section")) && drawn.length % 2 === 1 })
    .toEqual({ shape, alternates: true });
  // No section is drawn empty.
  expect({ shape, empty: drawn.filter((part) => part.kind === "section" && part.items.length === 0).length })
    .toEqual({ shape, empty: 0 });
  // Settle and Archive share a section, Archive right after Settle.
  const sections = drawn.flatMap((part) => part.kind === "section" ? [part.items] : []);
  const settleAt = sections.findIndex((items) => items.some((item) => SETTLE.test(item)));
  const archiveAt = sections.findIndex((items) => items.some((item) => ARCHIVE.test(item)));
  if (settleAt >= 0 && archiveAt >= 0) {
    const items = sections[settleAt]!;
    const settle = items.findIndex((item) => SETTLE.test(item));
    expect({ shape, archiveFollowsSettle: archiveAt === settleAt && ARCHIVE.test(items[settle + 1] ?? "") })
      .toEqual({ shape, archiveFollowsSettle: true });
  }
}

const none = {
  pin: false, settle: false, archive: false, create: false, fork: false,
  markUnread: false, lock: false, continueAfter: false, removeRemotePin: false, rename: false,
};

afterEach(cleanup);

it("files Archive with Settle on this machine's row", async () => {
  // The menu put Archive at the end of the management items, eleven rows
  // below Settle, under Mark Unread and Send to Another Machine.
  await replay({ owner: "local", pinned: false, settled: false, child: false, inInbox: false,
    handlers: { ...none, pin: true, settle: true, archive: true, create: true, fork: true, markUnread: true,
      lock: true, continueAfter: true, rename: true } });
});

it("sets Settle apart from Remove from My List on a peer's row with no pin item", async () => {
  // Settle drew its leading separator only after a pin item, so a peer's
  // row without one ran Remove from My List straight into Settle.
  await replay({ owner: "peer-settle", pinned: false, settled: false, child: false, inInbox: true,
    handlers: { ...none, settle: true, removeRemotePin: true } });
});

it("offers Unsettle on a settled sub-thread inside a settled parent, and Settle on an unsettled sub-thread", async () => {
  const done = async () => undefined;
  const parent: NavigationThreadSummary = {
    id: "thread-parent", title: "Settled parent", titleSource: "explicit", source: "codex", updatedAt: 3,
    settledAt: 1, inbox: { inInbox: false }, linkedDirectories: [directory],
  };
  const settledChild: NavigationThreadSummary = {
    id: "thread-child-settled", title: "Settled child", titleSource: "explicit", source: "codex", updatedAt: 2,
    settledAt: 1, parentThreadId: "thread-parent", parentThreadBackend: "codex",
    inbox: { inInbox: false }, linkedDirectories: [directory],
  };
  const unsettledChild: NavigationThreadSummary = {
    id: "thread-child-unsettled", title: "Unsettled child", titleSource: "explicit", source: "codex", updatedAt: 1,
    parentThreadId: "thread-parent", parentThreadBackend: "codex",
    inbox: { inInbox: false }, linkedDirectories: [directory],
  };
  const threads = [parent, settledChild, unsettledChild];
  const project: NavigationDirectorySummary = {
    key: "directory:/fixture/PwrAgent", kind: "directory", label: directory.label, path: directory.path,
    threadKeys: threads.map(threadSummaryIdentityKey), needsAttentionCount: 0, latestUpdatedAt: 3, settledCollapsed: false,
  };
  render(
    <Sidebar
      backends={backends}
      browseMode="directories"
      directories={[project]}
      inboxThreads={threads}
      loading={false}
      selectedItemKey={threadSummaryIdentityKey(settledChild)}
      threads={threads}
      onBrowseModeChange={() => undefined}
      onCreateThread={done}
      onOpenLaunchpad={done}
      onSelectThread={() => undefined}
      onSetThreadSettled={done}
      onArchiveThread={done}
      onSetThreadParent={done}
    />,
  );
  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Settled child/ }), { clientX: 48, clientY: 64 });
  });
  const settledChildItems = drawnMenu(screen.getByRole("menu"))
    .flatMap((part) => part.kind === "section" ? part.items : []);
  expect(settledChildItems).toContain("Unsettle");
  expect(settledChildItems).toContain("Unlink from Parent");

  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Unsettled child/ }), { clientX: 48, clientY: 96 });
  });
  const unsettledChildItems = drawnMenu(screen.getByRole("menu"))
    .flatMap((part) => part.kind === "section" ? part.items : []);
  expect(unsettledChildItems).toContain("Settle");

  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Settled parent/ }), { clientX: 48, clientY: 32 });
  });
  const settledParentMenu = screen.getByRole("menu");
  expect(settledParentMenu.textContent).toContain("Unsettle Thread + Sub-Threads");
  expect(settledParentMenu.textContent).toContain("Unsettle 2 threads");
  cleanup();

  // Settled parent with only unsettled children shows plain "Unsettle".
  const settledParentUnsettledOnly = [parent, unsettledChild];
  const settledOnlyProject: NavigationDirectorySummary = {
    ...project,
    threadKeys: settledParentUnsettledOnly.map(threadSummaryIdentityKey),
  };
  render(
    <Sidebar
      backends={backends}
      browseMode="directories"
      directories={[settledOnlyProject]}
      inboxThreads={settledParentUnsettledOnly}
      loading={false}
      selectedItemKey={threadSummaryIdentityKey(parent)}
      threads={settledParentUnsettledOnly}
      onBrowseModeChange={() => undefined}
      onCreateThread={done}
      onOpenLaunchpad={done}
      onSelectThread={() => undefined}
      onSetThreadSettled={done}
      onArchiveThread={done}
      onSetThreadParent={done}
    />,
  );
  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Settled parent/ }), { clientX: 48, clientY: 32 });
  });
  const plainUnsettleItems = drawnMenu(screen.getByRole("menu"))
    .flatMap((part) => part.kind === "section" ? part.items : []);
  expect(plainUnsettleItems).toContain("Unsettle");
  expect(plainUnsettleItems).not.toContain("Unsettle Thread + Sub-Threads");
  cleanup();

  const unsettledParent: NavigationThreadSummary = { ...parent, title: "Unsettled parent", settledAt: undefined };
  const remoteChild: NavigationThreadSummary = {
    id: "thread-remote-child",
    title: "Remote child",
    titleSource: "explicit",
    source: "codex",
    updatedAt: 1,
    inbox: { inInbox: false },
    linkedDirectories: [directory],
    parentThreadId: parent.id,
    federation: {
      ref: { backend: "codex", target: { scope: "remote", instanceId: "peer-laptop" }, threadId: "thread-remote-child" },
      instanceLabel: "Laptop",
      peerStatus: "connected",
      capabilities: ["turn_control", "thread_navigation", THREAD_SETTLE_FEDERATION_CAPABILITY],
    },
  };
  const unsettledThreads = [unsettledParent, settledChild, unsettledChild, remoteChild];
  const unsettledProject: NavigationDirectorySummary = {
    ...project,
    threadKeys: unsettledThreads.map(threadSummaryIdentityKey),
  };
  render(
    <Sidebar
      backends={backends}
      browseMode="directories"
      directories={[unsettledProject]}
      inboxThreads={unsettledThreads}
      loading={false}
      selectedItemKey={threadSummaryIdentityKey(unsettledParent)}
      threads={unsettledThreads}
      onBrowseModeChange={() => undefined}
      onCreateThread={done}
      onOpenLaunchpad={done}
      onSelectThread={() => undefined}
      onSetThreadSettled={done}
      onArchiveThread={done}
      onSetThreadParent={done}
    />,
  );
  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Unsettled parent/ }), { clientX: 48, clientY: 32 });
  });
  const unsettledParentMenu = screen.getByRole("menu");
  // Counts only same-owner unsettled descendants (excludes settledChild and remoteChild).
  expect(unsettledParentMenu.textContent).toContain("Settle Thread + Sub-Threads");
  expect(unsettledParentMenu.textContent).toContain("Settle 2 threads");
  cleanup();

  // Local parent with only a remote sub-thread shows plain "Settle".
  const remoteOnlyThreads = [unsettledParent, remoteChild];
  const remoteOnlyProject: NavigationDirectorySummary = {
    ...project,
    threadKeys: remoteOnlyThreads.map(threadSummaryIdentityKey),
  };
  render(
    <Sidebar
      backends={backends}
      browseMode="directories"
      directories={[remoteOnlyProject]}
      inboxThreads={remoteOnlyThreads}
      loading={false}
      selectedItemKey={threadSummaryIdentityKey(unsettledParent)}
      threads={remoteOnlyThreads}
      onBrowseModeChange={() => undefined}
      onCreateThread={done}
      onOpenLaunchpad={done}
      onSelectThread={() => undefined}
      onSetThreadSettled={done}
      onArchiveThread={done}
      onSetThreadParent={done}
    />,
  );
  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Unsettled parent/ }), { clientX: 48, clientY: 32 });
  });
  const plainSettleItems = drawnMenu(screen.getByRole("menu"))
    .flatMap((part) => part.kind === "section" ? part.items : []);
  expect(plainSettleItems).toContain("Settle");
  expect(plainSettleItems).not.toContain("Settle Thread + Sub-Threads");
});

it("keeps one separator between every pair of sections, whatever the row offers", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), {
    numRuns: 5,
    examples: [[{ owner: "local", pinned: false, settled: true, child: false, inInbox: false, handlers: none }]],
  });
}, 30_000);
