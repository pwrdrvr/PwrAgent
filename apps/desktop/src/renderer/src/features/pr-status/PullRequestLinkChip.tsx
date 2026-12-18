import {
  forgeReferenceKey,
  parseForgeReferenceUrl,
  type ParsedForgeReference,
} from "@pwragent/shared/contracts/forge-references";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranscriptForgeReference } from "../../lib/transcript-forge-references";
import { useTranscriptPullRequestState } from "../../lib/transcript-pr-status";
import { parsePullRequestUrl, useLivePullRequestNumber } from "../../lib/pull-request-links";
import { ForgeReferenceChip } from "./ForgeReferenceChip";
import { PrChip } from "./PrChip";
import { useTranscriptPrContext } from "./transcript-pr-context";

export function PullRequestLinkChip(props: {
  pr: PrSummary;
  /** The authored link, shown if the number turns out to name nothing. */
  fallback?: ReactNode;
}) {
  const key = buildPullRequestStatusKey(props.pr);
  const [interest, setInterest] = useState({ key, seen: false, visible: false });
  const onVisibilityChange = useCallback((visible: boolean) => {
    setInterest((previous) => previous.key === key && previous.visible === visible ? previous : {
      key,
      seen: (previous.key === key && previous.seen) || visible,
      visible,
    });
  }, [key]);
  const { pr, notPullRequest } = useTranscriptPullRequestState(props.pr,
    interest.key === key ? interest : { seen: false, visible: false });
  const { branchDrift, watch, merge } = useTranscriptPrContext(pr, key);
  // GitHub numbers issues and stacks in the PR sequence, so a PR link can
  // name either. Main found that this one does: resolve it as what it is.
  const reference = notPullRequest ? parseForgeReferenceUrl(props.pr.url) : undefined;
  // The PR chip and its visibility observer are gone while the forge chip
  // stands in: stop claiming the PR is on screen, or a number that becomes a
  // PR later would poll at the focused rate.
  const handedOver = Boolean(reference);
  useEffect(() => {
    if (handedOver) onVisibilityChange(false);
  }, [handedOver, onVisibilityChange]);
  if (reference) {
    return (
      <ForgeReferenceLinkChip reference={reference} fromPullRequest>
        {props.fallback ?? (
          <a className="transcript-message__link" href={props.pr.url} onClick={(event) => {
            event.preventDefault();
            openPullRequest(props.pr.url);
          }} title={props.pr.url}>{props.pr.url}</a>
        )}
      </ForgeReferenceLinkChip>
    );
  }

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

/**
 * A transcript link to an issue or stack. Main resolves what the number is;
 * a PR answer becomes a PR chip, and a number that names nothing the viewer
 * can read keeps the authored link.
 */
export function ForgeReferenceLinkChip(props: {
  reference: ParsedForgeReference;
  /** The authored link, shown when the number names nothing. */
  children: ReactNode;
  /** Set when a PR chip handed this link over, so a PR answer cannot loop back. */
  fromPullRequest?: boolean;
}) {
  const { reference } = props;
  const key = forgeReferenceKey(reference);
  const [interest, setInterest] = useState({ key, seen: false, visible: false });
  const onVisibilityChange = useCallback((visible: boolean) => {
    setInterest((previous) => previous.key === key && previous.visible === visible ? previous : {
      key,
      seen: (previous.key === key && previous.seen) || visible,
      visible,
    });
  }, [key]);
  const resolution = useTranscriptForgeReference(reference,
    interest.key === key ? interest : { seen: false, visible: false });
  if (resolution === null || resolution?.kind === "missing") return <>{props.children}</>;
  if (resolution?.kind === "pull_request") {
    const pr = props.fromPullRequest ? undefined : parsePullRequestUrl(resolution.url);
    return pr ? <PullRequestLinkChip pr={pr} /> : <>{props.children}</>;
  }
  return (
    <ForgeReferenceChip
      reference={reference}
      resolution={resolution}
      loadingKind={reference.pathKind === "stack" ? "stack" : "issue"}
      onOpen={openPullRequest}
      onVisibilityChange={onVisibilityChange}
    />
  );
}

function openPullRequest(url: string): void {
  if (typeof window === "undefined") {
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}
