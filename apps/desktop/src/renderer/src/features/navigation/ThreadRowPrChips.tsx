import { memo, type ComponentProps } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { PrChip } from "../pr-status/PrChip";
import { PrRollupChip } from "../pr-status/PrRollupChip";
import { useThreadPullRequestMerge } from "../pr-status/pull-request-merge-context";
import {
  canManageThreadPrWatches,
  resolvePrChipWatch,
  useThreadAutoFixRepository,
  useThreadPrWatches,
  useThreadPrWatchIndicatorsContext,
} from "../pr-watches/useThreadPrWatchIndicators";

/**
 * A sidebar row's PR chip and its watch. The watch context is read here, not
 * in the row, so a watch change re-renders these small wrappers and never a
 * memoized row body. `resolvePrChipWatch` keeps an unchanged watch's
 * identity, so the chip itself still bails out.
 */
export const ThreadRowPrChip = memo(function ThreadRowPrChip(
  props: Omit<ComponentProps<typeof PrChip>, "watch"> & { thread: NavigationThreadSummary },
) {
  const { thread, ...chip } = props;
  const watches = useThreadPrWatches(thread);
  const autoFixRepository = useThreadAutoFixRepository(thread);
  const merge = useThreadPullRequestMerge(thread);
  // The chip's own menu offers the thread's watch actions, and the card says
  // so, only where this window can run them for this thread.
  const manageWatches = canManageThreadPrWatches(useThreadPrWatchIndicatorsContext(), thread);
  return (
    <PrChip
      {...chip}
      watch={resolvePrChipWatch(watches, chip.pr, autoFixRepository)}
      stackThread={thread}
      // The row's own menu takes over where the row supplies one.
      menuThread={manageWatches ? thread : undefined}
      showStackTag
      cardActions
      merge={merge}
    />
  );
});

/** Minimal density's one PR chip, reading the watch context the same way. */
export const ThreadRowPrRollupChip = memo(function ThreadRowPrRollupChip(
  props: Omit<ComponentProps<typeof PrRollupChip>, "prWatches" | "autoFixRepository"> & {
    thread: NavigationThreadSummary;
  },
) {
  const { thread, ...chip } = props;
  const prWatches = useThreadPrWatches(thread);
  const autoFixRepository = useThreadAutoFixRepository(thread);
  const merge = useThreadPullRequestMerge(thread);
  return (
    <PrRollupChip
      {...chip}
      stackThread={thread}
      prWatches={prWatches}
      autoFixRepository={autoFixRepository}
      merge={merge}
    />
  );
});
