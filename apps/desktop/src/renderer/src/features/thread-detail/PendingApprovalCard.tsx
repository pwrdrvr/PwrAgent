import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import type {
  AppServerPendingRequestNotification,
  AppServerThreadFileChangeKind,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApplicationsSnapshot } from "@pwragent/shared/contracts/settings";
import type {
  PendingRequestAction,
  PendingRequestApprovalContext,
  PendingRequestApprovalFileContext,
} from "@pwragent/shared/pending-request-response";
import { placeListbox, type ListboxPlacement } from "../../components/Select";
import {
  ChevronDownIcon,
  FileCodeIcon,
  GlobeIcon,
  PlanIcon,
  PlugIcon,
  ReviewIcon,
  ShieldIcon,
  TerminalIcon,
} from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadLinkSource } from "../../lib/thread-links";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { portalViewportTop } from "../../lib/useViewportTooltip";
import {
  buildPendingApprovalViewModel,
  type PendingApprovalActionPresentation,
  type PendingApprovalCodePreview,
  type PendingApprovalKind,
} from "@pwragent/shared/pending-approval-model";
import { PendingRequestSubAgentLine } from "./PendingRequestSubAgentLine";
import { useSyntaxHighlight } from "./syntax-highlight";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { HighlightedCodeLines } from "./TranscriptCodeBlock";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { TranscriptDiff } from "./TranscriptDiff";

const APPROVAL_DIFF_INLINE_MAX_CHARS = 2_000;
const APPROVAL_DIFF_INLINE_MAX_LINES = 18;
const APPROVAL_DIFF_INLINE_MAX_LINE_CHARS = 240;
const COMMAND_STRIP_COLLAPSE_MAX_LINES = 5;
const COMMAND_STRIP_COLLAPSE_MAX_CHARS = 420;

export type PendingApprovalCardProps = {
  actions: readonly PendingRequestAction[];
  applications?: DesktopApplicationsSnapshot;
  busy?: boolean;
  context: PendingRequestApprovalContext | undefined;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "copyRichText"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "openPath"
    | "openSubAgentTranscriptWindow"
    | "onHtmlPreviewNavigation"
    | "platform"
    | "readConfigBootstrap"
    | "readHtmlPreviewAssets"
    | "readMarkdownFile"
    | "resolveTranscriptFiles"
  >;
  directoryPaths?: string[];
  request: AppServerPendingRequestNotification;
  threadLinkSource?: ThreadLinkSource;
  onRespond?: (action: PendingRequestAction) => Promise<void> | void;
};

export const PendingApprovalCard = memo(function PendingApprovalCard(
  props: PendingApprovalCardProps,
): ReactElement {
  const model = useMemo(
    () =>
      buildPendingApprovalViewModel({
        request: props.request,
        context: props.context,
        actions: props.actions,
        directoryPaths: props.directoryPaths,
      }),
    [props.actions, props.context, props.directoryPaths, props.request],
  );
  // Scope local UI state (expanded command, overflow menu, diff disclosure)
  // to thread + turn + requestId so switching between two threads whose ACP
  // JSON-RPC request IDs both start at "0" never leaks state.
  const requestKey = `${props.request.params.threadId}:${props.request.params.turnId ?? ""}:${props.request.params.requestId}`;
  const highRisk = model.warnings.length > 0;

  return (
    <div
      className={`transcript-request${highRisk ? " transcript-request--risk" : ""}`}
      role="group"
      aria-label="Pending approval"
    >
      <div className="transcript-request__header">
        <span className="transcript-request__identity">
          <span className="transcript-request__icon" aria-hidden="true">
            <ApprovalKindIcon kind={model.kind} />
          </span>
          <span className="transcript-request__title">{model.title}</span>
        </span>
        {model.contextLabel ? (
          <span
            className={`transcript-request__context${model.contextTooltip ? " tooltip-target" : ""}`}
            data-tooltip={model.contextTooltip}
          >
            {model.contextLabel}
          </span>
        ) : null}
      </div>

      {model.subAgent ? (
        <PendingRequestSubAgentLine
          desktopApi={props.desktopApi}
          subAgent={model.subAgent}
          threadLinkSource={props.threadLinkSource}
        />
      ) : null}

      {model.prose ? (
        <ThreadMarkdown
          applications={props.applications}
          className="transcript-request__prompt"
          desktopApi={props.desktopApi}
          directoryPaths={props.directoryPaths}
          text={model.prose}
          threadLinkSource={props.threadLinkSource}
        />
      ) : null}

      {model.warnings.length > 0 ? (
        <div className="transcript-request__warnings">
          {model.warnings.map((warning, index) => (
            <p key={`${requestKey}:warn:${index}`} className="transcript-request__warning" role="alert">
              {warning}
            </p>
          ))}
        </div>
      ) : null}

      {model.codePreview ? (
        <PendingApprovalCodeStrip
          key={`${requestKey}:code`}
          desktopApi={props.desktopApi}
          preview={model.codePreview}
        />
      ) : null}

      {model.facts.length > 0 ? (
        <dl className="transcript-request__facts">
          {model.facts.map((fact) => (
            <div key={fact.key}>
              <dt>{fact.label}</dt>
              <dd className={fact.mono ? "transcript-request__fact-mono" : undefined}>
                {fact.badge ? (
                  <span className="transcript-request__fact-badge">{fact.badge}</span>
                ) : null}
                <span
                  className={fact.fullValue ? "tooltip-target" : undefined}
                  data-tooltip={fact.fullValue}
                >
                  {fact.value}
                </span>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      <ApprovalDiffDisclosures context={props.context} requestKey={requestKey} />

      <div className="transcript-request__actions">
        {model.inlineActions.map((item) => (
          <button
            key={item.action.id}
            aria-label={item.detail ? item.action.label : undefined}
            className={[
              "button",
              item.action.style === "primary" ? "button--primary" : "button--ghost",
              item.detail ? "transcript-request__action--detailed" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            disabled={props.busy}
            title={item.detail ? item.action.label : undefined}
            type="button"
            onClick={() => {
              void props.onRespond?.(item.action);
            }}
          >
            <span className="transcript-request__action-label">{item.label}</span>
            {item.detail ? (
              <code className="transcript-request__action-detail">{item.detail}</code>
            ) : null}
          </button>
        ))}
        {model.overflowActions.length > 0 ? (
          <PendingApprovalOverflowMenu
            key={`${requestKey}:more`}
            busy={Boolean(props.busy)}
            items={model.overflowActions}
            onSelect={(action) => {
              void props.onRespond?.(action);
            }}
          />
        ) : null}
      </div>
    </div>
  );
});

function ApprovalKindIcon(props: { kind: PendingApprovalKind }): ReactElement {
  switch (props.kind) {
    case "command":
      return <TerminalIcon size={14} />;
    case "file":
      return <FileCodeIcon size={14} />;
    case "mcp":
      return <PlugIcon size={14} />;
    case "network":
      return <GlobeIcon size={14} />;
    case "review":
      return <ReviewIcon size={14} />;
    case "plan":
      return <PlanIcon size={14} />;
    case "permissions":
    case "generic":
      return <ShieldIcon size={14} />;
  }
}

function countTextLines(text: string): number {
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  return lines;
}

function PendingApprovalCodeStrip(props: {
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
  preview: PendingApprovalCodePreview;
}): ReactElement {
  const { preview } = props;
  const [expanded, setExpanded] = useState(false);
  const highlightedLines = useSyntaxHighlight(preview.code, preview.language);
  const lineCount = useMemo(() => countTextLines(preview.code), [preview.code]);
  const isLong =
    lineCount > COMMAND_STRIP_COLLAPSE_MAX_LINES
    || preview.code.length > COMMAND_STRIP_COLLAPSE_MAX_CHARS;
  const expandLabel =
    lineCount > COMMAND_STRIP_COLLAPSE_MAX_LINES
      ? `Show all ${lineCount} lines`
      : preview.language === "bash"
        ? "Show full command"
        : "Show full details";

  return (
    <div className="transcript-request__command" dir="ltr">
      <div className="transcript-request__command-row">
        <pre
          className={`transcript-request__command-pre${
            isLong && !expanded ? " transcript-request__command-pre--capped" : ""
          }`}
        >
          <code className={preview.language ? `language-${preview.language}` : undefined}>
            {highlightedLines ? (
              <HighlightedCodeLines lines={highlightedLines} />
            ) : (
              preview.code
            )}
          </code>
        </pre>
        <TranscriptCopyButton
          className="transcript-request__command-copy"
          copiedLabel={preview.copiedLabel}
          desktopApi={props.desktopApi}
          label={preview.copyLabel}
          text={preview.code}
        />
      </div>
      {isLong ? (
        <button
          type="button"
          className="transcript-request__command-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? "Collapse" : expandLabel}
        </button>
      ) : null}
    </div>
  );
}

function PendingApprovalOverflowMenu(props: {
  busy: boolean;
  items: readonly PendingApprovalActionPresentation[];
  onSelect: (action: PendingRequestAction) => void;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const [placement, setPlacement] = useState<ListboxPlacement | null>(null);
  const showMenu = open && !props.busy;
  const close = (): void => setOpen(false);

  // Close the menu durably when submission starts so a failed submit clearing
  // `busy` never resurrects an abandoned menu.
  useEffect(() => {
    if (props.busy) {
      setOpen(false);
    }
  }, [props.busy]);

  useMenuNavigation({
    open: showMenu && placement !== null,
    menuRef,
    triggerRef,
    onClose: close,
  });

  useEffect(() => {
    if (!showMenu) {
      return;
    }
    const inside = (target: EventTarget | null): boolean =>
      Boolean(wrapperRef.current?.contains(target as Node))
      || Boolean(menuRef.current?.contains(target as Node));
    const handlePointerDown = (event: PointerEvent): void => {
      if (!inside(event.target)) {
        setOpen(false);
      }
    };
    const handleScroll = (event: Event): void => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleResize = (): void => setOpen(false);
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleResize);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleResize);
    };
  }, [showMenu]);

  useLayoutEffect(() => {
    if (!showMenu) {
      setPlacement(null);
      return;
    }
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (trigger === null || menu === null) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const width = menu.offsetWidth;
    setPlacement(
      placeListbox({
        trigger: { top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width },
        width,
        contentHeight: menu.scrollHeight + menu.offsetHeight - menu.clientHeight,
        viewport: { width: window.innerWidth, height: window.innerHeight, top: portalViewportTop() },
      }),
    );
  }, [showMenu]);

  return (
    <div ref={wrapperRef} className="transcript-request__more">
      <button
        ref={triggerRef}
        className={`button button--ghost transcript-request__more-trigger${
          showMenu ? " transcript-request__more-trigger--open" : ""
        }`}
        aria-haspopup="menu"
        aria-expanded={showMenu}
        aria-controls={showMenu ? menuId : undefined}
        disabled={props.busy}
        type="button"
        onClick={() => setOpen((current) => !current)}
      >
        <span>More</span>
        <ChevronDownIcon size={12} />
      </button>
      {showMenu
        ? createPortal(
            <div
              ref={menuRef}
              id={menuId}
              className="transcript-request__menu"
              role="menu"
              aria-label="More approval choices"
              tabIndex={-1}
              style={
                placement === null
                  ? { top: 0, left: 0, visibility: "hidden" }
                  : { top: placement.top, left: placement.left, maxHeight: placement.maxHeight }
              }
            >
              {props.items.map((item) => (
                <button
                  key={item.action.id}
                  aria-label={item.detail ? item.action.label : undefined}
                  className="transcript-request__menu-item"
                  role="menuitem"
                  title={item.detail ? item.action.label : undefined}
                  type="button"
                  onClick={() => {
                    close();
                    props.onSelect(item.action);
                  }}
                >
                  <span className="transcript-request__menu-item-label">{item.label}</span>
                  {item.detail ? (
                    <code className="transcript-request__menu-item-detail">{item.detail}</code>
                  ) : null}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function shouldExpandApprovalDiffByDefault(
  file: PendingRequestApprovalFileContext,
): boolean {
  if (file.omittedReason || file.diffRef || file.diffRefs?.length || !file.diff) {
    return false;
  }
  if (file.diff.length > APPROVAL_DIFF_INLINE_MAX_CHARS) {
    return false;
  }
  const lines = file.diff.split(/\r?\n/);
  return (
    lines.length <= APPROVAL_DIFF_INLINE_MAX_LINES
    && lines.every((line) => line.length <= APPROVAL_DIFF_INLINE_MAX_LINE_CHARS)
  );
}

function countDiffLines(diff: string | undefined): {
  additions: number;
  removals: number;
} {
  if (!diff) {
    return { additions: 0, removals: 0 };
  }
  let additions = 0;
  let removals = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }
    if (line.startsWith("+")) {
      additions += 1;
    } else if (line.startsWith("-")) {
      removals += 1;
    }
  }
  return { additions, removals };
}

function normalizeFileChangeKind(
  value: string | undefined,
): AppServerThreadFileChangeKind {
  return value === "add" || value === "delete" || value === "update"
    ? value
    : "update";
}

function ApprovalDiffDisclosure(props: {
  file: PendingRequestApprovalFileContext;
}): ReactElement | null {
  const diffId = useId();
  const defaultExpanded = shouldExpandApprovalDiffByDefault(props.file);
  const [expanded, setExpanded] = useState(defaultExpanded);
  const counts = countDiffLines(props.file.diff);
  const additions = props.file.additions ?? counts.additions;
  const removals = props.file.removals ?? counts.removals;
  const hasDiff = Boolean(
    props.file.diff
      || props.file.diffRef
      || props.file.diffRefs?.length
      || props.file.omittedReason,
  );
  if (!hasDiff) {
    return null;
  }

  return (
    <div className="transcript-request__diff">
      <button
        type="button"
        className="transcript-request__diff-toggle"
        aria-controls={diffId}
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="transcript-request__diff-chev" aria-hidden="true" />
        <span>{expanded ? "Hide diff" : "Show diff"}</span>
        <span className="transcript-request__diff-stat">
          +{additions.toLocaleString()} -{removals.toLocaleString()}
        </span>
      </button>
      <div id={diffId} hidden={!expanded}>
        {expanded ? (
          <TranscriptDiff
            compact
            detail={{
              id: `approval-diff:${props.file.path}`,
              kind: "write",
              label: props.file.displayPath,
              path: props.file.path,
              fileDiff: {
                kind: normalizeFileChangeKind(props.file.action),
                diff: props.file.omittedReason ? "" : props.file.diff ?? "",
                ...(props.file.diffRef ? { diffRef: props.file.diffRef } : {}),
                ...(props.file.diffRefs ? { diffRefs: props.file.diffRefs } : {}),
                additions,
                removals,
                ...(props.file.omittedReason
                  ? { omittedReason: props.file.omittedReason }
                  : {}),
              },
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function ApprovalDiffDisclosures(props: {
  context: PendingRequestApprovalContext | undefined;
  requestKey: string;
}): ReactElement | null {
  const files = props.context?.files?.length
    ? props.context.files
    : props.context?.path && props.context.displayPath
      ? [
          {
            action: props.context.action,
            diff: props.context.diff,
            displayPath: props.context.displayPath,
            path: props.context.path,
          },
        ]
      : [];
  if (!files.length) {
    return null;
  }
  return (
    <div className="transcript-request__diffs">
      {files.map((file) => (
        <ApprovalDiffDisclosure
          file={file}
          key={`${props.requestKey}:${file.path}:${file.diffRef?.key ?? file.diff ?? ""}`}
        />
      ))}
    </div>
  );
}
