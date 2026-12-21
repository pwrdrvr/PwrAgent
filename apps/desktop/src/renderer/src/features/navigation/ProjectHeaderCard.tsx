import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ProjectForgeLink } from "@pwragent/shared/contracts/project-forge-links";
import {
  BranchIcon,
  CopyIcon,
  FolderIcon,
  GitHubIcon,
  GitLabIcon,
  HandoffIcon,
  NewThreadIcon,
} from "../../icons";
import { copyText } from "../../lib/copy-text";
import { openExternalUrl } from "../../lib/open-external-url";
import {
  type BridgedHoverCard,
  cardIsBesideSidebar,
  elementRect,
  sidebarAnchorRect,
  sidebarPrCardBridge,
} from "../../lib/hover-card-bridge";
import type { NavigationDirectoryView } from "../../lib/navigation-loaded-rows";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import type { MoveProjectTarget } from "./MoveProjectDialog";
import { tildifyPath } from "../../lib/tildify-path";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import type { ConsolidatedProjectGroup } from "@pwragent/shared/federation-project-consolidation";
import {
  ConsolidatedProjectCheckouts,
  useAllMachinesViewContext,
} from "../federation/AllMachinesControls";
import type { FederationThreadTarget } from "../chrome/federation-thread-targets";
import { splitPrBranch } from "../pr-status/pr-branch-split";
import { useProjectForgeLinks } from "./project-forge-links-store";
import {
  AHEAD_ROW_TAIL_CHARS,
  projectForgeLinkState,
  projectForgeLinksTitle,
  rankProjectCardPeers,
  splitProjectPath,
} from "./project-header-card";

/** Everything a project card needs beyond its row. Read when the card shows. */
export type ProjectHeaderCardOptions = {
  /** The machine this window starts threads on: "This Mac", or a remote window's peer. */
  localLabel: string;
  /** Secondary text on the local row, such as the machine's name. */
  localDetail?: string;
  /** "Project on <machine>" in a window that fronts another machine. */
  remoteMachineLabel?: string;
  /** "Show in Finder" and the like; absent where the folder cannot be shown. */
  revealLabel?: string;
  onReveal?: (path: string, label: string) => void;
  /**
   * Opens Move / Locate Project for a local checkout (`Move…` when on disk,
   * `Locate Folder…` when missing).
   */
  onMoveProject?: (directory: MoveProjectTarget, returnFocus?: HTMLElement | null) => void;
  /**
   * Opens a forge page; the OS browser by default. The card links the
   * project's repository and, for a fork, its upstream, except in a window
   * that fronts another machine, whose checkout and remotes are not here.
   */
  onOpenForgeLink?: (url: string) => void;
  onStartLocal: (directory: NavigationDirectoryView) => void;
  peers: readonly FederationThreadTarget[];
  threads: readonly NavigationThreadSummary[];
  onStartOnPeer?: (instanceId: string, directory: NavigationDirectoryView) => void;
  /**
   * Opens the full machine menu, anchored to `anchor`. `trigger` is what the
   * card opened from: a project header, or a project index name.
   */
  onOtherMachines?: (
    directory: NavigationDirectoryView,
    anchor: HTMLElement,
    trigger?: HTMLElement,
  ) => void;
};

export type ProjectHeaderCardHandle = {
  /** Whether `directory` gets a card; read when the pointer arrives. */
  applies: (directory: NavigationDirectoryView) => boolean;
  /** The pointer entered a project header. */
  enter: (target: HTMLElement, directory: NavigationDirectoryView) => void;
  /** The pointer left a project header. */
  leave: (target: HTMLElement) => void;
  hide: () => void;
};

/**
 * How long the pointer rests on a project before its card opens. Longer than
 * a chip's tooltip: a project header is a wide target crossed on the way to
 * every thread under it, and a card that opened on each pass would be noise.
 * Once any sidebar card is up, the next header swaps at once (the bridge).
 */
export const PROJECT_CARD_HOVER_DELAY_MS = 600;

/**
 * One hover card for every project header in a list. It lives in its own
 * component so showing and hiding it re-renders only this host, never the
 * directory list. It shares the sidebar's hover-card bridge with the PR
 * cards, so at most one of them is up and a sweep swaps between them.
 */
export const ProjectHeaderCardHost = forwardRef<
  ProjectHeaderCardHandle,
  { options: ProjectHeaderCardOptions }
>(function ProjectHeaderCardHost(props, ref) {
  const optionsRef = useRef(props.options);
  optionsRef.current = props.options;
  const bridgeCardRef = useRef<BridgedHoverCard>({ hide: () => undefined });
  const tooltip = useViewportTooltip({
    className: "pr-status-card project-card",
    placement: "beside",
    getAnchorRect: sidebarAnchorRect,
    interactive: {
      onPointerEnter: () => sidebarPrCardBridge.enterCard(bridgeCardRef.current),
      onPointerLeave: () => sidebarPrCardBridge.leaveCard(bridgeCardRef.current),
    },
  });
  const hide = tooltip.hide;
  bridgeCardRef.current.hide = hide;
  bridgeCardRef.current.getRect = () => elementRect(tooltip.getElement());
  const visible = tooltip.visible;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const getElement = tooltip.getElement;
  const show = tooltip.show;
  const showAfterDelay = tooltip.showAfterDelay;
  const tooltipId = tooltip.tooltipId;
  // The trigger the card is (or will be) about. Its path and machines are
  // worth hearing, so the trigger names the card as its description while
  // it is up. Set here, not by each list, because only this host knows when
  // the card is visible and the lists must not re-render for it.
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  // The same trigger, read by the bridge: another header is a swap (`showsFor`).
  const triggerRef = useRef<HTMLElement | null>(null);
  bridgeCardRef.current.showsFor = (candidate) => triggerRef.current === candidate;
  // What the visible card renders, so a card that grows can be shown again.
  const contentRef = useRef<(() => ReactElement) | null>(null);
  const aboutTrigger = (target: HTMLElement, content: () => ReactElement): void => {
    triggerRef.current = target;
    contentRef.current = content;
    setTrigger(target);
  };
  // The tooltip measures and clamps the card when it is shown, not when its
  // own content changes. Forge links arrive after the card opens, so the card
  // is shown again with the same content to fit it back in the window.
  const relayout = useCallback((): void => {
    const target = triggerRef.current;
    const content = contentRef.current;
    if (!visibleRef.current || !target?.isConnected || !content) return;
    show(target, content());
  }, [show]);
  useEffect(() => {
    if (!visible || !trigger) return;
    trigger.setAttribute("aria-describedby", tooltipId);
    return () => trigger.removeAttribute("aria-describedby");
  }, [tooltipId, trigger, visible]);
  // A move to another header while the card is up waits here, not in the
  // tooltip's delay, which would re-anchor the visible card at once.
  const swapTimerRef = useRef<number | undefined>(undefined);
  const cancelSwap = (): void => {
    window.clearTimeout(swapTimerRef.current);
    swapTimerRef.current = undefined;
  };
  useEffect(() => {
    if (visible) return;
    window.clearTimeout(swapTimerRef.current);
    swapTimerRef.current = undefined;
  }, [visible]);
  useEffect(() => () => window.clearTimeout(swapTimerRef.current), []);

  useEffect(() => {
    const card = bridgeCardRef.current;
    if (visible) sidebarPrCardBridge.shown(card);
    else sidebarPrCardBridge.hidden(card);
  }, [visible]);
  useEffect(() => {
    const card = bridgeCardRef.current;
    return () => sidebarPrCardBridge.hidden(card);
  }, []);

  useImperativeHandle(ref, () => ({
    applies: (directory) => projectHeaderCardApplies(directory, optionsRef.current),
    enter: (target, directory) => {
      cancelSwap();
      const content = () => (
        <ProjectHeaderCard
          directory={directory}
          options={optionsRef.current}
          trigger={target}
          onDone={hide}
          onContentResize={relayout}
        />
      );
      const card = bridgeCardRef.current;
      const wait = sidebarPrCardBridge.enterTrigger(card, target, PROJECT_CARD_HOVER_DELAY_MS);
      if (wait === 0) {
        aboutTrigger(target, content);
        show(target, content());
        return;
      }
      if (visibleRef.current) {
        // Up for another header: it stays there until the pointer rests here.
        swapTimerRef.current = window.setTimeout(() => {
          swapTimerRef.current = undefined;
          // Render state lags a card that took over this frame; the bridge does not.
          if (!target.isConnected || !visibleRef.current || !sidebarPrCardBridge.isShowing(card)) return;
          aboutTrigger(target, content);
          show(target, content());
          sidebarPrCardBridge.keep(card);
        }, wait);
        return;
      }
      showAfterDelay(target, () => {
        sidebarPrCardBridge.takeOver(card);
        aboutTrigger(target, content);
        return content();
      }, wait);
    },
    leave: (target) => {
      cancelSwap();
      if (visibleRef.current && cardIsBesideSidebar(getElement(), target)) {
        sidebarPrCardBridge.leaveTrigger(bridgeCardRef.current);
        return;
      }
      hide();
    },
    hide: () => {
      cancelSwap();
      hide();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [getElement, hide, relayout, show, showAfterDelay]);

  return <>{tooltip.tooltipNode}</>;
});

/** Whether a row gets a card at all. */
export function projectHeaderCardApplies(
  directory: Pick<NavigationDirectoryView, "kind" | "path" | "localAvailability">,
  options: Pick<ProjectHeaderCardOptions, "peers" | "onStartOnPeer">,
): boolean {
  if (directory.kind === "unlinked") return false;
  if (directory.localAvailability === "unconfigured") {
    // Its only rows are other machines; with none to start on, the card
    // would be a heading over nothing.
    return options.onStartOnPeer !== undefined
      && options.peers.some((peer) => peer.availability === "available");
  }
  return Boolean(directory.path);
}

export function ProjectHeaderCard(props: {
  directory: NavigationDirectoryView;
  options: ProjectHeaderCardOptions;
  /** What the card opened from, for Other machines… to hang its menu on. */
  trigger?: HTMLElement;
  onDone: () => void;
  /** The card's height changed after it was shown. */
  onContentResize?: () => void;
}): ReactElement {
  const { directory, options, onDone } = props;
  const allMachinesCtx = useAllMachinesViewContext();
  const consolidatedGroup = "consolidatedGroup" in directory
    ? (directory.consolidatedGroup as ConsolidatedProjectGroup | undefined)
    : undefined;
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  // A peer's project with no checkout here: no path, no local row.
  const unconfigured = directory.localAvailability === "unconfigured";
  // The checkout this machine had is gone: peers still start threads, the
  // local row would fail, and the way forward is Locate Folder….
  const missing = !unconfigured && directory.gitStatus?.directoryMissing === true;
  const path = unconfigured ? undefined : directory.path;
  // A remote window's path is on the peer: the local home must not shorten it.
  const displayPath = path
    ? options.remoteMachineLabel ? path : tildifyPath(path)
    : undefined;
  const parts = displayPath ? splitProjectPath(displayPath) : undefined;
  const ahead = directory.gitStatus?.ahead ?? 0;
  // The ahead count shares the branch row, so the name's fixed tail is
  // shorter beside it: twelve wide glyphs plus the count leave no head.
  const branch = unconfigured
    ? undefined
    : splitPrBranch(directory.gitStatus?.currentBranch, ahead > 0 ? AHEAD_ROW_TAIL_CHARS : undefined);
  const { peers, more } = options.onStartOnPeer
    ? rankProjectCardPeers(options.peers, options.threads)
    : { peers: [], more: false };
  const showMore = more && Boolean(options.onOtherMachines);
  const canReveal = Boolean(path && !missing && options.revealLabel && options.onReveal);
  const canMove = Boolean(path) && directory.kind === "directory" && Boolean(options.onMoveProject);
  const openForgeLink = options.remoteMachineLabel
    ? undefined
    : options.onOpenForgeLink ?? openExternalUrl;
  const forgeLinks = useProjectForgeLinks(path && openForgeLink ? directory.key : undefined);
  // Links that arrive or change after the card is up change its height.
  const shownForgeLinks = useRef(forgeLinks);
  const onContentResizeRef = useRef(props.onContentResize);
  onContentResizeRef.current = props.onContentResize;
  useLayoutEffect(() => {
    if (shownForgeLinks.current === forgeLinks) return;
    shownForgeLinks.current = forgeLinks;
    onContentResizeRef.current?.();
  }, [forgeLinks]);

  return (
    <>
      <div className="pr-status-card__header">
        <span className={`pr-status-card__eyebrow${missing ? " project-card__eyebrow--missing" : ""}`}>
          {options.remoteMachineLabel ? `Project on ${options.remoteMachineLabel}` : "Project"}
          {missing ? " · Missing folder" : null}
        </span>
      </div>
      <div className="pr-status-card__title">
        {formatDirectoryDisplayLabel(directory) ?? directory.label}
      </div>
      {parts && displayPath ? (
        <div className={`project-card__path${missing ? " project-card__path--missing" : ""}`}>
          <span className="project-card__path-head" aria-hidden="true">{parts.head}</span>
          <span className="project-card__path-tail" aria-hidden="true">{parts.tail}</span>
          <span className="pr-status-card__branch-full">{displayPath}</span>
        </div>
      ) : null}
      {/* The checkout's branch gets the PR card's branch row: a long name
          ellipsizes mid-name inside the card instead of widening the header,
          and the ahead count never shrinks. */}
      {branch ? (
        <div className="pr-status-card__branch project-card__branch">
          <BranchIcon
            aria-hidden="true"
            className="pr-status-card__branch-icon"
            size={11}
          />
          <span aria-hidden="true" className="pr-status-card__branch-name">
            <span className="pr-status-card__branch-head">{branch.head}</span>
            <span className="pr-status-card__branch-tail">{branch.tail}</span>
          </span>
          {ahead > 0 ? (
            <span aria-hidden="true" className="project-card__branch-ahead">
              {`· ${ahead} ahead`}
            </span>
          ) : null}
          <span className="pr-status-card__branch-full">
            {ahead > 0 ? `${branch.full}, ${ahead} ahead` : branch.full}
          </span>
        </div>
      ) : null}
      {missing ? (
        <div className="project-card__missing">
          The folder isn't on {options.remoteMachineLabel ?? "this machine"} anymore.
          {peers.length > 0 ? " Threads on other machines can still start here." : null}
        </div>
      ) : null}
      {unconfigured ? (
        <div className="project-card__caption">
          Not set up on this machine. Start a thread on a machine that has it, or use Add Directory to connect it here.
        </div>
      ) : null}
      {allMachinesCtx && consolidatedGroup ? (
        <ConsolidatedProjectCheckouts
          members={consolidatedGroup.members}
          machinesById={allMachinesCtx.machinesById}
        />
      ) : null}
      {/* Pointer shortcuts, out of the Tab order like the PR card's: the
          keyboard reaches Copy Path and Show in Finder from the project's
          menu, and new threads from the header's + and its machine menu. */}
      {path ? (
        <div className="project-card__actions" aria-hidden="true">
          {missing && canMove ? (
            <button
              type="button"
              tabIndex={-1}
              className="pr-status-card__action project-card__action project-card__action--relink"
              onClick={() => {
                onDone();
                options.onMoveProject?.(directory, props.trigger);
              }}
            >
              <HandoffIcon size={13} />
              Locate Folder…
            </button>
          ) : null}
          {canReveal ? (
            <button
              type="button"
              tabIndex={-1}
              className="pr-status-card__action project-card__action"
              onClick={() => {
                onDone();
                options.onReveal?.(
                  path,
                  formatDirectoryDisplayLabel(directory) ?? directory.label,
                );
              }}
            >
              <FolderIcon size={13} />
              {options.revealLabel}
            </button>
          ) : null}
          <button
            type="button"
            tabIndex={-1}
            className="pr-status-card__action project-card__action"
            onClick={() => {
              void copyText(path).then(() => {
                setCopied(true);
                window.clearTimeout(copiedTimer.current);
                copiedTimer.current = window.setTimeout(() => setCopied(false), 1200);
              });
            }}
          >
            <CopyIcon size={13} />
            {copied ? "Copied" : "Copy Path"}
          </button>
          {!missing && canMove ? (
            <button
              type="button"
              tabIndex={-1}
              className="pr-status-card__action project-card__action"
              onClick={() => {
                onDone();
                options.onMoveProject?.(directory, props.trigger);
              }}
            >
              <HandoffIcon size={13} />
              Move…
            </button>
          ) : null}
        </div>
      ) : null}
      {forgeLinks && forgeLinks.length > 0 && openForgeLink ? (
        <ProjectForgeLinks
          links={forgeLinks}
          onOpen={(url) => {
            onDone();
            openForgeLink(url);
          }}
        />
      ) : null}
      {missing && peers.length === 0 && !showMore ? null : (
        <div className="project-card__section" aria-hidden="true">
          <span className="pr-status-card__section-title project-card__section-title">
            New thread on
          </span>
          {unconfigured || missing ? null : (
            <button
              type="button"
              tabIndex={-1}
              className="project-card__target"
              onClick={() => {
                onDone();
                options.onStartLocal(directory);
              }}
            >
              <NewThreadIcon size={14} />
              <span className="project-card__target-name">{options.localLabel}</span>
              {options.localDetail ? (
                <span className="project-card__target-state">{options.localDetail}</span>
              ) : null}
            </button>
          )}
          {peers.map((peer) => (
            <button
              key={peer.instanceId}
              type="button"
              tabIndex={-1}
              className="project-card__target"
              title={peer.shortLabel ? peer.label : undefined}
              onClick={() => {
                onDone();
                options.onStartOnPeer?.(peer.instanceId, directory);
              }}
            >
              <span className="project-card__target-dot" aria-hidden="true" />
              <span className="project-card__target-name">{peer.shortLabel ?? peer.label}</span>
            </button>
          ))}
          {showMore ? (
            <button
              type="button"
              tabIndex={-1}
              className="project-card__target project-card__target--more"
              onClick={(event) => {
                const anchor = event.currentTarget;
                options.onOtherMachines?.(directory, anchor, props.trigger);
                onDone();
              }}
            >
              <span className="project-card__target-dot project-card__target-dot--spacer" aria-hidden="true" />
              <span className="project-card__target-name">Other machines…</span>
            </button>
          ) : null}
        </div>
      )}
    </>
  );
}

/** The project's forge pages: its repository, then a fork's upstream. */
function ProjectForgeLinks(props: {
  links: readonly ProjectForgeLink[];
  onOpen: (url: string) => void;
}): ReactElement {
  return (
    <div className="project-card__section" aria-hidden="true">
      <span className="pr-status-card__section-title project-card__section-title">
        {projectForgeLinksTitle(props.links)}
      </span>
      {props.links.map((link) => {
        const state = projectForgeLinkState(link);
        return (
          <button
            key={link.url}
            type="button"
            tabIndex={-1}
            className="project-card__target"
            title={link.url}
            onClick={() => props.onOpen(link.url)}
          >
            {link.provider === "github" ? <GitHubIcon size={14} /> : <GitLabIcon size={14} />}
            <span className="project-card__target-name">{link.nameWithOwner}</span>
            {state ? <span className="project-card__target-state">{state}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

