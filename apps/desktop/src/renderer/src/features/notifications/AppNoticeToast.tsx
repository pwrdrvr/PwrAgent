import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  CopyIcon,
} from "../../icons";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { copyTextAsCodeBlock } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { useFederationErrorText } from "../../lib/federation-display-label";
import { useThreadLinks, type ResolvedThreadLink } from "../../lib/thread-links";
import { statusPulseRef } from "../../lib/status-pulse";
import { PullRequestLinkChip } from "../pr-status/PullRequestLinkChip";
import { ThreadChip, threadChipLabel } from "../thread-detail/ThreadChip";
import { TodoSplitButton, type TodoSplitMenuEntry } from "../thread-todos/TodoSplitButton";
import type { ToastCategory } from "../../../../shared/operator-alert-history";
import { reportToastHistory } from "./toast-history";

const AUTO_DISMISS_MS = 9_000;

/**
 * A fixed-shape line shows its full text in a tooltip only when the ellipsis
 * cut it, and a fixed-shape text block only when its height cut lines off.
 * This runs before the document-level tooltip layer sees the same
 * `pointerover`, so the layer reads the attribute this sets. The widths are
 * unrounded: `scrollWidth` and `clientWidth` round to whole pixels, and a
 * line cut by less than one still draws its ellipsis.
 */
function nameCutText(event: PointerEvent<HTMLElement>): void {
  const line = event.currentTarget;
  const text = line.ownerDocument.createRange();
  text.selectNodeContents(line);
  if (text.getBoundingClientRect().width > line.getBoundingClientRect().width
    || line.scrollHeight > line.clientHeight) {
    line.setAttribute("data-tooltip", line.textContent ?? "");
  } else {
    line.removeAttribute("data-tooltip");
  }
}

export type AppNoticeToastNavigation = {
  /** Names the pager for assistive technology. */
  label?: string;
  current: number;
  total: number;
  dismissAll?: {
    label: string;
    actionLabel?: string;
    onDismiss: () => void;
  };
  onPrevious?: () => void;
  onNext?: () => void;
};

export type AppNoticeToastNotice = {
  /** Thread-level fallback this detail explains, including the owning instance. */
  backendErrorScope?: string;
  actions?: readonly {
    label: string;
    onClick: () => void;
    tone?: "primary" | "secondary";
    /**
     * Keeps the button in its place while its action cannot run, as Approve
     * does while an approval is sent. The notice's status says why.
     */
    disabled?: boolean;
    /**
     * Every label this button's place shows, as Cancel replaces Review on
     * GitHub while Approve asks. The button keeps the widest one's width, so
     * the buttons after it do not move or wrap when the label changes. A
     * split pill (`menu`) sizes to its current label.
     */
    labels?: readonly string[];
    /**
     * Makes the button a split pill, as the composer's Send: the label runs
     * `onClick` and the chevron offers these.
     */
    menu?: {
      /** Names the chevron, e.g. "Approval options". */
      label: string;
      entries: TodoSplitMenuEntry[];
    };
  }[];
  autoDismiss?: boolean;
  /** The countdown's length; 9 seconds when unset. */
  autoDismissMs?: number;
  /**
   * Runs when the countdown ends, in place of the stack's dismissal. A
   * producer that shares one card between several items uses it to move the
   * card to the next one.
   */
  onExpire?: () => void;
  /**
   * A producer-owned pager, for one card that stands in for several items.
   * The durable stack passes its own pager to the card instead.
   */
  navigation?: AppNoticeToastNavigation;
  /** Select this durable notice when it first enters the stack. */
  revealOnArrival?: boolean;
  /** Retain only the highest-priority durable notice in this logical slot. */
  coalescing?: {
    key: string;
    priority: number;
  };
  /** Offers one action that dismisses every durable notice in this group. */
  dismissGroup?: {
    key: string;
    label: string;
    /** The group button's text, when closing hides rather than dismisses. */
    actionLabel?: string;
    /**
     * Dismisses the whole group in one call, including members the stack
     * is not showing. Without it the stack dismisses each shown member.
     */
    onDismissAll?: (visibleMembers: readonly AppNoticeToastNotice[]) => void;
  };
  id: string;
  historyCategory?: ToastCategory;
  title: string;
  message: string;
  /** Rich in-window message; `message` remains the plain-text fallback. */
  messageContent?: ReactNode;
  /** Offers a profile-scoped dismissal for this one Codex development warning. */
  skillQuestionsWarning?: boolean;
  /** Offers a profile-scoped dismissal saved under this Codex warning id. */
  warningSuppressionId?: string;
  /** Optional notice-specific dismissal, including any durable disposition. */
  onDismiss?: () => void;
  /**
   * Names the close button when closing does more than hide the notice, as
   * when it ends a live session. The button itself stays the card's own.
   */
  dismissLabel?: string;
  detail?: string;
  /** Interactive controls supplied by an in-window notice producer. */
  body?: ReactNode;
  /**
   * Machine state (a path, a host, a session id) as label/value rows, set in
   * mono. `detail` stays prose: the card cannot tell a path from a sentence.
   */
  facts?: readonly { label: string; value: string }[];
  /**
   * Holds the card at one size while the stack pages through notices of one
   * kind. The card takes the stack's full width, the text is one line (the
   * status when there is one, else the message), and the facts keep room for
   * `factRows` rows. Every line is single and ellipsized, so the card is the
   * same height for each notice and each state it passes through.
   *
   * With `texts`, the text wraps instead, and holds the height of the
   * longest of them: list every message and status the notice can move
   * between, so none of its steps resizes it. A text longer than all of
   * them, such as a refusal from elsewhere, is cut at the last whole line
   * and shown in full in a tooltip.
   */
  fixedShape?: { factRows: number; texts?: readonly string[] };
  /**
   * The thread the notice is about, as a chip that opens it. `detail` is the
   * chip's label until the thread's own title loads, so it is not shown too.
   */
  threadLink?: ResolvedThreadLink;
  /** The pull request the notice is about, as a chip beside the thread's. */
  pullRequest?: PrSummary;
  /**
   * Replaces the copied text. Without it a copy carries the notice's text
   * and the thread's and pull request's names and links.
   */
  copyText?: string;
  tone?: "neutral" | "warning" | "success" | "error";
  status?: {
    label: string;
    state: "progress" | "success" | "error";
  };
  /** At most one auto-dismissing notice is retained for a producer slot. */
  transientSlot?: string;
  /**
   * Lets a long-running notice fold to its title row and `body`. Minimized,
   * `title` replaces the notice's title and the text rows are hidden.
   */
  minimize?: {
    minimized: boolean;
    onToggle: () => void;
    title: string;
  };
};

function recordMenuActions(
  entries: TodoSplitMenuEntry[],
  recordAction: (action: () => void) => () => void,
): TodoSplitMenuEntry[] {
  return entries.map((entry) => {
    if (entry.kind === "item") return { ...entry, onSelect: recordAction(entry.onSelect) };
    if (entry.kind === "submenu") return { ...entry, entries: recordMenuActions(entry.entries, recordAction) };
    return entry;
  });
}

export function AppNoticeToast(props: {
  children?: ReactNode;
  historyQueued?: boolean;
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  navigation?: AppNoticeToastNavigation;
  notice?: AppNoticeToastNotice;
  noticeRef?: Ref<HTMLElement>;
  onDismiss: () => void;
  onFocusLeave?: () => void;
  onOpenThread?: (link: ResolvedThreadLink) => void;
  onSuppressSkillQuestionsWarning?: () => Promise<boolean>;
  onSuppressCodexWarning?: (id: string) => Promise<boolean>;
}) {
  const threadLinks = useThreadLinks();
  const errorText = useFederationErrorText();
  const [hovered, setHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  const pointerInitiated = useRef(false);
  // Closing or expiring the toast applies the current checkbox choice.
  const [suppressOnDismiss, setSuppressOnDismiss] = useState(false);
  const [suppressionSaving, setSuppressionSaving] = useState(false);
  const [suppressionError, setSuppressionError] = useState(false);
  const pendingSuppression = useRef<Promise<boolean> | undefined>(undefined);
  const timeoutRef = useRef<number | undefined>(undefined);
  // What the bar has left to drain. A pause stops the timer and freezes the
  // bar's animation, so a resume must continue from here, not from the start.
  const autoDismissMs = props.notice?.autoDismissMs ?? AUTO_DISMISS_MS;
  const remainingRef = useRef(autoDismissMs);
  const expireNoticeRef = useRef(props.onDismiss);
  const cardRef = useRef<HTMLElement | null>(null);
  const noticeRef = props.noticeRef;
  const setCardRef = useCallback((element: HTMLElement | null) => {
    cardRef.current = element;
    if (typeof noticeRef === "function") noticeRef(element);
    else if (noticeRef) noticeRef.current = element;
  }, [noticeRef]);
  const historyNoticeRef = useRef(props.notice);
  historyNoticeRef.current = props.notice;
  const noticeId = props.notice?.id;
  const historyCategory = props.notice?.historyCategory;
  const noticePresent = props.notice !== undefined;
  const autoDismiss = props.notice?.autoDismiss !== false;
  // Every reason the timer is stopped also holds the bar where it is.
  const countdownHeld = hovered || keyboardFocused || suppressionSaving || suppressionError;
  const warningSuppressionId = props.notice?.warningSuppressionId;
  const skillQuestionsWarning = props.notice?.skillQuestionsWarning;
  // Stream warnings can replace each other in the same thread/turn slot.
  const countdownKey = JSON.stringify([noticeId, warningSuppressionId, skillQuestionsWarning, autoDismissMs]);
  const onSuppressCodexWarning = props.onSuppressCodexWarning;
  const suppressWarning = skillQuestionsWarning
    ? props.onSuppressSkillQuestionsWarning
    : warningSuppressionId && onSuppressCodexWarning
      ? () => onSuppressCodexWarning(warningSuppressionId)
      : undefined;
  const closeNotice = (dismiss: () => void): void => {
    if (pendingSuppression.current) return;
    if (!suppressOnDismiss || !suppressWarning) {
      dismiss();
      return;
    }
    setSuppressionSaving(true);
    setSuppressionError(false);
    const save = suppressWarning();
    pendingSuppression.current = save;
    const finish = (saved: boolean): void => {
      if (pendingSuppression.current === save) {
        pendingSuppression.current = undefined;
        setSuppressionSaving(false);
        setSuppressionError(!saved);
      }
      if (saved) dismiss();
    };
    void save.then(finish, () => finish(false));
  };

  // Read the latest checkbox choice and callbacks without restarting the countdown.
  useEffect(() => {
    expireNoticeRef.current = () => closeNotice(() => {
      if (props.notice) reportToastHistory(props.notice, "expired");
      (props.notice?.onExpire ?? props.onDismiss)();
    });
  });

  useEffect(() => {
    if (!props.historyQueued && historyNoticeRef.current) {
      reportToastHistory(historyNoticeRef.current, "displayed", true);
    }
  }, [autoDismiss, historyCategory, noticeId, props.historyQueued]);

  useEffect(() => {
    // A new card can appear under a stationary pointer.
    const card = cardRef.current;
    setHovered(card?.matches(":hover") ?? false);
    setKeyboardFocused(card?.querySelector(":focus-visible") != null);
  }, [noticePresent]);

  useEffect(() => {
    if (timeoutRef.current) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = undefined;
    }
    remainingRef.current = autoDismissMs;
    const card = cardRef.current;
    // A replacement can remove the focused control without a blur event.
    if (!card?.contains(card.ownerDocument.activeElement)) setKeyboardFocused(false);
    pendingSuppression.current = undefined;
    setSuppressOnDismiss(false);
    setSuppressionSaving(false);
    setSuppressionError(false);
  }, [autoDismissMs, countdownKey]);

  useEffect(() => {
    if (!noticePresent || !autoDismiss) {
      // The bar unmounts, so a later countdown starts over with a fresh bar.
      remainingRef.current = autoDismissMs;
      return;
    }
    if (countdownHeld) {
      return;
    }

    const startedAt = Date.now();
    timeoutRef.current = window.setTimeout(() => {
      timeoutRef.current = undefined;
      remainingRef.current = 0;
      expireNoticeRef.current();
    }, remainingRef.current);

    return () => {
      if (timeoutRef.current) {
        window.clearTimeout(timeoutRef.current);
        timeoutRef.current = undefined;
      }
      remainingRef.current = Math.max(
        0,
        remainingRef.current - (Date.now() - startedAt),
      );
    };
  }, [autoDismiss, autoDismissMs, countdownHeld, countdownKey, noticePresent]);

  if (!props.notice) {
    return null;
  }

  const navigation = props.navigation ?? props.notice.navigation;
  const notice = props.notice;
  const threadLink = notice.threadLink;
  const openThread = props.onOpenThread;
  const threadChip = threadLink && openThread ? { link: threadLink, onOpen: openThread } : undefined;
  const pullRequest = notice.pullRequest;
  // Read when copied: the thread chip may have loaded the thread's title
  // since the notice arrived.
  const copyValue = (): string => {
    if (notice.copyText !== undefined) return notice.copyText;
    const liveThread = threadLink ? threadLinks?.getSnapshot(threadLink) ?? threadLink : undefined;
    const links = [
      ...(liveThread ? [
        `Thread: ${threadChipLabel(liveThread, notice.detail)}`,
        `Thread URL: ${buildThreadUrl(liveThread)}`,
      ] : []),
      ...(pullRequest ? [
        `PR: ${pullRequest.org}/${pullRequest.repo}#${pullRequest.number}${pullRequest.title ? ` ${pullRequest.title}` : ""}`,
        `PR URL: ${pullRequest.url}`,
      ] : []),
    ];
    const text = [
      notice.title,
      notice.status?.label,
      notice.message,
      // With a thread, `detail` is its chip's label, which the links name.
      liveThread ? undefined : notice.detail,
      ...(notice.facts ?? []).map(
        (fact) => `${fact.label}: ${fact.value}`,
      ),
    ]
      .filter(Boolean)
      .join("\n");
    return links.length > 0 ? `${text}\n\n${links.join("\n")}` : text;
  };
  const customActions = props.notice.actions ?? [];
  const hasFooterActions = customActions.length > 0
    || navigation?.dismissAll !== undefined;
  // One dot carries the state: a status when the notice reports one, the
  // tone otherwise. The card itself stays neutral.
  const pulsing = props.notice.status?.state === "progress";
  const dotState = pulsing
    ? "warning status-dot--blink"
    : props.notice.status?.state === "success"
      ? "ok"
      : props.notice.status?.state === "error"
        ? "error"
        : props.notice.tone === "warning"
          ? "warning"
          : props.notice.tone === "success"
            ? "ok"
            : props.notice.tone === "error"
              ? "error"
              : "neutral";
  const display = props.notice.tone === "error" || props.notice.tone === "warning" || props.notice.status?.state === "error"
    ? errorText : (value: string) => value;
  const message = props.notice.messageContent ?? display(props.notice.message);
  const statusLabel = props.notice.status && display(props.notice.status.label);
  const facts = props.notice.facts ?? [];
  const fixedShape = props.notice.fixedShape;
  const minimized = props.notice.minimize?.minimized === true;
  const dismissAllText = navigation?.dismissAll?.actionLabel ?? "Dismiss all";
  const dismissNotice = () => {
    reportToastHistory(notice, "dismissed");
    (notice.onDismiss ?? props.onDismiss)();
  };
  const recordAction = (action: () => void) => () => {
    reportToastHistory(notice, "action-invoked");
    action();
  };

  return (
    <div
      ref={setCardRef}
      className="app-notice-toast"
      data-navigable={navigation ? "true" : undefined}
      data-fixed-shape={fixedShape ? "true" : undefined}
      // The stack holds several notices at once — a durable backend warning
      // sits here for the whole run on a machine with no agent installed — so
      // a spec that wants one of them needs to say which. See "E2E Locator
      // Hygiene Around Global Chrome" in apps/desktop/AGENTS.md.
      data-notice-id={props.notice.id}
      data-tone={props.notice.tone ?? "neutral"}
      role="status"
      aria-live="polite"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      // Clicking the checkbox can leave it focused after the pointer exits.
      // Only keyboard focus holds the countdown independently of hover.
      onPointerDownCapture={() => {
        pointerInitiated.current = true;
        setKeyboardFocused(false);
      }}
      onFocus={(event) => setKeyboardFocused(!pointerInitiated.current || event.target.matches(":focus-visible"))}
      onKeyDownCapture={() => {
        pointerInitiated.current = false;
        setKeyboardFocused(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          pointerInitiated.current = false;
          setKeyboardFocused(false);
          props.onFocusLeave?.();
        }
      }}
    >
      <div className="app-notice-toast__head">
        <span
          className={`status-dot status-dot--${dotState} app-notice-toast__dot`}
          aria-hidden="true"
          ref={pulsing ? statusPulseRef : undefined}
        />
        <p className="app-notice-toast__title">{minimized ? props.notice.minimize?.title : display(props.notice.title)}</p>
        <div className="app-notice-toast__actions">
          {props.notice.minimize ? (
            <button
              className="app-notice-toast__icon-button"
              type="button"
              aria-expanded={!minimized}
              aria-label={minimized ? "Expand notice" : "Minimize notice"}
              title={minimized ? "Expand notice" : "Minimize notice"}
              onClick={props.notice.minimize.onToggle}
            >
              {minimized
                ? <ChevronUpIcon size={13} aria-hidden="true" />
                : <ChevronDownIcon size={13} aria-hidden="true" />}
            </button>
          ) : null}
          <button
            className="app-notice-toast__icon-button"
            type="button"
            aria-label="Copy notice"
            title="Copy notice"
            onClick={() => {
              void copyTextAsCodeBlock(copyValue(), props.desktopApi);
            }}
          >
            <CopyIcon size={13} aria-hidden="true" />
          </button>
          <button
            className="app-notice-toast__icon-button"
            type="button"
            aria-label={props.notice.dismissLabel ?? "Dismiss notice"}
            title={props.notice.dismissLabel ?? "Dismiss notice"}
            disabled={suppressionSaving}
            onClick={() => closeNotice(dismissNotice)}
          >
            <CloseIcon size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
      {minimized ? null : <div className="app-notice-toast__content">
        {fixedShape?.texts ? null : fixedShape ? (
          // One line, whichever the notice is reporting: a status replaces
          // the message rather than adding a row above it.
          <p
            className="app-notice-toast__message tooltip-target"
            data-state={props.notice.status?.state}
            onPointerOver={nameCutText}
          >
            {statusLabel ?? message}
          </p>
        ) : (
          <>
            {props.notice.status ? (
              <p
                className="app-notice-toast__status"
                data-state={props.notice.status.state}
              >
                {statusLabel}
              </p>
            ) : null}
            <p className="app-notice-toast__message">{message}</p>
          </>
        )}
        {!threadChip && props.notice.detail ? (
          <p className="app-notice-toast__detail">{display(props.notice.detail)}</p>
        ) : null}
        {threadChip || pullRequest ? (
          <div className="app-notice-toast__thread-link">
            {threadChip ? (
              <ThreadChip
                contextMenuClassName="app-notice-toast__thread-menu"
                fallbackLabel={props.notice.detail}
                link={threadChip.link}
                onOpen={(link) => {
                  reportToastHistory(notice, "action-invoked");
                  threadChip.onOpen(link);
                }}
              />
            ) : null}
            {pullRequest ? <PullRequestLinkChip pr={pullRequest} /> : null}
          </div>
        ) : null}
        {facts.length > 0 || fixedShape ? (
          <dl
            className="app-notice-toast__facts"
            style={fixedShape
              ? { "--app-notice-fact-rows": fixedShape.factRows } as CSSProperties
              : undefined}
          >
            {facts.map((fact) => (
              <div key={fact.label} className="app-notice-toast__fact">
                <dt>{fact.label}</dt>
                {fixedShape
                  ? <dd className="tooltip-target" onPointerOver={nameCutText}>{display(fact.value)}</dd>
                  : <dd>{display(fact.value)}</dd>}
              </div>
            ))}
          </dl>
        ) : null}
        {fixedShape?.texts ? (
          // Below the facts, the text sits beside the buttons it describes,
          // and the room a shorter text leaves falls above the footer.
          // Invisible copies of each text the notice can show hold the block
          // at the tallest one's height. Their text is generated content, so
          // it is neither read aloud nor found by a text search.
          <div className="app-notice-toast__text-slot">
            {[...new Set(fixedShape.texts)].map((text) => (
              <span key={text} className="app-notice-toast__text-sizer" aria-hidden="true" data-text={text} />
            ))}
            <p
              className="app-notice-toast__message tooltip-target"
              data-state={props.notice.status?.state}
              onPointerOver={nameCutText}
            >
              {statusLabel ?? message}
            </p>
          </div>
        ) : null}
        {suppressWarning ? (
          <>
            <label className="composer__checkbox app-notice-toast__suppress">
              <input
                type="checkbox"
                checked={suppressOnDismiss}
                disabled={suppressionSaving}
                onChange={(event) => {
                  setSuppressOnDismiss(event.currentTarget.checked);
                  setSuppressionError(false);
                }}
              />
              Don't show again
            </label>
            {suppressionError ? (
              <p className="app-notice-toast__suppression-error">
                Could not save this preference.
              </p>
            ) : null}
          </>
        ) : null}
      </div>}
      {props.notice.body || props.children ? (
        <div className="app-notice-toast__body">{props.notice.body}{props.children}</div>
      ) : null}
      {navigation || customActions.length > 0 ? (
        <div className="app-notice-toast__footer">
          {navigation ? (
            <nav
              className="app-notice-toast__navigation"
              aria-label={navigation.label ?? "Durable notices"}
            >
              <button
                className="app-notice-toast__icon-button"
                type="button"
                aria-label="Previous notice"
                disabled={!navigation.onPrevious}
                onClick={navigation.onPrevious}
              >
                <ChevronLeftIcon size={13} aria-hidden="true" />
              </button>
              <span className="app-notice-toast__position">
                {navigation.current} of {navigation.total}
              </span>
              <button
                className="app-notice-toast__icon-button"
                type="button"
                aria-label="Next notice"
                disabled={!navigation.onNext}
                onClick={navigation.onNext}
              >
                <ChevronRightIcon size={13} aria-hidden="true" />
              </button>
            </nav>
          ) : null}
          {hasFooterActions ? (
            <div className="app-notice-toast__custom-actions">
              {customActions.map((action) => action.menu && action.menu.entries.length > 0 ? (
                <TodoSplitButton
                  // Keyed by notice: the stack reuses one card as the active
                  // notice changes, and an open menu must not carry another
                  // notice's answers.
                  key={`${noticeId}:${action.label}`}
                  label={action.label}
                  menuLabel={action.menu.label}
                  entries={recordMenuActions(action.menu.entries, recordAction)}
                  disabled={action.disabled}
                  onClick={recordAction(action.onClick)}
                />
              ) : (
                <button
                  key={`${noticeId}:${action.label}`}
                  className={`button button--${action.tone ?? "secondary"} app-notice-toast__button`}
                  type="button"
                  disabled={action.disabled}
                  onClick={recordAction(action.onClick)}
                >
                  {action.labels ? (
                    <span className="app-notice-toast__label-slot">
                      {[...new Set(action.labels)].map((label) => (
                        <span key={label} className="app-notice-toast__label-sizer" aria-hidden="true" data-text={label} />
                      ))}
                      <span>{action.label}</span>
                    </span>
                  ) : action.label}
                </button>
              ))}
              {navigation?.dismissAll ? (
                <button
                  className="button app-notice-toast__button app-notice-toast__dismiss-all"
                  type="button"
                  aria-label={`${dismissAllText} ${navigation.dismissAll.label}`}
                  title={`${dismissAllText} ${navigation.dismissAll.label}`}
                  onClick={navigation.dismissAll.onDismiss}
                >
                  {dismissAllText}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {autoDismiss ? (
        <span
          // A new notice in this slot, or a new countdown length, drains a new bar.
          key={countdownKey}
          className="app-notice-toast__timer"
          aria-hidden="true"
          data-paused={countdownHeld ? "true" : undefined}
          style={autoDismissMs === AUTO_DISMISS_MS
            ? undefined
            : { animationDuration: `${autoDismissMs}ms` }}
        />
      ) : null}
    </div>
  );
}
