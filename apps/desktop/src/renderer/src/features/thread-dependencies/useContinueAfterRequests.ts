import { useMemo } from "react";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "../../lib/desktop-api";
import type { DesktopSettingsState } from "../settings/useDesktopSettings";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import type { OperatorWait } from "../operator-requests/operator-waits";
import { useOperatorRequests, type OperatorRequestsController } from "../operator-requests/useOperatorRequests";
import { useDependencyRequestNotices } from "./operator-request-waits";
import { useThreadDependencies, type ThreadDependencyIndicator } from "./useThreadDependencyIndicators";

export type OperatorQueue = OperatorRequestsController & {
  /** The same list's row chips, by thread. */
  dependencyIndicators: ReadonlyMap<string, ThreadDependencyIndicator>;
};

/**
 * The window's Continue After list and its operator queue, which the list's
 * holds on the operator join. A remote window lists its own instance's
 * waits; any other lists this machine's. Kept out of the app shell, which
 * has a bytecode budget.
 */
export function useOperatorQueue(
  desktopApi: DesktopApi | undefined,
  windowTarget: FederationTarget | undefined,
  localHealth: { instanceId?: string } | undefined,
): OperatorQueue {
  const { indicators, requests } = useThreadDependencies(desktopApi,
    windowTarget?.scope === "remote" ? windowTarget.instanceId : localHealth?.instanceId);
  const queue = useOperatorRequests(desktopApi, requests);
  return useMemo(() => ({ ...queue, dependencyIndicators: indicators }), [queue, indicators]);
}

/** The approval notices, then a notice per request the operator has not seen. */
export function useOperatorQueueNotices(
  approvalNotices: readonly AppNoticeToastNotice[],
  queue: OperatorRequestsController,
  /** Read for `general.operator_request_notices`, on until they load. */
  settings: Pick<DesktopSettingsState, "snapshot">,
  threadTitle: (threadKey: string) => string,
  open: (wait: OperatorWait) => void,
): readonly AppNoticeToastNotice[] {
  const { waits, seenKeys, ready, markSeen } = queue;
  const requests = useDependencyRequestNotices({
    waits, seenKeys, ready, enabled: settings.snapshot?.general.operatorRequestNotices?.value ?? true, threadTitle, open, markSeen,
  });
  return useMemo(() => [...approvalNotices, ...requests], [approvalNotices, requests]);
}
