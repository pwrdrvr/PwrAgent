import type { NavigationQueueProjection, NavigationQueueProjectionRequest, NavigationSelectedDetailRequest, NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import type { DescribeResult } from "../../shared/pwf3-navigation";

// Only the encoder and the validating decoder can establish provenance.
// Never infer it from peer-supplied fields or transfer it to a changed payload.
export const admittedDescriptions = new WeakMap<DescribeResult, Uint8Array>();
export const admittedDetails = new WeakMap<NavigationSelectedDetailResponse, { codecBytes?: number }>();

// The owner and logical resource stay stable across revisions and pages.
// Keep every read option in the operation key, including legacy output mode.
export function detailReadKey(request: NavigationSelectedDetailRequest, connectionId?: number, inline = false, git = true) {
  const { ref, federationTarget: _owner, supportsPagedEnvironmentActionRuns: _advertised, collection, ...fields } = request;
  const operation = {
    protocol: fields.protocol, knownRevision: fields.knownRevision, lookup: fields.lookup,
    probeWorkingStates: fields.probeWorkingStates === true,
    includeWorkspaceConfiguration: fields.includeWorkspaceConfiguration === true,
    workspaceDirectoryScope: fields.workspaceDirectoryScope ?? "all",
  } satisfies Record<keyof typeof fields, unknown>;
  return {
    ref, identity: JSON.stringify([ref.backend, ref.threadId, connectionId]),
    detailResource: collection?.name === "stackLayers" ? "stackLayers" as const : undefined,
    // An unnamed collection must reach validation, never share a configuration read.
    operation: JSON.stringify([git, operation, collection ? [collection.name, collection.cursor] : null, inline]),
  };
}

export const admittedQueues = new WeakMap<NavigationQueueProjection, number>();

export function queueReadKey(request: NavigationQueueProjectionRequest, connectionId?: number, git?: boolean) {
  const { ref, federationTarget: _owner, deadlineAt: _deadline, ...fields } = request;
  const operation = {
    protocol: fields.protocol, knownRevision: fields.knownRevision, cursor: fields.cursor,
  } satisfies Record<keyof typeof fields, unknown>;
  return {
    ref, identity: JSON.stringify([ref.backend, ref.threadId, connectionId, git]),
    operation: JSON.stringify(operation),
  };
}
