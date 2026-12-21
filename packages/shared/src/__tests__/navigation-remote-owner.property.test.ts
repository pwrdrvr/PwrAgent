import fc from "fast-check";
import { expect, it } from "vitest";
import { isArchivedLinkDetail } from "../contracts/navigation";
import type {
  NavigationQueryPage,
  NavigationQueueProjection,
  NavigationRemoteOwner,
  NavigationSelectedDetailResponse,
} from "../contracts/navigation";
import {
  expandNavigationRemoteOwner,
  navigationQueryPageBudgetBytes,
  navigationQueueProjectionBudgetBytes,
  navigationRemoteOwnerBytes,
  navigationSelectedDetailBudgetBytes,
} from "../navigation-remote-owner";

const OWNER = "pwr_owner";
/** UTF-8 length counted by hand, so the module's encoder is not its own oracle. */
function bytes(value: unknown): number {
  const text = JSON.stringify(value);
  let total = text.length;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) continue;
    const next = text.charCodeAt(index + 1);
    if (unit < 0x800) {
      total += 1;
    } else if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      // A surrogate pair is two units and four bytes.
      total += 2;
      index += 1;
    } else {
      // Three bytes, including the replacement character a lone surrogate becomes.
      total += 2;
    }
  }
  return total;
}

// Any UTF-16 units, so titles include lone surrogates and astral pairs.
const text = fc.array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 40 })
  .map((units) => String.fromCharCode(...units));

/**
 * A page as an owner sends it. An owner names another instance on rows and
 * parents it holds for that instance, and never names itself.
 */
const ownerPage = fc.record({
  entries: fc.array(fc.record({
    id: fc.uuid(),
    title: text,
    foreignOwner: fc.boolean(),
    parent: fc.constantFrom("none", "own", "foreign", "detached"),
  }), { maxLength: 30 }),
  directories: fc.array(fc.record({
    key: fc.uuid(),
    label: text,
    directoryThreadsCollapsed: fc.constantFrom(undefined, true, false),
  }), { maxLength: 12 }),
  selected: fc.boolean(),
}).map(({ entries, directories, selected }): NavigationQueryPage => ({
  protocol: 2, queryKey: "q", generation: "g", ownerEpoch: "e", countsRevision: "r",
  coverage: { state: "complete" }, counts: { total: entries.length, active: 0, unread: 0, review: 0 }, complete: true,
  entries: entries.map((entry, index) => ({
    orderKey: String(index),
    row: {
      id: entry.id, source: "codex", title: entry.title,
      ref: { backend: "codex", threadId: entry.id, ...(entry.foreignOwner ? { ownerInstanceId: "pwr_other" } : {}) },
      ...(entry.parent === "detached" ? { parentThreadId: "owner-parent", settledAt: 1 } : {}),
      ...(entry.foreignOwner ? { federation: {
        instanceLabel: "Other", ref: { backend: "codex", threadId: entry.id, target: { scope: "remote", instanceId: "pwr_other" } },
      } } : {}),
    },
    placement: entry.parent === "none" ? { kind: "root" } : entry.parent === "detached" ? { kind: "root", directoryAncestors: [
      { backend: "codex", threadId: "owner-parent" }, { backend: "claude", threadId: "foreign-parent", ownerInstanceId: "pwr_other" },
    ] } : { kind: "child", parent: {
      backend: "codex", threadId: "parent", ...(entry.parent === "foreign" ? { ownerInstanceId: "pwr_other" } : {}),
    } },
  })),
  directories: directories.map(({ directoryThreadsCollapsed, ...directory }) => ({
    ...directory, ...(directoryThreadsCollapsed === undefined ? {} : { directoryThreadsCollapsed }),
  })),
  ...(selected && directories[0] ? { selectionDirectory: { key: directories[0].key, label: directories[0].label } } : {}),
}) as unknown as NavigationQueryPage);

/** A viewer's block for that page: its facts, and disclosure for some of the page's directories. */
const viewed = ownerPage.chain((page) => fc.record({
  capabilities: fc.array(fc.constantFrom("thread_navigation", "turn_control", "remote_pty"), { maxLength: 3 }),
  peerStatus: fc.constantFrom(undefined, "connected", "disconnected"),
  disclosed: fc.subarray(page.directories ?? []),
  collapsed: fc.boolean(),
}).map(({ capabilities, peerStatus, disclosed, collapsed }) => ({
  page,
  owner: {
    instanceId: OWNER, instanceLabel: "Owner / default", capabilities, peerStatus,
    ...(disclosed.length ? { directoryThreadsCollapsed: Object.fromEntries(disclosed.map(({ key }) => [key, collapsed])) } : {}),
  } as NavigationRemoteOwner,
})));

it("counts a page this instance owns as its whole serialized size", () => {
  fc.assert(fc.property(ownerPage, (page) => {
    expect(navigationQueryPageBudgetBytes(page)).toBe(bytes(page));
    expect(navigationRemoteOwnerBytes(page)).toBe(0);
    expect(expandNavigationRemoteOwner(page)).toBe(page);
  }));
});

it("charges a viewer exactly what the page cost its owner, before and after rows are filled in", () => {
  fc.assert(fc.property(viewed, ({ page, owner }) => {
    // Main retains and sends this form.
    const sent = { ...page, remoteOwner: owner };
    expect(navigationQueryPageBudgetBytes(sent)).toBe(bytes(page));
    // A window holds this form. Filling rows in records the charge; it does not change it.
    const filled = expandNavigationRemoteOwner(sent);
    expect(navigationQueryPageBudgetBytes(filled)).toBe(bytes(page));
    expect(filled.remoteOwner).toEqual({ ...owner, ownerContentBytes: bytes(page) });
    expect(navigationRemoteOwnerBytes(sent)).toBe(bytes(owner));
  }));
});

it("counts everything an owner sends, including fields a viewer would fill in", () => {
  // An owner may not hide bytes in the fields a viewer overwrites.
  fc.assert(fc.property(viewed, fc.integer({ min: 1, max: 4_000 }), ({ page, owner }, extra) => {
    const padded = { ...page, entries: page.entries.map((entry) => ({ ...entry, row: { ...entry.row,
      federation: { ...entry.row.federation, instanceLabel: "x".repeat(extra),
        ref: { backend: "codex", threadId: entry.row.id, target: { scope: "remote", instanceId: OWNER } } } } })),
    } as unknown as NavigationQueryPage;
    const sent = { ...padded, remoteOwner: owner };
    expect(navigationQueryPageBudgetBytes(sent)).toBe(bytes(padded));
    expect(navigationQueryPageBudgetBytes(expandNavigationRemoteOwner(sent))).toBe(bytes(padded));
  }));
});

it("fills every row the owner did not assign elsewhere, and leaves the others alone", () => {
  fc.assert(fc.property(viewed, ({ page, owner }) => {
    const filled = expandNavigationRemoteOwner({ ...page, remoteOwner: owner });
    expect(expandNavigationRemoteOwner(filled)).toBe(filled);
    filled.entries.forEach((entry, index) => {
      const sent = page.entries[index]!;
      if (sent.row.ref.ownerInstanceId) {
        expect(entry.row).toBe(sent.row);
      } else {
        expect(entry.row.ref.ownerInstanceId).toBe(OWNER);
        expect(entry.row.federation).toMatchObject({ instanceLabel: owner.instanceLabel,
          ref: { backend: "codex", threadId: sent.row.id, target: { scope: "remote", instanceId: OWNER } } });
        // One array for the page, not a copy per row.
        expect(entry.row.federation?.capabilities).toBe(owner.capabilities);
        expect(entry.row.federation?.peerStatus).toBe(owner.peerStatus);
      }
      if (sent.placement.kind === "root" && sent.placement.directoryAncestors) {
        expect(entry.placement).toEqual({ kind: "root", directoryAncestors: [
          { backend: "codex", threadId: "owner-parent", ownerInstanceId: OWNER },
          { backend: "claude", threadId: "foreign-parent", ownerInstanceId: "pwr_other" },
        ] });
      }
      if (sent.placement.kind === "child" && entry.placement.kind === "child") {
        expect(entry.placement.parent.ownerInstanceId).toBe(sent.placement.parent.ownerInstanceId ?? OWNER);
      }
    });
    for (const [index, directory] of (filled.directories ?? []).entries()) {
      const sent = page.directories![index]!;
      const viewer = owner.directoryThreadsCollapsed;
      expect(directory.directoryThreadsCollapsed)
        .toBe(viewer && Object.hasOwn(viewer, sent.key) ? viewer[sent.key] : sent.directoryThreadsCollapsed);
    }
  }));
});

it("distinguishes archived link facts from full detail, revision acknowledgments and pages", () => {
  const archive: NavigationSelectedDetailResponse = {
    protocol: 2, ref: { backend: "codex", threadId: "a", ownerInstanceId: OWNER },
    revision: "r", identity: "archived", readiness: "ready",
  };
  expect(isArchivedLinkDetail(archive)).toBe(true);
  expect(isArchivedLinkDetail({ ...archive, collections: [] })).toBe(false);
  expect(isArchivedLinkDetail({ ...archive, unchanged: true })).toBe(false);
  expect(isArchivedLinkDetail({ ...archive, collectionPage: {
    name: "subAgents", revision: "r", complete: true, values: { subAgents: [] },
  } })).toBe(false);
  expect(isArchivedLinkDetail({ ...archive, identity: "present" })).toBe(false);
});

it("measures remote selected detail and queue projections by their owner-authored bytes", () => {
  const detailArb = fc.record({
    id: fc.uuid(),
    title: text,
    withThread: fc.boolean(),
    capabilities: fc.array(fc.constantFrom("thread_navigation", "turn_control", "remote_pty"), { maxLength: 3 }),
    instanceLabel: text,
  });
  fc.assert(fc.property(detailArb, ({ id, title, withThread, capabilities, instanceLabel }) => {
    const ownerRef = { backend: "codex" as const, threadId: id };
    const ownerDetail: NavigationSelectedDetailResponse = {
      protocol: 2,
      ref: ownerRef,
      revision: "rev",
      readiness: "ready",
      identity: "present",
      ...(withThread ? {
        thread: {
          id,
          source: "codex",
          title,
          titleSource: "derived",
          createdAt: 1,
          updatedAt: 2,
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      } : {}),
    };
    expect(navigationSelectedDetailBudgetBytes(ownerDetail)).toBe(bytes(ownerDetail));
    const stampedDetail: NavigationSelectedDetailResponse = {
      ...ownerDetail,
      ref: { ...ownerRef, ownerInstanceId: OWNER },
      ...(ownerDetail.thread ? {
        thread: {
          ...ownerDetail.thread,
          federation: {
            instanceLabel,
            capabilities,
            peerStatus: "connected",
            ref: { target: { scope: "remote", instanceId: OWNER }, backend: "codex", threadId: id },
          },
        },
      } : {}),
    };
    expect(navigationSelectedDetailBudgetBytes(stampedDetail)).toBe(bytes(ownerDetail));

    const ownerQueue: NavigationQueueProjection = {
      protocol: 2,
      ref: ownerRef,
      revision: "q-rev",
      readiness: "ready",
      complete: true,
      entries: [{ queueEntryId: id, createdAt: 1, displayText: title, origin: "manual", position: 0 }],
    };
    expect(navigationQueueProjectionBudgetBytes(ownerQueue)).toBe(bytes(ownerQueue));
    const stampedQueue: NavigationQueueProjection = {
      ...ownerQueue,
      ref: { ...ownerRef, ownerInstanceId: OWNER },
    };
    expect(navigationQueueProjectionBudgetBytes(stampedQueue)).toBe(bytes(ownerQueue));
  }));
});
