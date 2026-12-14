import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  type NavigationQueryPage,
} from "@pwragent/shared/contracts/navigation";
import { NavigationQueryError, NavigationQueryStore } from "../app-server/navigation-query-store";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { FederationNavigationUpgradeRequiredError } from "../federation/federation-runtime";
import {
  applyNavigationPage,
  beginNavigationPageRead,
  createNavigationPageState,
  navigationPageErrorCopy,
  navigationPageErrorKind,
  type NavigationPageErrorKind,
} from "../../renderer/src/lib/navigation-query-state";
import { resolveNavigationReadErrorNotices } from "../../renderer/src/features/notifications/navigation-read-error-notice";

type TransportWrapper =
  | "raw-error"
  | "message"
  | "electron-ipc"
  | "federation-handler-failed"
  | "federation-plus-electron";

function wrapError(error: Error, wrapper: TransportWrapper): string | Error {
  switch (wrapper) {
    case "raw-error":
      return error;
    case "message":
      return error.message;
    case "electron-ipc":
      return `Error invoking remote method 'owner:request': ${error.name}: ${error.message}`;
    case "federation-handler-failed":
      return `handler_failed: ${error.message}`;
    case "federation-plus-electron":
      return `Error invoking remote method 'owner:request': Error: handler_failed: ${error.message}`;
  }
}

function asMessage(wrapped: string | Error): string {
  return typeof wrapped === "string" ? wrapped : wrapped.message;
}

const ALL_WRAPPERS: readonly TransportWrapper[] = [
  "raw-error",
  "message",
  "electron-ipc",
  "federation-handler-failed",
  "federation-plus-electron",
];

describe("navigation error classification against real producers", () => {
  it("classifies FederationNavigationUpgradeRequiredError as owner-upgrade for arbitrary peer labels across all wrappers", () => {
    const labelArb = fc.oneof(
      fc.string({ minLength: 1, maxLength: 60 }).filter((s) => !s.includes("\r") && !s.includes("\n")),
      fc.constantFrom(
        "Harold-MBP-M5-Max",
        "Unknown peer",
        "Office (Linux)",
        "Upgrade this instance",
        "retained budget host",
        "Target federation peer is not connected.",
        "FEDERATION_PEER_UNAVAILABLE",
        "Federation peer alpha is not connected.",
      ),
    );
    fc.assert(
      fc.property(
        labelArb,
        fc.constantFrom(...ALL_WRAPPERS),
        (label, wrapper) => {
          const error = new FederationNavigationUpgradeRequiredError(label);
          const wrapped = wrapError(error, wrapper);
          expect(navigationPageErrorKind(wrapped)).toBe("owner-upgrade");
          expect(navigationPageErrorCopy(wrapped)).toBe("Update the other instance to see these threads.");
          const notices = resolveNavigationReadErrorNotices({
            pageErrors: [{ instanceId: "peer-1", error: asMessage(wrapped) }],
            instances: [{ instanceId: "peer-1", label }],
          });
          expect(notices).toHaveLength(1);
          expect(notices[0]?.id).toBe("navigation-read-error:owner-upgrade");
        },
      ),
      { numRuns: 40 },
    );
  });

  it("classifies real owner, pool, and store retained-budget errors as page-budget across all wrappers", () => {
    const realBudgetErrors: Error[] = [
      // packages/owner-core/src/navigation-query-store.ts
      new NavigationQueryError("navigation_busy", "Navigation query exceeds the process retained-memory budget."),
      new NavigationQueryError("navigation_busy", "Attention metadata exceeds its retained budget."),
      // Legacy / remote pool retained budget
      new NavigationQueryError("navigation_busy", "Navigation page pool exceeds its retained budget."),
      // apps/desktop/src/renderer/src/lib/navigation-window-queries.ts
      new Error("Navigation retained-page budget reached. Collapse a directory or change lens to release pages."),
      // apps/desktop/src/renderer/src/lib/useNavigationSelectedDetail.ts & navigation-action-authority.ts
      new Error("Selected history metadata exceeds its retained budget."),
      new Error("Workspace directory collection exceeds its retained budget."),
      new Error("Thread action collection exceeds its retained budget."),
      new Error("Pull request attachments exceed the retained budget."),
      new Error("Messaging browser pages exceed the retained-memory budget. Narrow the search and try again."),
    ];

    for (const error of realBudgetErrors) {
      for (const wrapper of ALL_WRAPPERS) {
        const wrapped = wrapError(error, wrapper);
        expect(navigationPageErrorKind(wrapped)).toBe("page-budget");
        expect(navigationPageErrorCopy(wrapped)).toBe(
          "Too many thread lists are open. Collapse a directory to load more.",
        );
        const [notice] = resolveNavigationReadErrorNotices({
          pageErrors: [{ error: asMessage(wrapped) }],
        });
        expect(notice?.id).toBe("navigation-read-error:page-budget");
      }
    }
  });

  it("classifies real navigation_item_too_large throws from NavigationQueryPool and NavigationQueryStore as item-too-large", async () => {
    const pool = new NavigationQueryPool({ onDiagnosticWarning: () => {} });
    const oversizedPage: NavigationQueryPage = {
      protocol: 2,
      queryKey: "lens:inbox",
      generation: "g1",
      ownerEpoch: "e1",
      countsRevision: "r1",
      coverage: { state: "complete" },
      counts: { total: 1, active: 0, unread: 0, review: 0 },
      entries: [{
        orderKey: "0",
        placement: { kind: "root" },
        row: {
          id: "huge",
          source: "codex",
          ref: { backend: "codex", threadId: "huge" },
          rowRevision: "rev",
          ordinaryChildCount: 0,
          nativeSubAgentGroupPresent: false,
          queueCount: 0,
          queueState: "ready",
          title: "x".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES + 1024),
          titleSource: "explicit",
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
      }],
      complete: true,
    };

    const poolError = await pool.read({
      consumerId: "c-oversized",
      request: { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } },
      load: async () => oversizedPage,
    }).then(() => undefined, (error: unknown) => error);
    pool.release("c-oversized");
    expect(poolError).toBeInstanceOf(NavigationQueryError);

    const store = new NavigationQueryStore();
    const storeError = await store.readPage({
      scopeKey: "local",
      request: { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } },
      loadIndex: async () => ({
        directories: [],
        threads: [{
          id: "huge-thread",
          source: "codex",
          title: "y".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES + 1024),
          titleSource: "explicit",
          linkedDirectories: [],
          inbox: { inInbox: true },
        }],
      }),
    }).then(() => undefined, (error: unknown) => error);
    expect(storeError).toBeInstanceOf(NavigationQueryError);

    const itemTooLargeErrors: Error[] = [
      poolError as Error,
      storeError as Error,
      new NavigationQueryError("navigation_item_too_large", "Selected thread detail exceeds the result budget (300000 bytes, limit 258048 bytes)."),
      new NavigationQueryError("navigation_item_too_large", "One selected collection record exceeds the result budget."),
      new NavigationQueryError("navigation_item_too_large", "Selected launchpad configuration exceeds the bounded detail budget."),
      new NavigationQueryError("navigation_item_too_large", "Thread link facts exceed the bounded detail budget."),
      Object.assign(new Error("[navigation_item_too_large] Navigation page exceeds the bounded response size."), {
        code: "navigation_item_too_large",
      }),
    ];

    for (const error of itemTooLargeErrors) {
      for (const wrapper of ALL_WRAPPERS) {
        const wrapped = wrapError(error, wrapper);
        expect(navigationPageErrorKind(wrapped)).toBe("item-too-large");
        const copy = navigationPageErrorCopy(wrapped);
        expect(copy).toBeTruthy();
        expect(copy).not.toContain("navigation_item_too_large");
        expect(copy).not.toContain("Error invoking remote method");
        const [notice] = resolveNavigationReadErrorNotices({
          pageErrors: [{ error: asMessage(wrapped) }],
        });
        expect(notice?.id).toBe("navigation-read-error:item-too-large");
      }
    }
  });

  it("classifies all live owner-upgrade and viewer-upgrade error producers accurately", () => {
    // Capture a real throw from applyNavigationPage with protocol 1.
    const state = beginNavigationPageRead(createNavigationPageState({
      protocol: 2,
      consumer: "main-sidebar",
      query: { kind: "lens", lens: "inbox" },
    }));
    let protocolMismatchError: Error | undefined;
    try {
      applyNavigationPage({
        state,
        sequence: state.pendingSequence,
        page: {
          protocol: 1 as unknown as 2,
          queryKey: "inbox",
          generation: "g",
          ownerEpoch: "e",
          countsRevision: "r",
          coverage: { state: "complete" },
          counts: { total: 0, active: 0, unread: 0, review: 0 },
          entries: [],
          complete: true,
        },
      });
    } catch (error) {
      protocolMismatchError = error as Error;
    }
    expect(protocolMismatchError).toBeInstanceOf(Error);

    const cases: Array<[NavigationPageErrorKind, Error]> = [
      ["owner-upgrade", protocolMismatchError!],
      ["owner-upgrade", new FederationNavigationUpgradeRequiredError("Studio")],
      ["owner-upgrade", new Error("Bounded pinned-thread navigation is unavailable. Upgrade the peer PwrAgent instance to navigation query protocol 2.")],
      ["owner-upgrade", new Error("Bounded project navigation is unavailable. Upgrade the owner PwrAgent instance to use navigation query protocol 2.")],
      ["owner-upgrade", new Error("Exact archived-thread lookup is unavailable. Upgrade the owner PwrAgent instance before resolving archived threads.")],
      ["owner-upgrade", new Error("navigation_upgrade_required: Upgrade this PwrAgent peer and its gateways: bounded peer-directory paging is required.")],
      ["owner-upgrade", new Error("The owner is missing model inventory support. Upgrade that instance.")],
      ["owner-upgrade", new Error("Upgrade this owner to support bounded messaging pages.")],
      ["viewer-upgrade", new Error("Navigation query protocol 2 is required. Upgrade this instance.")],
      ["viewer-upgrade", new NavigationQueryError("navigation_item_too_large", "Upgrade the viewer to load environment action output in pages. Inline thread detail exceeds the result budget.")],
      ["viewer-upgrade", new Error("Full navigation snapshots are retired. Upgrade this window and its owning instance to navigation query protocol 2.")],
      ["viewer-upgrade", new Error("This alpha navigation snapshot protocol is no longer supported. Upgrade the requesting PwrAgent instance to use bounded navigation query protocol 2.")],
      ["viewer-upgrade", new Error("This instance does not support project card pages. Upgrade it to continue browsing Star Map.")],
      // Non-budget busy contention must remain read-failed (and delayed notice), never page-budget or item-too-large.
      ["read-failed", new NavigationQueryError("navigation_busy", "Navigation demand budget is occupied.")],
      ["read-failed", new NavigationQueryError("navigation_busy", "Navigation read cancelled or its deadline expired.")],
      ["read-failed", new NavigationQueryError("navigation_busy", "Navigation read deadline expired.")],
    ];

    for (const [expectedKind, error] of cases) {
      for (const wrapper of ALL_WRAPPERS) {
        const wrapped = wrapError(error, wrapper);
        expect(navigationPageErrorKind(wrapped)).toBe(expectedKind);
      }
    }

    // Offline peer errors remain suppressed (undefined) even if the peer's
    // display label quotes an upgrade or budget phrase.
    const offlineAdversarial = [
      new Error("Federation peer “does not support bounded navigation reads. Upgrade that peer” is not connected."),
      new Error("Federation peer “retained budget host” disconnected."),
      Object.assign(new Error("Target federation peer is not connected."), { code: "FEDERATION_PEER_UNAVAILABLE" }),
    ];
    for (const error of offlineAdversarial) {
      for (const wrapper of ALL_WRAPPERS) {
        expect(navigationPageErrorKind(wrapError(error, wrapper))).toBeUndefined();
      }
    }
  });
});
