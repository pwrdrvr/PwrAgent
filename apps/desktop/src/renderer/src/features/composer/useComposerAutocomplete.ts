import { useCallback, useEffect, useMemo, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadJumpCandidate } from "@pwragent/shared/thread-jump-match";
import { readRendererFederationTarget } from "../../lib/federation-window";
import {
  buildHashReferenceOptions,
  hashReferenceOptionKey,
  type HashReferenceOption,
} from "../../lib/hash-references";
import {
  observeHashReferencePullRequests,
  useHashReferencePreferences,
  type HashReferenceNumericOrder,
} from "../../lib/hash-reference-preferences";
import { resolveComposerAutocompleteProjection } from "./composer-autocomplete-projection";

export function useComposerHashReferences(params: {
  currentThread?: ThreadJumpCandidate;
  loadedThreads?: readonly NavigationThreadSummary[];
  localThreads: readonly ThreadJumpCandidate[];
  localSettledQuery?: string;
  query?: string;
  remoteThreads: readonly ThreadJumpCandidate[];
  remoteSettledQuery: string;
}) {
  const {
    numericOrder,
    hasSeenPullRequests,
    setNumericOrder,
  } = useHashReferencePreferences();
  useEffect(() => {
    if (hasSeenPullRequests) return;
    observeHashReferencePullRequests([
      params.currentThread,
      ...(params.loadedThreads ?? []),
      ...params.localThreads,
      ...params.remoteThreads,
    ]);
  }, [
    hasSeenPullRequests,
    params.currentThread,
    params.loadedThreads,
    params.localThreads,
    params.remoteThreads,
  ]);

  const viewerInstanceId = readRendererFederationTarget()?.instanceId;
  const options = useMemo(() => {
    if (params.query === undefined) {
      return [];
    }
    return buildHashReferenceOptions({
      currentThread: params.currentThread,
      loadedThreads: params.loadedThreads,
      viewerInstanceId,
      localThreads: params.localThreads,
      localOwnerMatched: params.localSettledQuery === params.query.trim().toLowerCase(),
      numericOrder,
      query: params.query,
      remoteThreads: params.remoteThreads,
      remoteOwnerMatched: params.remoteSettledQuery === params.query.trim(),
    });
  }, [
    numericOrder,
    params.currentThread,
    params.loadedThreads,
    params.localSettledQuery,
    params.localThreads,
    params.query,
    params.remoteSettledQuery,
    params.remoteThreads,
    viewerInstanceId,
  ]);

  return {
    hasSeenPullRequests,
    numericOrder,
    options,
    setNumericOrder,
  };
}

type ComposerAutocompleteInput = Omit<Parameters<typeof resolveComposerAutocompleteProjection>[0],
  "activeHashReferenceIndex" | "hashReferenceCount"> & {
  composerScopeKey: string;
  hashReferenceNumericOrder?: HashReferenceNumericOrder;
  hashReferenceOptions: readonly HashReferenceOption[];
};

export function useComposerAutocomplete({
  composerScopeKey,
  hashReferenceNumericOrder,
  hashReferenceOptions,
  ...input
}: ComposerAutocompleteInput) {
  const hashReferenceOptionKeys = useMemo(() => hashReferenceOptions.map(hashReferenceOptionKey), [hashReferenceOptions]);
  const query = input.hashReferenceTrigger?.query;
  const scope = query === undefined
    ? undefined
    : JSON.stringify([composerScopeKey, query, hashReferenceNumericOrder ?? ""]);
  const [selection, setSelection] = useState<{ scope: string; key: string }>();
  const selectedKey = selection?.scope === scope ? selection?.key : undefined;
  const activeHashReferenceIndex = selectedKey === undefined
    ? 0 : Math.max(0, hashReferenceOptionKeys.indexOf(selectedKey));
  const projection = resolveComposerAutocompleteProjection({
    ...input,
    activeHashReferenceIndex,
    hashReferenceCount: hashReferenceOptions.length,
  });

  // Remember the initial highlight too. A late result can reorder the list
  // before the operator moves the highlight or accepts it with Enter or Tab.
  const visibleKey = projection.autocompleteKind === "hash-references"
    ? hashReferenceOptionKeys[activeHashReferenceIndex] : undefined;
  if (visibleKey !== selection?.key || (visibleKey !== undefined && selection?.scope !== scope)) {
    setSelection(visibleKey !== undefined && scope !== undefined ? { scope, key: visibleKey } : undefined);
  }

  const clearHashReferenceSelection = useCallback(() => setSelection(undefined), []);
  const selectHashReferenceOption = (index: number): void => {
    const key = hashReferenceOptionKeys[index];
    if (key !== undefined && key !== selectedKey && scope !== undefined) {
      setSelection({ scope, key });
    }
  };

  return {
    ...projection,
    activeHashReferenceIndex,
    clearHashReferenceSelection,
    hashReferenceOptionKeys,
    selectHashReferenceOption,
  };
}
