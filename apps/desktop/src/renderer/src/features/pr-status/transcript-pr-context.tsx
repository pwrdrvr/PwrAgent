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
  // The thread's attached PRs: only those take its Auto-fix repository and
  // its merge, which main refuses for a PR the thread does not have.
  const attachmentsByKey = useMemo(() => prs?.length
    ? new Map(prs.map((pr) => [buildPullRequestStatusKey(pr), pr]))
    : undefined, [prs]);
  const value = useMemo(() => ({ branchDrift, watches, autoFixRepository, attachmentsByKey, merge }),
    [branchDrift, watches, autoFixRepository, attachmentsByKey, merge]);

  return <TranscriptPrContext.Provider value={value}>{props.children}</TranscriptPrContext.Provider>;
}

export function useTranscriptPrContext(pr: PrSummary, prKey: string) {
  const context = useContext(TranscriptPrContext);
  const attachment = context?.attachmentsByKey?.get(prKey);
  return {
    branchDrift: context?.branchDrift?.prKey === prKey ? context.branchDrift : undefined,
    watch: resolvePrChipWatch(context?.watches, pr,
      attachment ? context?.autoFixRepository : undefined, attachment),
    merge: attachment ? context?.merge : undefined,
  };
}
