import { filePreviewKind, isFilePreviewPath } from "@pwragent/shared/file-preview";
import { splitFileLineSuffix } from "@pwragent/shared/transcript-file-reference";
import { findSharedSkillNames, isSharedSkillName } from "@pwragent/shared/skill-origin";
import { isThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { transcriptImagePreviewUrl } from "@pwragent/shared/transcript-image-sources";
import {
  extractInlineMarkdownDestination,
  formatThreadFilePath,
  isWindowsFilesystemPath,
} from "@pwragent/shared/path-display";
import {
  type AppServerSkillSummary,
  type AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  type DesktopApplicationsSnapshot,
  type MarkdownFileViewerContext,
  type ResolvedTranscriptFile,
} from "@pwragent/shared/contracts/settings";
import {
  Children,
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ClipboardEvent,
  type CSSProperties,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { fromMarkdown } from "mdast-util-from-markdown";
import ReactMarkdown, {
  type Components,
  type ExtraProps,
  type Options,
  type UrlTransform,
} from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { AppIcon } from "../../components/AppIcon";
import { CloseIcon, FileIcon, FolderIcon, PopoutIcon } from "../../icons";
import { rendererBoundaryTripwire } from "../../lib/boundary-tripwire";
import type { DesktopApi } from "../../lib/desktop-api";
import { isTranscriptImageProtocolUrl } from "../../lib/load-image-blob";
import { parseInstanceReferenceUrl } from "../../lib/instance-references";
import { InstanceChip } from "../federation/InstanceGlyph";
import { decodeMarkdownDestination } from "../../lib/directory-references";
import {
  protectComposerHyphenListItems,
  repairNestedLanguageFences,
} from "../../lib/markdown-fences";
import { useIncrementalMarkdownRenderer, useMarkdownMathRuntime } from "../../lib/markdown-rendering-options";
import type { MarkdownMathRuntime } from "../../lib/markdown-math-runtime";
import { MathClipboardApiContext } from "../../lib/math-clipboard-context";
import {
  resolveThreadHref,
  resolveTranscriptThreadIdText,
  useThreadLinks,
  type ThreadLinkSource,
} from "../../lib/thread-links";
import {
  resolvePullRequestHref,
  usePullRequestLinks,
} from "../../lib/pull-request-links";
import { expandTildePath, getHomeDir, tildifyPath } from "../../lib/tildify-path";
import { useModalDialog } from "../../lib/useModalDialog";
import { SaveMarkdownCopy } from "./SaveMarkdownCopy";
import { useFilePreviewRead } from "./useFilePreviewRead";
import { SkillChip } from "../composer/SkillChip";
import {
  ForgeReferenceLinkChip,
  PullRequestLinkChip,
  PullRequestNumberLinkChip,
} from "../pr-status/PullRequestLinkChip";
import { parseForgeReferenceUrl } from "@pwragent/shared/contracts/forge-references";
import { parsePullRequestArtifactUrl } from "@pwragent/shared/contracts/pull-request-artifacts";
import { PrArtifactLinkChip } from "../pr-status/PrArtifactLinkChip";
import { ThreadChip } from "./ThreadChip";
import { useRegisterPlacedImage } from "./placed-image-store";
import { TranscriptImage } from "./TranscriptImage";
import { TranscriptImageTile } from "./TranscriptImageTile";
import {
  parsePullRequestNumberHref,
  remarkPullRequestReferences,
} from "./remark-pull-request-references";
import { remarkBareAutolinkProseBoundary } from "./remark-bare-autolink-prose-boundary";
import { remarkEmojiShortcodes, type RemarkEmojiShortcodesOptions } from "./remark-emoji-shortcodes";
import { remarkTableProfile } from "./remark-table-profile";
import { useDeferredEmojiShortcodeCatalog } from "../../lib/useEmojiShortcodeCatalog";
import {
  buildSelectionClipboard,
  serializeTableElementToMarkdown,
} from "./selection-clipboard";
import { TableScrollContainer, type TableExpandContext } from "./TableScrollContainer";
import {
  TableDocumentModal,
  TableViewerConfigContext,
  type TableDocumentTarget,
} from "./TableDocumentModal";
import {
  extractTableTitleFromMarkdown,
  matchesTableRowFilter,
  normalizeExtractedTableMarkdown,
  parsePinFirstColumnRecommendation,
} from "./table-sticky-model";
import { TranscriptCodeBlock } from "./TranscriptCodeBlock";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { MermaidDiagram } from "./MermaidDiagram";
import { useMarkdownFileSource } from "./useMarkdownFileSource";
import { FileViewerHeader, splitFilePath } from "./FileViewerHeader";
import { HtmlFilePreview } from "./HtmlFilePreview";
import { inlineCodeLinkUrl, isSafeMarkdownUrl } from "./markdown-url-policy";
import {
  TranscriptFileRegistrationContext,
  useTranscriptFileReference,
  useTranscriptFiles,
} from "./useTranscriptFiles";
import {
  FilePreviewBody,
  FilePreviewCopyButton,
  filePreviewDocumentName,
} from "./FilePreview";
import {
  editorModifierLabel,
  FileLinkContextMenu,
  type FileLinkMenuRequest,
} from "./FileLinkContextMenu";
import {
  findMarkdownAnchorTarget,
  isSafeMarkdownFragmentUrl,
  orderedListGutter,
} from "./markdown-anchors";
import {
  hasBlockDirectionChild,
  resolveMarkdownContainerDirection,
} from "./markdown-direction";
import { markdownRemarkRehypeOptions, rehypeMarkdownHtml, remarkDetailsBlocks } from "./markdown-html-sanitize";
import { TranscriptDisclosureEntry, TranscriptDisclosures } from "./transcript-disclosure-state";
import { detachTranscriptBottomGlue } from "./transcript-scroll-fit";
import type { AssistantTextStream } from "../../lib/assistant-text-stream";
import { remarkBreaksWithTextOrigin, rehypeTextOrigin } from "./markdown-text-origin";
import { MarkdownStreamContext, MarkdownTextBlock, type HeadingTag } from "./MarkdownTextBlock";

type ThreadMarkdownProps = {
  stream?: AssistantTextStream;
  allowHtml?: boolean;
  applications?: DesktopApplicationsSnapshot;
  className?: string;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "copyRichText"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "openPath"
    | "onHtmlPreviewNavigation"
    | "platform"
    | "readConfigBootstrap"
    | "readHtmlPreviewAssets"
    | "readMarkdownFile"
    | "saveMarkdownCopy"
    | "revealSavedMarkdownCopy"
    | "resolveTranscriptFiles"
    | "revealPath"
  >;
  directoryPaths?: readonly string[];
  fileViewerContext?: MarkdownFileViewerContext;
  imageParts?: AppServerThreadImagePart[];
  onOpenImage?: (image: AppServerThreadImagePart) => void;
  /**
   * Absolute folder a relative link starts from: a viewed document's own
   * folder. Without it, relative links resolve against the thread's working
   * directory, as quoted bare paths do.
   */
  relativeLinkBase?: string;
  skills?: AppServerSkillSummary[];
  text: string;
  threadLinkSource?: ThreadLinkSource;
};

type EditorApplication = DesktopApplicationsSnapshot["editors"][number];

/**
 * True while rendering inside a `<pre>`. react-markdown v10 dropped the
 * `inline` prop on `code`, and a fence with no language carries no
 * `language-` class, so the class name alone cannot distinguish block code
 * from an inline span.
 */
const CodeBlockContext = createContext(false);
const MarkdownLinkContext = createContext(false);
const TableBodySectionContext = createContext(false);

const MarkdownCodeApiContext = createContext<
  Pick<DesktopApi, "copyText" | "copyRichText"> | undefined
>(undefined);
const MarkdownFragmentLinkContext = createContext<
  ((event: MouseEvent<HTMLAnchorElement>, href: string) => void) | undefined
>(undefined);

// Keep the component type stable as surrounding Markdown streams.
const MarkdownPre: NonNullable<Components["pre"]> = (preProps) => {
  const desktopApi = useContext(MarkdownCodeApiContext);
  const copyText = extractTextContent(preProps.children);
  const codeNode = preProps.node?.children[0];
  const classNames = codeNode?.type === "element"
    && codeNode.tagName === "code"
    && Array.isArray(codeNode.properties.className)
    ? codeNode.properties.className.filter((item): item is string => typeof item === "string")
    : [];
  if (classNames.includes("language-mermaid")) {
    return <MermaidDiagram source={copyText} desktopApi={desktopApi} />;
  }

  const languageClassName = classNames.find((name) => name.startsWith("language-"));

  return (
    <TranscriptCodeBlock
      code={copyText}
      desktopApi={desktopApi}
      languageClassName={languageClassName}
    >
      {/* Tells the nested `code` renderer it is block, not inline. A
          fence with no language produces a `<code>` with no
          `language-` class, so the class alone cannot tell them
          apart — and block code must never become a thread chip. */}
      <CodeBlockContext.Provider value={true}>
        {preProps.children}
      </CodeBlockContext.Provider>
    </TranscriptCodeBlock>
  );
};

function clipboardTextFromFragment(fragment: DocumentFragment): string {
  const container = document.createElement("div");
  container.setAttribute("aria-hidden", "true");
  container.style.position = "fixed";
  container.style.left = "-100000px";
  container.style.top = "0";
  container.style.pointerEvents = "none";
  container.style.whiteSpace = "pre-wrap";
  container.append(fragment.cloneNode(true));
  document.body.append(container);
  const text = container.innerText || container.textContent || "";
  container.remove();
  return text;
}

// `user-select: all` makes Chromium select the whole chip on a mousedown
// inside it, so a plain click to open the PR left the chip highlighted and a
// drag started on it began a selection. Refusing the mousedown's default keeps
// the click and leaves a drag that merely crosses a chip atomic. Shift still
// extends an existing selection over the chip.
function suppressPullRequestChipSelectionStart(
  event: MouseEvent<HTMLDivElement>,
): void {
  if (
    event.button === 0
    && !event.shiftKey
    && event.target instanceof Element
    && event.target.closest("[data-pr-chip]")
  ) {
    event.preventDefault();
  }
}

// A selection inside one message copies as Markdown text plus clean HTML, so
// plain-text targets keep list numbers and bullets. A selection that runs past
// this message keeps the browser's copy, with PR chips rewritten to URLs.
function copyTranscriptSelection(
  event: ClipboardEvent<HTMLDivElement>,
): void {
  // A nested document viewer is portalled here through React, and its own
  // ThreadMarkdown has already answered the event.
  if (event.isDefaultPrevented()) {
    return;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return;
  }

  const range = selection.getRangeAt(0);
  if (event.currentTarget.contains(range.commonAncestorContainer)) {
    const clipboard = buildSelectionClipboard(range, event.currentTarget);
    if (clipboard) {
      event.clipboardData.setData("text/plain", clipboard.text);
      event.clipboardData.setData("text/html", clipboard.html);
      event.preventDefault();
    }
    return;
  }

  copySelectedPullRequestLinks(event, range);
}

function copySelectedPullRequestLinks(
  event: ClipboardEvent<HTMLDivElement>,
  range: Range,
): void {
  const fragment = range.cloneContents();
  const pullRequestChips = fragment.querySelectorAll<HTMLElement>(
    "[data-pr-chip][data-pr-url]",
  );
  if (pullRequestChips.length === 0) {
    return;
  }

  pullRequestChips.forEach((chip) => {
    const href = chip.dataset.prUrl;
    if (!href) {
      return;
    }

    const link = document.createElement("a");
    link.href = href;
    link.textContent = href;
    chip.replaceWith(link);
  });

  const plainText = clipboardTextFromFragment(fragment);
  const html = document.createElement("div");
  html.append(fragment);
  event.clipboardData.setData("text/plain", plainText);
  event.clipboardData.setData("text/html", html.innerHTML);
  event.preventDefault();
}

function TranscriptCode(props: {
  children: ReactNode;
  className?: string;
  editorName?: string;
  onOpenSkillInEditor?: (skill: SkillActionTarget) => void;
  onViewSkillMarkdown?: (skill: SkillActionTarget) => void;
  skill?: AppServerSkillSummary;
}) {
  const threadLinks = useThreadLinks();
  const insideCodeBlock = useContext(CodeBlockContext);
  const insideLink = useContext(MarkdownLinkContext);
  const isBlockCode = insideCodeBlock || (props.className?.includes("language-") ?? false);
  const inlineText = !isBlockCode && !insideLink ? extractTextContent(props.children) : "";
  const renderState = useContext(MarkdownRenderContext);
  const threadLinkSource = renderState?.threadLinkSource;
  const threadLink = inlineText ? resolveTranscriptThreadIdText(inlineText, threadLinks, threadLinkSource) : undefined;
  const candidateUrl = inlineText ? inlineCodeLinkUrl(inlineText) : undefined;
  // A thread URL opens only when it names a thread this surface can show.
  // Otherwise the span stays copyable code rather than an inert link.
  const linkUrl = candidateUrl && isThreadUrl(candidateUrl)
    && !(threadLinks && resolveThreadHref(candidateUrl, threadLinks, threadLinkSource))
    ? undefined
    : candidateUrl;
  const canReferenceFile = !isBlockCode && !insideLink && !props.skill && !candidateUrl && !threadLink;
  const relativeLinkBase = renderState?.relativeLinkBase;
  const quotedLink = useMemo(
    () => (canReferenceFile ? markdownLinkFileReference(inlineText, relativeLinkBase) : undefined),
    [canReferenceFile, inlineText, relativeLinkBase],
  );
  useTranscriptFileReference(quotedLink?.reference ?? inlineText, canReferenceFile);
  const quotedLinkFile = quotedLink ? renderState?.inlineFiles.get(quotedLink.reference) : undefined;
  const quotedLinkHref = quotedLinkFile ? quotedLink?.href || resolvedFileHref(quotedLinkFile) : "";

  if (threadLink && threadLinks) {
    return <ThreadChip link={threadLink} onOpen={threadLinks.show} />;
  }

  if (isBlockCode) {
    return <code className={props.className}>{props.children}</code>;
  }

  if (insideLink) {
    return <code className="transcript-message__code" dir="ltr">{props.children}</code>;
  }

  if (quotedLink && quotedLinkHref) {
    // The owner found the file, so the span renders as the link the model
    // meant to write, without the backticks.
    return (
      <MarkdownExternalAnchor href={quotedLinkHref}>
        {quotedLink.labelIsCode
          ? <code className="transcript-message__code" dir="ltr">{quotedLink.label}</code>
          : quotedLink.label}
      </MarkdownExternalAnchor>
    );
  }

  if (linkUrl) {
    // A code span holding one explicit URL renders exactly as the markdown
    // link [`url`](url) would: same chips for pull requests and threads,
    // same scheme filter, and the native menu's Copy Link replaces
    // copy-on-click.
    return (
      <MarkdownExternalAnchor href={linkUrl}>
        <code className="transcript-message__code" dir="ltr">{props.children}</code>
      </MarkdownExternalAnchor>
    );
  }

  if (props.skill?.path) {
    return (
      <SkillChip
        editorName={props.editorName}
        onOpenInEditor={props.onOpenSkillInEditor}
        onViewMarkdown={props.onViewSkillMarkdown}
        skill={props.skill}
        transcript={true}
      />
    );
  }

  const copyText = inlineText;

  if (!copyText) {
    return <code className="transcript-message__code" dir="ltr">{props.children}</code>;
  }

  return <InlineTranscriptCode text={copyText}>{props.children}</InlineTranscriptCode>;
}

function InlineTranscriptCode(props: { children: ReactNode; text: string }) {
  const {
    desktopApi,
    directoryPaths,
    isRemote,
    inlineFiles,
    previewReasons,
    editorApplication,
    openLocalFileInEditor,
    openFileLinkContextMenu,
    viewLocalFile,
  } = useContext(MarkdownRenderContext)!;
  // Start with the full visible snippet in both states so voice control can
  // address the button by the text on screen.
  const reason = previewReasons.size && isFilePreviewPath(splitFileLineSuffix(props.text).path) ? previewReasons.get(props.text) : undefined;
  const description = reason ? `Preview unavailable · ${reason}` : undefined;
  const inlineCopyButton = (
    <TranscriptCopyButton
      as="span"
      className="transcript-message__inline-code transcript-copy-button--inline"
      copiedLabel={`${props.text}, copied to clipboard`}
      desktopApi={desktopApi}
      dir="ltr"
      label={`${props.text}, copy inline code`}
      text={props.text}
      description={description}
      onContextMenu={description ? (event) => openFileLinkContextMenu(
        event, { path: props.text, label: props.text }, false, description,
      ) : undefined}
      tooltip={{ label: description ? `Copy inline code\n${description}` : "Copy inline code", copiedLabel: "Copied to clipboard" }}
    >
      <code className="transcript-message__code" dir="ltr">{props.children}</code>
    </TranscriptCopyButton>
  );
  const target = inlineFiles.get(props.text);
  if (target) {
    const canPreview = Boolean(target.previewable && desktopApi?.readMarkdownFile);
    const canOpenInEditor = Boolean(editorApplication && desktopApi?.openApplication);
    const viewerTarget: MarkdownViewerTarget = { ...target, label: props.text };
    return (
      <span
        className="thread-markdown__file-link"
        dir="ltr"
        onClickCapture={(event) => {
          if (
            isEditorModifierClick(event)
            && !(event.target instanceof Element && event.target.closest(".thread-markdown__file-copy"))
            && openLocalFileInEditor(target)
          ) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onContextMenu={(event) => {
          openFileLinkContextMenu(event, viewerTarget, canPreview);
        }}
      >
        {canPreview || desktopApi?.openPath ? (
          // A resolved file is actionable; unresolved inline code still copies.
          // The chip previews or opens, so the path copies from its own button.
          <>
            <a
              className="thread-markdown__file-chip tooltip-target"
              href={`file://${encodeURI(target.path)}`}
              data-tooltip={localFileLinkTooltip({
                path: target.path,
                canPreview,
                directoryPaths,
                isRemote,
                editorName: canOpenInEditor ? editorApplication?.name : undefined,
                platform: desktopApi?.platform,
              })}
              onClick={(event) => {
                event.preventDefault();
                if (isEditorModifierClick(event) && openLocalFileInEditor(target)) {
                  return;
                }
                if (canPreview) {
                  viewLocalFile(viewerTarget);
                } else {
                  openLocalFileWithOsDefault(desktopApi, target.path);
                }
              }}
            >
              <code className="thread-markdown__file-chip-code">
                {withLeadingFileIcon(
                  <FileIcon className="thread-markdown__file-chip-icon" size={12} aria-hidden="true" />,
                  props.children,
                )}
              </code>
            </a>
            <TranscriptCopyButton
              className="thread-markdown__file-copy"
              copiedLabel="Copied path"
              desktopApi={desktopApi}
              label={`Copy path ${formatThreadFilePath(target.path, directoryPaths, isRemote ? undefined : getHomeDir())}`}
              text={target.path}
            />
          </>
        ) : inlineCopyButton}
      </span>
    );
  }

  return inlineCopyButton;
}

type LocalFileTarget = {
  path: string;
  line?: number;
  endLine?: number;
  column?: number;
};

type MarkdownViewerTarget = LocalFileTarget & {
  label: string;
};

type SkillActionTarget = AppServerSkillSummary & LocalFileTarget;

type MarkdownSource = {
  markdownText: string;
  sourceMarkdownText: string;
};

// Every field is stable while only the message text changes, so a streaming
// chunk does not re-render the consumers inside frozen incremental blocks.
// Read the text through `readSource`: a frozen block's source prefix and node
// positions never change, so what it read when it rendered stays correct.
type MarkdownRenderState = {
  desktopApi: ThreadMarkdownProps["desktopApi"];
  directoryPaths?: readonly string[];
  isRemote?: boolean;
  threadLinkSource: ThreadMarkdownProps["threadLinkSource"];
  readSource: () => MarkdownSource;
  openImage?: (image: AppServerThreadImagePart) => void;
  editorApplication?: EditorApplication;
  imagePartsByPath?: ReadonlyMap<string, AppServerThreadImagePart>;
  imageBase?: string;
  skillsByPath: Map<string, AppServerSkillSummary & { path: string }>;
  skillsByToken: Map<string, AppServerSkillSummary & { path: string }>;
  sharedSkillNames: ReturnType<typeof findSharedSkillNames>;
  inlineFiles: Map<string, ResolvedTranscriptFile>;
  previewReasons: Map<string, string>;
  relativeLinkBase?: string;
  viewLocalFile: (target: MarkdownViewerTarget) => void;
  viewTable: (target: TableDocumentTarget) => void;
  openLocalFileInEditor: (target: LocalFileTarget) => boolean;
  openLocalFileLink: (event: MouseEvent<HTMLAnchorElement>, href: string, label: string) => void;
  openFileLinkContextMenu: (
    event: MouseEvent<HTMLElement>,
    target: MarkdownViewerTarget,
    canPreview: boolean,
    unavailable?: string,
  ) => void;
  openSkillMarkdownInEditor: (skill: SkillActionTarget) => void;
  viewSkillMarkdown: (skill: SkillActionTarget) => void;
};

const MarkdownRenderContext = createContext<MarkdownRenderState | undefined>(undefined);

type MarkdownAnchorProps = AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps & {
  "data-footnote-backref"?: unknown;
  "data-footnote-ref"?: unknown;
};

// Fragment and footnote links only depend on the stable root-scoped click
// handler. Isolating them from MarkdownRenderContext keeps frozen links from
// re-rendering on every streaming chunk.
function MarkdownFragmentAnchor(anchorProps: MarkdownAnchorProps & { href: string }) {
  const openFragmentLink = useContext(MarkdownFragmentLinkContext);
  const footnoteRef = anchorProps["data-footnote-ref"];
  const footnoteBackref = anchorProps["data-footnote-backref"];
  const isFootnoteRef = footnoteRef !== undefined && footnoteRef !== false;
  const isFootnoteBackref = footnoteBackref !== undefined && footnoteBackref !== false;

  return (
    <a
      aria-describedby={anchorProps["aria-describedby"]}
      aria-label={anchorProps["aria-label"]}
      className={[
        "transcript-message__link",
        anchorProps.className,
      ].filter(Boolean).join(" ")}
      data-footnote-backref={isFootnoteBackref ? "" : undefined}
      data-footnote-ref={isFootnoteRef ? "" : undefined}
      href={anchorProps.href}
      id={anchorProps.id}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
        }
      }}
      onClick={(event) => {
        openFragmentLink?.(event, anchorProps.href);
      }}
      title={anchorProps.title}
    >
      <MarkdownLinkContext.Provider value={true}>
        {anchorProps.children}
      </MarkdownLinkContext.Provider>
    </a>
  );
}

function normalizeUrlForBareCheck(value: string): string {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

function isBareArtifactLinkText(
  label: string,
  href: string,
  canonicalUrl: string,
): boolean {
  if (!label) return true;
  const normalizedLabel = normalizeUrlForBareCheck(label);
  return (
    normalizedLabel === normalizeUrlForBareCheck(href)
    || normalizedLabel === normalizeUrlForBareCheck(canonicalUrl)
  );
}

function MarkdownExternalAnchor(anchorProps: MarkdownAnchorProps & { href: string }) {
  const {
    desktopApi,
    directoryPaths,
    isRemote,
    threadLinkSource,
    openImage,
    readSource,
    editorApplication,
    imagePartsByPath,
    skillsByPath,
    sharedSkillNames,
    openSkillMarkdownInEditor,
    viewSkillMarkdown,
    openLocalFileLink,
    openFileLinkContextMenu,
    inlineFiles,
    relativeLinkBase,
  } = useContext(MarkdownRenderContext)!;
  // Navigation membership affects these links, not the parsed document.
  // Subscribe in the leaf so unchanged Markdown is not parsed again.
  const threadLinks = useThreadLinks();
  const pullRequestLinks = usePullRequestLinks();
  const { href } = anchorProps;
  const localTarget = localFileTargetFromHref(href);
  const isLocalPreviewFile = Boolean(
    localTarget && isFilePreviewPath(localTarget.path)
  );
  const skillPath = localTarget?.path;
  const label = extractTextContent(anchorProps.children).trim();
  const source = sourceForNode(readSource().markdownText, anchorProps.node);
  // A relative destination has no URL of its own. Once the owner finds the
  // file it names, the link opens that file.
  const relativeLink = useMemo(
    () => (!href && source ? markdownLinkFileReference(source, relativeLinkBase) : undefined),
    [href, source, relativeLinkBase],
  );
  useTranscriptFileReference(relativeLink?.reference ?? "", Boolean(relativeLink));
  const relativeLinkFile = relativeLink ? inlineFiles.get(relativeLink.reference) : undefined;
  // Guarded: an empty href would land back in this branch.
  const relativeLinkHref = relativeLinkFile ? resolvedFileHref(relativeLinkFile) : "";
  if (relativeLinkHref) {
    return <MarkdownExternalAnchor {...anchorProps} href={relativeLinkHref} />;
  }
  const linkedImage = findMarkdownLinkedImagePart(
    imagePartsByPath,
    windowsMarkdownDestinationFromSource(source) ?? href,
  );
  const linkedChildren = (
    <MarkdownLinkContext.Provider value={true}>
      {anchorProps.children}
    </MarkdownLinkContext.Provider>
  );

  if (isImplicitBareAutolink({ href, label, source })) {
    return <>{anchorProps.children}</>;
  }

  const instanceId = parseInstanceReferenceUrl(href);
  if (instanceId) {
    return <InstanceChip instanceId={instanceId} label={label} />;
  }

  if (isThreadUrl(href)) {
    const threadLink = resolveThreadHref(
      href,
      threadLinks,
      threadLinkSource,
    );
    if (threadLink && threadLinks) {
      return (
        <ThreadChip
          fallbackLabel={label}
          link={threadLink}
          onOpen={threadLinks.show}
        />
      );
    }

    // The link names a thread this profile does not have, or renders on a
    // surface with no navigation (Activity, Changelog, file viewer). Show
    // the author's text rather than an anchor that goes nowhere — and
    // never let `pwragent:` reach the external-open path below.
    return <>{anchorProps.children}</>;
  }

  const pullRequestNumber = parsePullRequestNumberHref(href);
  if (pullRequestNumber) {
    return (
      <PullRequestNumberLinkChip number={pullRequestNumber}>
        {linkedChildren}
      </PullRequestNumberLinkChip>
    );
  }

  // What an issue, stack or PR link falls back to when its number names nothing.
  const plainForgeLink = (
    <a
      className="transcript-message__link"
      href={href}
      onClick={(event) => {
        openLocalFileLink(event, href, label);
      }}
      rel="noopener noreferrer"
      target="_blank"
      title={href}
    >
      {linkedChildren}
    </a>
  );
  const pullRequestArtifact = parsePullRequestArtifactUrl(href);
  if (pullRequestArtifact) {
    const authoredLabel = isBareArtifactLinkText(label, href, pullRequestArtifact.url)
      ? undefined
      : label;
    return (
      <PrArtifactLinkChip
        link={pullRequestArtifact}
        authoredLabel={authoredLabel}
        fallback={plainForgeLink}
      />
    );
  }

  const pullRequest = resolvePullRequestHref(href, pullRequestLinks);
  if (pullRequest) {
    return <PullRequestLinkChip pr={pullRequest} fallback={plainForgeLink} />;
  }

  // github.com issues and stacks, gitlab.com issues. PR paths matched above.
  const forgeReference = parseForgeReferenceUrl(href);
  if (forgeReference && forgeReference.pathKind !== "pull_request") {
    return <ForgeReferenceLinkChip reference={forgeReference}>{plainForgeLink}</ForgeReferenceLinkChip>;
  }

  if (linkedImage && openImage) {
    return (
      <a
        className="transcript-message__link"
        href={linkedImage.url}
        onClick={(event) => {
          event.preventDefault();
          openImage?.(linkedImage);
        }}
        title="Open image in PwrAgent"
      >
        {linkedChildren}
      </a>
    );
  }

  if (label.startsWith("@") && localTarget) {
    // Composer directory-reference chip (`[@label](~/path)`) —
    // render it back as a chip in the transcript, mirroring how
    // `[$name](path)` skill links become SkillChips.
    return (
      <span
        className="chip directory-chip tooltip-target"
        data-tooltip={tildifyPath(localTarget.path)}
        dir="ltr"
        tabIndex={0}
      >
        <FolderIcon size={13} aria-hidden="true" />
        <span className="skill-chip__label">{label}</span>
      </span>
    );
  }

  if (
    skillPath &&
    (
      isSkillMarkdownPath(skillPath)
      || skillsByPath.has(skillPath)
      || label.startsWith("$")
    )
  ) {
    const skill = skillsByPath.get(skillPath) ?? {
      name: skillNameFromPath(skillPath, label),
      path: skillPath,
    };
    const chipLabel = label.toLowerCase() === "skill.md"
      ? skillNameFromPath(skillPath, label)
      : label;

    return (
      <SkillChip
        editorName={editorApplication?.name}
        label={chipLabel || undefined}
        onOpenInEditor={editorApplication && desktopApi?.openApplication
          ? openSkillMarkdownInEditor
          : undefined}
        onViewMarkdown={desktopApi?.readMarkdownFile
          ? viewSkillMarkdown
          : undefined}
        showOrigin={isSharedSkillName(sharedSkillNames, skill.name)}
        skill={skill}
        target={localTarget}
        transcript={true}
      />
    );
  }

  if (!href) {
    return <>{anchorProps.children}</>;
  }

  if (localTarget) {
    const canPreview = isLocalPreviewFile && Boolean(desktopApi?.readMarkdownFile);
    const canOpenInEditor = Boolean(editorApplication && desktopApi?.openApplication);
    const targetLabel = label || fileNameFromPath(localTarget.path);
    return (
      <a
        className="transcript-message__link tooltip-target"
        data-tooltip={localFileLinkTooltip({
          path: localTarget.path,
          canPreview,
          directoryPaths,
          isRemote,
          editorName: canOpenInEditor ? editorApplication?.name : undefined,
          platform: desktopApi?.platform,
        })}
        href={href || undefined}
        onClick={(event) => {
          openLocalFileLink(event, href, label);
        }}
        onContextMenu={(event) => {
          openFileLinkContextMenu(event, { ...localTarget, label: targetLabel }, canPreview);
        }}
        rel="noopener noreferrer"
        target="_blank"
      >
        {isLocalPreviewFile ? (
          <MarkdownLinkContext.Provider value={true}>
            {withLeadingFileIcon(
              <FileIcon className="thread-markdown__file-link-icon" size={12} aria-hidden="true" />,
              anchorProps.children,
            )}
          </MarkdownLinkContext.Provider>
        ) : (
          linkedChildren
        )}
      </a>
    );
  }

  return (
    <a
      className="transcript-message__link"
      href={href || undefined}
      onClick={(event) => {
        openLocalFileLink(event, href, label);
      }}
      rel="noopener noreferrer"
      target="_blank"
      title={href || undefined}
    >
      {linkedChildren}
    </a>
  );
}

function markdownHeading(tag: HeadingTag) {
  return function MarkdownHeading({ node, className, children, id }: ExtraProps & {
    className?: string; children?: ReactNode; id?: string;
  }) {
    return <MarkdownTextBlock tag={tag} node={node} id={id} dir="auto"
      className={["transcript-message__heading", className].filter(Boolean).join(" ")}>
      {children}
    </MarkdownTextBlock>;
  };
}

// Component types must outlive snapshot updates. Recreating them replaces the
// document's DOM, clearing selections and closing nested document viewers.
const MarkdownDetails: NonNullable<Components["details"]> = function MarkdownDetails(props) {
  const remembered = useContext(TranscriptDisclosures);
  const entry = useContext(TranscriptDisclosureEntry);
  const key = useRef<string>(undefined);
  const bind = useCallback((node: HTMLDetailsElement | null) => {
    key.current = undefined;
    if (!node || !remembered) return;
    const row = node.closest(".transcript-list__item");
    if (!row) return;
    // Several Markdown documents (and nested disclosures with identical
    // summaries) can share one row. Its DOM path survives a virtual remount.
    const path: number[] = [];
    for (let element: Element = node; element !== row && element.parentElement; element = element.parentElement) {
      let offset = 0;
      for (let prev = element.previousElementSibling; prev; prev = prev.previousElementSibling) offset++;
      path.push(offset);
    }
    key.current = JSON.stringify([entry, "markdown-details", path]);
    if (remembered.has(key.current)) node.open = !props.open;
  }, [entry, props.open, remembered]);
  return (
    <details
      ref={bind}
      className="thread-markdown__details"
      dir={resolveMarkdownContainerDirection(props.node, props.children)}
      open={props.open}
      onToggle={event => {
        if (event.target !== event.currentTarget || !key.current || !remembered) return;
        if (event.currentTarget.open !== Boolean(props.open)) remembered.add(key.current);
        else remembered.delete(key.current);
      }}
    >
      {props.children}
    </details>
  );
};

const markdownComponents: Components = {
  a: function MarkdownAnchor(anchorProps) {
    const href = typeof anchorProps.href === "string" ? anchorProps.href : "";
    if (isSafeMarkdownFragmentUrl(href)) {
      return <MarkdownFragmentAnchor {...anchorProps} href={href} />;
    }
    return <MarkdownExternalAnchor {...anchorProps} href={href} />;
  },
  blockquote: function MarkdownBlockquote(blockquoteProps) {
    const { desktopApi, readSource } = useContext(MarkdownRenderContext)!;
    const copyText = normalizeBlockquoteCopyText(
      sourceForNode(readSource().sourceMarkdownText, blockquoteProps.node) ??
        extractTextContent(blockquoteProps.children)
    );
    const dir = resolveMarkdownContainerDirection(
      blockquoteProps.node,
      blockquoteProps.children,
    );

    return (
      <blockquote
        className="transcript-message__blockquote"
        aria-label="Quoted text"
        dir={dir}
        tabIndex={0}
      >
        {copyText ? (
          <TranscriptCopyButton
            className="transcript-copy-button--section"
            copiedLabel="Copied quote"
            desktopApi={desktopApi}
            label="Copy quote"
            text={copyText}
          />
        ) : null}
        {blockquoteProps.children}
      </blockquote>
    );
  },
  code: function MarkdownCode(codeProps) {
    const {
      desktopApi,
      skillsByToken,
      editorApplication,
      openSkillMarkdownInEditor,
      viewSkillMarkdown,
    } = useContext(MarkdownRenderContext)!;
    const skill = skillsByToken.get(extractTextContent(codeProps.children));
    return (
      <TranscriptCode
        className={codeProps.className}
        editorName={editorApplication?.name}
        onOpenSkillInEditor={editorApplication && desktopApi?.openApplication
          ? openSkillMarkdownInEditor
          : undefined}
        onViewSkillMarkdown={desktopApi?.readMarkdownFile
          ? viewSkillMarkdown
          : undefined}
        skill={skill}
      >
        {codeProps.children}
      </TranscriptCode>
    );
  },
  details: MarkdownDetails,
  h1: markdownHeading("h1"),
  h2: markdownHeading("h2"),
  h3: markdownHeading("h3"),
  h4: markdownHeading("h4"),
  h5: markdownHeading("h5"),
  h6: markdownHeading("h6"),
  hr() {
    return <hr className="transcript-message__rule" />;
  },
  img: function MarkdownImage(imageProps) {
    const { desktopApi, readSource, imagePartsByPath, imageBase, openImage } = useContext(MarkdownRenderContext)!;
    const insideLink = useContext(MarkdownLinkContext);
    const altText = typeof imageProps.alt === "string" ? imageProps.alt : "";
    const rawSource = sourceForNode(readSource().markdownText, imageProps.node);
    const href = windowsMarkdownDestinationFromSource(rawSource)
      ?? (typeof imageProps.src === "string" ? imageProps.src : "");

    // An image the author placed renders where they placed it, a table cell
    // included, when main materialized it. It registers while rendered, so
    // the message's strip leaves it out.
    const imagePart = findMarkdownLinkedImagePart(imagePartsByPath, href, imageBase);
    useRegisterPlacedImage(imagePart ? imagePartPlacementKey(imagePart) : undefined);
    const literalFallback = imagePart
      ? undefined
      : classifyMarkdownImageLiteralFallback(href, rawSource, imagePartsByPath);
    const fallbackReason = literalFallback?.reason;
    const fallbackCount = literalFallback?.count;
    const fallbackKey = literalFallback?.key;
    useEffect(() => {
      if (!fallbackReason) return;
      rendererBoundaryTripwire.record({
        kind: "markdown-image-literal-fallback",
        surface: "renderer",
        reason: fallbackReason,
        ...(fallbackCount !== undefined ? { count: fallbackCount } : {}),
      });
    }, [fallbackReason, fallbackCount, fallbackKey]);
    if (imagePart && insideLink) {
      // The link owns the click: a lightbox button inside it would open the
      // lightbox and follow the link at once.
      return (
        <span className="thread-markdown__inline-image">
          {imagePart.unavailableReason ? altText || imagePart.alt : (
            <TranscriptImage
              className="thread-markdown__linked-image"
              src={transcriptImagePreviewUrl(imagePart.url)}
              alt={altText || imagePart.alt || "Linked image"}
              width={imagePart.width}
              height={imagePart.height}
              loading="lazy"
            />
          )}
        </span>
      );
    }
    if (imagePart) {
      return (
        <span className="thread-markdown__inline-image">
          <TranscriptImageTile
            alt={altText || undefined}
            ariaLabel={`Expand image ${altText || imagePart.alt || "preview"}`}
            desktopApi={desktopApi}
            fluid
            imageNumber={1}
            imagePart={imagePart}
            onOpenImage={openImage}
          />
        </span>
      );
    }

    const src = denormalizeMarkdownUrl(href);
    const title = typeof imageProps.title === "string" ? ` "${imageProps.title}"` : "";

    return (
      <span className="thread-markdown__image-literal">
        {`![${altText}](${src}${title})`}
      </span>
    );
  },
  li({ node, ...listItemProps }) {
    const dir = hasBlockDirectionChild(node)
      ? resolveMarkdownContainerDirection(node, listItemProps.children)
      : "auto";
    return <MarkdownTextBlock tag="li" node={node} dir={dir} {...listItemProps} />;
  },
  ol(listProps) {
    const gutter = orderedListGutter(
      listProps.start,
      countOrderedListItems(listProps.node, listProps.children),
    );
    const style = gutter
      ? ({ "--list-gutter": gutter } as CSSProperties)
      : undefined;
    const dir = resolveMarkdownContainerDirection(listProps.node, listProps.children);
    return (
      <ol
        className={[
          "transcript-message__list",
          listProps.className,
        ].filter(Boolean).join(" ")}
        dir={dir}
        start={listProps.start}
        style={style}
      >
        {listProps.children}
      </ol>
    );
  },
  p({ node, children }) {
    return <MarkdownTextBlock tag="p" node={node} className="transcript-message__paragraph" dir="auto">{children}</MarkdownTextBlock>;
  },
  pre: MarkdownPre,
  summary(summaryProps) {
    return (
      <summary className="thread-markdown__summary" dir="auto">
        {summaryProps.children}
      </summary>
    );
  },
  table: function MarkdownTable(tableProps) {
    const renderState = useContext(MarkdownRenderContext)!;
    const viewerConfig = useContext(TableViewerConfigContext);
    const pinRecommendation = parsePinFirstColumnRecommendation(
      dataTableProperty(tableProps.node, "dataPinFirstCol", "data-pin-first-col"),
    );
    const columnCount = parsePositiveInt(
      dataTableProperty(tableProps.node, "dataTableCols", "data-table-cols"),
    );
    const rowCount = parsePositiveInt(
      dataTableProperty(tableProps.node, "dataTableRows", "data-table-rows"),
    );
    const allowPopout = viewerConfig?.allowPopout !== false;
    const copyApi = useContext(MarkdownCodeApiContext);
    // The table's own source, so a copy keeps its alignment row, escaped
    // pipes, and TeX exactly as written; the rendered table is the fallback.
    const resolveTableMarkdown = useCallback(
      (tableElement: HTMLTableElement | null): string => {
        const rawSource = sourceForNode(renderState.readSource().sourceMarkdownText, tableProps.node);
        const fallbackMarkdown = tableElement
          ? serializeTableElementToMarkdown(tableElement)
          : "";
        const baseMarkdown = normalizeExtractedTableMarkdown(
          rawSource,
          fallbackMarkdown,
        );
        return baseMarkdown
          ? appendMarkdownReferenceDefinitions(
            baseMarkdown,
            renderState.readSource().sourceMarkdownText,
          )
          : "";
      },
      [renderState, tableProps.node],
    );
    const copyOptions = useMemo(
      () => ({ desktopApi: copyApi, resolveMarkdown: resolveTableMarkdown }),
      [copyApi, resolveTableMarkdown],
    );
    const handleExpand = useCallback(
      (context: TableExpandContext) => {
        const markdown = resolveTableMarkdown(context.tableElement);
        if (!markdown) {
          return;
        }
        const title = extractTableTitleFromMarkdown(
          renderState.readSource().sourceMarkdownText,
          nodeStartOffset(tableProps.node),
        );
        renderState.viewTable({
          columnCount,
          initialPinnedFirstColumn: context.pinnedFirstColumn,
          markdown,
          pinRecommendation,
          rowCount,
          title,
        });
      },
      [
        columnCount,
        pinRecommendation,
        renderState,
        resolveTableMarkdown,
        rowCount,
        tableProps.node,
      ],
    );

    const tableDir = resolveMarkdownContainerDirection(
      tableProps.node,
      tableProps.children,
    );

    return (
      <TableScrollContainer
        copy={allowPopout ? copyOptions : undefined}
        dir={tableDir}
        onExpand={allowPopout ? handleExpand : undefined}
        pinRecommendation={pinRecommendation}
        pinnedFirstColumn={viewerConfig?.pinnedFirstColumn}
        showToolbar={allowPopout}
        stickyHeader={viewerConfig?.stickyHeader ?? "scroll-ancestor"}
      >
        <table
          className="thread-markdown__table"
          data-images={hastContainsImage(
            tableProps.node,
            (src) => Boolean(findMarkdownLinkedImagePart(renderState.imagePartsByPath, src, renderState.imageBase)),
          ) ? "true" : undefined}
          data-pin-first-col={pinRecommendation !== "none" ? pinRecommendation : undefined}
        >
          {tableProps.children}
        </table>
      </TableScrollContainer>
    );
  },
  tbody(tableBodyProps) {
    return (
      <TableBodySectionContext.Provider value={true}>
        <tbody className="thread-markdown__tbody">{tableBodyProps.children}</tbody>
      </TableBodySectionContext.Provider>
    );
  },
  td(tableCellProps) {
    return (
      <td
        className="thread-markdown__td"
        colSpan={tableCellProps.colSpan}
        dir="auto"
        rowSpan={tableCellProps.rowSpan}
        style={tableCellAlignStyle(tableCellProps.style, tableCellProps.align)}
        data-col-kind={dataColKind(tableCellProps.node)}
        data-cell-math={dataCellMath(tableCellProps.node)}
      >
        {tableCellProps.children}
      </td>
    );
  },
  th(tableHeaderCellProps) {
    return (
      <th
        className="thread-markdown__th"
        colSpan={tableHeaderCellProps.colSpan}
        dir="auto"
        rowSpan={tableHeaderCellProps.rowSpan}
        style={tableCellAlignStyle(tableHeaderCellProps.style, tableHeaderCellProps.align)}
        data-col-kind={dataColKind(tableHeaderCellProps.node)}
        data-cell-math={dataCellMath(tableHeaderCellProps.node)}
      >
        {tableHeaderCellProps.children}
      </th>
    );
  },
  thead(tableHeadProps) {
    return <thead className="thread-markdown__thead">{tableHeadProps.children}</thead>;
  },
  tr: function MarkdownTableRow(tableRowProps) {
    const inBody = useContext(TableBodySectionContext);
    const filterQuery = useContext(TableViewerConfigContext)?.rowFilterQuery ?? "";
    const hidden = inBody && filterQuery.trim().length > 0
      ? !matchesTableRowFilter(extractTextContent(tableRowProps.children), filterQuery)
      : false;
    return (
      <tr className="thread-markdown__tr" hidden={hidden || undefined}>
        {tableRowProps.children}
      </tr>
    );
  },
  ul(listProps) {
    const dir = resolveMarkdownContainerDirection(listProps.node, listProps.children);
    return (
      <ul
        className={[
          "transcript-message__list",
          listProps.className,
        ].filter(Boolean).join(" ")}
        dir={dir}
      >
        {listProps.children}
      </ul>
    );
  },
};

// Parsing belongs to the document text and parser configuration, not the
// surrounding application snapshot, file hydration, or document-viewer state.
// Context consumers below this boundary still update their links and controls.
const MarkdownDocument = memo(function MarkdownDocument(props: {
  allowHtml: boolean;
  text: string;
  mathRuntime?: MarkdownMathRuntime;
}) {
  const availableRenderer = useIncrementalMarkdownRenderer();
  const [selection, setSelection] = useState(() => ({
    text: props.text,
    renderer: availableRenderer,
  }));
  // Loading or enabling the experiment must not reparse settled messages or
  // replace their DOM (and selection). Adopt it on the next text change;
  // disabling still takes effect immediately. State keeps aborted renders
  // from changing the renderer chosen by the committed document.
  if (props.text !== selection.text || (!availableRenderer && selection.renderer)) {
    setSelection({ text: props.text, renderer: availableRenderer });
  }
  return <MarkdownDocumentContent {...props} IncrementalRenderer={selection.renderer} />;
});

const MarkdownDocumentContent = memo(function MarkdownDocumentContent(props: {
  allowHtml: boolean;
  text: string;
  mathRuntime?: MarkdownMathRuntime;
  IncrementalRenderer: ReturnType<typeof useIncrementalMarkdownRenderer>;
}) {
  const { IncrementalRenderer } = props;
  const documentId = useId();
  const trackOrigin = Boolean(useContext(MarkdownStreamContext));
  const { catalog: emojiCatalog, requestCatalog: requestEmojiCatalog } =
    useDeferredEmojiShortcodeCatalog();
  const remarkPlugins = useMemo<Options["remarkPlugins"]>(() => [
    ...(props.mathRuntime?.remarkPlugins ?? []),
    // May reparse the tree before the line-break transform.
    remarkBareAutolinkProseBoundary,
    trackOrigin ? remarkBreaksWithTextOrigin : remarkBreaks,
    [remarkGfm, { singleTilde: false }],
    remarkPullRequestReferences,
    [
      remarkEmojiShortcodes,
      {
        catalog: emojiCatalog,
        onMissingCatalog: requestEmojiCatalog,
      } satisfies RemarkEmojiShortcodesOptions,
    ],
    remarkTableProfile,
    ...(props.allowHtml ? [remarkDetailsBlocks] : []),
  ], [emojiCatalog, props.allowHtml, props.mathRuntime, requestEmojiCatalog, trackOrigin]);
  const rehypePlugins = useMemo<Options["rehypePlugins"]>(() => [
    [rehypeMarkdownHtml, { allowHtml: props.allowHtml, documentId }],
    ...(props.mathRuntime?.rehypePlugins ?? []),
    ...(trackOrigin ? [rehypeTextOrigin] : []),
  ], [documentId, props.allowHtml, props.mathRuntime, trackOrigin]);
  const components = useMemo(() => ({
    ...markdownComponents, ...props.mathRuntime?.components,
  }), [props.mathRuntime]);
  const options = {
    components,
    rehypePlugins,
    remarkPlugins,
    remarkRehypeOptions: props.allowHtml ? markdownRemarkRehypeOptions : undefined,
    urlTransform: normalizeMarkdownUrl,
  };
  return IncrementalRenderer ? (
    <IncrementalRenderer
      mathFlow={Boolean(props.mathRuntime)}
      {...options}
    >
      {props.text}
    </IncrementalRenderer>
  ) : (
    <ReactMarkdown {...options}>{props.text}</ReactMarkdown>
  );
});

export const ThreadMarkdown = memo(function ThreadMarkdown(props: ThreadMarkdownProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const sourceMarkdownText = useMemo(
    () => protectComposerHyphenListItems(repairNestedLanguageFences(props.text)),
    [props.text]
  );
  const mathRuntime = useMarkdownMathRuntime(sourceMarkdownText);
  const markdownText = useMemo(
    () => mathRuntime?.normalize(sourceMarkdownText) ?? sourceMarkdownText,
    [mathRuntime, sourceMarkdownText]
  );
  const [markdownViewerTarget, setMarkdownViewerTarget] =
    useState<MarkdownViewerTarget>();
  const [tableViewerTarget, setTableViewerTarget] =
    useState<TableDocumentTarget>();
  const [fileLinkMenuState, setFileLinkMenuState] =
    useState<{ menu?: FileLinkMenuRequest; mounted: boolean }>({ mounted: false });
  const modalReturnFocusRef = useRef<HTMLElement | null>(null);
  const {
    files: inlineFiles,
    reasons: previewReasons,
    register: registerInlineFile,
    retry: retryInlineFile,
  } = useTranscriptFiles(props.desktopApi, props.fileViewerContext);
  const editorApplication = useMemo(
    () =>
      props.applications?.editors.find(
        (application) =>
          application.canOpenWorkspace &&
          application.id === props.applications?.preferredEditorId.value
      ) ?? props.applications?.editors.find((application) => application.canOpenWorkspace),
    [props.applications]
  );
  const skillsByPath = useMemo(
    () =>
      new Map(
        (props.skills ?? [])
          .filter(
            (skill): skill is AppServerSkillSummary & { path: string } => Boolean(skill.path)
          )
          .map((skill) => [skill.path, skill])
      ),
    [props.skills]
  );
  /**
   * Names more than one skill in the catalog answers to. A chip for one of
   * those says which project it came from, the way the picker and the
   * composer's own chips do.
   *
   * This component renders once per transcript message, so the answer is
   * cached on the catalog itself rather than derived per message.
   */
  const sharedSkillNames = useMemo(
    () => findSharedSkillNames(props.skills ?? []),
    [props.skills],
  );
  // A bare `$release` in a code span names no file. With one `release` in
  // the catalog it can only mean that one; with several, any pick would be a
  // guess, and the chip would offer to open some other project's file — so
  // those stay plain code.
  const skillsByToken = useMemo(
    () =>
      new Map(
        (props.skills ?? [])
          .filter(
            (skill): skill is AppServerSkillSummary & { path: string } =>
              Boolean(skill.path) && !isSharedSkillName(sharedSkillNames, skill.name)
          )
          .map((skill) => [`$${skill.name}`, skill])
      ),
    [props.skills, sharedSkillNames]
  );

  const openLocalFileInEditor = useCallback(
    (target: LocalFileTarget): boolean => {
      if (!editorApplication || !props.desktopApi?.openApplication) {
        return false;
      }

      void props.desktopApi
        .openApplication({
          applicationId: editorApplication.id,
          kind: "editor",
          targetPath: target.path,
          targetLine: target.line,
          targetColumn: target.column,
        })
        .catch((error: unknown) => {
          console.error("Failed to open transcript file link", error);
        });
      return true;
    },
    [editorApplication, props.desktopApi]
  );

  const openFragmentLink = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, href: string): void => {
      event.preventDefault();
      const root = rootRef.current;
      if (!root) {
        return;
      }
      const target = findMarkdownAnchorTarget(root, href);
      if (!target) {
        return;
      }
      const prefersReducedMotion =
        typeof window !== "undefined"
        && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      detachTranscriptBottomGlue(target);
      target.scrollIntoView?.({
        behavior: prefersReducedMotion ? "auto" : "smooth",
        block: "center",
      });
      if (!target.matches("a[href], button, input, [tabindex]")) {
        target.setAttribute("tabindex", "-1");
        target.addEventListener(
          "blur",
          () => {
            target.removeAttribute("tabindex");
          },
          { once: true },
        );
      }
      target.focus({ preventScroll: true });
    },
    [],
  );

  const openLocalFileLink = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, href: string, label: string): void => {
      const target = localFileTargetFromHref(href);
      if (!target) {
        return;
      }

      event.preventDefault();
      if (isEditorModifierClick(event) && openLocalFileInEditor(target)) {
        return;
      }

      if (isFilePreviewPath(target.path) && props.desktopApi?.readMarkdownFile) {
        modalReturnFocusRef.current = null;
        setMarkdownViewerTarget({
          ...target,
          label: label || fileNameFromPath(target.path),
        });
        return;
      }

      openLocalFileWithOsDefault(props.desktopApi, target.path);
    },
    [openLocalFileInEditor, props.desktopApi]
  );

  const closeFileLinkMenu = useCallback((): void => {
    setFileLinkMenuState((current) => (current.menu ? { mounted: true } : current));
  }, []);

  const closeMarkdownViewer = useCallback((): void => {
    setMarkdownViewerTarget(undefined);
    modalReturnFocusRef.current = null;
  }, []);

  const viewLocalFile = useCallback((target: MarkdownViewerTarget): void => {
    modalReturnFocusRef.current = null;
    setMarkdownViewerTarget(target);
  }, []);

  const previewFileFromMenu = useCallback(
    (target: MarkdownViewerTarget, returnFocus: HTMLElement | null): void => {
      modalReturnFocusRef.current = returnFocus;
      setMarkdownViewerTarget(target);
    },
    [],
  );

  const openFileLinkContextMenu = useCallback(
    (
      event: MouseEvent<HTMLElement>,
      target: MarkdownViewerTarget,
      canPreview: boolean,
      unavailable?: string,
    ): void => {
      event.preventDefault();
      event.stopPropagation();
      const trigger = resolveFocusableContextMenuTrigger(event);
      setFileLinkMenuState({
        mounted: true,
        menu: {
          target,
          canPreview,
          unavailable,
          x: event.clientX,
          y: event.clientY,
          trigger,
        },
      });
    },
    [],
  );

  const viewSkillMarkdown = useCallback(
    (skill: SkillActionTarget): void => {
      if (!props.desktopApi?.readMarkdownFile) {
        return;
      }

      modalReturnFocusRef.current = null;
      setMarkdownViewerTarget({
        column: skill.column,
        endLine: skill.endLine,
        label: `$${skill.name}`,
        line: skill.line,
        path: skill.path,
      });
    },
    [props.desktopApi]
  );

  const openSkillMarkdownInEditor = useCallback(
    (skill: SkillActionTarget): void => {
      openLocalFileInEditor({
        column: skill.column,
        line: skill.line,
        path: skill.path,
      });
    },
    [openLocalFileInEditor]
  );

  const imagePartsByPath = useMemo(
    () => indexMarkdownImagePartsByPath(props.imageParts),
    [props.imageParts],
  );

  // Written during render so blocks rendered in this pass read this pass's
  // text; the incremental parser keeps its lineage the same way.
  const latestRef = useRef({
    source: { markdownText, sourceMarkdownText },
    onOpenImage: props.onOpenImage,
  });
  if (latestRef.current.source.markdownText !== markdownText
    || latestRef.current.source.sourceMarkdownText !== sourceMarkdownText) {
    latestRef.current.source = { markdownText, sourceMarkdownText };
  }
  latestRef.current.onOpenImage = props.onOpenImage;
  const readSource = useCallback(() => latestRef.current.source, []);
  const canOpenImage = Boolean(props.onOpenImage);
  const openImage = useMemo(
    () => canOpenImage
      ? (image: AppServerThreadImagePart) => latestRef.current.onOpenImage?.(image)
      : undefined,
    [canOpenImage],
  );

  const effectiveDirectoryPathsKey = [
    ...(props.directoryPaths ?? []),
    ...(props.fileViewerContext?.directoryPaths ?? []),
    ...(props.fileViewerContext?.projectPath ? [props.fileViewerContext.projectPath] : []),
  ]
    .map((directory) => directory.trim())
    .filter(Boolean)
    .join("\u0000");
  const effectiveDirectoryPaths = useMemo(
    () => (effectiveDirectoryPathsKey ? [...new Set(effectiveDirectoryPathsKey.split("\u0000"))] : undefined),
    [effectiveDirectoryPathsKey],
  );
  const isRemote = props.fileViewerContext?.federationTarget?.scope === "remote";
  const imageBase = markdownImageBase(props);

  const renderState = useMemo<MarkdownRenderState>(() => ({
    desktopApi: props.desktopApi,
    directoryPaths: effectiveDirectoryPaths,
    isRemote,
    threadLinkSource: props.threadLinkSource,
    readSource,
    openImage,
    editorApplication,
    imagePartsByPath,
    imageBase,
    skillsByPath,
    skillsByToken,
    sharedSkillNames,
    inlineFiles,
    previewReasons,
    relativeLinkBase: props.relativeLinkBase,
    viewLocalFile,
    viewTable: setTableViewerTarget,
    openLocalFileInEditor,
    openLocalFileLink,
    openFileLinkContextMenu,
    openSkillMarkdownInEditor,
    viewSkillMarkdown,
  }), [
    props.desktopApi,
    effectiveDirectoryPaths,
    isRemote,
    props.threadLinkSource,
    readSource,
    openImage,
    editorApplication,
    imagePartsByPath,
    imageBase,
    skillsByPath,
    skillsByToken,
    sharedSkillNames,
    inlineFiles,
    previewReasons,
    props.relativeLinkBase,
    viewLocalFile,
    openLocalFileInEditor,
    openLocalFileLink,
    openFileLinkContextMenu,
    openSkillMarkdownInEditor,
    viewSkillMarkdown,
  ]);

  return (
    <div
      ref={rootRef}
      className={[
        props.className,
        "thread-markdown",
      ]
        .filter(Boolean)
        .join(" ")}
      onCopy={copyTranscriptSelection}
      onMouseDown={suppressPullRequestChipSelectionStart}
    >
      <MarkdownRenderContext.Provider value={renderState}>
        <TranscriptFileRegistrationContext.Provider value={registerInlineFile}>
          <MarkdownCodeApiContext.Provider value={props.desktopApi}>
            <MarkdownFragmentLinkContext.Provider value={openFragmentLink}>
              <MathClipboardApiContext.Provider value={props.desktopApi}>
                <MarkdownStreamContext.Provider value={props.stream?.source === markdownText ? props.stream.lineage : undefined}>
                  <MarkdownDocument
                    allowHtml={props.allowHtml !== false}
                    text={markdownText}
                    mathRuntime={mathRuntime}
                  />
                </MarkdownStreamContext.Provider>
              </MathClipboardApiContext.Provider>
            </MarkdownFragmentLinkContext.Provider>
          </MarkdownCodeApiContext.Provider>
        </TranscriptFileRegistrationContext.Provider>
      </MarkdownRenderContext.Provider>
      {markdownViewerTarget ? (
        <MarkdownDocumentModal
          applications={props.applications}
          desktopApi={props.desktopApi}
          directoryPaths={effectiveDirectoryPaths}
          editorApplication={editorApplication}
          fileViewerContext={props.fileViewerContext}
          onClose={closeMarkdownViewer}
          onOpenInEditor={openLocalFileInEditor}
          onOpenTarget={setMarkdownViewerTarget}
          returnFocus={modalReturnFocusRef}
          skills={props.skills}
          target={markdownViewerTarget}
        />
      ) : null}
      {tableViewerTarget ? (
        <TableDocumentModal
          desktopApi={props.desktopApi}
          onClose={() => setTableViewerTarget(undefined)}
          renderTable={(config) => (
            <TableViewerConfigContext.Provider value={config}>
              <ThreadMarkdown
                allowHtml={props.allowHtml}
                applications={props.applications}
                className="table-viewer-modal__markdown"
                desktopApi={props.desktopApi}
                directoryPaths={effectiveDirectoryPaths}
                fileViewerContext={props.fileViewerContext}
                imageParts={props.imageParts}
                onOpenImage={props.onOpenImage}
                skills={props.skills}
                text={tableViewerTarget.markdown}
                threadLinkSource={props.threadLinkSource}
              />
            </TableViewerConfigContext.Provider>
          )}
          target={tableViewerTarget}
        />
      ) : null}
      {fileLinkMenuState.mounted ? (
        <FileLinkContextMenu
          desktopApi={props.desktopApi}
          editorApplication={editorApplication}
          menu={fileLinkMenuState.menu}
          onRetry={retryInlineFile}
          context={props.fileViewerContext}
          onClose={closeFileLinkMenu}
          onOpenInEditor={openLocalFileInEditor}
          onPreview={previewFileFromMenu}
        />
      ) : null}
    </div>
  );
});

ThreadMarkdown.displayName = "ThreadMarkdown";

function MarkdownDocumentModal(props: {
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "copyRichText"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "openPath"
    | "onHtmlPreviewNavigation"
    | "platform"
    | "readConfigBootstrap"
    | "readHtmlPreviewAssets"
    | "readMarkdownFile"
    | "saveMarkdownCopy"
    | "revealSavedMarkdownCopy"
    | "revealPath"
  >;
  directoryPaths?: readonly string[];
  editorApplication?: EditorApplication;
  fileViewerContext?: MarkdownFileViewerContext;
  onClose: () => void;
  onOpenInEditor: (target: LocalFileTarget) => boolean;
  onOpenTarget: (target: MarkdownViewerTarget) => void;
  returnFocus?: { current: HTMLElement | null };
  skills?: AppServerSkillSummary[];
  target: MarkdownViewerTarget;
}) {
  // The message hands this a fresh onClose each time it renders. The hook
  // reads the latest one on Escape. The effect it replaced depended on it, so
  // any re-render of the message sent focus back to the first control.
  const contentRef = useModalDialog({
    onClose: props.onClose,
    returnFocus: props.returnFocus,
  });
  // The HTML preview renders its permissions into the header row.
  const [headerControls, setHeaderControls] = useState<HTMLDivElement | null>(null);
  const previewKind = filePreviewKind(props.target.path) ?? "markdown";
  const readMarkdownFile = props.desktopApi?.readMarkdownFile;
  const { thread, federationTarget } = useMarkdownFileSource(props.fileViewerContext);
  const loadState = useFilePreviewRead(readMarkdownFile, props.target.path, thread, federationTarget);
  const onOpenTarget = props.onOpenTarget;
  const openLinkedFile = useCallback((path: string) => {
    onOpenTarget({ path, label: fileNameFromPath(path) });
  }, [onOpenTarget]);

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div
      className="markdown-document-modal"
      role="dialog"
      aria-modal="true"
      aria-label={`${filePreviewDocumentName(previewKind)}: ${props.target.label}`}
      onClick={props.onClose}
    >
      <div
        ref={contentRef}
        className={[
          "markdown-document-modal__content",
          previewKind === "html" ? "markdown-document-modal__content--html" : undefined,
        ].filter(Boolean).join(" ")}
        onClick={(event) => event.stopPropagation()}
      >
        <FileViewerHeader
          actions={(
            <>
              {loadState.status === "loaded" ? (
                <FilePreviewCopyButton
                  content={loadState.content}
                  desktopApi={props.desktopApi}
                  kind={previewKind}
                />
              ) : null}
              {loadState.status === "loaded" && previewKind === "markdown" && props.target.path && props.desktopApi?.saveMarkdownCopy ? (
                <SaveMarkdownCopy
                  key={props.target.path}
                  surface="modal"
                  path={props.target.path}
                  content={loadState.content}
                  save={props.desktopApi.saveMarkdownCopy}
                  reveal={props.desktopApi.revealSavedMarkdownCopy}
                  platform={props.desktopApi.platform}
                />
              ) : null}
              {props.editorApplication ? (
                <button
                  type="button"
                  className="markdown-document-modal__icon-button"
                  aria-label={openFileInEditorLabel(
                    props.target.label,
                    props.editorApplication.name,
                  )}
                  title={openFileInEditorTitle(props.editorApplication.name)}
                  onClick={() => {
                    props.onOpenInEditor(props.target);
                  }}
                >
                  <AppIcon
                    application={props.editorApplication}
                    className="markdown-document-modal__app-icon"
                    size={16}
                  />
                </button>
              ) : null}
              {props.desktopApi?.openMarkdownFileViewer ? (
                <button
                  type="button"
                  className="markdown-document-modal__icon-button"
                  aria-label="Open in detached files window"
                  title="Open in detached files window"
                  onClick={() => {
                    const context = props.fileViewerContext ??
                      fallbackFileViewerContext(props.target.path, props.directoryPaths);
                    void props.desktopApi
                      ?.openMarkdownFileViewer?.({
                        context,
                        editorApplication: props.editorApplication,
                        file: {
                          path: props.target.path,
                          label: props.target.label,
                          line: props.target.line,
                          endLine: props.target.endLine,
                          column: props.target.column,
                        },
                      })
                      .catch((error: unknown) => {
                        console.error("Failed to open markdown file viewer", error);
                      });
                  }}
                >
                  <PopoutIcon size={16} aria-hidden="true" />
                </button>
              ) : null}
              <button
                type="button"
                className="markdown-document-modal__icon-button"
                aria-label="Close"
                title="Close"
                onClick={props.onClose}
              >
                <CloseIcon size={18} aria-hidden="true" />
              </button>
            </>
          )}
          controlsRef={setHeaderControls}
          desktopApi={props.desktopApi}
          headingLevel={2}
          kind={previewKind}
          path={props.target.path}
        />

        <div
          className={[
            "markdown-document-modal__body",
            previewKind === "markdown" ? undefined : "markdown-document-modal__body--file",
            previewKind === "html" ? "markdown-document-modal__body--html" : undefined,
          ].filter(Boolean).join(" ")}
        >
          {loadState.status === "loading" ? (
            <p className="markdown-document-modal__status">Loading file…</p>
          ) : null}
          {loadState.status === "error" ? (
            <p className="markdown-document-modal__status markdown-document-modal__status--error">
              {loadState.error}
            </p>
          ) : null}
          {loadState.status === "loaded" ? (previewKind === "html" ? (
            <HtmlFilePreview
              // A linked page starts over: its own scripts default and links.
              key={props.target.path}
              content={loadState.content}
              desktopApi={props.desktopApi}
              federationTarget={federationTarget}
              label={props.target.label}
              path={props.target.path}
              thread={thread}
              threadWorkspace={loadState.threadWorkspace}
              controlsContainer={headerControls}
              onOpenLocalFile={openLinkedFile}
            />
          ) : previewKind !== "markdown" ? (
            <FilePreviewBody
              content={loadState.content}
              filePath={props.target.path}
              kind={previewKind}
              targetEndLine={props.target.endLine}
              targetLine={props.target.line}
            />
          ) : (
            <ThreadMarkdown
              applications={props.applications}
              className="markdown-document-modal__markdown"
              desktopApi={props.desktopApi}
              directoryPaths={props.directoryPaths}
              fileViewerContext={props.fileViewerContext}
              relativeLinkBase={splitFilePath(props.target.path).folder || undefined}
              skills={props.skills}
              text={loadState.content}
            />
          )) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function encodePosixPathForFileUrl(filePath: string): string {
  return filePath
    .replace(/%(?![0-9a-fA-F]{2})/g, "%25")
    .replace(/#/g, "%23")
    .replace(/\?/g, "%3F");
}

function normalizePathSegments(segments: readonly string[]): string[] {
  const normalized: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      normalized.pop();
      continue;
    }
    normalized.push(segment);
  }
  return normalized;
}

function normalizePosixPath(filePath: string): string {
  return `/${normalizePathSegments(filePath.split("/")).join("/")}`;
}

function normalizeWindowsDrivePath(filePath: string): string {
  const slashPath = filePath.replace(/\\/g, "/");
  const drive = slashPath.slice(0, 2).toUpperCase();
  const normalized = normalizePathSegments(slashPath.slice(2).split("/"));
  return `${drive}/${normalized.join("/")}`;
}

function normalizeWindowsUncPath(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter(Boolean);
  const [host, share, ...rest] = parts;
  if (!host) {
    return "/";
  }
  if (!share) {
    return `//${host}`;
  }
  const normalized = normalizePathSegments(rest);
  return normalized.length > 0
    ? `//${host}/${share}/${normalized.join("/")}`
    : `//${host}/${share}`;
}

// Only the custom image component consumes these relative destinations. It
// loads the owner's materialized part, never the Markdown URL itself.
function normalizeMarkdownImageUrl(url: string): string {
  return normalizeMarkdownUrlValue(url) || (relativeFileReference(url, undefined) ? url : "");
}

const normalizeMarkdownUrl: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" ? normalizeMarkdownImageUrl(url) : normalizeMarkdownUrlValue(url);

function normalizeMarkdownUrlValue(url: string): string {
  const trimmed = url.trim();
  if (isSafeMarkdownFragmentUrl(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    return `file://${encodePosixPathForFileUrl(trimmed)}`;
  }
  if (isWindowsFilesystemPath(decodeMarkdownDestination(trimmed))) {
    // Directory chips serialize Windows separators as %5C. Classify the
    // decoded path, but retain its encoding here so localFileTargetFromHref
    // decodes exactly once (a filename containing literal %5C stays literal).
    return `file://${trimmed}`;
  }
  if (trimmed.startsWith("~/")) {
    // Composer directory-reference links (`[@label](~/path)`) and other
    // tilde-form local paths — expand to the same file:// form as
    // absolute paths so the local-file machinery (and the directory
    // chip) can resolve them.
    const expanded = expandTildePath(trimmed);
    return `file://${expanded.startsWith("/") ? encodePosixPathForFileUrl(expanded) : expanded}`;
  }

  return isSafeMarkdownUrl(trimmed) ? trimmed : "";
}

function isImplicitBareAutolink(params: {
  href: string;
  label: string;
  source?: string;
}): boolean {
  const source = params.source?.trim();
  if (!source || source !== params.label) {
    return false;
  }

  return (
    !source.startsWith("<") &&
    !source.startsWith("[") &&
    !/^[a-z][a-z\d+.-]*:/i.test(source)
  );
}

function countOrderedListItems(node: unknown, children: ReactNode): number {
  const hastChildren = (
    node as { children?: ReadonlyArray<{ type?: string; tagName?: string }> } | undefined
  )?.children;
  if (Array.isArray(hastChildren)) {
    let count = 0;
    for (const child of hastChildren) {
      if (child.type === "element" && child.tagName === "li") {
        count += 1;
      }
    }
    return count;
  }
  let count = 0;
  Children.forEach(children, (child) => {
    if (isValidElement(child)) {
      count += 1;
    }
  });
  return count;
}

function dataColKind(node: unknown): string | undefined {
  const properties = (node as { properties?: Record<string, unknown> } | undefined)?.properties;
  const value = properties?.["dataColKind"] ?? properties?.["data-col-kind"];
  return typeof value === "string" ? value : undefined;
}

function dataCellMath(node: unknown): string | undefined {
  const properties = (node as { properties?: Record<string, unknown> } | undefined)?.properties;
  const value = properties?.["dataCellMath"] ?? properties?.["data-cell-math"];
  return value === "only" ? value : undefined;
}

function dataTableProperty(
  node: unknown,
  camelKey: string,
  kebabKey: string,
): unknown {
  const properties = (node as { properties?: Record<string, unknown> } | undefined)?.properties;
  return properties?.[camelKey] ?? properties?.[kebabKey];
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number.parseInt(value, 10);
    return parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function nodeStartOffset(node: unknown): number | undefined {
  const offset = (
    node as { position?: { start?: { offset?: number } } } | undefined
  )?.position?.start?.offset;
  return typeof offset === "number" && Number.isFinite(offset) && offset >= 0
    ? offset
    : undefined;
}

function appendMarkdownReferenceDefinitions(
  tableMarkdown: string,
  sourceMarkdown: string,
): string {
  const definitions = sourceMarkdown
    .split("\n")
    .filter((line) => /^\s{0,3}\[[^\]]+\]:\s+\S/.test(line));
  if (definitions.length === 0) {
    return tableMarkdown;
  }
  const missing = definitions.filter((definition) => !tableMarkdown.includes(definition));
  return missing.length > 0
    ? `${tableMarkdown}\n\n${missing.join("\n")}`
    : tableMarkdown;
}

function tableCellAlignStyle(
  style: CSSProperties | undefined,
  align?: string,
): CSSProperties | undefined {
  const candidate = style?.textAlign ?? align?.trim().toLowerCase();
  return candidate === "left" || candidate === "center" || candidate === "right"
    ? { textAlign: candidate }
    : undefined;
}

function sourceForNode(
  markdown: string,
  node: unknown,
): string | undefined {
  const position = (
    node as {
      position?: {
        end?: { offset?: number };
        start?: { offset?: number };
      };
    }
  )?.position;
  const start = position?.start?.offset;
  const end = position?.end?.offset;

  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    start < 0 ||
    end < start
  ) {
    return undefined;
  }

  return markdown.slice(start, end);
}

function isSkillMarkdownPath(filePath: string): boolean {
  return /(?:^|\/)SKILL\.md$/i.test(filePath);
}

function skillNameFromPath(filePath: string, label: string): string {
  const segments = filePath.split("/").filter(Boolean);
  if (segments.at(-1)?.toLowerCase() === "skill.md" && segments.length > 1) {
    return segments.at(-2) ?? "skill";
  }
  return label.replace(/^\$/, "") || segments.at(-1) || "skill";
}

function openLocalFileWithOsDefault(
  desktopApi: Pick<DesktopApi, "openPath"> | undefined,
  path: string,
): void {
  void desktopApi?.openPath?.({ path })
    .then((response) => {
      if (!response.opened) {
        console.error("Failed to open transcript file link", response.error);
      }
    })
    .catch((error: unknown) => {
      console.error("Failed to open transcript file link", error);
    });
}

const CONTEXT_MENU_FOCUSABLE_SELECTOR = "a[href], button, [tabindex]";

function resolveFocusableContextMenuTrigger(
  event: MouseEvent<HTMLElement>,
): HTMLElement | null {
  const current = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  if (event.target instanceof HTMLElement) {
    const targetMatch = event.target.closest<HTMLElement>(CONTEXT_MENU_FOCUSABLE_SELECTOR);
    if (targetMatch && (!current || current.contains(targetMatch))) {
      return targetMatch;
    }
  }
  if (current) {
    if (current.matches(CONTEXT_MENU_FOCUSABLE_SELECTOR)) {
      return current;
    }
    const descendant = current.querySelector<HTMLElement>(CONTEXT_MENU_FOCUSABLE_SELECTOR);
    if (descendant) {
      return descendant;
    }
  }
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

function isEditorModifierClick(event: MouseEvent): boolean {
  return event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

function localFileLinkTooltip(params: {
  path: string;
  canPreview: boolean;
  directoryPaths?: readonly string[];
  isRemote?: boolean;
  editorName?: string;
  platform?: string;
}): string {
  const displayPath = formatThreadFilePath(
    params.path,
    params.directoryPaths,
    params.isRemote ? undefined : getHomeDir(),
  );
  const action = params.canPreview ? "Preview" : "Open";
  return params.editorName
    ? `${action} ${displayPath} (${editorModifierLabel(params.platform)}+Click to open in ${params.editorName})`
    : `${action} ${displayPath}`;
}

function splitLeadingGlyph(text: string): [string, string] | undefined {
  const firstNonSpace = text.search(/\S/);
  if (firstNonSpace === -1) {
    return undefined;
  }
  const lead = Array.from(text.slice(firstNonSpace))[0];
  if (!lead) {
    return undefined;
  }
  const splitAt = firstNonSpace + lead.length;
  return [text.slice(0, splitAt), text.slice(splitAt)];
}

/**
 * Keeps a leading inline FileIcon bound to the first visible glyph inside a
 * `white-space: nowrap` span so Blink never orphans the icon alone at the end
 * of a wrapped line while long paths still wrap naturally afterward.
 */
function withLeadingFileIcon(icon: ReactNode, children: ReactNode): ReactNode {
  if (typeof children === "string") {
    const split = splitLeadingGlyph(children);
    if (!split) {
      return (
        <>
          {icon}
          {children}
        </>
      );
    }
    return (
      <>
        <span className="thread-markdown__file-icon-lead">
          {icon}
          {split[0]}
        </span>
        {split[1]}
      </>
    );
  }

  if (Array.isArray(children)) {
    let attached = false;
    const mapped = children.map((child, index) => {
      if (attached) {
        return child;
      }
      if (typeof child === "string") {
        const split = splitLeadingGlyph(child);
        if (split) {
          attached = true;
          return (
            <Fragment key={`file-icon-lead-${index}`}>
              <span className="thread-markdown__file-icon-lead">
                {icon}
                {split[0]}
              </span>
              {split[1]}
            </Fragment>
          );
        }
      }
      if (isValidElement<{ children?: ReactNode }>(child)) {
        const nested = child.props.children;
        if (typeof nested === "string" && splitLeadingGlyph(nested)) {
          attached = true;
          return cloneElement(child as ReactElement<{ children?: ReactNode }>, undefined, withLeadingFileIcon(icon, nested));
        }
      }
      return child;
    });
    return attached ? mapped : (
      <>
        {icon}
        {children}
      </>
    );
  }

  if (isValidElement<{ children?: ReactNode }>(children)) {
    const nested = children.props.children;
    if (typeof nested === "string" && splitLeadingGlyph(nested)) {
      return cloneElement(children as ReactElement<{ children?: ReactNode }>, undefined, withLeadingFileIcon(icon, nested));
    }
  }

  return (
    <>
      {icon}
      {children}
    </>
  );
}

function localFileTargetFromHref(
  href: string
): LocalFileTarget | undefined {
  const localPath = localFilePathFromHref(href);
  return localPath === undefined ? undefined : splitFileLineSuffix(localPath);
}

/** The local path a link opens, with any `#L…` or `:line` suffix kept. */
function localFilePathFromHref(href: string): string | undefined {
  if (/^file:\/\//i.test(href)) {
    let localPath = decodeMarkdownDestination(href.replace(/^file:\/\//i, ""));
    if (/^localhost(?=[\\/])/i.test(localPath)) {
      localPath = localPath.slice("localhost".length);
    }
    if (/^\/[a-z]:[\\/]/i.test(localPath)) {
      localPath = localPath.slice(1);
    }
    return localPath;
  }

  return href.startsWith("/") ? href : undefined;
}

type MarkdownLinkFileReference = {
  label: string;
  labelIsCode: boolean;
  // Empty for a relative destination, which has a URL only once the owner
  // resolves the file it names.
  href: string;
  reference: string;
};

type MarkdownLinkNode = {
  type: string;
  url?: string;
  value?: string;
  children?: MarkdownLinkNode[];
};

/**
 * The local file a single inline Markdown link names, as a reference for the
 * owner to resolve. Two callers need it:
 *
 * - Some models put a whole file link in a code span:
 *   `[app.rs](file:///repo/app.rs#L5)`. CommonMark keeps that literal.
 * - A relative link, `[app.rs](src/app.rs)`, has no URL the transcript can
 *   open until the owner finds the file.
 *
 * The text is parsed as Markdown, so the destination gets the same escapes
 * and percent-encoding as an unquoted link's. A relative destination starts
 * from `relativeBase` when given, otherwise from the thread's working
 * directory on the owner.
 */
function markdownLinkFileReference(
  text: string,
  relativeBase: string | undefined,
): MarkdownLinkFileReference | undefined {
  // Skip the parser unless the whole text could be one inline link.
  if (!text.startsWith("[") || !text.endsWith(")") || text.includes("\n")) {
    return undefined;
  }
  const paragraphs = (fromMarkdown(text) as unknown as MarkdownLinkNode).children;
  const link = paragraphs?.length === 1 && paragraphs[0]?.type === "paragraph"
    && paragraphs[0].children?.length === 1
    ? paragraphs[0].children[0]
    : undefined;
  const labelNode = link?.type === "link" && link.children?.length === 1
    ? link.children[0]
    : undefined;
  const label = labelNode?.type === "text" || labelNode?.type === "inlineCode"
    ? labelNode.value?.trim()
    : undefined;
  if (!label || typeof link?.url !== "string") {
    return undefined;
  }
  const href = normalizeMarkdownUrlValue(link.url);
  const reference = href
    ? localFilePathFromHref(href)
    : relativeFileReference(link.url, relativeBase);
  return reference
    ? { label, labelIsCode: labelNode?.type === "inlineCode", href, reference }
    : undefined;
}

function relativeFileReference(
  destination: string,
  base: string | undefined,
): string | undefined {
  const path = decodeMarkdownDestination(destination.trim());
  // Only a plain relative path: no scheme, root, home, query, or fragment.
  // `app.rs:12` is a line suffix, not an `app.rs:` scheme.
  const withoutLine = path.replace(/:\d+(?:[-:]\d+)?$/, "");
  if (
    !withoutLine
    || /^(?:[a-z][a-z\d+.-]*:|[/\\~#?])/i.test(withoutLine)
    || isWindowsFilesystemPath(withoutLine)
  ) {
    return undefined;
  }
  if (!base) {
    // A link names a file, so it skips the owner's guess at whether a bare
    // quoted word such as `aéa.rs` is one.
    return /[\\/]/.test(path) ? path : `./${path}`;
  }
  if (!isWindowsFilesystemPath(base)) {
    return normalizePosixPath(`${base}/${path}`);
  }
  return /^[\\/]{2}/.test(base)
    ? normalizeWindowsUncPath(`${base}/${path}`)
    : normalizeWindowsDrivePath(`${base}/${path}`);
}

/** A link to a file the owner resolved, keeping its line or range. */
function resolvedFileHref(file: ResolvedTranscriptFile): string {
  const location = file.line === undefined
    ? ""
    : file.endLine !== undefined
      ? `#L${file.line}-L${file.endLine}`
      : file.column !== undefined
        ? `#L${file.line}C${file.column}`
        : `#L${file.line}`;
  // The owner answers with a filesystem path, not a Markdown destination:
  // a literal `%` in a name such as `a%00.svg` must not read as an escape.
  return `${normalizeMarkdownUrlValue(file.path.replace(/%/g, "%25"))}${location}`;
}

function windowsMarkdownDestinationFromSource(source: string | undefined): string | undefined {
  // CommonMark treats '\\.' and '\\_' as escapes, even inside Windows paths.
  // Match the original destination used by main's image materializer, before
  // Markdown removes those filesystem separators.
  const destination = extractInlineMarkdownDestination(source);
  return destination
    && destination.includes("\\")
    && isWindowsFilesystemPath(decodeMarkdownDestination(destination))
    ? `file://${destination}`
    : undefined;
}

// A document resolves from its folder. In a thread, the project takes
// precedence over other linked directories, as in transcriptRelativeLinkBase.
export function markdownImageBase(
  props: Pick<ThreadMarkdownProps, "relativeLinkBase" | "fileViewerContext" | "directoryPaths">,
): string | undefined {
  return props.relativeLinkBase
    ?? props.fileViewerContext?.projectPath
    ?? props.directoryPaths?.[0]
    ?? props.fileViewerContext?.directoryPaths?.[0];
}

function markdownImagePathFromHref(href: string, relativeBase?: string): string | undefined {
  let imagePath = href;
  let isUnc = false;
  if (/^file:\/\//i.test(href)) {
    // Markdown encodes backslashes. The renderer's file:// wrapper can
    // therefore contain a drive or UNC path rather than a standard file URL.
    const localPath = decodeMarkdownDestination(href.slice("file://".length));
    if (/^[a-z]:[\\/]/i.test(localPath)) {
      imagePath = localPath;
    } else if (localPath.startsWith("\\\\")) {
      imagePath = localPath;
      isUnc = true;
    } else {
      try {
        const url = new URL(href);
        const hasUncHost = Boolean(url.hostname && url.hostname.toLowerCase() !== "localhost");
        isUnc = hasUncHost;
        imagePath = decodeMarkdownDestination(
          hasUncHost ? `//${url.hostname}${url.pathname}` : url.pathname,
        );
      } catch {
        return undefined;
      }
    }
  } else if (href.startsWith("\\\\")) {
    isUnc = true;
  }
  // File URLs prefix drive paths with '/', and Windows uses either separator.
  // Infer the owning platform from the path, including for federated images.
  if (!isUnc && /^\/[a-z]:[\\/]/i.test(imagePath)) imagePath = imagePath.slice(1);
  if (/^[a-z]:[\\/]/i.test(imagePath)) {
    return normalizeWindowsDrivePath(splitFileLineSuffix(imagePath.replace(/\\/g, "/")).path);
  }
  if (isUnc) {
    return normalizeWindowsUncPath(splitFileLineSuffix(imagePath.replace(/\\/g, "/")).path);
  }
  if (imagePath.startsWith("/")) {
    return normalizePosixPath(splitFileLineSuffix(imagePath).path);
  }
  const resolved = relativeBase ? relativeFileReference(href, relativeBase) : undefined;
  return resolved ? splitFileLineSuffix(resolved).path : undefined;
}

// All Markdown segments and the first-render estimate share the message's
// immutable parts array. A new snapshot gets a fresh index.
type MarkdownImageIndex = ReadonlyMap<string, AppServerThreadImagePart>;
const imageIndexes = new WeakMap<AppServerThreadImagePart[], MarkdownImageIndex>();
const imageNames = new WeakMap<MarkdownImageIndex, ReadonlySet<string>>();

function indexMarkdownImagePartsByPath(
  imageParts: AppServerThreadImagePart[] | undefined,
): MarkdownImageIndex | undefined {
  if (!imageParts?.length) {
    return undefined;
  }
  const cached = imageIndexes.get(imageParts);
  if (cached) return cached.size ? cached : undefined;
  const byPath = new Map<string, AppServerThreadImagePart>();
  for (const imagePart of imageParts) {
    const normalized = imagePartPlacementKey(imagePart);
    if (normalized && !byPath.has(normalized)) {
      byPath.set(normalized, imagePart);
    }
  }
  imageIndexes.set(imageParts, byPath);
  return byPath.size > 0 ? byPath : undefined;
}

/** Whether a rendered table holds an image that renders as a preview. */
function hastContainsImage(node: unknown, rendersPreview: (src: string) => boolean): boolean {
  const element = node as {
    tagName?: string;
    properties?: { src?: unknown };
    children?: unknown[];
  } | undefined;
  if (!element) return false;
  if (element.tagName === "img") {
    return typeof element.properties?.src === "string" && rendersPreview(element.properties.src);
  }
  return element.children?.some((child) => hastContainsImage(child, rendersPreview)) ?? false;
}

type MarkdownImageNode = {
  type: string;
  url?: string;
  identifier?: string;
  children?: MarkdownImageNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
};

const NO_PLACED_IMAGE_KEYS: ReadonlySet<string> = new Set();

/**
 * The key a placed image registers under (see placed-image-store), for an
 * image part: its normalized source path. Parts without one are never placed.
 */
export function imagePartPlacementKey(imagePart: AppServerThreadImagePart): string | undefined {
  return imagePart.sourceUrl ? markdownImagePathFromHref(imagePart.sourceUrl) : undefined;
}

/**
 * Estimates which images a message's Markdown places with image syntax
 * (`![alt](path)` or `![alt][ref]`), as placement keys, for the strip's first
 * render. ThreadMarkdown renders each where it sits and registers it, and the
 * strip then follows what rendered: this plain CommonMark parse does not know
 * the renderer's math, GFM footnotes or other plugins.
 *
 * Destinations resolve exactly as the `img` renderer resolves them.
 */
export function findPlacedMarkdownImageKeys(
  texts: readonly string[],
  imageParts: AppServerThreadImagePart[] | undefined,
  imageBase?: string,
): ReadonlySet<string> {
  // Cheap gates first: a streaming reply has no linked image parts yet, so it
  // returns here without scanning its text on every chunk.
  const imagePartsByPath = indexMarkdownImagePartsByPath(imageParts);
  if (!imagePartsByPath || !texts.some((text) => text.includes("!["))) {
    return NO_PLACED_IMAGE_KEYS;
  }

  const placedPaths = new Set<string>();
  for (const text of texts) {
    if (!text.includes("![")) {
      continue;
    }
    const tree = fromMarkdown(text) as unknown as MarkdownImageNode;
    const definitions = new Map<string, string>();
    const images: MarkdownImageNode[] = [];
    const walk = (node: MarkdownImageNode): void => {
      if (node.type === "definition" && node.identifier && typeof node.url === "string") {
        const key = node.identifier.toLowerCase();
        if (!definitions.has(key)) definitions.set(key, node.url);
      } else if (node.type === "image" || node.type === "imageReference") {
        images.push(node);
      }
      node.children?.forEach(walk);
    };
    walk(tree);

    for (const image of images) {
      const url = image.type === "image"
        ? image.url
        : image.identifier
          ? definitions.get(image.identifier.toLowerCase())
          : undefined;
      if (url === undefined) {
        continue;
      }
      const href = (image.type === "image"
        ? windowsMarkdownDestinationFromSource(sourceForNode(text, image))
        : undefined)
        ?? normalizeMarkdownImageUrl(url);
      const placedPath = markdownImagePathFromHref(href, imageBase);
      if (placedPath && imagePartsByPath.has(placedPath)) {
        placedPaths.add(placedPath);
      }
    }
  }
  return placedPaths.size > 0 ? placedPaths : NO_PLACED_IMAGE_KEYS;
}

function findMarkdownLinkedImagePart(
  imagePartsByPath: ReadonlyMap<string, AppServerThreadImagePart> | undefined,
  href: string,
  imageBase?: string,
): AppServerThreadImagePart | undefined {
  if (!imagePartsByPath) {
    return undefined;
  }
  const targetPath = markdownImagePathFromHref(href, imageBase);
  return targetPath ? imagePartsByPath.get(targetPath) : undefined;
}

const MATERIALIZED_IMAGE_EXTENSION_PATTERN = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i;

type MarkdownImageLiteralFallbackSignal = {
  reason: "protocol-url-unmatched" | "materialized-path-unmatched";
  count?: number;
  key: string;
};

function classifyMarkdownImageLiteralFallback(
  href: string,
  rawSource: string | undefined,
  imagePartsByPath: ReadonlyMap<string, AppServerThreadImagePart> | undefined,
): MarkdownImageLiteralFallbackSignal | undefined {
  const rawDestination = rawSource ? extractInlineMarkdownDestination(rawSource) : undefined;
  const candidateHref = href || rawDestination || "";
  if (isTranscriptImageProtocolUrl(candidateHref)) {
    return {
      reason: "protocol-url-unmatched",
      key: candidateHref,
    };
  }
  if (!imagePartsByPath || imagePartsByPath.size === 0) {
    return undefined;
  }
  const candidatePath = markdownImagePathFromHref(candidateHref);
  if (!candidatePath || !MATERIALIZED_IMAGE_EXTENSION_PATTERN.test(candidatePath)) {
    return undefined;
  }
  // Only a missing embed needs the diagnostic basename index. Never use
  // this weaker match to pick the image itself.
  let names = imageNames.get(imagePartsByPath);
  if (!names) {
    names = new Set(Array.from(imagePartsByPath.keys(), (path) => fileNameFromPath(path).toLowerCase()));
    imageNames.set(imagePartsByPath, names);
  }
  if (names.has(fileNameFromPath(candidatePath).toLowerCase())) {
    return {
      reason: "materialized-path-unmatched",
      count: imagePartsByPath.size,
      key: candidatePath,
    };
  }
  return undefined;
}

function fileNameFromPath(filePath: string): string {
  return splitFilePath(filePath).name || filePath;
}

function openFileInEditorTitle(editorName: string): string {
  return `Open file in ${editorName}`;
}

function openFileInEditorLabel(fileLabel: string, editorName: string): string {
  return `${openFileInEditorTitle(editorName)}: ${fileLabel}`;
}

function fallbackFileViewerContext(
  filePath: string,
  directoryPaths?: readonly string[],
): MarkdownFileViewerContext {
  const directory = filePath.slice(0, Math.max(0, filePath.lastIndexOf("/"))) || filePath;
  return {
    key: `files:${directory}`,
    title: "Files",
    projectPath: directory,
    ...(directoryPaths?.length ? { directoryPaths: [...directoryPaths] } : {}),
  };
}

function denormalizeMarkdownUrl(url: string): string {
  if (/^file:\/\//i.test(url)) {
    return decodeMarkdownDestination(url.replace(/^file:\/\//i, ""));
  }

  return url;
}

function normalizeBlockquoteCopyText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s{0,3}>\s?/, ""))
    .join("\n")
    .trim();
}

function extractTextContent(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }

  if (!node || typeof node === "boolean") {
    return "";
  }

  if (Array.isArray(node)) {
    return node.map((child) => extractTextContent(child)).join("");
  }

  if (typeof node === "object" && "props" in node) {
    return extractTextContent((node as { props?: { children?: ReactNode } }).props?.children);
  }

  return "";
}
