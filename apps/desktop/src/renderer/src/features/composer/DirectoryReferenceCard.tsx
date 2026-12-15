import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import type { NavigationDirectorySummary } from "@pwragent/shared/contracts/navigation";
import type { NavigationDirectoryView } from "../../lib/navigation-loaded-rows";
import {
  AlertCircleIcon,
  BranchIcon,
  CheckIcon,
  CopyIcon,
  FolderIcon,
  GitHubIcon,
  GitLabIcon,
  HandoffIcon,
} from "../../icons";
import { copyText } from "../../lib/copy-text";
import { getDesktopApi, type DesktopApi } from "../../lib/desktop-api";
import { normalizeDirectoryReferencePath } from "../../lib/directory-references";
import { PathWrappingText } from "../../lib/path-wrapping-text";
import { tildifyPath } from "../../lib/tildify-path";

const CARD_OPEN_DELAY_MS = 300;
/** Long enough to cross the gap from the chip into the card. */
const CARD_CLOSE_GRACE_MS = 160;
const CARD_GAP_PX = 6;
const VIEWPORT_PADDING_PX = 8;
const COPIED_FEEDBACK_MS = 1500;

/** What the card reads from a project row: a Directories row or a summary. */
export type ReferencedDirectory = Pick<
  NavigationDirectorySummary | NavigationDirectoryView,
  "key" | "kind" | "label" | "path" | "repositoryKey" | "gitStatus"
>;

/** What a folder chip or pill knows about the folder it names. */
export type DirectoryReferenceTarget = {
  path: string;
  label: string;
  /** The parent folders that tell it from a same-named reference. */
  hint?: string;
  /** The project row, when the folder is one; looked up by path otherwise. */
  directory?: ReferencedDirectory;
};

type ResolvedTarget = DirectoryReferenceTarget & {
  repositoryKey?: string;
  missing: boolean;
};

type CardState = {
  anchor: HTMLElement;
  target: ResolvedTarget;
  left?: number;
  top?: number;
  /** Set when the keyboard opened the card: focus goes back here. */
  returnFocus?: HTMLElement;
};

export type DirectoryReferenceCardController = {
  /** The pointer entered a chip or pill. Tiptap chips hand over their DOM. */
  hoverAnchor: (target: DirectoryReferenceTarget, anchor: HTMLElement) => void;
  leaveAnchor: () => void;
  /**
   * A pill was pressed: open with focus on the card's first action, or close
   * a card this pill already opened that way.
   */
  toggleFromPress: (target: DirectoryReferenceTarget, anchor: HTMLElement) => void;
  /** The card's id while it is about `path`, for the pill's `aria-describedby`. */
  describedBy: (path: string) => string | undefined;
  /** Whether the card is open about `path`, for the pill's `aria-expanded`. */
  isOpenFor: (path: string) => boolean;
  close: () => void;
  /** The portal. Render it once. */
  cardNode: ReactNode;
};

/** The project row a referenced path names, matched as the draft matches it. */
export function findReferencedDirectory(
  path: string,
  directories: readonly ReferencedDirectory[] | undefined,
): ReferencedDirectory | undefined {
  if (!directories?.length) return undefined;
  const wanted = normalizeDirectoryReferencePath(path);
  return directories.find((directory) =>
    directory.kind !== "unlinked"
    && directory.path !== undefined
    && normalizeDirectoryReferencePath(directory.path) === wanted);
}

export function isDirectoryMissing(
  directory: Pick<ReferencedDirectory, "gitStatus"> | undefined,
): boolean {
  return directory?.gitStatus?.directoryMissing === true;
}

function resolveTarget(
  target: DirectoryReferenceTarget,
  directories: readonly ReferencedDirectory[] | undefined,
): ResolvedTarget {
  const directory = target.directory ?? findReferencedDirectory(target.path, directories);
  const repositoryKey = directory?.gitStatus?.originRepository ?? directory?.repositoryKey;
  return {
    ...target,
    ...(directory ? { directory } : {}),
    ...(repositoryKey ? { repositoryKey } : {}),
    missing: isDirectoryMissing(directory),
  };
}

/**
 * The hover card behind a referenced folder: an `@directory` chip in the
 * composer's editor, or a folder pill under it. It names the project, shows
 * the whole path and its repository, and offers Copy Path and Show in Finder,
 * or Move or Relink… when the folder is gone from disk.
 *
 * Like the skill origin card, it stays open while the pointer travels from
 * the chip into it, closes on Escape before anything under it does, and keeps
 * the composer's caret through a press inside it.
 */
export function useDirectoryReferenceCard(options: {
  directories?: readonly ReferencedDirectory[];
  desktopApi?: Pick<DesktopApi, "copyText">;
  /** "Show in Finder" and the like; absent where the folder cannot be shown. */
  revealLabel?: string;
  onReveal?: (path: string, label: string) => void;
  /** Opens Move or Relink Project for a project row. */
  onMoveProject?: (directory: ReferencedDirectory, returnFocus?: HTMLElement | null) => void;
} = {}): DirectoryReferenceCardController {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const desktopApi = options.desktopApi ?? getDesktopApi();
  const cardRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const cardPointerHeldRef = useRef(false);
  const copiedTimerRef = useRef<number | null>(null);
  const [state, setState] = useState<CardState | undefined>(undefined);
  const stateRef = useRef<CardState | undefined>(undefined);
  const [copiedPath, setCopiedPath] = useState<string | undefined>(undefined);
  const cardId = useId();

  const commitState = useCallback((next: CardState | undefined) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const clearTimer = useCallback((timerRef: { current: number | null }) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    clearTimer(openTimerRef);
    clearTimer(closeTimerRef);
    cardPointerHeldRef.current = false;
    if (stateRef.current) {
      commitState(undefined);
    }
  }, [clearTimer, commitState]);

  const scheduleClose = useCallback(() => {
    if (stateRef.current?.returnFocus) return;
    clearTimer(openTimerRef);
    clearTimer(closeTimerRef);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      cardPointerHeldRef.current = false;
      if (!cardRef.current?.contains(document.activeElement)) commitState(undefined);
    }, CARD_CLOSE_GRACE_MS);
  }, [clearTimer, commitState]);

  const hoverAnchor = useCallback<DirectoryReferenceCardController["hoverAnchor"]>(
    (target, anchor) => {
      if (!target.path.trim()) return;
      clearTimer(closeTimerRef);
      clearTimer(openTimerRef);
      const current = stateRef.current;
      if (current?.returnFocus || current?.anchor === anchor) return;
      const next: CardState = {
        anchor,
        target: resolveTarget(target, optionsRef.current.directories),
      };
      // Moving between chips while a card is up swaps it at once; only the
      // first card waits.
      if (current) {
        cardPointerHeldRef.current = false;
        commitState(next);
        return;
      }
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        commitState(next);
      }, CARD_OPEN_DELAY_MS);
    },
    [clearTimer, commitState],
  );

  const toggleFromPress = useCallback<DirectoryReferenceCardController["toggleFromPress"]>(
    (target, anchor) => {
      clearTimer(openTimerRef);
      clearTimer(closeTimerRef);
      const current = stateRef.current;
      if (current?.anchor === anchor && current.returnFocus) {
        close();
        anchor.focus();
        return;
      }
      commitState({
        anchor,
        target: resolveTarget(target, optionsRef.current.directories),
        returnFocus: anchor,
      });
    },
    [clearTimer, close, commitState],
  );

  // Below the anchor, or above when the viewport has no room. Measured after
  // the first paint, which renders hidden for exactly that reason.
  useLayoutEffect(() => {
    if (!state || state.left !== undefined) return;
    const card = cardRef.current;
    if (!card) return;
    const anchorRect = state.anchor.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const maxLeft = window.innerWidth - VIEWPORT_PADDING_PX - cardRect.width;
    const left = Math.max(VIEWPORT_PADDING_PX, Math.min(anchorRect.left, maxLeft));
    const below = anchorRect.bottom + CARD_GAP_PX;
    const above = anchorRect.top - CARD_GAP_PX - cardRect.height;
    const fitsBelow = below + cardRect.height <= window.innerHeight - VIEWPORT_PADDING_PX;
    const top = fitsBelow || above < VIEWPORT_PADDING_PX ? below : above;
    commitState({ ...state, left, top });
  }, [commitState, state]);

  useLayoutEffect(() => {
    if (state?.returnFocus && state.left !== undefined) {
      cardRef.current?.querySelector<HTMLElement>("button")?.focus();
    }
  }, [state]);

  // A chip the editor re-rendered, or a pill whose reference was deleted,
  // must not leave its card floating.
  useLayoutEffect(() => {
    if (state && !state.anchor.isConnected) close();
  });

  const visible = state !== undefined;
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      // Captured ahead of the composer, so this Escape closes only the card.
      event.preventDefault();
      event.stopPropagation();
      const returnFocus = stateRef.current?.returnFocus;
      close();
      if (returnFocus?.isConnected) returnFocus.focus();
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      // The pill's own press toggles the card; let its click decide.
      if (target instanceof Node && stateRef.current?.anchor.contains(target)) return;
      close();
    };
    const dismissOnLayout = (): void => {
      if (cardPointerHeldRef.current || cardRef.current?.contains(document.activeElement)) return;
      close();
    };
    // Only a scroll that moves the anchor. A streaming transcript scrolls
    // constantly and has nothing to do with a card over the composer.
    const onScroll = (event: Event): void => {
      const target = event.target;
      const anchor = stateRef.current?.anchor;
      if (target === document || (target instanceof Node && anchor && target.contains(anchor))) {
        dismissOnLayout();
      }
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    document.addEventListener("pointerdown", onPointerDown, { capture: true });
    window.addEventListener("scroll", onScroll, { capture: true });
    window.addEventListener("resize", dismissOnLayout);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      document.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", dismissOnLayout);
      window.removeEventListener("blur", close);
    };
  }, [close, visible]);

  useEffect(
    () => () => {
      clearTimer(openTimerRef);
      clearTimer(closeTimerRef);
      clearTimer(copiedTimerRef);
    },
    [clearTimer],
  );

  const copyPath = useCallback(
    (path: string) => {
      void copyText(path, desktopApi).then(() => {
        clearTimer(copiedTimerRef);
        setCopiedPath(path);
        copiedTimerRef.current = window.setTimeout(() => {
          copiedTimerRef.current = null;
          setCopiedPath(undefined);
        }, COPIED_FEEDBACK_MS);
      });
    },
    [clearTimer, desktopApi],
  );

  const { onMoveProject, onReveal, revealLabel } = options;
  // A folder still on disk is moved from the project's own menu; the card
  // offers it only where nothing else works.
  const moveProject = onMoveProject && state?.target.missing && state.target.directory?.kind === "directory"
    ? () => {
      const current = stateRef.current;
      const directory = current?.target.directory;
      if (!current || !directory) return;
      const returnFocus = current.returnFocus ?? current.anchor;
      close();
      onMoveProject(directory, returnFocus.isConnected ? returnFocus : null);
    }
    : undefined;
  const reveal = onReveal && revealLabel && state && !state.target.missing
    ? () => {
      const current = stateRef.current;
      if (!current) return;
      close();
      onReveal(current.target.path, current.target.label);
    }
    : undefined;

  const cardNode = state && typeof document !== "undefined"
    ? createPortal(
      <DirectoryReferenceCard
        cardRef={cardRef}
        copied={copiedPath === state.target.path}
        id={cardId}
        left={state.left}
        revealLabel={revealLabel}
        target={state.target}
        top={state.top}
        onCopy={copyPath}
        onMoveProject={moveProject}
        onReveal={reveal}
        onBlur={state.returnFocus ? (target) => {
          if (target instanceof Node && cardRef.current?.contains(target)) return;
          if (target instanceof Node && stateRef.current?.anchor.contains(target)) return;
          close();
        } : undefined}
        onPointerEnter={() => {
          cardPointerHeldRef.current = true;
          clearTimer(closeTimerRef);
        }}
        onPointerLeave={scheduleClose}
      />,
      document.body,
    )
    : null;

  const shownPath = state && state.left !== undefined ? state.target.path : undefined;
  return {
    cardNode,
    close,
    describedBy: (path) => shownPath === path ? cardId : undefined,
    hoverAnchor,
    isOpenFor: (path) => state?.target.path === path && state.returnFocus !== undefined,
    leaveAnchor: scheduleClose,
    toggleFromPress,
  };
}

function keepComposerFocus(event: SyntheticEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

function stopHostPropagation(event: SyntheticEvent): void {
  event.stopPropagation();
}

function RepositoryIcon(props: { repositoryKey: string }): ReactNode {
  const host = props.repositoryKey.split("/")[0]?.toLowerCase() ?? "";
  if (host === "github.com" || host.endsWith(".github.com")) {
    return <GitHubIcon size={12} aria-hidden="true" />;
  }
  if (host.includes("gitlab")) return <GitLabIcon size={12} aria-hidden="true" />;
  return <BranchIcon size={12} aria-hidden="true" />;
}

export function DirectoryReferenceCard(props: {
  cardRef: { current: HTMLDivElement | null };
  copied: boolean;
  id: string;
  left?: number;
  revealLabel?: string;
  target: ResolvedTarget;
  top?: number;
  onCopy: (path: string) => void;
  onBlur?: (target: EventTarget | null) => void;
  onMoveProject?: () => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onReveal?: () => void;
}): ReactNode {
  const { target } = props;
  const eyebrow = target.missing
    ? "Missing folder"
    : target.directory ? "Project" : "Folder";
  return (
    <div
      ref={props.cardRef}
      aria-label={`${eyebrow}: ${target.label}`}
      className="directory-reference-card"
      data-missing={target.missing ? "" : undefined}
      id={props.id}
      role="group"
      style={{
        left: props.left,
        top: props.top,
        visibility: props.left === undefined ? "hidden" : undefined,
      }}
      onBlur={props.onBlur ? (event) => props.onBlur?.(event.relatedTarget) : undefined}
      onClick={stopHostPropagation}
      onKeyDown={stopHostPropagation}
      onMouseDown={keepComposerFocus}
      onPointerDown={stopHostPropagation}
      onPointerEnter={props.onPointerEnter}
      onPointerLeave={props.onPointerLeave}
      onWheel={stopHostPropagation}
    >
      <div className="directory-reference-card__eyebrow">
        {target.missing ? <AlertCircleIcon size={12} aria-hidden="true" /> : null}
        {eyebrow}
      </div>
      <div className="directory-reference-card__title">
        <span>{target.label}</span>
        {target.hint ? (
          <span className="directory-reference-card__hint">{target.hint}</span>
        ) : null}
      </div>
      <div className="directory-reference-card__path">
        <PathWrappingText text={tildifyPath(target.path)} />
      </div>
      {target.repositoryKey ? (
        <div className="directory-reference-card__repo">
          <RepositoryIcon repositoryKey={target.repositoryKey} />
          <span>{target.repositoryKey}</span>
        </div>
      ) : null}
      {target.missing ? (
        <div className="directory-reference-card__warning">
          This folder isn't on this machine anymore.
          {props.onMoveProject ? " Move or relink the project to keep working in it here." : null}
          {" "}Threads on other machines can still start in it.
        </div>
      ) : null}
      <div className="directory-reference-card__actions">
        {props.onMoveProject ? (
          <button
            className="directory-reference-card__action directory-reference-card__action--primary"
            type="button"
            onClick={props.onMoveProject}
          >
            <HandoffIcon size={13} aria-hidden="true" />
            <span>Move or Relink…</span>
          </button>
        ) : null}
        <button
          className={`directory-reference-card__action${
            target.missing ? " directory-reference-card__action--quiet" : ""
          }${props.copied ? " is-copied" : ""}`}
          type="button"
          onClick={() => props.onCopy(target.path)}
        >
          {props.copied
            ? <CheckIcon size={13} aria-hidden="true" />
            : <CopyIcon size={13} aria-hidden="true" />}
          <span>{props.copied ? "Copied" : "Copy Path"}</span>
        </button>
        {props.onReveal && props.revealLabel ? (
          <button
            className="directory-reference-card__action directory-reference-card__action--quiet"
            type="button"
            onClick={props.onReveal}
          >
            <FolderIcon size={13} aria-hidden="true" />
            <span>{props.revealLabel}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
