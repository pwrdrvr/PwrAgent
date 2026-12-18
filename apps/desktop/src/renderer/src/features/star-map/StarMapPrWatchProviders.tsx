import { useMemo, type ReactNode } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { PullRequestMergeProvider } from "../pr-status/pull-request-merge-context";
import { useThreadPrWatchActions } from "../pr-watches/useThreadPrWatchActions";
import {
  ThreadPrWatchIndicatorsContext,
  useThreadPrWatchIndicators,
} from "../pr-watches/useThreadPrWatchIndicators";
import {
  ThreadDependencyIndicatorsContext,
  useThreadDependencyIndicators,
  useThreadDependencyIndicatorsValue,
} from "../thread-dependencies/useThreadDependencyIndicators";

/**
 * What the map's cards need to draw the sidebar's PR chip and card: the
 * watches and merge build waits that wake their threads, the actions that
 * stop and arm them, and the merge. Failures go to the map's notice stack.
 * The map has no composer, so it cannot ask an agent to watch CI, and no
 * Continue After dialog to open.
 *
 * Its own component, holding the lists, so a watch or Continue After update
 * re-renders this provider and the chips that read it, never the map that
 * passes `children` in.
 */
export function StarMapPrWatchProviders(props: {
  desktopApi: DesktopApi | undefined;
  showNotice: (notice: AppNoticeToastNotice) => void;
  /** Whether Git settings let Auto-fix run here. Undefined until they load. */
  prAutoFixAvailable?: boolean;
  children: ReactNode;
}) {
  const { desktopApi, prAutoFixAvailable } = props;
  const threadPrWatchIndicators = useThreadPrWatchIndicators(desktopApi);
  const prWatchActions = useThreadPrWatchActions(desktopApi, props.showNotice);
  const threadPrWatchContext = useMemo(
    () => ({
      byThreadKey: threadPrWatchIndicators,
      ...(prAutoFixAvailable !== undefined ? { autoFixAvailable: prAutoFixAvailable } : {}),
      ...prWatchActions,
    }),
    [threadPrWatchIndicators, prAutoFixAvailable, prWatchActions],
  );
  const threadDependencyContext = useThreadDependencyIndicatorsValue(
    useThreadDependencyIndicators(desktopApi), undefined,
  );
  return (
    <ThreadDependencyIndicatorsContext.Provider value={threadDependencyContext}>
      <ThreadPrWatchIndicatorsContext.Provider value={threadPrWatchContext}>
        <PullRequestMergeProvider desktopApi={desktopApi} showNotice={props.showNotice}>
          {props.children}
        </PullRequestMergeProvider>
      </ThreadPrWatchIndicatorsContext.Provider>
    </ThreadDependencyIndicatorsContext.Provider>
  );
}
