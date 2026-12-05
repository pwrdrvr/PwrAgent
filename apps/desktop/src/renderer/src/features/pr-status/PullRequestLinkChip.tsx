import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { useCallback, useState, type ReactNode } from "react";
import { useTranscriptPullRequest } from "../../lib/transcript-pr-status";
import { useLivePullRequestNumber } from "../../lib/pull-request-links";
import { PrChip } from "./PrChip";
import { useTranscriptPrContext } from "./transcript-pr-context";

export function PullRequestLinkChip(props: { pr: PrSummary }) {
  const key = buildPullRequestStatusKey(props.pr);
  const [interest, setInterest] = useState({ key, seen: false, visible: false });
  const onVisibilityChange = useCallback((visible: boolean) => {
    setInterest((previous) => previous.key === key && previous.visible === visible ? previous : {
      key,
      seen: (previous.key === key && previous.seen) || visible,
      visible,
    });
  }, [key]);
  const pr = useTranscriptPullRequest(props.pr,
    interest.key === key ? interest : { seen: false, visible: false });
  const { branchDrift, watch, merge } = useTranscriptPrContext(pr, key);

  // The same card as the sidebar row's: Copy URL, and the merge control for
  // a PR the transcript's thread has attached.
  return (
    <PrChip
      pr={pr}
      showRepoPrefix
      branchDrift={branchDrift}
      watch={watch}
      onOpen={openPullRequest}
      onVisibilityChange={onVisibilityChange}
      cardActions
      cardPlacement="inline"
      merge={merge}
    />
  );
}

export function PullRequestNumberLinkChip(props: {
  children: ReactNode;
  number: number;
}) {
  const pr = useLivePullRequestNumber(props.number);
  return pr ? <PullRequestLinkChip pr={pr} /> : <>{props.children}</>;
}

function openPullRequest(url: string): void {
  if (typeof window === "undefined") {
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
