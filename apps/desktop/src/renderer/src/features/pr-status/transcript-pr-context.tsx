import { createContext, useContext, useMemo, type ReactNode } from "react";
import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  resolvePrChipWatch,
  useThreadAutoFixRepository,
  useThreadPrWatches,
  type ThreadPrWatches,
} from "../pr-watches/useThreadPrWatchIndicators";
import type { PrCardMerge } from "./PrCardActions";
import type { PrBranchDrift } from "./pr-branch-drift";
import { useThreadPullRequestMerge } from "./pull-request-merge-context";
import { useThreadPrBranchDrift } from "./thread-pr-branch-drift";

const TranscriptPrContext = createContext<{
  branchDrift?: PrBranchDrift;
  watches?: ThreadPrWatches;
  autoFixRepository?: string;
  attachmentsByKey?: ReadonlyMap<string, PrSummary>;
  /** The attached PRs' status keys, which take the thread's merge. */
  mergeableKeys?: ReadonlySet<string>;
  merge?: PrCardMerge;
} | undefined>(undefined);

export function TranscriptPrContextProvider(props: {
  thread?: NavigationThreadSummary;
  children: ReactNode;
}) {
  const prs = props.thread?.prs;
  const branchDrift = useThreadPrBranchDrift(props.thread);
  const watches = useThreadPrWatches(props.thread);
  const autoFixRepository = useThreadAutoFixRepository(props.thread);
  const merge = useThreadPullRequestMerge(props.thread);
  const attachmentsByKey = useMemo(() => autoFixRepository && prs
    ? new Map(prs.map((pr) => [buildPullRequestStatusKey(pr), pr]))
    : undefined, [autoFixRepository, prs]);
  // Only the thread's attached PRs take its merge: main refuses any other.
  // Keyed on the keys' text, not the `prs` array, which every navigation
  // snapshot rebuilds: an unchanged attachment list keeps every chip in a
  // long transcript from re-rendering.
  const attachedKeys = merge && prs?.length
    ? prs.map((pr) => buildPullRequestStatusKey(pr)).join("\n")
    : "";
  const mergeableKeys = useMemo(
    () => attachedKeys ? new Set(attachedKeys.split("\n")) : undefined,
    [attachedKeys],
  );
  const value = useMemo(() => ({ branchDrift, watches, autoFixRepository, attachmentsByKey, mergeableKeys, merge }),
    [branchDrift, watches, autoFixRepository, attachmentsByKey, mergeableKeys, merge]);

  return <TranscriptPrContext.Provider value={value}>{props.children}</TranscriptPrContext.Provider>;
}

export function useTranscriptPrContext(pr: PrSummary, prKey: string) {
  const context = useContext(TranscriptPrContext);
  const attachment = context?.attachmentsByKey?.get(prKey);
  return {
    branchDrift: context?.branchDrift?.prKey === prKey ? context.branchDrift : undefined,
    watch: resolvePrChipWatch(context?.watches, pr,
      attachment ? context?.autoFixRepository : undefined, attachment),
    merge: context?.mergeableKeys?.has(prKey) ? context.merge : undefined,
  };
}
