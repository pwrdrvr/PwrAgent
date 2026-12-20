import { NAVIGATION_QUERY_MAX_RESULT_BYTES } from "./contracts/navigation";
import type {
  NavigationQueryPage,
  NavigationQueueProjection,
  NavigationSelectedDetailResponse,
} from "./contracts/navigation";
import { buildFederatedThreadRef } from "./contracts/federation";
import { sharedNavigationThreadKeyBytes } from "./navigation-metadata-dependencies";

/**
 * What a viewer adds to a page another instance owns.
 *
 * An owner fills a page up to the result budget. The viewer knows facts the
 * owner does not: the owner's label, status and icon, the capabilities it
 * granted, and this viewer's own directory disclosure. Those facts are the
 * same for every row of the page, so they travel once, in `remoteOwner`, and
 * the owner's rows travel unchanged. A page therefore costs its viewer what
 * it cost its owner, and a page the owner could select is one the viewer can
 * hold.
 *
 * Rows are filled in from the block where they are used
 * (`expandNavigationRemoteOwner`). The budget is the size of the owner's
 * content as it arrived, which filling in records on the block
 * (`navigationQueryPageBudgetBytes`).
 */

/** The most a viewer's block may hold, separate from the owner's page budget. */
export const NAVIGATION_REMOTE_OWNER_MAX_BYTES = 32 * 1024;

// Node, Electron and browsers all provide it. This package compiles without
// their library types, so it is named here.
declare const TextEncoder: new () => { encode(text: string): { byteLength: number } };

/** UTF-8 length of the JSON: one serialization and one encode per page. */
function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/** Native pages reserve metadata inside the frame, legacy pages outside the JSON ceiling. */
export function navigationPageFits(page: NavigationQueryPage, bytes: number, legacyLimit = NAVIGATION_QUERY_MAX_RESULT_BYTES) {
  return page.remoteOwner?.codecBytes === undefined ? bytes <= legacyLimit
    : Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 256 * 1024 && bytes === page.remoteOwner.codecBytes;
}

/** Bytes of the viewer's block. Zero for a page this instance owns. */
export function navigationRemoteOwnerBytes(page: NavigationQueryPage): number {
  return page.remoteOwner ? jsonBytes(page.remoteOwner) : 0;
}

/**
 * Fill each row with its owner's identity and the viewer's facts.
 *
 * A row another owner already claims keeps that owner. The result keeps
 * `remoteOwner` and records on it what the owner's content measured, because
 * that cannot be recovered once rows are filled in. A page that carries the
 * record is already filled in and is returned as it is.
 */
export function expandNavigationRemoteOwner(page: NavigationQueryPage): NavigationQueryPage {
  if (!page.remoteOwner || page.remoteOwner.ownerContentBytes !== undefined) return page;
  const owner = { ...page.remoteOwner, ownerContentBytes: page.windowPagePatch?.ownerContentBytes ?? navigationQueryPageBudgetBytes(page) };
  const collapsed = owner.directoryThreadsCollapsed;
  const settledCollapsed = owner.settledCollapsed;
  const snoozedCollapsed = owner.snoozedCollapsed;
  const disclose = <T extends { key: string; directoryThreadsCollapsed?: boolean; settledCollapsed?: boolean; snoozedCollapsed?: boolean }>(directory: T): T => {
    let next = directory;
    if (collapsed && Object.hasOwn(collapsed, directory.key)) next = { ...next, directoryThreadsCollapsed: collapsed[directory.key] };
    if (settledCollapsed && Object.hasOwn(settledCollapsed, directory.key)) next = { ...next, settledCollapsed: settledCollapsed[directory.key] };
    if (snoozedCollapsed && Object.hasOwn(snoozedCollapsed, directory.key)) next = { ...next, snoozedCollapsed: snoozedCollapsed[directory.key] };
    return next;
  };
  return {
    ...page,
    remoteOwner: owner,
    ...(page.directories ? { directories: page.directories.map(disclose) } : {}),
    ...(page.selectionDirectory ? { selectionDirectory: disclose(page.selectionDirectory) } : {}),
    entries: page.entries.map((entry) => {
      let placement = entry.placement.kind === "child"
        && !entry.placement.parent.ownerInstanceId
        ? { ...entry.placement, parent: {
          ...entry.placement.parent, ownerInstanceId: owner.instanceId,
        } }
        : entry.placement;
      if (placement.kind === "root" && placement.directoryAncestors?.some((ref) => !ref.ownerInstanceId)) {
        placement = { ...placement, directoryAncestors: placement.directoryAncestors.map((ref) =>
          ref.ownerInstanceId ? ref : { ...ref, ownerInstanceId: owner.instanceId }) };
      }
      if (entry.row.ref.ownerInstanceId && entry.row.ref.ownerInstanceId !== owner.instanceId) {
        return placement === entry.placement ? entry : { ...entry, placement };
      }
      const ref = buildFederatedThreadRef({
        backend: entry.row.source,
        instanceId: owner.instanceId,
        threadId: entry.row.id,
      });
      return {
        ...entry,
        placement,
        row: {
          ...entry.row,
          ref: {
            ...entry.row.ref,
            ownerInstanceId: owner.instanceId,
          },
          federation: {
            ...entry.row.federation,
            instanceLabel: owner.instanceLabel,
            ref,
            // One array for the whole page: a filled row costs no copy of it.
            ...(owner.capabilities ? { capabilities: owner.capabilities } : {}),
            ...(owner.peerStatus ? { peerStatus: owner.peerStatus } : {}),
            celestialIcon: owner.celestialIcon,
          },
        },
      };
    }),
  };
}

/**
 * Bytes this page counts against the result budget: the owner's own content.
 *
 * For a page this instance owns, that is the whole page. For another owner's
 * page it is the page without the viewer's block, measured as it arrived:
 * exactly what its owner measured. Once rows are filled in, it is the
 * measurement taken at that moment.
 */
export function navigationQueryPageBudgetBytes(page: NavigationQueryPage): number {
  if (!page.remoteOwner) {
    const proof = page.metadataDependencies;
    if (proof) {
      const bytes = sharedNavigationThreadKeyBytes(proof.threadKeys);
      if (bytes !== undefined) return bytes - 2 + jsonBytes({ ...page, metadataDependencies: { ...proof, threadKeys: [] } });
    }
    return jsonBytes(page);
  }
  if (page.remoteOwner.ownerContentBytes !== undefined) return page.remoteOwner.ownerContentBytes;
  if (page.remoteOwner.codecBytes !== undefined) return page.remoteOwner.codecBytes;
  const { remoteOwner: _block, ...content } = page;
  return jsonBytes(content);
}

/**
 * Bytes a selected-thread detail response counts against the result budget:
 * the owner's own content, without the `ref.ownerInstanceId` and
 * `thread.federation` fields a viewer stamps onto a remote owner's reply.
 *
 * Callers receiving a remote reply still check the raw owner payload before
 * stamping so an owner cannot hide bytes inside fields the viewer overwrites.
 */
export function navigationSelectedDetailBudgetBytes(detail: NavigationSelectedDetailResponse): number {
  if (!detail.ref.ownerInstanceId) return jsonBytes(detail);
  if (detail.codecBytes !== undefined) return detail.codecBytes;
  const { ownerInstanceId: _ownerInstanceId, ...ownerRef } = detail.ref;
  if (detail.thread?.federation !== undefined) {
    const { federation: _federation, ...ownerThread } = detail.thread;
    return jsonBytes({ ...detail, ref: ownerRef, thread: ownerThread });
  }
  return jsonBytes({ ...detail, ref: ownerRef });
}

/**
 * Bytes a queue projection page counts against the result budget: the owner's
 * own content, without the `ref.ownerInstanceId` a viewer stamps onto a remote
 * owner's reply.
 */
export function navigationQueueProjectionBudgetBytes(queue: NavigationQueueProjection): number {
  if (queue.codecBytes !== undefined) return queue.codecBytes;
  if (!queue.ref.ownerInstanceId) return jsonBytes(queue);
  const { ownerInstanceId: _ownerInstanceId, ...ownerRef } = queue.ref;
  return jsonBytes({ ...queue, ref: ownerRef });
}
