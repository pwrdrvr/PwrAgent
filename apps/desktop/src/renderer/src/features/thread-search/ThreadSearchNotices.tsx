import type { ReactElement, ReactNode } from "react";
import { ChevronRightIcon } from "../../icons";
import { useProviderLabelFormatter } from "../../lib/thread-provider-label";
import { hasSearchFailures, type ThreadSearchCoverage } from "./thread-search-coverage";

/** Thread reasons listed before the rest become a count. Machines are all named. */
const MAX_THREAD_REASONS = 5;

/** The key that opens the project picker in the search field. */
export function ProjectPickerKey(): ReactElement {
  return <code className="thread-search__key">@</code>;
}

function FailureDisclosure(props: {
  lead: string;
  rest: string;
  reasons: readonly { key: string; text: string }[];
  limit?: number;
}): ReactElement {
  const hidden = props.reasons.length - (props.limit ?? props.reasons.length);
  return (
    <details className="thread-search__failure">
      <summary>
        <ChevronRightIcon size={12} aria-hidden />
        <span>
          <strong>{props.lead}</strong> {props.rest}
        </span>
      </summary>
      <ul>
        {props.reasons.slice(0, props.limit).map((reason) => (
          <li key={reason.key}>{reason.text}</li>
        ))}
        {hidden > 0 ? <li>{`and ${hidden} more ${hidden === 1 ? "reason" : "reasons"}`}</li> : null}
      </ul>
    </details>
  );
}

/**
 * What the search could not check, each thing said once however many machines
 * report it. It sits after the results, so a line that arrives while machines
 * are still answering never moves a card.
 *
 * It is not a live region: its counts change as machines report. The result
 * count announces once, when the search ends, that matches may be missing.
 */
export function ThreadSearchNotices(props: {
  coverage: ThreadSearchCoverage;
  loading: boolean;
  /** The operator stopped the search, and some results had arrived. */
  stoppedWithResults: boolean;
  /** The empty state's hint already says that older messages are unread. */
  hideOlderMessages: boolean;
  /** The search already names a project, so picking one is no advice. */
  hasProject: boolean;
}): ReactElement | null {
  const formatProvider = useProviderLabelFormatter();
  const { coverage } = props;
  const { machineFailures, threadReadFailures, threadReadFailureCount } = coverage;
  // More threads are still being checked until the search ends.
  const showMessageSearchMissing = coverage.messageSearchMissing && !props.loading;
  const showOlderMessages = coverage.olderMessagesUnread && !props.loading && !props.hideOlderMessages;
  if (
    !props.stoppedWithResults
    && !hasSearchFailures(coverage)
    && !showMessageSearchMissing
    && !showOlderMessages
  ) {
    return null;
  }
  const lines: ReactNode[] = [
    props.stoppedWithResults ? (
      <p key="stopped" role="status">Search stopped. Results received so far are shown.</p>
    ) : null,
    machineFailures.length === 1 ? (
      <p key="machine">
        <strong>Couldn’t search one machine.</strong> {machineFailures[0]}
      </p>
    ) : null,
    machineFailures.length > 1 ? (
      <FailureDisclosure
        key="machines"
        lead="Couldn’t search"
        rest={`${machineFailures.length} machines.`}
        reasons={machineFailures.map((text, index) => ({ key: `${index}:${text}`, text }))}
      />
    ) : null,
    threadReadFailureCount > 0 ? (
      <FailureDisclosure
        key="threads"
        lead="Couldn’t read messages"
        limit={MAX_THREAD_REASONS}
        rest={`in ${threadReadFailureCount} ${threadReadFailureCount === 1 ? "thread" : "threads"}.`}
        reasons={threadReadFailures.map(({ backend, message, count }) => ({
          key: `${backend}:${message}`,
          text: `${formatProvider(backend, undefined)} · ${message}${count > 1 ? ` (${count} threads)` : ""}`,
        }))}
      />
    ) : null,
    showMessageSearchMissing ? (
      <p key="message-search">
        Message search wasn’t available everywhere, so some threads were checked only by title, summary, and branch.
      </p>
    ) : null,
    showOlderMessages ? (
      <p key="older">
        Some older messages weren’t checked, so matches may be missing.
        {props.hasProject ? null : (
          <> Type <ProjectPickerKey /> to pick a project and check more of its threads.</>
        )}
      </p>
    ) : null,
  ];
  return (
    <div className="thread-search__notices" role="group" aria-label="Search notes">
      {lines}
    </div>
  );
}
