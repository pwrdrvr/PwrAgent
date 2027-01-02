import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { flushSync } from "react-dom";
import { recordRendererUpdate, RendererUpdateEvent } from "../../lib/renderer-update-diagnostics";
import Mention from "@tiptap/extension-mention";
import StarterKit from "@tiptap/starter-kit";
import { closeHistory } from "prosemirror-history";
import {
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import {
  EditorContent,
  Extension,
  textblockTypeInputRule,
  useEditor,
  type EditorOptions,
  type JSONContent,
} from "@tiptap/react";
import { parseThreadUrl, type ThreadLinkRef } from "@pwragent/shared/contracts/thread-link";
import { findSharedSkillNames, isSharedSkillName, readSkillOrigin } from "@pwragent/shared/skill-origin";
import {
  type AppServerSkillOrigin,
  type AppServerSkillSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  parseBacktickFenceLine,
  repairNestedLanguageFences,
} from "../../lib/markdown-fences";
import { buildSkillTooltip, findSkillTrigger, indexMentionSkills, skillLabelMatcher } from "../../lib/skill-mentions";
import {
  buildDirectoryReferenceTooltip,
  buildFileReferenceTooltip,
  findDirectoryReferenceTrigger,
} from "../../lib/directory-references";
import { buildInstanceReferenceMarkdown } from "../../lib/instance-references";
import { findHashReferenceTrigger } from "../../lib/hash-references";
import {
  advanceCodeFenceState,
  extractCodeFenceMarkers,
  findEmojiShortcodeTrigger,
  findExactEmojiShortcodeBeforeColon,
  preloadEmojiCatalog,
  type CodeFenceMarker,
} from "../../lib/emoji-shortcodes";
import { parsePullRequestUrl } from "../../lib/pull-request-links";
import { resolveThreadIdText, useThreadLinks, type ResolvedThreadLink } from "../../lib/thread-links";
import { composerThreadLabel, findComposerThreadReferences, resolveComposerThreadHref, useComposerThreadReference } from "./composer-thread-references";
import { createComposerSkillToken, createComposerThreadToken } from "./composer-mention-tokens";
import { useComposerPullRequestHover } from "./useComposerPullRequestHover";
import { tildifyPath } from "../../lib/tildify-path";
import { getDesktopApi } from "../../lib/desktop-api";
import { ensureStatusPulse } from "../../lib/status-pulse";
import {
  ChipContextMenu,
  type ChipContextMenuPosition,
} from "../chrome/ChipContextMenu";
import {
  threadCopyTargets,
  type ThreadChipMenuLink,
} from "../chrome/ThreadChipContextMenu";
import { readPrChipModifierClasses } from "../pr-status/pr-chip-state";
import type {
  ComposerCommandChip,
  ComposerInputChangeMetadata,
  ComposerInputHandle,
  ComposerReferenceSigil,
  ComposerReferenceTrigger,
  ComposerSkillToken,
} from "./ComposerInputTypes";

type ComposerTiptapInputProps = {
  ariaActiveDescendant?: string;
  ariaControls?: string;
  ariaExpanded?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  editorDocument?: JSONContent;
  id: string;
  /**
   * Muted text drawn after the draft's last character, such as the
   * parameters a slash command still accepts. It is not part of the value.
   */
  inlineHint?: string;
  /**
   * The literal leading part of `inlineHint`, accepted by Tab, Right Arrow,
   * or Space when the caret sits at the end of the draft.
   */
  inlineCompletion?: string;
  /** Draw the draft's leading provider command as a chip. */
  commandChip?: ComposerCommandChip;
  label: string;
  markdownConversion?: boolean;
  onChange: (
    value: string,
    skillTokens?: ComposerSkillToken[],
    metadata?: ComposerInputChangeMetadata,
  ) => void;
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void;
  onReferenceSelectionChange?: () => void;
  /**
   * The pointer entered a `$skill` chip. The chip is Tiptap DOM, not React,
   * so the host's hover card is anchored to the element handed over here.
   */
  onSkillChipPointerEnter?: (
    skill: AppServerSkillSummary,
    anchor: HTMLElement,
  ) => void;
  onSkillChipPointerLeave?: () => void;
  /**
   * The pointer entered an `@directory` chip; the host anchors its folder
   * card to the chip, as it does the skill card.
   */
  onDirectoryChipPointerEnter?: (
    reference: { path: string; label: string },
    anchor: HTMLElement,
  ) => void;
  onDirectoryChipPointerLeave?: () => void;
  placeholder: string;
  resolveThreadLink?: (link: ThreadLinkRef) => ThreadChipMenuLink | undefined;
  selectionRequest?: {
    id: string;
    index: number;
  };
  skillTokens: ComposerSkillToken[];
  skills?: readonly AppServerSkillSummary[];
  skillPasteScope?: string;
  hydratePastedLinks?: (text: string) => { draft: string; skillTokens: ComposerSkillToken[] };
  onEnsureSkillsLoaded?: () => void | Promise<void>;
  hiddenSkillNames?: readonly string[];
  value: string;
};

type TiptapReadMode = "markdown" | "text";

type TiptapReadState = {
  skillTokens: ComposerSkillToken[];
  value: string;
};

type DeletedSingleSkillState = TiptapReadState & {
  editorDocument: JSONContent;
  selectionIndex: number;
};

type ControlledHistoryEntry = TiptapReadState & {
  editorDocument: JSONContent;
  selectionIndex: number;
};

type ComposerThreadContextMenuState = {
  label: string;
  link: ThreadChipMenuLink;
  position: ChipContextMenuPosition;
  returnFocusTo: HTMLElement;
};

type TiptapEditor = NonNullable<ReturnType<typeof useEditor>>;
type ProseMirrorNode = Parameters<
  Parameters<TiptapEditor["state"]["doc"]["forEach"]>[0]
>[0];

const SkillMention = Mention.extend({
  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (element) =>
          element.getAttribute("data-composer-skill-token-id") ??
          element.getAttribute("data-id"),
      },
      name: {
        default: null,
        parseHTML: (element) =>
          element.getAttribute("data-skill-name") ??
          element.getAttribute("data-label") ??
          element.textContent?.replace(/^\$/, "") ??
          null,
      },
      path: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-skill-path"),
      },
      description: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-skill-description"),
      },
      shortDescription: {
        default: null,
        parseHTML: (element) =>
          element.getAttribute("data-skill-short-description"),
      },
      kind: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-mention-kind"),
      },
      // Skill chips only: where the skill lives, and whether the chip names
      // it. Both round-trip through the chip's `data-skill-origin*`
      // attributes, so a pasted chip still says which `$release` it is.
      origin: {
        default: null,
        parseHTML: (element) =>
          parseSkillOriginAttribute(element.getAttribute("data-skill-origin")),
      },
      showOrigin: {
        default: null,
        parseHTML: (element) =>
          element.hasAttribute("data-skill-origin-shown") ? true : null,
      },
      hiddenByProfile: { default: null },
      // Pull-request chips only. The dot color is a fact about the PR, and
      // Tiptap's DOM specs cannot mount `PrChip` to look it up, so the
      // `pr-chip--*` modifiers `resolvePrChipPresentation` produced when the
      // chip was minted ride on the node. They round-trip through the chip's
      // own `class`, so a copy/paste of a chip keeps its color.
      prChipModifiers: {
        default: null,
        parseHTML: (element) => {
          const modifiers = readPrChipModifierClasses(element.className);
          return modifiers.length > 0 ? modifiers : null;
        },
      },
    };
  },
}).configure({
  deleteTriggerWithBackspace: true,
  HTMLAttributes: {
    class: "chip skill-chip composer-tiptap-input__mention",
  },
  renderHTML: ({ node }) => {
    if (node.attrs.kind === "thread") {
      const label = String(node.attrs.name ?? "thread");
      const path = typeof node.attrs.path === "string" ? node.attrs.path : "";
      return [
        "span",
        {
          class: `chip thread-chip composer-tiptap-input__mention${path ? " tooltip-target" : ""}`,
          dir: "ltr",
          "data-type": "mention",
          "data-mention-kind": "thread",
          "data-composer-skill-token-id": String(node.attrs.id ?? ""),
          "data-id": String(node.attrs.id ?? ""),
          "data-label": label,
          "data-skill-name": label,
          "data-thread-chip": "",
          "aria-haspopup": "menu",
          draggable: "false",
          ...(path ? { "data-skill-path": path } : {}),
          ...(path ? { "data-tooltip": `${label}\n${path}` } : {}),
        },
        // Tiptap DOM specs cannot render React components. Keep these paths
        // in sync with the canonical ThreadIcon used by transcript chips.
        [
          "http://www.w3.org/2000/svg svg",
          {
            "aria-hidden": "true",
            class: "thread-chip__icon",
            fill: "none",
            height: "1em",
            stroke: "currentColor",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "stroke-width": "2",
            viewBox: "0 0 24 24",
            width: "1em",
          },
          [
            "path",
            {
              d: "M20 14a2 2 0 0 1-2 2H8l-4 3.5V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2Z",
            },
          ],
          ["path", { d: "M8 8.5h8" }],
          ["path", { d: "M8 12h5" }],
        ],
        ["span", { class: "thread-chip__label" }, `#${label.replace(/^#/, "")}`],
      ];
    }
    if (node.attrs.kind === "pull-request") {
      const path = typeof node.attrs.path === "string" ? node.attrs.path : "";
      const pr = parsePullRequestUrl(path);
      // Restored editor documents may still carry the old bare #number name.
      const label = pr ? `${pr.org}/${pr.repo}#${pr.number}` : String(node.attrs.name ?? "pull request");
      // A chip minted before any status was known keeps the gray dot; that is
      // the honest reading of "we have never seen this PR", not a default.
      const modifiers = readMentionPrChipModifiers(node.attrs) ?? [
        "pr-chip--unknown",
      ];
      if (modifiers.includes("pr-chip--checks-running")) {
        // Tiptap builds this DOM itself, so no React ref can start the pulse.
        ensureStatusPulse();
      }
      return [
        "span",
        {
          class: [
            "pr-chip",
            ...modifiers,
            "composer-pr-chip",
            "composer-tiptap-input__mention",
          ].join(" "),
          dir: "ltr",
          "data-type": "mention",
          "data-mention-kind": "pull-request",
          "data-composer-skill-token-id": String(node.attrs.id ?? ""),
          "data-id": String(node.attrs.id ?? ""),
          "data-label": label,
          "data-skill-name": label,
          ...(path ? { "data-skill-path": path } : {}),
          ...(node.attrs.description ? { "data-skill-description": node.attrs.description } : {}),
          tabindex: "0",
          role: "group",
          "aria-label": `Pull request ${label}`,
        },
        ["span", { class: "pr-chip__dot", "aria-hidden": "true" }],
        // The `org/repo` prefix and the number as separate runs, so the
        // draft bar can sit under the number rather than the repo name.
        pr
          ? ["span", { class: "pr-chip__label" },
            `${pr.org}/${pr.repo}`,
            ["span", { class: "pr-chip__number" }, `#${pr.number}`]]
          : ["span", { class: "pr-chip__label" }, label],
        // Same affordance the sidebar chip renders under a draft PR. Without
        // it `pr-chip--draft` only lifts the label and the chip reads as
        // misaligned rather than as a draft.
        ...(modifiers.includes("pr-chip--draft")
          ? [["span", { class: "pr-chip__draft-bar", "aria-hidden": "true" }]]
          : []),
      ];
    }
    if (node.attrs.kind === "instance") {
      // `name` is the short name the chip shows; `description`, when the
      // chip was minted from the picker, is the full machine label.
      const label = String(node.attrs.name ?? "instance");
      const path = String(node.attrs.path ?? "");
      const fullLabel =
        typeof node.attrs.description === "string" ? node.attrs.description : "";
      return ["span", {
        class: "chip chip--instance composer-tiptap-input__mention tooltip-target",
        dir: "ltr",
        "data-type": "mention",
        "data-mention-kind": "instance",
        "data-composer-skill-token-id": String(node.attrs.id ?? ""),
        "data-id": String(node.attrs.id ?? ""),
        "data-label": label,
        "data-skill-name": label,
        "data-skill-path": path,
        ...(fullLabel ? { "data-skill-description": fullLabel } : {}),
        "data-tooltip": `${fullLabel || label}\n${path}`,
      }, `@${label}`];
    }
    if (node.attrs.kind === "directory" || node.attrs.kind === "file") {
      // Directory-reference chip: `name` is the tracked directory's
      // label, `path` its absolute path. File-reference chips are the
      // same shape with `name` = basename and a path-only tooltip.
      // Reuses the data-skill-* attr names so the shared parseHTML
      // fallbacks round-trip every kind.
      const isFile = node.attrs.kind === "file";
      const label = String(node.attrs.name ?? (isFile ? "file" : "directory"));
      const path = typeof node.attrs.path === "string" ? node.attrs.path : "";
      const tooltip = path
        ? isFile
          ? buildFileReferenceTooltip(path)
          : buildDirectoryReferenceTooltip(path)
        : "";
      return [
        "span",
        {
          // A folder chip's tooltip is the host's enterable folder card
          // (`onDirectoryChipPointerEnter`), so only a file chip opts into
          // the plain data-tooltip layer.
          class: isFile
            ? `chip file-chip composer-tiptap-input__mention${tooltip ? " tooltip-target" : ""}`
            : "chip directory-chip composer-tiptap-input__mention",
          dir: "ltr",
          "data-type": "mention",
          "data-mention-kind": isFile ? "file" : "directory",
          "data-composer-skill-token-id": String(node.attrs.id ?? ""),
          "data-id": String(node.attrs.id ?? ""),
          "data-label": label,
          "data-skill-name": label,
          ...(path ? { "data-skill-path": path } : {}),
          ...(tooltip ? { "data-tooltip": tooltip } : {}),
        },
        `@${label}`,
      ];
    }
    const skill = getSkillSummary(node.attrs);
    const tooltip = buildSkillTooltip(skill);
    const shownOrigin = node.attrs.showOrigin === true ? skill.origin : undefined;
    return [
      "span",
      {
        class: "chip skill-chip composer-tiptap-input__mention",
        dir: "ltr",
        "data-type": "mention",
        "data-composer-skill-token-id": String(node.attrs.id ?? ""),
        "data-id": String(node.attrs.id ?? ""),
        "data-label": skill.name,
        "data-skill-name": skill.name,
        ...(node.attrs.hiddenByProfile ? { "data-skill-hidden": "" } : {}),
        ...(skill.path ? { "data-skill-path": skill.path } : {}),
        ...(skill.description
          ? { "data-skill-description": skill.description }
          : {}),
        ...(skill.shortDescription
          ? { "data-skill-short-description": skill.shortDescription }
          : {}),
        ...(skill.origin
          ? { "data-skill-origin": JSON.stringify(skill.origin) }
          : {}),
        ...(shownOrigin ? { "data-skill-origin-shown": "" } : {}),
        ...(tooltip ? { "data-tooltip": tooltip } : {}),
      },
      `$${skill.name}`,
      // After the name, and outside the draft text: `renderText`
      // still reads `$name`, so nothing here reaches the outgoing message.
      ...(shownOrigin
        ? [["span", { class: "skill-chip__origin" }, shownOrigin.label]]
        : []),
    ];
  },
  renderText: ({ node }) => {
    if (node.attrs.kind === "instance") {
      return buildInstanceReferenceMarkdown({
        label: String(node.attrs.name ?? "instance"),
        path: String(node.attrs.path ?? ""),
      });
    }
    if (node.attrs.kind === "pull-request") {
      const path = String(node.attrs.path ?? node.attrs.name ?? "");
      const pr = parsePullRequestUrl(path);
      // Plain-text clipboard consumers need the URL as well as the label.
      // Markdown also lets another composer rebuild the repository-scoped chip.
      return pr ? `[${pr.org}/${pr.repo}#${pr.number}](${path})` : path;
    }
    if (node.attrs.kind === "thread") {
      return String(node.attrs.path ?? node.attrs.name ?? "");
    }
    if (node.attrs.kind === "directory" || node.attrs.kind === "file") {
      return tildifyPath(String(node.attrs.path ?? node.attrs.name ?? ""));
    }
    return `$${String(node.attrs.name ?? node.attrs.id ?? "")}`;
  },
  suggestion: {
    char: "\uFFFF",
    items: () => [],
  },
});

// The composer offers only the marks it can send. Markdown has no underline,
// so an Underline mark would show formatting the reply silently drops.
const MarkdownStarterKit = StarterKit.configure({
  // The class lets the block-gap rule in app.css skip the block after a rule
  // with a class-keyed sibling selector (see `.composer-tiptap-input__editor`).
  code: { HTMLAttributes: { dir: "ltr" } },
  codeBlock: {
    HTMLAttributes: { dir: "ltr" },
    exitOnArrowDown: false,
    exitOnArrowUp: false,
  },
  heading: { HTMLAttributes: { dir: "auto" } },
  horizontalRule: { HTMLAttributes: { class: "composer-tiptap-input__hr" } },
  link: false,
  paragraph: { HTMLAttributes: { dir: "auto" } },
  trailingNode: false,
  underline: false,
  undoRedo: {
    depth: 500,
    newGroupDelay: 750,
  },
});

const PlainTextStarterKit = StarterKit.configure({
  blockquote: false,
  bulletList: false,
  code: { HTMLAttributes: { dir: "ltr" } },
  codeBlock: false,
  heading: false,
  horizontalRule: false,
  link: false,
  listItem: false,
  orderedList: false,
  paragraph: { HTMLAttributes: { dir: "auto" } },
  trailingNode: false,
  underline: false,
  undoRedo: {
    depth: 500,
    newGroupDelay: 750,
  },
});

// Without Underline's keymap, Chromium applies its own ⌘U to the
// contenteditable. ProseMirror parses that <u> as plain text but leaves it on
// screen. Claim the chord with no effect, under the same keys Underline used,
// so ⇧⌘U still reaches this keymap when no thread hotkey takes it.
const IgnoreUnderlineShortcut = Extension.create({
  name: "ignoreUnderlineShortcut",
  addKeyboardShortcuts() {
    return {
      "Mod-u": () => true,
      "Mod-U": () => true,
    };
  },
});

// Tiptap's built-in CodeBlock input rules only match exact triple fences
// (`^```([a-z]+)?[\s\n]$` and `^~~~([a-z]+)?[\s\n]$`). CommonMark accepts
// 3+ backticks or tildes and non-alphabetic info strings (such as `c++` or
// `json5`), so typing 4+ backticks before Space still starts a code block.
const FLEXIBLE_BACKTICK_CODE_BLOCK_REGEX = /^`{3,}([^`\s]+)?[\s\n]$/;
// Typed tilde fences serialize as backtick fences, whose info strings cannot contain backticks.
const FLEXIBLE_TILDE_CODE_BLOCK_REGEX = /^~{3,}([^~`\s]+)?[\s\n]$/;

const FlexibleCodeBlockInputRules = Extension.create({
  name: "flexibleCodeBlockInputRules",
  addInputRules() {
    const codeBlockType = this.editor.schema.nodes.codeBlock;
    if (!codeBlockType) {
      return [];
    }
    return [
      textblockTypeInputRule({
        find: FLEXIBLE_BACKTICK_CODE_BLOCK_REGEX,
        type: codeBlockType,
        getAttributes: (match) => ({ language: match[1] ?? null }),
      }),
      textblockTypeInputRule({
        find: FLEXIBLE_TILDE_CODE_BLOCK_REGEX,
        type: codeBlockType,
        getAttributes: (match) => ({ language: match[1] ?? null }),
      }),
    ];
  },
});

const commandChipPluginKey = new PluginKey<DecorationSet>("composerCommandChip");

/**
 * A decoration, not a mention node: the command stays draft text, so the
 * operator edits it like text and nothing about sending changes. The span is
 * drawn only while the document still starts with exactly that text.
 */
export function buildCommandChipDecorations(
  doc: ProseMirrorNode,
  chip: ComposerCommandChip | undefined,
  mode: TiptapReadMode,
): DecorationSet {
  if (!chip?.text) {
    return DecorationSet.empty;
  }
  const from = getPositionAtDocumentDraftIndex(doc, 0, mode);
  const to = getPositionAtDocumentDraftIndex(doc, chip.text.length, mode);
  if (to <= from || doc.textBetween(from, to) !== chip.text) {
    return DecorationSet.empty;
  }
  return DecorationSet.create(doc, [
    Decoration.inline(from, to, {
      class: "chip skill-chip composer-tiptap-input__command tooltip-target",
      "data-command-chip": chip.text,
      ...(chip.tooltip ? {
        "data-tooltip": chip.tooltip,
        "data-tooltip-describe-editor": "",
      } : {}),
    }),
  ]);
}

function addHiddenSkillDecorations(
  doc: ProseMirrorNode,
  decorations: DecorationSet,
  names: readonly string[] | undefined,
): DecorationSet {
  if (!names?.length) return decorations;
  const matcher = skillLabelMatcher(names);
  const hidden: Decoration[] = [];
  doc.descendants((node, position) => {
    if (!node.isText || !node.text) return;
    for (const match of node.text.matchAll(matcher)) {
      const from = match.index + match[1]!.length;
      hidden.push(Decoration.inline(position + from, position + from + match[2]!.length, {
        class: "chip skill-chip composer-tiptap-input__mention",
        "data-skill-hidden": "",
      }));
    }
  });
  return decorations.add(doc, hidden);
}

// Drafts saved before underline was removed can carry the mark. Tiptap
// replaces a document with an unknown mark by an empty one, so drop it first.
const REMOVED_MARK_TYPES = new Set(["underline"]);

function withoutRemovedMarks(content: JSONContent): JSONContent {
  const marks = content.marks?.filter((mark) => !REMOVED_MARK_TYPES.has(mark.type));
  const children = content.content?.map(withoutRemovedMarks);
  const marksChanged = marks !== undefined && marks.length !== content.marks?.length;
  const childrenChanged = children?.some((child, index) => child !== content.content?.[index]);
  if (!marksChanged && !childrenChanged) {
    return content;
  }

  const next: JSONContent = { ...content };
  if (marksChanged) {
    if (marks.length > 0) {
      next.marks = marks;
    } else {
      delete next.marks;
    }
  }
  if (childrenChanged) {
    next.content = joinAdjacentTextWithSameMarks(children!);
  }
  return next;
}

// ProseMirror joins neighboring text with equal marks. Match it, so the
// cleaned document compares equal to the one the editor reports back.
function joinAdjacentTextWithSameMarks(content: JSONContent[]): JSONContent[] {
  const joined: JSONContent[] = [];
  for (const node of content) {
    const previous = joined[joined.length - 1];
    if (
      previous?.type === "text"
      && node.type === "text"
      && JSON.stringify(previous.marks ?? []) === JSON.stringify(node.marks ?? [])
    ) {
      joined[joined.length - 1] = {
        ...previous,
        text: `${previous.text ?? ""}${node.text ?? ""}`,
      };
    } else {
      joined.push(node);
    }
  }
  return joined;
}

function splitTextContent(text: string): JSONContent[] {
  const nodes: JSONContent[] = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    if (index > 0) {
      nodes.push({ type: "hardBreak" });
    }
    if (line) {
      nodes.push({ type: "text", text: line });
    }
  });
  return nodes;
}

function isMacPlatform(): boolean {
  return /Mac|iPhone|iPad|iPod/.test(window.navigator.platform);
}

type InlineMarkSpec = {
  delimiter: string;
  mark: "bold" | "italic" | "strike" | "code";
  verbatim?: boolean;
};

// Order matters: longer delimiters must be matched before their prefixes
// (** before *) so we don't misclassify bold as italic-italic.
const INLINE_MARK_SPECS: InlineMarkSpec[] = [
  { delimiter: "**", mark: "bold" },
  { delimiter: "~~", mark: "strike" },
  { delimiter: "`", mark: "code", verbatim: true },
  { delimiter: "*", mark: "italic" },
];

function parseInlineMarkdown(text: string): JSONContent[] {
  return parseInlineMarkdownWithMarks(text, []);
}

function parseInlineMarkdownWithMarks(
  text: string,
  inheritedMarks: { type: string }[],
): JSONContent[] {
  const nodes: JSONContent[] = [];
  let buffer = "";
  let cursor = 0;

  const flush = (): void => {
    if (buffer.length === 0) {
      return;
    }
    nodes.push({
      type: "text",
      text: buffer,
      ...(inheritedMarks.length > 0 ? { marks: inheritedMarks } : {}),
    });
    buffer = "";
  };

  while (cursor < text.length) {
    const char = text[cursor];

    if (char === "\n") {
      flush();
      nodes.push({ type: "hardBreak" });
      cursor += 1;
      continue;
    }

    let matchedSpec: InlineMarkSpec | undefined;
    let closeIndex = -1;
    for (const spec of INLINE_MARK_SPECS) {
      if (!text.startsWith(spec.delimiter, cursor)) {
        continue;
      }
      // Don't match an opener immediately followed by the closing delimiter
      // (empty span) or by whitespace immediately after the opener — that
      // would shadow legitimate uses like `* not a list`.
      const innerStart = cursor + spec.delimiter.length;
      if (innerStart >= text.length) {
        continue;
      }
      const candidateClose = text.indexOf(spec.delimiter, innerStart);
      if (candidateClose === -1 || candidateClose === innerStart) {
        continue;
      }
      matchedSpec = spec;
      closeIndex = candidateClose;
      break;
    }

    if (!matchedSpec) {
      buffer += char;
      cursor += 1;
      continue;
    }

    flush();
    const innerStart = cursor + matchedSpec.delimiter.length;
    const inner = text.slice(innerStart, closeIndex);
    const nextMarks = mergeInlineMarks(inheritedMarks, { type: matchedSpec.mark });
    if (matchedSpec.verbatim) {
      nodes.push({
        type: "text",
        text: inner,
        marks: nextMarks,
      });
    } else {
      nodes.push(...parseInlineMarkdownWithMarks(inner, nextMarks));
    }
    cursor = closeIndex + matchedSpec.delimiter.length;
  }

  flush();
  return nodes;
}

type MarkdownListKind = "bullet" | "ordered";

type MarkdownListItemLine = {
  indent: number;
  kind: MarkdownListKind;
  start?: number;
  text: string;
};

function markdownLineIndent(line: string): { content: string; indent: number } {
  let indent = 0;
  let index = 0;
  while (index < line.length) {
    const character = line[index];
    if (character === " ") {
      indent += 1;
      index += 1;
      continue;
    }
    if (character === "\t") {
      indent += 4 - (indent % 4);
      index += 1;
      continue;
    }
    break;
  }
  return {
    content: line.slice(index),
    indent,
  };
}

function matchMarkdownListItemLine(line: string): MarkdownListItemLine | null {
  const { content, indent } = markdownLineIndent(line);
  const ordered = content.match(/^(\d+)\.\s+(.*)$/);
  if (ordered) {
    return {
      indent,
      kind: "ordered",
      start: Number.parseInt(ordered[1] ?? "1", 10),
      text: ordered[2] ?? "",
    };
  }
  const bullet = content.match(/^[-*]\s+(.*)$/);
  if (bullet) {
    return {
      indent,
      kind: "bullet",
      text: bullet[1] ?? "",
    };
  }
  return null;
}

function matchMarkdownOrderedListItem(line: string): RegExpMatchArray | null {
  const item = matchMarkdownListItemLine(line);
  if (!item || item.kind !== "ordered" || item.indent > 3) {
    return null;
  }
  return line.match(/^\s{0,3}(\d+)\.\s+(.+)$/);
}

function matchMarkdownBulletListItem(line: string): RegExpMatchArray | null {
  const item = matchMarkdownListItemLine(line);
  if (!item || item.kind !== "bullet" || item.indent > 3) {
    return null;
  }
  return line.match(/^\s{0,3}[-*]\s+(.+)$/);
}

function markdownListMarker(
  kind: MarkdownListKind,
  index: number,
  start = 1,
): string {
  return kind === "bullet" ? "- " : `${start + index}. `;
}

function isMarkdownThematicBreak(line: string): boolean {
  return /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

function matchMarkdownHeading(line: string): RegExpMatchArray | null {
  return line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/);
}

function isMarkdownBlockStart(line: string): boolean {
  return (
    parseBacktickFenceLine(line) !== undefined ||
    isMarkdownThematicBreak(line) ||
    matchMarkdownOrderedListItem(line) !== null ||
    matchMarkdownBulletListItem(line) !== null ||
    matchMarkdownHeading(line) !== null ||
    /^ {0,3}>/.test(line)
  );
}

// Does the text contain block-level markdown that `buildMarkdownTiptapContent`
// reconstructs but ProseMirror's default paste does not? Inline marks
// (bold/italic/code) are handled by paste rules, so a pure-prose paste does NOT
// match here — only block structure does. This is the gate for
// rerouting a paste through the markdown parser instead of the default path.
function containsBlockMarkdown(text: string): boolean {
  return text.split("\n").some((line) => isMarkdownBlockStart(line));
}

function splitMarkdownTableCells(line: string): string[] {
  const trimmed = line.trim();
  let content = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  let trailingBackslashes = 0;
  for (
    let index = content.length - 2;
    index >= 0 && content[index] === "\\";
    index -= 1
  ) {
    trailingBackslashes += 1;
  }
  if (content.endsWith("|") && trailingBackslashes % 2 === 0) {
    content = content.slice(0, -1);
  }

  const cells: string[] = [];
  let cell = "";
  let escaped = false;
  for (const character of content) {
    if (escaped) {
      cell += character;
      escaped = false;
    } else if (character === "\\") {
      cell += character;
      escaped = true;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
  }
  cells.push(cell.trim());
  return cells;
}

// Mirrors micromark-extension-gfm-table's delimiter grammar: each cell is an
// optional colon, one or more hyphens, and an optional colon. The header and
// delimiter must have the same cell count, while a pipe or colon distinguishes
// a one-column table from a setext heading.
function parseMarkdownTableDelimiterRow(line: string): string[] | undefined {
  const cells = splitMarkdownTableCells(line);
  const hasTableMarker =
    line.includes("|")
    || cells.some((cell) => cell.includes(":"));
  return hasTableMarker && cells.every((cell) => /^:?-+:?$/.test(cell))
    ? cells
    : undefined;
}

function containsMarkdownTable(text: string): boolean {
  const lines = text.split("\n").map(stripMarkdownBlockquoteMarkers);
  return lines.some((line, index) => {
    if (!line.trim()) {
      return false;
    }
    const delimiterCells = parseMarkdownTableDelimiterRow(lines[index + 1] ?? "");
    return delimiterCells?.length === splitMarkdownTableCells(line).length;
  });
}

function stripMarkdownBlockquoteMarkers(line: string): string {
  return line.replace(/^(?: {0,3}>[ \t]?)+/, "");
}

function containsMarkdownTaskList(text: string): boolean {
  return text.split("\n").some((line) =>
    /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\](?:[ \t]|$)/.test(stripMarkdownBlockquoteMarkers(line)),
  );
}

function isMarkdownSectionLabelLine(line: string): boolean {
  return /^[^\s].*:\s*$/.test(line);
}

function nextNonBlankLineIndex(lines: string[], index: number): number {
  let cursor = index;
  while (cursor < lines.length && (lines[cursor] ?? "").trim().length === 0) {
    cursor += 1;
  }
  return cursor;
}

function tryParseMarkdownList(
  lines: string[],
  startIndex: number,
  minIndent: number,
): { nextIndex: number; node: JSONContent } | undefined {
  const firstItem = matchMarkdownListItemLine(lines[startIndex] ?? "");
  if (!firstItem || firstItem.indent < minIndent || firstItem.indent > minIndent + 3) {
    return undefined;
  }

  const listIndent = firstItem.indent;
  const kind = firstItem.kind;
  const items: JSONContent[] = [];
  let index = startIndex;

  while (index < lines.length) {
    const item = matchMarkdownListItemLine(lines[index] ?? "");
    if (!item) {
      const nextIndex = nextNonBlankLineIndex(lines, index);
      if (nextIndex === index || nextIndex >= lines.length) {
        break;
      }
      const peeked = matchMarkdownListItemLine(lines[nextIndex] ?? "");
      if (peeked && peeked.kind === kind && peeked.indent === listIndent) {
        index = nextIndex;
        continue;
      }
      break;
    }

    if (item.indent !== listIndent || item.kind !== kind) {
      break;
    }

    const itemContent: JSONContent[] = [
      {
        type: "paragraph",
        content: parseInlineMarkdown(item.text),
      },
    ];
    index += 1;

    while (index < lines.length) {
      let nested = tryParseMarkdownList(lines, index, listIndent + 1);
      if (!nested) {
        const nextIndex = nextNonBlankLineIndex(lines, index);
        if (nextIndex === index || nextIndex >= lines.length) {
          break;
        }
        nested = tryParseMarkdownList(lines, nextIndex, listIndent + 1);
        if (!nested) {
          break;
        }
      }
      if (nested.nextIndex <= index) {
        break;
      }
      itemContent.push(nested.node);
      index = nested.nextIndex;
    }

    items.push({
      type: "listItem",
      content: itemContent,
    });
  }

  if (items.length === 0) {
    return undefined;
  }

  if (kind === "ordered") {
    return {
      nextIndex: index,
      node: {
        type: "orderedList",
        attrs: { start: firstItem.start ?? 1 },
        content: items,
      },
    };
  }

  return {
    nextIndex: index,
    node: {
      type: "bulletList",
      content: items,
    },
  };
}

function getHtmlInlineMark(tagName: string): { type: string } | undefined {
  if (tagName === "strong" || tagName === "b") {
    return { type: "bold" };
  }
  if (tagName === "em" || tagName === "i") {
    return { type: "italic" };
  }
  if (tagName === "s" || tagName === "strike" || tagName === "del") {
    return { type: "strike" };
  }
  if (tagName === "code") {
    return { type: "code" };
  }
  return undefined;
}

function mergeInlineMarks(
  inheritedMarks: { type: string }[],
  mark: { type: string } | undefined,
): { type: string }[] {
  if (!mark || inheritedMarks.some((inheritedMark) => inheritedMark.type === mark.type)) {
    return inheritedMarks;
  }

  // ProseMirror's inline code mark excludes every other mark. Both clipboard
  // HTML and plain-text Markdown can legitimately nest inline code inside
  // emphasis, for example **10 `Promise.all` cells** or **Codex (`gpt`)**.
  // Keep the code mark and split surrounding emphasis around it instead of
  // constructing an invalid mark set that aborts paste or draft restoration.
  if (mark.type === "code") {
    return [mark];
  }
  if (inheritedMarks.some((inheritedMark) => inheritedMark.type === "code")) {
    return inheritedMarks;
  }

  return [...inheritedMarks, mark];
}

function parseHtmlInlineContent(
  node: Node,
  inheritedMarks: { type: string }[] = [],
): JSONContent[] {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    if (!text) {
      return [];
    }
    return [
      {
        type: "text",
        text,
        ...(inheritedMarks.length > 0 ? { marks: inheritedMarks } : {}),
      },
    ];
  }

  if (!(node instanceof HTMLElement)) {
    return [];
  }

  if (node.tagName.toLowerCase() === "br") {
    return [{ type: "hardBreak" }];
  }

  const mark = getHtmlInlineMark(node.tagName.toLowerCase());
  const nextMarks = mergeInlineMarks(inheritedMarks, mark);
  return Array.from(node.childNodes).flatMap((child) =>
    parseHtmlInlineContent(child, nextMarks),
  );
}

function isHtmlStructuredBlockElement(element: HTMLElement): boolean {
  const tagName = element.tagName.toLowerCase();
  return (
    isHtmlListElement(element) ||
    tagName === "blockquote" ||
    tagName === "hr" ||
    tagName === "pre" ||
    tagName === "p" ||
    tagName === "div" ||
    tagName === "section" ||
    tagName === "article" ||
    tagName === "main" ||
    tagName === "header" ||
    tagName === "footer" ||
    /^h[1-6]$/.test(tagName)
  );
}

function hasUnsupportedHtmlStructuredBlocks(element: HTMLElement): boolean {
  return element.querySelector(
    [
      "table",
      "thead",
      "tbody",
      "tfoot",
      "tr",
      "th",
      "td",
      "dl",
      "dt",
      "dd",
    ].join(","),
  ) !== null;
}

function hasDirectHtmlStructuredBlockChild(element: HTMLElement): boolean {
  return Array.from(element.children).some(
    (child) => child instanceof HTMLElement && isHtmlStructuredBlockElement(child),
  );
}

function htmlInlineContentHasText(nodes: Node[]): boolean {
  return nodes.some((node) => (node.textContent ?? "").trim().length > 0);
}

function parseHtmlParagraphContent(element: HTMLElement): JSONContent | undefined {
  const content = Array.from(element.childNodes).flatMap((child) =>
    child instanceof HTMLElement && isHtmlStructuredBlockElement(child)
      ? []
      : parseHtmlInlineContent(child),
  );
  const hasTextContent = content.some(
    (node) => node.type !== "hardBreak" && (node.text ?? "").trim().length > 0,
  );
  if (!hasTextContent) {
    return undefined;
  }
  return {
    type: "paragraph",
    content,
  };
}

function parseHtmlListItemContent(listItem: HTMLElement): JSONContent[] {
  const inlineNodes = Array.from(listItem.childNodes).flatMap((child) =>
    child instanceof HTMLElement && isHtmlListElement(child)
      ? []
      : parseHtmlInlineContent(child),
  );

  const nestedLists = Array.from(listItem.children)
    .filter((child): child is HTMLElement => child instanceof HTMLElement)
    .filter(isHtmlListElement)
    .map(parseHtmlListElement)
    .filter((child): child is JSONContent => child !== undefined);

  return [
    {
      type: "paragraph",
      content: inlineNodes.length > 0 ? inlineNodes : undefined,
    },
    ...nestedLists,
  ];
}

function isHtmlListElement(element: HTMLElement): boolean {
  const tagName = element.tagName.toLowerCase();
  return tagName === "ul" || tagName === "ol";
}

function parseHtmlListElement(listElement: HTMLElement): JSONContent | undefined {
  const tagName = listElement.tagName.toLowerCase();
  const items = Array.from(listElement.children)
    .filter((item): item is HTMLElement => item instanceof HTMLElement)
    .filter((item) => item.tagName.toLowerCase() === "li")
    .map((item) => ({
      type: "listItem",
      content: parseHtmlListItemContent(item),
    }));

  if (items.length === 0) {
    return undefined;
  }

  if (tagName === "ol") {
    const start = Number.parseInt(listElement.getAttribute("start") ?? "1", 10);
    return {
      type: "orderedList",
      attrs: { start: Number.isFinite(start) ? start : 1 },
      content: items,
    };
  }

  return {
    type: "bulletList",
    content: items,
  };
}

function parseHtmlStructuredBlockElement(element: HTMLElement): JSONContent[] {
  const tagName = element.tagName.toLowerCase();

  if (isHtmlListElement(element)) {
    const list = parseHtmlListElement(element);
    return list ? [list] : [];
  }

  if (tagName === "blockquote") {
    return parseHtmlStructuredContent(element.childNodes);
  }

  if (/^h[1-6]$/.test(tagName)) {
    const level = Number.parseInt(tagName.slice(1), 10);
    const content = Array.from(element.childNodes).flatMap((child) =>
      parseHtmlInlineContent(child),
    );
    return [
      {
        type: "heading",
        attrs: { level: Number.isFinite(level) ? level : 1 },
        content: content.length > 0 ? content : undefined,
      },
    ];
  }

  if (tagName === "hr") {
    return [{ type: "horizontalRule" }];
  }

  if (tagName === "pre") {
    const text = (element.textContent ?? "").replace(/\n$/, "");
    return [
      {
        type: "codeBlock",
        content: text ? [{ type: "text", text }] : undefined,
      },
    ];
  }

  if (tagName === "p" || !hasDirectHtmlStructuredBlockChild(element)) {
    const paragraph = parseHtmlParagraphContent(element);
    return paragraph ? [paragraph] : [];
  }

  return parseHtmlStructuredContent(element.childNodes);
}

function parseHtmlStructuredContent(nodes: Iterable<Node>): JSONContent[] {
  const content: JSONContent[] = [];
  let inlineNodes: Node[] = [];

  const flushInlineNodes = (): void => {
    if (!htmlInlineContentHasText(inlineNodes)) {
      inlineNodes = [];
      return;
    }
    const inlineContent = inlineNodes.flatMap((node) => parseHtmlInlineContent(node));
    if (inlineContent.length > 0) {
      content.push({
        type: "paragraph",
        content: inlineContent,
      });
    }
    inlineNodes = [];
  };

  Array.from(nodes).forEach((node) => {
    if (node instanceof HTMLElement && isHtmlStructuredBlockElement(node)) {
      flushInlineNodes();
      content.push(...parseHtmlStructuredBlockElement(node));
      return;
    }
    inlineNodes.push(node);
  });

  flushInlineNodes();
  return content;
}

function parseClipboardHtmlStructuredContent(
  event: ClipboardEvent<HTMLDivElement>,
): JSONContent[] {
  const html = event.clipboardData?.getData("text/html") ?? "";
  if (!html.trim()) {
    return [];
  }

  const doc = new DOMParser().parseFromString(html, "text/html");
  if (hasUnsupportedHtmlStructuredBlocks(doc.body)) {
    return [];
  }
  return parseHtmlStructuredContent(doc.body.childNodes);
}

function buildTiptapContent(
  value: string,
  skillTokens: ComposerSkillToken[],
  options?: { markdownConversion?: boolean },
): JSONContent {
  if (options?.markdownConversion && skillTokens.length === 0) {
    return buildMarkdownTiptapContent(value);
  }

  const sortedTokens = [...skillTokens].sort((left, right) => {
    if (left.index !== right.index) {
      return left.index - right.index;
    }
    return left.id.localeCompare(right.id);
  });

  const content: JSONContent[] = [];
  let cursor = 0;
  sortedTokens.forEach((skill) => {
    const index = Math.max(0, Math.min(skill.index, value.length));
    content.push(...splitTextContent(value.slice(cursor, index)));
    content.push({
      type: "mention",
      attrs: getSkillMentionAttrs(skill),
    });
    cursor = index;
  });
  content.push(...splitTextContent(value.slice(cursor)));

  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: content.length > 0 ? content : undefined,
      },
    ],
  };
}

function buildMarkdownTiptapContent(value: string): JSONContent {
  // Repair malformed nested language fences the same way the transcript renderer
  // does, so a pasted code block that contains an inner ```lang fence parses
  // into ONE code block on both surfaces instead of splitting at the inner close.
  const lines = repairNestedLanguageFences(value.replace(/\r\n/g, "\n")).split("\n");
  const content: JSONContent[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    const openFence = parseBacktickFenceLine(line);
    if (openFence) {
      index += 1;
      const codeLines: string[] = [];
      while (index < lines.length) {
        const closeFence = parseBacktickFenceLine(lines[index] ?? "");
        // A closing fence has at least as many backticks as the opener and no
        // info string. A shorter fence, or one carrying a language, is body
        // content — this is what keeps an inner ```ts inside a repaired outer
        // ```` block rather than ending the block early.
        if (
          closeFence &&
          closeFence.length >= openFence.length &&
          closeFence.info === ""
        ) {
          break;
        }
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      const code = codeLines.join("\n");
      content.push({
        type: "codeBlock",
        attrs: { language: openFence.info.split(/\s+/)[0] || null },
        // A single blank line has no text. ProseMirror rejects empty text nodes.
        content: code ? [{ type: "text", text: code }] : undefined,
      });
      continue;
    }

    if (isMarkdownThematicBreak(line)) {
      content.push({ type: "horizontalRule" });
      index += 1;
      continue;
    }

    const heading = matchMarkdownHeading(line);
    if (heading) {
      content.push({
        type: "heading",
        attrs: { level: heading[1].length },
        content: parseInlineMarkdown((heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "")),
      });
      index += 1;
      continue;
    }

    if (/^ {0,3}>/.test(line)) {
      const quotedLines: string[] = [];
      while (index < lines.length && /^ {0,3}>/.test(lines[index] ?? "")) {
        quotedLines.push((lines[index] ?? "").replace(/^ {0,3}>[ \t]?/, ""));
        index += 1;
      }
      content.push({
        type: "blockquote",
        content: buildMarkdownTiptapContent(quotedLines.join("\n")).content,
      });
      continue;
    }

    const parsedList = tryParseMarkdownList(lines, index, 0);
    if (parsedList) {
      content.push(parsedList.node);
      index = parsedList.nextIndex;
      continue;
    }

    // Blank lines between content are paragraph separators in markdown,
    // not standalone empty paragraph nodes. Re-creating them as nodes
    // double-spaces the doc on every round-trip (n → 2n+1 blank lines).
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const paragraphLines: string[] = [];
    while (
      index < lines.length &&
      (lines[index] ?? "").trim().length > 0 &&
      !isMarkdownBlockStart(lines[index] ?? "")
    ) {
      const paragraphLine = lines[index] ?? "";
      paragraphLines.push(paragraphLine);
      index += 1;
      if (paragraphLines.length === 1 && isMarkdownSectionLabelLine(paragraphLine)) {
        break;
      }
    }
    content.push({
      type: "paragraph",
      content: parseInlineMarkdown(paragraphLines.join("\n")),
    });
  }

  return {
    type: "doc",
    content: content.length > 0 ? content : [{ type: "paragraph" }],
  };
}

function mentionAttrsToSkill(
  attrs: Record<string, unknown>,
  index: number,
): ComposerSkillToken {
  const name = typeof attrs.name === "string" ? attrs.name : String(attrs.id ?? "skill");
  const kind =
    attrs.kind === "directory"
    || attrs.kind === "file"
    || attrs.kind === "instance"
    || attrs.kind === "pull-request"
    || attrs.kind === "thread"
      ? attrs.kind
      : undefined;
  const prChipModifiers = readMentionPrChipModifiers(attrs);
  return {
    id: typeof attrs.id === "string" ? attrs.id : `${name}:${index}`,
    index,
    name,
    path: typeof attrs.path === "string" ? attrs.path : undefined,
    description:
      typeof attrs.description === "string" ? attrs.description : undefined,
    shortDescription:
      typeof attrs.shortDescription === "string"
        ? attrs.shortDescription
        : undefined,
    ...(kind ? { kind } : {}),
    ...(prChipModifiers ? { prChipModifiers } : {}),
    ...readMentionSkillOrigin(attrs),
  };
}

function getMarkdownMarkDelimiters(
  node: ProseMirrorNode,
): { prefix: string; suffix: string } {
  return node.marks.reduce(
    (delimiters, mark) => {
      if (mark.type.name === "bold") {
        return {
          prefix: `${delimiters.prefix}**`,
          suffix: `**${delimiters.suffix}`,
        };
      }
      if (mark.type.name === "italic") {
        return {
          prefix: `${delimiters.prefix}*`,
          suffix: `*${delimiters.suffix}`,
        };
      }
      if (mark.type.name === "strike") {
        return {
          prefix: `${delimiters.prefix}~~`,
          suffix: `~~${delimiters.suffix}`,
        };
      }
      if (mark.type.name === "code") {
        return {
          prefix: `${delimiters.prefix}\``,
          suffix: `\`${delimiters.suffix}`,
        };
      }
      return delimiters;
    },
    { prefix: "", suffix: "" },
  );
}

function getMarkdownTextSerialization(node: ProseMirrorNode): {
  core: string;
  leading: string;
  prefix: string;
  serialized: string;
  suffix: string;
  trailing: string;
  usesDelimiters: boolean;
} {
  const text = node.text ?? "";
  const delimiters = getMarkdownMarkDelimiters(node);
  if (!delimiters.prefix || !text) {
    return {
      core: text,
      leading: "",
      prefix: "",
      serialized: text,
      suffix: "",
      trailing: "",
      usesDelimiters: false,
    };
  }

  const leading = text.match(/^\s+/)?.[0] ?? "";
  const remaining = text.slice(leading.length);
  const trailing = remaining.match(/\s+$/)?.[0] ?? "";
  const core = remaining.slice(0, remaining.length - trailing.length);

  if (!core) {
    return {
      core: text,
      leading: "",
      prefix: "",
      serialized: text,
      suffix: "",
      trailing: "",
      usesDelimiters: false,
    };
  }

  return {
    core,
    leading,
    prefix: delimiters.prefix,
    serialized: `${leading}${delimiters.prefix}${core}${delimiters.suffix}${trailing}`,
    suffix: delimiters.suffix,
    trailing,
    usesDelimiters: true,
  };
}

function getMarkdownDraftOffsetAtTextOffset(
  node: ProseMirrorNode,
  textOffset: number,
): number {
  const textLength = node.text?.length ?? 0;
  const offset = Math.max(0, Math.min(textLength, textOffset));
  const parts = getMarkdownTextSerialization(node);
  if (!parts.usesDelimiters) {
    return offset;
  }

  const coreStart = parts.leading.length;
  const coreEnd = coreStart + parts.core.length;
  if (offset < coreStart) {
    return offset;
  }
  if (offset <= coreEnd) {
    return parts.leading.length + parts.prefix.length + (offset - coreStart);
  }
  return (
    parts.leading.length +
    parts.prefix.length +
    parts.core.length +
    parts.suffix.length +
    (offset - coreEnd)
  );
}

function getTextOffsetAtMarkdownDraftOffset(
  parts: ReturnType<typeof getMarkdownTextSerialization>,
  draftOffset: number,
): number {
  if (!parts.usesDelimiters) {
    return Math.max(0, Math.min(parts.serialized.length, draftOffset));
  }

  if (draftOffset <= parts.leading.length) {
    return Math.max(0, draftOffset);
  }

  const markedStart = parts.leading.length;
  const markedEnd =
    markedStart + parts.prefix.length + parts.core.length + parts.suffix.length;
  if (draftOffset <= markedEnd) {
    return (
      parts.leading.length +
      Math.max(
        0,
        Math.min(parts.core.length, draftOffset - markedStart - parts.prefix.length),
      )
    );
  }

  return (
    parts.leading.length +
    parts.core.length +
    Math.max(0, Math.min(parts.trailing.length, draftOffset - markedEnd))
  );
}

function appendMarkdownInlineContent(
  node: ProseMirrorNode,
  state: TiptapReadState,
): void {
  node.forEach((child) => {
    if (child.isText) {
      state.value += getMarkdownTextSerialization(child).serialized;
      return;
    }

    if (child.type.name === "hardBreak") {
      state.value += "\n";
      return;
    }

    if (child.type.name === "mention") {
      state.skillTokens.push(mentionAttrsToSkill(child.attrs, state.value.length));
      return;
    }

    appendMarkdownInlineContent(child, state);
  });
}

function appendMarkdownListItem(
  node: ProseMirrorNode,
  state: TiptapReadState,
  indent: string,
): void {
  let wroteFirstBlock = false;
  node.forEach((child) => {
    if (wroteFirstBlock) {
      state.value += `\n${indent}`;
    }
    wroteFirstBlock = true;
    if (child.type.name === "paragraph") {
      appendMarkdownInlineContent(child, state);
      return;
    }
    appendMarkdownBlock(child, state, 0, indent);
  });
}

function appendMarkdownBlock(
  node: ProseMirrorNode,
  state: TiptapReadState,
  index: number,
  indent = "",
): void {
  if (index > 0) {
    state.value += `\n\n${indent}`;
  }

  if (node.type.name === "paragraph") {
    appendMarkdownInlineContent(node, state);
    return;
  }

  if (node.type.name === "heading") {
    const level = typeof node.attrs.level === "number" ? node.attrs.level : 1;
    state.value += `${"#".repeat(Math.min(Math.max(level, 1), 6))} `;
    appendMarkdownInlineContent(node, state);
    return;
  }

  if (node.type.name === "codeBlock") {
    const { prefix, content, suffix } = getCodeBlockMarkdownParts(node);
    state.value += `${prefix}${content}${suffix}`;
    return;
  }

  if (node.type.name === "horizontalRule") {
    state.value += "---";
    return;
  }

  if (node.type.name === "bulletList") {
    node.forEach((child, _offset, listIndex) => {
      if (listIndex > 0) {
        state.value += `\n${indent}`;
      }
      const marker = markdownListMarker("bullet", listIndex);
      state.value += marker;
      appendMarkdownListItem(child, state, indent + " ".repeat(marker.length));
    });
    return;
  }

  if (node.type.name === "orderedList") {
    const start = typeof node.attrs.start === "number" ? node.attrs.start : 1;
    node.forEach((child, _offset, listIndex) => {
      if (listIndex > 0) {
        state.value += `\n${indent}`;
      }
      const marker = markdownListMarker("ordered", listIndex, start);
      state.value += marker;
      appendMarkdownListItem(child, state, indent + " ".repeat(marker.length));
    });
    return;
  }

  if (node.type.name === "blockquote") {
    const quotedState: TiptapReadState = { skillTokens: [], value: "" };
    node.forEach((child, _offset, childIndex) => {
      appendMarkdownBlock(child, quotedState, childIndex);
    });
    const quoteStart = state.value.length;
    state.value += quotedState.value
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    quotedState.skillTokens.forEach((token) => {
      state.skillTokens.push({
        ...token,
        index: quoteStart + getQuotedDraftOffset(quotedState.value, token.index),
      });
    });
    return;
  }

  appendMarkdownInlineContent(node, state);
}

function readTiptapMarkdownContent(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  document = editor.state.doc,
): {
  skillTokens: ComposerSkillToken[];
  value: string;
} {
  const state: TiptapReadState = { skillTokens: [], value: "" };
  const nodes: ProseMirrorNode[] = [];
  document.forEach((node) => {
    nodes.push(node);
  });
  let lastContentIndex = nodes.length - 1;
  while (
    lastContentIndex >= 0 &&
    nodes[lastContentIndex]?.type.name === "paragraph" &&
    nodes[lastContentIndex]?.content.size === 0
  ) {
    lastContentIndex -= 1;
  }
  nodes.slice(0, lastContentIndex + 1).forEach((node, index) => {
    appendMarkdownBlock(node, state, index);
  });
  return state;
}

function readTiptapTextContent(editor: NonNullable<ReturnType<typeof useEditor>>): {
  skillTokens: ComposerSkillToken[];
  value: string;
} {
  let value = "";
  const skillTokens: ComposerSkillToken[] = [];

  editor.state.doc.descendants((node, _pos, parent, index) => {
    if (node.type.name === "paragraph" && parent?.type.name === "doc") {
      if (index > 0) {
        value += "\n";
      }
      return true;
    }

    if (node.isText) {
      value += node.text ?? "";
      return false;
    }

    if (node.type.name === "hardBreak") {
      value += "\n";
      return false;
    }

    if (node.type.name === "mention") {
      skillTokens.push(mentionAttrsToSkill(node.attrs, value.length));
      return false;
    }

    return true;
  });

  return { value, skillTokens };
}

function readTiptapContent(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  mode: TiptapReadMode,
): {
  skillTokens: ComposerSkillToken[];
  value: string;
} {
  return mode === "markdown"
    ? readTiptapMarkdownContent(editor)
    : readTiptapTextContent(editor);
}

function insertWysiwygLineBreak(editor: TiptapEditor): boolean {
  const { selection, schema } = editor.state;
  if (selection.$from.parent.type.name === "codeBlock") {
    const { $from, empty } = selection;
    const isAtEnd = empty && $from.parentOffset === $from.parent.content.size;
    // Mirror Tiptap's triple-Enter code-block exit on Shift+Enter, since bare
    // Enter submits the composer.
    if (isAtEnd && $from.parent.textContent.endsWith("\n\n")) {
      const paragraph = schema.nodes.paragraph?.createAndFill();
      if (paragraph) {
        const afterPos = $from.after();
        const tr = editor.state.tr.delete($from.pos - 2, $from.pos);
        const mappedAfter = tr.mapping.map(afterPos);
        tr.insert(mappedAfter, paragraph);
        tr.setSelection(TextSelection.create(tr.doc, mappedAfter + 1)).scrollIntoView();
        editor.view.dispatch(tr);
        return true;
      }
    }
    return editor.commands.newlineInCode();
  }

  if (editor.isActive("listItem")) {
    return editor.commands.first(({ commands }) => [
      () => commands.splitListItem("listItem", { keepMarks: false }),
      () => commands.createParagraphNear(),
      () => commands.liftEmptyBlock(),
      () => commands.splitBlock({ keepMarks: false }),
    ]);
  }

  if (selection instanceof NodeSelection && isSelectionAtDocumentEnd(editor.state)) {
    return insertParagraphAfterTrailingBlock(editor);
  }

  return editor.commands.first(({ commands }) => [
    () => commands.createParagraphNear(),
    () => commands.liftEmptyBlock(),
    () => commands.splitBlock({ keepMarks: false }),
  ]);
}

function insertWysiwygSoftBreak(editor: TiptapEditor): boolean {
  return editor.commands.setHardBreak();
}

function getTrailingComposerToken(text: string): string | undefined {
  return text.match(/(?:^|\s)(\S+)$/)?.[1];
}

function isLinkLikeComposerToken(token: string): boolean {
  const trimmed = token.replace(/[),.;:!?]+$/, "");
  if (/^(?:https?:\/\/|www\.)\S+\.\S+$/i.test(trimmed)) {
    return true;
  }
  if (/^[^\s/]+\/\S+$/.test(trimmed)) {
    return true;
  }
  return /^[^\s/]+\.[A-Za-z]{2,}(?:\/\S*)?$/.test(trimmed);
}

function insertPlainSpaceAtTextblockEnd(editor: TiptapEditor): boolean {
  const { selection } = editor.state;
  if (!selection.empty) {
    return false;
  }

  const currentPos = selection.$from;
  if (currentPos.pos !== currentPos.end()) {
    return false;
  }
  if (currentPos.parent.type.name === "codeBlock") {
    return false;
  }

  const currentMarks = editor.state.storedMarks ?? currentPos.marks();
  const textBeforeCursor = currentPos.parent.textBetween(
    0,
    currentPos.parentOffset,
    undefined,
    "\uFFFC",
  );
  const trailingToken = getTrailingComposerToken(textBeforeCursor);
  if (
    currentMarks.length === 0 &&
    (!trailingToken || !isLinkLikeComposerToken(trailingToken))
  ) {
    return false;
  }

  let transaction = editor.state.tr;
  currentMarks.forEach((mark) => {
    transaction = transaction.removeStoredMark(mark);
  });
  transaction = transaction.insertText(" ", currentPos.pos).scrollIntoView();
  editor.view.dispatch(transaction);
  return true;
}

function isSelectionAtDocumentStart(state: EditorState): boolean {
  const { selection } = state;
  if (selection instanceof NodeSelection) {
    if (!selection.node.isBlock) {
      return false;
    }
  } else if (!selection.empty) {
    return false;
  }
  const { $from } = selection;
  if ($from.pos === 0) {
    return true;
  }
  if ($from.parentOffset !== 0) {
    return false;
  }
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    if ($from.index(depth - 1) !== 0) {
      return false;
    }
  }
  return true;
}

function isSelectionAtDocumentEnd(state: EditorState): boolean {
  const { doc, selection } = state;
  if (selection instanceof NodeSelection) {
    if (!selection.node.isBlock) {
      return false;
    }
  } else if (!selection.empty) {
    return false;
  }
  const { $to } = selection;
  if ($to.pos === doc.content.size) {
    return true;
  }
  if ($to.parentOffset !== $to.parent.content.size) {
    return false;
  }
  for (let depth = $to.depth; depth >= 1; depth -= 1) {
    if ($to.index(depth - 1) !== $to.node(depth - 1).childCount - 1) {
      return false;
    }
  }
  return true;
}

function insertParagraphBeforeInitialBlock(editor: TiptapEditor): boolean {
  const { doc, schema } = editor.state;
  const firstChild = doc.firstChild;
  if (!firstChild || firstChild.type.name === "paragraph") {
    return false;
  }
  if (!isSelectionAtDocumentStart(editor.state)) {
    return false;
  }

  const paragraph = schema.nodes.paragraph?.createAndFill();
  if (!paragraph) {
    return false;
  }

  const transaction = editor.state.tr.insert(0, paragraph);
  transaction.setSelection(TextSelection.create(transaction.doc, 1)).scrollIntoView();
  editor.view.dispatch(transaction);
  return true;
}

function insertParagraphAfterTrailingBlock(editor: TiptapEditor): boolean {
  const { doc, schema } = editor.state;
  const lastChild = doc.lastChild;
  if (!lastChild || lastChild.type.name === "paragraph") {
    return false;
  }
  if (!isSelectionAtDocumentEnd(editor.state)) {
    return false;
  }

  const paragraph = schema.nodes.paragraph?.createAndFill();
  if (!paragraph) {
    return false;
  }

  const endPos = doc.content.size;
  const transaction = editor.state.tr.insert(endPos, paragraph);
  transaction.setSelection(TextSelection.create(transaction.doc, endPos + 1)).scrollIntoView();
  editor.view.dispatch(transaction);
  return true;
}

function getPlainTextFromPaste(event: ClipboardEvent<HTMLDivElement>): string {
  return event.clipboardData?.getData("text/plain").replace(/\r\n?/g, "\n") ?? "";
}

function insertLiteralClipboardText(editor: TiptapEditor, text: string): void {
  if (!text) return;
  closeEditorHistory(editor);
  const normalized = text.replace(/\r\n?/g, "\n");
  const { state, schema } = editor;
  const transaction = state.tr.setStoredMarks([]);
  if (state.selection.$from.parent.type.spec.code && state.selection.$to.parent.type.spec.code) {
    transaction.insertText(normalized);
  } else {
    const nodes = splitTextContent(normalized).map((node) =>
      node.type === "text" ? schema.text(node.text!) : schema.nodes.hardBreak.create(),
    );
    transaction.replaceSelection(schema.nodes.paragraph.create(null, nodes).slice(0));
  }
  editor.view.dispatch(transaction.setStoredMarks([]).scrollIntoView());
  closeEditorHistory(editor);
}

function normalizeClipboardText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
}

function htmlNodeToPlainText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent ?? "";
  }

  if (!(node instanceof HTMLElement)) {
    return "";
  }

  const tagName = node.tagName.toLowerCase();
  if (tagName === "br") {
    return "\n";
  }
  if (tagName === "hr") {
    return "\n---\n";
  }
  if (tagName === "pre") {
    return node.textContent ?? "";
  }

  const text = Array.from(node.childNodes)
    .map((child) => htmlNodeToPlainText(child))
    .join("");
  if (isHtmlStructuredBlockElement(node)) {
    return `${text.replace(/\n$/, "")}\n`;
  }
  return text;
}

function getTextFromPasteForActiveBlock(
  event: ClipboardEvent<HTMLDivElement>,
): string {
  const plainText = event.clipboardData?.getData("text/plain") ?? "";
  if (plainText) {
    return normalizeClipboardText(plainText);
  }

  const html = event.clipboardData?.getData("text/html") ?? "";
  if (!html.trim()) {
    return "";
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  return normalizeClipboardText(
    Array.from(doc.body.childNodes)
      .map((node) => htmlNodeToPlainText(node))
      .join("")
      .replace(/\n$/, ""),
  );
}

function clipboardHtmlHasStructuredBlocks(
  event: ClipboardEvent<HTMLDivElement>,
): boolean {
  const html = event.clipboardData?.getData("text/html") ?? "";
  return /<(?:pre|ul|ol|blockquote|h[1-6])[\s>]/i.test(html);
}

function selectionIsInsideNode(editor: TiptapEditor, nodeTypeName: string): boolean {
  const { $from, $to } = editor.state.selection;
  const isInside = ($pos: typeof $from): boolean => {
    for (let depth = $pos.depth; depth >= 0; depth -= 1) {
      if ($pos.node(depth).type.name === nodeTypeName) {
        return true;
      }
    }
    return false;
  };

  return isInside($from) && isInside($to);
}

function pastePlainTextIntoActiveBlock(
  editor: TiptapEditor,
  event: ClipboardEvent<HTMLDivElement>,
): boolean {
  const text = getTextFromPasteForActiveBlock(event);
  if (!text) {
    return false;
  }

  if (
    editor.state.selection.$from.parent.type.name === "codeBlock" &&
    editor.state.selection.$to.parent.type.name === "codeBlock"
  ) {
    event.preventDefault();
    const { from, to } = editor.state.selection;
    editor.view.dispatch(editor.state.tr.insertText(text, from, to).scrollIntoView());
    return true;
  }

  if (selectionIsInsideNode(editor, "blockquote")) {
    const structuredHtmlContent = parseClipboardHtmlStructuredContent(event);
    if (structuredHtmlContent.length > 0) {
      event.preventDefault();
      return editor.chain().setMeta("paste", true).insertContent(structuredHtmlContent, {
        updateSelection: true,
      }).run();
    }
    event.preventDefault();
    return editor.chain().setMeta("paste", true).insertContent(splitTextContent(text), {
      updateSelection: true,
    }).run();
  }

  return false;
}

function pastePlainMarkdownText(
  editor: TiptapEditor,
  event: ClipboardEvent<HTMLDivElement>,
): boolean {
  const text = getPlainTextFromPaste(event);
  const preserveMarkdownTableSource = containsMarkdownTable(text);
  const preserveMarkdownTaskState = containsMarkdownTaskList(text);
  // Only reroute through the markdown parser when the text carries block
  // structure the default paste won't rebuild (fences, bullet/ordered lists),
  // or when text/plain contains a GFM table or task list. For those, text/plain is
  // the lossless Markdown source: ProseMirror adds blank paragraphs between
  // rows for plain-only paste, while the rich HTML path flattens adjacent cell
  // text because the composer schema deliberately has no table node. It also
  // has no task nodes, so rich HTML checkboxes would drop their checked state.
  // Pure prose — and inline-only markdown like **bold** / `code`, which paste
  // rules already handle — stays on the default path so we don't disturb
  // mid-sentence pastes.
  if (!containsBlockMarkdown(text) && !preserveMarkdownTableSource && !preserveMarkdownTaskState) {
    return false;
  }

  // HTML-authoritative paste: when the clipboard carries rich HTML that already
  // encodes this block structure (a <pre>, <ul>/<ol>, <blockquote>, or heading),
  // defer to ProseMirror's default paste. It derives structure — and paragraph
  // breaks — from the HTML, which disambiguates a single "\n" (soft break, same
  // paragraph) from a real paragraph break, whereas rebuilding from text/plain
  // alone would collapse paragraphs whenever the plain flavor flattens breaks to
  // single newlines. The presence of block markdown must NOT change how prose is
  // parsed; it should only ensure the block is formed, which the HTML does here.
  //
  // We keep the custom parse (do NOT defer) only when text/plain is the
  // authoritative markdown source: tables and task markers the schema cannot
  // represent, or when there is no usable HTML, or the HTML
  // carries none of those block tags (so the default paste would flatten the
  // list/fence to literal prose). The tag test is a deliberately coarse presence
  // heuristic, not a per-block reconciliation; a mixed paste whose HTML encodes
  // only some of the blocks still defers wholesale. That is fine for the case
  // this targets — one rendered message copied with both flavors — and is not
  // meant to be a general markdown/HTML merge. Note <p> alone does NOT count:
  // bare paragraph HTML around a text/plain fence must still reach the parser.
  if (
    !preserveMarkdownTableSource
    && !preserveMarkdownTaskState
    && clipboardHtmlHasStructuredBlocks(event)
  ) {
    return false;
  }

  const markdownContent = buildMarkdownTiptapContent(text).content ?? [];
  if (markdownContent.length === 0) {
    return false;
  }

  event.preventDefault();
  return editor.chain().setMeta("paste", true).insertContent(markdownContent, {
    updateSelection: true,
  }).run();
}

function getCodeBlockMarkdownParts(node: ProseMirrorNode): {
  content: string;
  prefix: string;
  suffix: string;
  totalLength: number;
} {
  const language = typeof node.attrs.language === "string" ? node.attrs.language : "";
  const content = node.textContent;
  let fenceLength = 3;
  for (const [run] of content.matchAll(/`{3,}/g)) {
    fenceLength = Math.max(fenceLength, run.length + 1);
  }
  const fence = "`".repeat(fenceLength);
  const prefix = `${fence}${language}\n`;
  const suffix = `\n${fence}`;
  return {
    content,
    prefix,
    suffix,
    totalLength: prefix.length + content.length + suffix.length,
  };
}

function getMarkdownListIndent(doc: ProseMirrorNode, pos: number): string {
  const $pos = doc.resolve(pos);
  let indent = "";
  for (let depth = 1; depth <= $pos.depth; depth += 1) {
    const ancestor = $pos.node(depth);
    if (ancestor.type.name !== "listItem") {
      continue;
    }
    const list = $pos.node(depth - 1);
    if (list.type.name !== "bulletList" && list.type.name !== "orderedList") {
      continue;
    }
    const start = typeof list.attrs.start === "number" ? list.attrs.start : 1;
    indent += " ".repeat(
      markdownListMarker(
        list.type.name === "bulletList" ? "bullet" : "ordered",
        $pos.index(depth - 1),
        start,
      ).length,
    );
  }
  return indent;
}

function getMarkdownBlockPrefixLength(
  node: ProseMirrorNode,
  parent: ProseMirrorNode | null,
  childIndex: number,
  doc: ProseMirrorNode,
  pos: number,
): number {
  if (parent?.type.name === "doc" && node.type.name === "heading") {
    const level = typeof node.attrs.level === "number" ? node.attrs.level : 1;
    return `${"#".repeat(Math.min(Math.max(level, 1), 6))} `.length;
  }

  const indent = getMarkdownListIndent(doc, pos);

  if (parent?.type.name === "bulletList" && node.type.name === "listItem") {
    const marker = markdownListMarker("bullet", childIndex);
    return childIndex > 0 ? `\n${indent}${marker}`.length : marker.length;
  }

  if (parent?.type.name === "orderedList" && node.type.name === "listItem") {
    const start = typeof parent.attrs.start === "number" ? parent.attrs.start : 1;
    const marker = markdownListMarker("ordered", childIndex, start);
    return childIndex > 0 ? `\n${indent}${marker}`.length : marker.length;
  }

  if (parent?.type.name === "listItem" && childIndex > 0) {
    return `\n${indent}`.length;
  }

  return 0;
}

function getBlockquoteInnerMarkdown(node: ProseMirrorNode): string {
  const state: TiptapReadState = { skillTokens: [], value: "" };
  node.forEach((child, _offset, childIndex) => {
    appendMarkdownBlock(child, state, childIndex);
  });
  return state.value;
}

function getQuotedMarkdownLength(innerMarkdown: string): number {
  let lineCount = 1;
  for (const character of innerMarkdown) {
    if (character === "\n") {
      lineCount += 1;
    }
  }
  return innerMarkdown.length + lineCount * 2;
}

function getQuotedDraftOffset(
  innerMarkdown: string,
  innerOffset: number,
): number {
  let quotedOffset = 2;
  const boundedInnerOffset = Math.min(innerOffset, innerMarkdown.length);
  for (let index = 0; index < boundedInnerOffset; index += 1) {
    quotedOffset += innerMarkdown[index] === "\n" ? 3 : 1;
  }
  return quotedOffset;
}

function getInnerDraftOffset(
  innerMarkdown: string,
  quotedOffset: number,
): number {
  if (quotedOffset <= 2) {
    return 0;
  }

  let currentQuotedOffset = 2;
  for (let index = 0; index < innerMarkdown.length; index += 1) {
    const width = innerMarkdown[index] === "\n" ? 3 : 1;
    if (quotedOffset <= currentQuotedOffset + width) {
      return index + 1;
    }
    currentQuotedOffset += width;
  }
  return innerMarkdown.length;
}

export function getDraftIndexAtDocumentPosition(
  doc: ProseMirrorNode,
  position: number,
  mode: TiptapReadMode,
): number {
  let index = 0;
  let found = false;

  doc.descendants((node, pos, parent, childIndex) => {
    if (found) {
      return false;
    }

    if (parent?.type.name === "doc") {
      if (position <= pos) {
        found = true;
        return false;
      }
      if (childIndex > 0) {
        index += mode === "markdown" ? 2 : 1;
      }
      if (mode === "markdown" && node.type.name === "blockquote") {
        const innerMarkdown = getBlockquoteInnerMarkdown(node);
        const nodeEnd = pos + node.nodeSize;
        if (position >= nodeEnd) {
          index += getQuotedMarkdownLength(innerMarkdown);
          return false;
        }
        const innerDoc = node.type.schema.topNodeType.create(null, node.content);
        const innerPosition = Math.max(1, position - pos - 1);
        const innerOffset = getDraftIndexAtDocumentPosition(
          innerDoc,
          innerPosition,
          mode,
        );
        index += getQuotedDraftOffset(innerMarkdown, innerOffset);
        found = true;
        return false;
      }
      if (mode === "markdown" && node.type.name === "horizontalRule") {
        const nodeEnd = pos + node.nodeSize;
        if (position <= nodeEnd) {
          index += Math.min(3, Math.max(0, position - pos));
          found = true;
          return false;
        }
        index += 3;
        return false;
      }
      if (mode === "markdown" && node.type.name === "codeBlock") {
        const codeBlock = getCodeBlockMarkdownParts(node);
        const nodeEnd = pos + node.nodeSize;
        if (position >= nodeEnd) {
          index += codeBlock.totalLength;
          return false;
        }
        index += codeBlock.prefix.length;
        return true;
      }
      if (position <= pos + 1) {
        found = true;
        return false;
      }
    }

    if (mode === "markdown") {
      const prefixLength = getMarkdownBlockPrefixLength(
        node,
        parent,
        childIndex,
        doc,
        pos,
      );
      if (prefixLength > 0) {
        if (position <= pos + 1) {
          index += prefixLength;
          found = true;
          return false;
        }
        index += prefixLength;
      }
    }

    if (node.isText) {
      const text = node.text ?? "";
      const end = pos + text.length;
      if (position < end) {
        const textOffset = Math.max(0, position - pos);
        index += mode === "markdown"
          ? getMarkdownDraftOffsetAtTextOffset(node, textOffset)
          : textOffset;
        found = true;
        return false;
      }
      if (position === end) {
        index += mode === "markdown"
          ? getMarkdownTextSerialization(node).serialized.length
          : text.length;
        found = true;
        return false;
      }
      index += mode === "markdown"
        ? getMarkdownTextSerialization(node).serialized.length
        : text.length;
      return false;
    }

    if (node.type.name === "hardBreak") {
      if (position <= pos + node.nodeSize) {
        found = true;
        return false;
      }
      index += 1;
      return false;
    }

    if (node.type.name === "mention") {
      return false;
    }

    return true;
  });

  return index;
}

function getDraftIndexAtPosition(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  position: number,
  mode: TiptapReadMode,
): number {
  return getDraftIndexAtDocumentPosition(editor.state.doc, position, mode);
}

export function getPositionAtDocumentDraftIndex(
  doc: ProseMirrorNode,
  draftIndex: number,
  mode: TiptapReadMode,
): number {
  let index = 0;
  let position = doc.content.size;
  let found = false;
  let allowZero = false;

  doc.descendants((node, pos, parent, childIndex) => {
    if (found) {
      return false;
    }

    if (parent?.type.name === "doc") {
      if (childIndex > 0) {
        const separatorLength = mode === "markdown" ? 2 : 1;
        if (draftIndex < index + separatorLength) {
          position = pos + 1;
          found = true;
          return false;
        }
        index += separatorLength;
      }
      if (mode === "markdown" && node.type.name === "blockquote") {
        const innerMarkdown = getBlockquoteInnerMarkdown(node);
        const quotedMarkdownLength = getQuotedMarkdownLength(innerMarkdown);
        if (draftIndex > index + quotedMarkdownLength) {
          index += quotedMarkdownLength;
          return false;
        }
        const innerDoc = node.type.schema.topNodeType.create(null, node.content);
        const innerOffset = getInnerDraftOffset(
          innerMarkdown,
          Math.max(0, draftIndex - index),
        );
        position = pos + 1 + getPositionAtDocumentDraftIndex(
          innerDoc,
          innerOffset,
          mode,
        );
        found = true;
        return false;
      }
      if (mode === "markdown" && node.type.name === "codeBlock") {
        const codeBlock = getCodeBlockMarkdownParts(node);
        if (draftIndex <= index + codeBlock.totalLength) {
          const codeContentIndex = draftIndex - index - codeBlock.prefix.length;
          if (codeContentIndex <= 0) {
            position = pos + 1;
          } else if (codeContentIndex <= codeBlock.content.length) {
            position = pos + 1 + codeContentIndex;
          } else {
            position = pos + node.nodeSize;
          }
          found = true;
          return false;
        }
        index += codeBlock.totalLength;
        return false;
      }
      if (mode === "markdown" && node.type.name === "horizontalRule") {
        if (draftIndex <= index) {
          position = pos;
          if (pos === 0) {
            allowZero = true;
          }
          found = true;
          return false;
        }
        if (draftIndex <= index + 3) {
          position = pos + node.nodeSize;
          found = true;
          return false;
        }
        index += 3;
        return false;
      }
    }

    if (mode === "markdown") {
      const prefixLength = getMarkdownBlockPrefixLength(
        node,
        parent,
        childIndex,
        doc,
        pos,
      );
      if (prefixLength > 0) {
        if (draftIndex <= index + prefixLength) {
          position = pos + 1;
          found = true;
          return false;
        }
        index += prefixLength;
      }
    }

    if (node.isText) {
      const textLength = node.text?.length ?? 0;
      const parts = mode === "markdown" ? getMarkdownTextSerialization(node) : undefined;
      const totalLength = parts?.serialized.length ?? textLength;
      if (draftIndex <= index + totalLength) {
        const textIndex = parts
          ? getTextOffsetAtMarkdownDraftOffset(parts, draftIndex - index)
          : draftIndex - index;
        position = pos + Math.max(0, Math.min(textLength, textIndex));
        found = true;
        return false;
      }
      index += totalLength;
      return false;
    }

    if (node.type.name === "hardBreak") {
      if (draftIndex <= index + 1) {
        position = pos + node.nodeSize;
        found = true;
        return false;
      }
      index += 1;
      return false;
    }

    if (node.type.name === "mention") {
      if (draftIndex <= index) {
        position = pos + node.nodeSize;
        found = true;
        return false;
      }
      return false;
    }

    return true;
  });

  return allowZero ? position : Math.max(1, position);
}

function getPositionAtDraftIndex(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  draftIndex: number,
  mode: TiptapReadMode,
): number {
  return getPositionAtDocumentDraftIndex(editor.state.doc, draftIndex, mode);
}

/** A draft range as editor positions; a collapsed range is a caret. */
function getDraftRangePositions(
  editor: NonNullable<ReturnType<typeof useEditor>>,
  start: number,
  end: number,
  mode: TiptapReadMode,
): number | { from: number; to: number } {
  const from = getPositionAtDraftIndex(editor, start, mode);
  return end === start ? from : { from, to: getPositionAtDraftIndex(editor, end, mode) };
}

function getSkillSummary(attrs: Record<string, unknown>): AppServerSkillSummary {
  const name = typeof attrs.name === "string" ? attrs.name : String(attrs.id ?? "skill");
  const origin = readSkillOrigin(attrs.origin);
  return {
    name,
    path: typeof attrs.path === "string" ? attrs.path : undefined,
    description:
      typeof attrs.description === "string" ? attrs.description : undefined,
    shortDescription:
      typeof attrs.shortDescription === "string"
        ? attrs.shortDescription
        : undefined,
    ...(origin ? { origin } : {}),
  };
}

function getSkillMentionAttrs(skill: ComposerSkillToken): Record<string, unknown> {
  return {
    id: skill.id,
    name: skill.name,
    path: skill.path ?? null,
    description: skill.description ?? null,
    shortDescription: skill.shortDescription ?? null,
    kind: skill.kind ?? null,
    prChipModifiers: skill.prChipModifiers ?? null,
    origin: skill.kind ? null : skill.origin ?? null,
    showOrigin: !skill.kind && skill.showOrigin && skill.origin ? true : null,
    hiddenByProfile: skill.hiddenByProfile || null,
  };
}

/**
 * A skill chip's stored origin, and whether the chip names it. Only a skill
 * chip carries either; they come back as the token fields they were minted
 * from, which `getContentSignature` compares.
 */
function readMentionSkillOrigin(
  attrs: Record<string, unknown>,
): Pick<ComposerSkillToken, "origin" | "showOrigin"> {
  if (attrs.kind) {
    return {};
  }
  const origin = readSkillOrigin(attrs.origin);
  if (!origin) {
    return {};
  }
  return attrs.showOrigin === true ? { origin, showOrigin: true } : { origin };
}

function parseSkillOriginAttribute(
  value: string | null,
): AppServerSkillOrigin | null {
  if (!value) {
    return null;
  }
  try {
    return readSkillOrigin(JSON.parse(value)) ?? null;
  } catch {
    return null;
  }
}

/** The stored `pr-chip--*` modifiers on a mention node, when it has any. */
function readMentionPrChipModifiers(
  attrs: Record<string, unknown>,
): string[] | undefined {
  if (!Array.isArray(attrs.prChipModifiers)) {
    return undefined;
  }
  const modifiers = attrs.prChipModifiers.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.startsWith("pr-chip--"),
  );
  return modifiers.length > 0 ? modifiers : undefined;
}

function getContentSignature(params: {
  skillTokens: ComposerSkillToken[];
  value: string;
}): string {
  return JSON.stringify({
    value: params.value,
    tokens: params.skillTokens.map((token) => ({
      index: token.index,
      kind: token.kind,
      name: token.name,
      path: token.path,
      // A re-hydrated draft mints its PR chips from the live status, so the
      // same `#123` at the same offset can come back a different color. That
      // is a content change — without it the rebuilt document compares equal
      // to the rendered one and the dot keeps the status it was minted with.
      prChipModifiers: token.prChipModifiers,
      // The same for a skill chip that starts naming its origin once the
      // catalog arrives and shows a second skill of the same name.
      shownOrigin:
        !token.kind && token.showOrigin ? token.origin?.label : undefined,
      hiddenByProfile: token.hiddenByProfile,
    })),
  });
}

function closeEditorHistory(editor: TiptapEditor): void {
  editor.view.dispatch(closeHistory(editor.state.tr));
}

function setEditorSelectionAtDraftRange(
  editor: TiptapEditor,
  start: number,
  end: number,
  readMode: TiptapReadMode,
): void {
  if (start === 0 && end === 0) {
    const startSelection = Selection.atStart(editor.state.doc);
    editor.view.dispatch(
      editor.state.tr.setSelection(startSelection).setMeta("addToHistory", false),
    );
    return;
  }
  editor.commands.setTextSelection(getDraftRangePositions(editor, start, end, readMode));
}

function getSelectionDraftRange(
  editor: TiptapEditor,
  readMode: TiptapReadMode,
): { end: number; start: number } {
  return {
    end: getDraftIndexAtPosition(
      editor,
      editor.state.selection.to,
      readMode,
    ),
    start: getDraftIndexAtPosition(
      editor,
      editor.state.selection.from,
      readMode,
    ),
  };
}

const MAX_EMOJI_TAIL_CHARS = 68;
const textblockFenceMarkersCache = new WeakMap<ProseMirrorNode, readonly CodeFenceMarker[]>();
const priorFenceStateCache = new WeakMap<
  ProseMirrorNode,
  Map<number, { char: "`" | "~"; length: number } | undefined>
>();

function serializeTextblockForFenceCheck(block: ProseMirrorNode): string {
  let line = "";
  block.forEach((child) => {
    if (child.type.name === "hardBreak") {
      line += "\n";
    } else if (child.isText && !child.marks.some((mark) => mark.type.spec.code)) {
      line += child.text!;
    } else {
      line += "x";
    }
  });
  return line;
}

function getTextblockFenceMarkers(block: ProseMirrorNode): readonly CodeFenceMarker[] {
  const cached = textblockFenceMarkersCache.get(block);
  if (cached) {
    return cached;
  }
  const markers = extractCodeFenceMarkers(serializeTextblockForFenceCheck(block));
  textblockFenceMarkersCache.set(block, markers);
  return markers;
}

function computePriorBlockFenceState(
  doc: ProseMirrorNode,
  blockStart: number,
): { char: "`" | "~"; length: number } | undefined {
  if (blockStart <= 0) {
    return undefined;
  }
  let perDoc = priorFenceStateCache.get(doc);
  if (perDoc?.has(blockStart)) {
    return perDoc.get(blockStart);
  }
  let activeFence: { char: "`" | "~"; length: number } | undefined;
  doc.nodesBetween(0, blockStart, (node) => {
    if (node.type.spec.code) {
      return false;
    }
    if (node.isTextblock) {
      const markers = getTextblockFenceMarkers(node);
      if (markers.length > 0) {
        activeFence = advanceCodeFenceState(activeFence, markers);
      }
      return false;
    }
    return undefined;
  });
  if (!perDoc) {
    perDoc = new Map();
    priorFenceStateCache.set(doc, perDoc);
  }
  perDoc.set(blockStart, activeFence);
  return activeFence;
}

function readPlainTailBeforeCaret(
  doc: ProseMirrorNode,
  pos: number,
): {
  atLineStart: boolean;
  prefix: string;
  getCurrentLine: () => string;
  isInsidePriorFence: () => boolean;
} | undefined {
  const $pos = doc.resolve(pos);
  if (!$pos.parent.inlineContent || $pos.parent.type.spec.code) {
    return undefined;
  }
  if ($pos.marks().some((mark) => mark.type.spec.code)) {
    return undefined;
  }

  // Scan backward at most MAX_EMOJI_TAIL_CHARS (68) chars so normal typing
  // and caret moves in long paragraphs stay strictly O(1) without copying the
  // whole paragraph or walking preceding blocks.
  let prefix = "";
  let atLineStart = true;
  let childIndex = $pos.index();
  if ($pos.textOffset > 0) {
    const activeChild = $pos.parent.child(childIndex);
    if (activeChild.isText && !activeChild.marks.some((mark) => mark.type.spec.code)) {
      const text = activeChild.text!;
      if ($pos.textOffset > MAX_EMOJI_TAIL_CHARS) {
        prefix = text.slice($pos.textOffset - MAX_EMOJI_TAIL_CHARS, $pos.textOffset);
        atLineStart = false;
        childIndex = -1;
      } else {
        prefix = text.slice(0, $pos.textOffset);
        childIndex -= 1;
      }
    } else {
      atLineStart = false;
      childIndex = -1;
    }
  } else {
    childIndex -= 1;
  }

  while (childIndex >= 0 && prefix.length < MAX_EMOJI_TAIL_CHARS) {
    const child = $pos.parent.child(childIndex);
    if (child.isText && !child.marks.some((mark) => mark.type.spec.code)) {
      const text = child.text!;
      const needed = MAX_EMOJI_TAIL_CHARS - prefix.length;
      if (text.length > needed) {
        prefix = text.slice(text.length - needed) + prefix;
        atLineStart = false;
        break;
      }
      prefix = text + prefix;
    } else if (child.type.name === "hardBreak") {
      atLineStart = true;
      break;
    } else {
      atLineStart = false;
      break;
    }
    childIndex -= 1;
  }

  let parentScan: { currentLine: string; priorLinesText: string } | undefined;
  const ensureParentScan = () => {
    if (parentScan) {
      return parentScan;
    }
    let currentLine = "";
    const priorLines: string[] = [];
    $pos.parent.nodesBetween(0, $pos.parentOffset, (node, position) => {
      if (node.isText && !node.marks.some((mark) => mark.type.spec.code)) {
        currentLine += node.text!.slice(0, $pos.parentOffset - position);
      } else if (node.type.name === "hardBreak") {
        priorLines.push(currentLine);
        currentLine = "";
      } else {
        currentLine += "x";
      }
    });
    parentScan = {
      currentLine,
      priorLinesText: priorLines.join("\n"),
    };
    return parentScan;
  };

  const blockStart = $pos.before($pos.depth);
  return {
    atLineStart,
    prefix,
    getCurrentLine: () => ensureParentScan().currentLine,
    isInsidePriorFence: () => {
      let activeFence = computePriorBlockFenceState(doc, blockStart);
      const { priorLinesText } = ensureParentScan();
      if (priorLinesText.length > 0) {
        const markers = extractCodeFenceMarkers(priorLinesText);
        if (markers.length > 0) {
          activeFence = advanceCodeFenceState(activeFence, markers);
        }
      }
      return activeFence !== undefined;
    },
  };
}

function readFollowingBoundaryText(doc: ProseMirrorNode, pos: number): string {
  const $pos = doc.resolve(pos);
  const nodeAfter = $pos.nodeAfter;
  if (!nodeAfter) {
    return "";
  }
  if (nodeAfter.type.name === "hardBreak") {
    return "\n";
  }
  if (nodeAfter.isText && !nodeAfter.marks.some((mark) => mark.type.spec.code)) {
    return nodeAfter.text?.slice(0, 1) ?? "";
  }
  return "x";
}

function readEmojiTrigger(
  editor: TiptapEditor,
): ComposerReferenceTrigger | undefined {
  const { $from } = editor.state.selection;
  if (editor.state.storedMarks?.some((mark) => mark.type.spec.code)) {
    return undefined;
  }
  const context = readPlainTailBeforeCaret(editor.state.doc, $from.pos);
  if (!context) {
    return undefined;
  }
  const trigger = findEmojiShortcodeTrigger(context.prefix, context.prefix.length, {
    atLineStart: context.atLineStart,
    getCurrentLine: context.getCurrentLine,
    isInsidePriorFence: context.isInsidePriorFence,
  });
  if (!trigger) {
    return undefined;
  }
  return {
    start: $from.pos - context.prefix.length + trigger.start,
    end: $from.pos,
    query: trigger.query,
  };
}

function replaceEditorEmojiTrigger(editor: TiptapEditor, emoji: string): void {
  const trigger = readEmojiTrigger(editor);
  if (!trigger) {
    return;
  }
  const { to, $to } = editor.state.selection;
  const start = trigger.start;
  const following = $to.nodeAfter?.text ?? "";
  const hasSpace = /^[^\S\r\n]/.test(following);
  const addSpace = !hasSpace && !/^[\p{Pe}\p{Pf}]/u.test(following);
  const inserted = addSpace ? `${emoji} ` : emoji;

  const transaction = closeHistory(editor.state.tr);
  transaction.insertText(inserted, start, to);
  const caret = start + inserted.length + (hasSpace ? 1 : 0);
  transaction.setSelection(
    TextSelection.create(
      transaction.doc,
      Math.min(caret, transaction.doc.content.size),
    ),
  );
  editor.view.dispatch(transaction);
  closeEditorHistory(editor);
  editor.commands.focus();
}

function readReferenceTriggers(
  editor: TiptapEditor,
): ReturnType<ComposerInputHandle["getReferenceTriggers"]> {
  const { $from } = editor.state.selection;
  if (!$from.parent.inlineContent || $from.parent.type.spec.code) return {};

  // Marks are presentation. Hard breaks, inline code and existing chips
  // bound the scan, so text on opposite sides cannot form one reference.
  let prefix = "";
  $from.parent.nodesBetween(0, $from.parentOffset, (node, position) => {
    prefix = node.isText && !node.marks.some((mark) => mark.type.spec.code)
      ? prefix + node.text!.slice(0, $from.parentOffset - position)
      : "";
  });
  const toDocumentRange = (trigger: ComposerReferenceTrigger | undefined) => trigger && {
    start: $from.pos - prefix.length + trigger.start,
    end: $from.pos,
    query: trigger.query,
  };
  return {
    "#": toDocumentRange(findHashReferenceTrigger(prefix, prefix.length)),
    "@": toDocumentRange(findDirectoryReferenceTrigger(prefix, prefix.length)),
  };
}

function replaceEditorReference(
  editor: TiptapEditor,
  sigil: ComposerReferenceSigil,
  tokens: ComposerSkillToken[],
): void {
  const trigger = readReferenceTriggers(editor)[sigil];
  if (tokens.length === 0 && !trigger) return;

  const { from, to, $from, $to } = editor.state.selection;
  const fence = [$from, $to].find((position) => position.parent.type.spec.code);
  const start = trigger?.start ?? from;
  const following = fence ? "" : $to.nodeAfter?.text ?? "";
  const hasSpace = /^[^\S\r\n]/.test(following);
  const addSpace = !hasSpace && !/^[\p{Pe}\p{Pf}]/u.test(following);
  const nodes = tokens.flatMap((token, index) => [
    ...(index > 0 ? [editor.schema.text(" ")] : []),
    editor.schema.nodes.mention.create(getSkillMentionAttrs(token)),
  ]);
  if (tokens.length && addSpace) nodes.push(editor.schema.text(" "));

  const transaction = closeHistory(editor.state.tr);
  let caret = start;
  if (fence && nodes.length > 0) {
    // The picker can be opened inside a fence. Its inline chip belongs in
    // a paragraph after the whole block, even if the operator selected code.
    const paragraph = editor.schema.nodes.paragraph.create(null, nodes);
    const afterFence = fence.after();
    transaction.insert(afterFence, paragraph);
    caret = afterFence + 1 + paragraph.content.size;
  } else if (nodes.length > 0) {
    transaction.replaceWith(start, to, nodes);
    caret = transaction.mapping.map(to) + (hasSpace ? 1 : 0);
  } else {
    transaction.delete(start, from);
  }
  transaction.setSelection(TextSelection.create(transaction.doc, caret));
  editor.view.dispatch(transaction);
  closeEditorHistory(editor);
  editor.commands.focus();
}

function insertMentionTokenAtSelection(params: {
  editor: TiptapEditor;
  readMode: TiptapReadMode;
  token: ComposerSkillToken;
}): boolean {
  const { editor, readMode, token } = params;
  const { from, to } = editor.state.selection;
  const current = readTiptapContent(editor, readMode);
  const selection = getSelectionDraftRange(editor, readMode);
  const insertedContent: JSONContent[] = [
    {
      type: "mention",
      attrs: getSkillMentionAttrs(token),
    },
  ];
  if (!/^[^\S\r\n]/.test(current.value.slice(selection.end))) {
    insertedContent.push({ type: "text", text: " " });
  }

  return editor.commands.insertContentAt(
    { from, to },
    insertedContent,
    { updateSelection: true },
  );
}

type ReferenceReplacement = { from: number; to: number; token: ComposerSkillToken };

function hydratedLinkRanges(value: string, draft: string, tokens: ComposerSkillToken[]): ReferenceReplacement[] | undefined {
  const replacements: ReferenceReplacement[] = [];
  let removedLength = 0;
  let cursor = 0;
  let nextValue = "";
  for (const token of [...tokens].sort((a, b) => a.index - b.index)) {
    const start = token.index + removedLength;
    const match = /^\[((?:\\.|[^\]\\\r\n])*)\]\(([^)\r\n]+)\)/.exec(
      value.slice(start),
    );
    if (!match || start < cursor) {
      return undefined;
    }
    nextValue += value.slice(cursor, start);
    cursor = start + match[0].length;
    removedLength += match[0].length;
    replacements.push({
      from: start,
      to: cursor,
      token,
    });
  }
  nextValue += value.slice(cursor);
  if (nextValue !== draft) {
    return undefined;
  }

  return replacements;
}

function applyExternalReferenceHydration(params: {
  current: TiptapReadState;
  editor: TiptapEditor;
  nextSkillTokens: ComposerSkillToken[];
  nextValue: string;
  readMode: TiptapReadMode;
}): boolean {
  if (params.readMode !== "markdown"
    || params.current.skillTokens.length > 0
    || params.nextSkillTokens.length === 0) {
    return false;
  }

  // Automatic reference hydration removes explicit links from the draft and
  // replaces them with zero-width tokens. Apply just those replacements to the
  // live document; rebuilding from the token-bearing plain draft loses every
  // mark, code block, list, and blockquote around the pasted links.
  const replacements = hydratedLinkRanges(params.current.value, params.nextValue, params.nextSkillTokens);
  if (!replacements) return false;

  const transaction = params.editor.state.tr;
  for (const { from, to, token } of replacements.reverse()) {
    transaction.replaceWith(
      getPositionAtDraftIndex(params.editor, from, params.readMode),
      getPositionAtDraftIndex(params.editor, to, params.readMode),
      params.editor.schema.nodes.mention.create(getSkillMentionAttrs(token)),
    );
  }
  const next = readTiptapMarkdownContent(params.editor, transaction.doc);
  if (getContentSignature(next) !== getContentSignature({
    value: params.nextValue,
    skillTokens: params.nextSkillTokens,
  })) {
    return false;
  }
  params.editor.view.dispatch(closeHistory(transaction));
  return true;
}

function applyExternalSkillInsertion(params: {
  current: TiptapReadState;
  editor: TiptapEditor;
  nextSkillTokens: ComposerSkillToken[];
  nextValue: string;
  readMode: TiptapReadMode;
  selectionIndex: number;
}): boolean {
  if (params.nextSkillTokens.length !== params.current.skillTokens.length + 1) {
    return false;
  }

  const currentTokenIds = new Set(
    params.current.skillTokens.map((token) => token.id),
  );
  const insertedSkill = params.nextSkillTokens.find(
    (token) => !currentTokenIds.has(token.id),
  );
  if (!insertedSkill) {
    return false;
  }

  // Re-locate the autocomplete trigger the token replaced — `@` for a
  // directory-reference chip, `#` for a thread/PR reference, `$` for a skill.
  const findTrigger =
    insertedSkill.kind === "directory" || insertedSkill.kind === "instance"
      ? findDirectoryReferenceTrigger
      : insertedSkill.kind === "thread"
          || insertedSkill.kind === "pull-request"
        ? findHashReferenceTrigger
        : findSkillTrigger;
  const trigger =
    findTrigger(params.current.value, params.selectionIndex) ??
    findTrigger(params.current.value, params.current.value.length);
  if (!trigger || trigger.start !== insertedSkill.index) {
    return false;
  }

  const before = params.current.value.slice(0, trigger.start);
  const after = params.current.value.slice(trigger.end);
  // Mirrors the applier rule in Composer: a committed chip always gets
  // one following space (even at the end of the draft) so the caret can
  // land after it and typing never runs flush against the chip. A newline
  // cannot supply that space: advancing past it enters the following block.
  const insertedSpace = !/^[^\S\r\n]/.test(after);
  const expectedValue = `${before}${insertedSpace ? " " : ""}${after}`;
  if (params.nextValue !== expectedValue) {
    return false;
  }

  const from = getPositionAtDraftIndex(
    params.editor,
    trigger.start,
    params.readMode,
  );
  const to = getPositionAtDraftIndex(params.editor, trigger.end, params.readMode);
  const insertedContent: JSONContent[] = [
    {
      type: "mention",
      attrs: getSkillMentionAttrs(insertedSkill),
    },
  ];
  if (insertedSpace) {
    insertedContent.push({ type: "text", text: " " });
  }

  closeEditorHistory(params.editor);
  const inserted = params.editor.commands.insertContentAt(
    { from, to },
    insertedContent,
    { updateSelection: true },
  );
  if (inserted) {
    closeEditorHistory(params.editor);
  }
  return inserted;
}

/** The collapsed caret's document position, or undefined for a range. */
function readLiveCaret(editor: TiptapEditor): number | undefined {
  const { view } = editor;
  const domSelection = view.dom.ownerDocument.getSelection();
  if (
    !domSelection?.focusNode ||
    !view.dom.contains(domSelection.focusNode)
  ) {
    return editor.state.selection.empty
      ? editor.state.selection.head
      : undefined;
  }
  if (!domSelection.isCollapsed) {
    return undefined;
  }
  try {
    return view.posAtDOM(domSelection.focusNode, domSelection.focusOffset);
  } catch {
    return undefined;
  }
}

/**
 * Accept the hint's literal completion the way a shell accepts an
 * autosuggestion: Tab, Right Arrow, or Space with the caret at the very end of
 * the draft inserts the rest of the token plus a separating space. Elsewhere
 * the keys keep their usual meaning, so Tab still moves focus.
 */
function acceptInlineCompletion(
  editor: TiptapEditor,
  completion: string | undefined,
  event: globalThis.KeyboardEvent,
): boolean {
  if (
    !completion ||
    (event.key !== "Tab" && event.key !== "ArrowRight" && event.key !== " ") ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey ||
    event.isComposing
  ) {
    return false;
  }
  const { doc } = editor.state;
  if (!doc.lastChild?.isTextblock) {
    return false;
  }
  // Read the live DOM caret. ProseMirror adopts a native caret move on the
  // next selectionchange, so a quick Left then Right would otherwise still
  // look like the end of the draft and accept.
  const head = readLiveCaret(editor);
  if (head !== doc.content.size - 1) {
    return false;
  }
  // Insert at the caret the operator sees, not ProseMirror's stale copy.
  if (editor.state.selection.head !== head) {
    editor.commands.setTextSelection(head);
  }
  editor.view.dispatch(
    editor.state.tr.insertText(`${completion} `).scrollIntoView(),
  );
  return true;
}

type PasteRange = { from: number; to: number };

function pastedReferenceRange(transactions: readonly Transaction[]): PasteRange | undefined {
  let from = Infinity;
  let to = -Infinity;
  for (const transaction of transactions) {
    for (const map of transaction.mapping.maps) {
      from = map.map(from, -1);
      to = map.map(to, 1);
      if (transaction.getMeta("paste")) {
        map.forEach((_oldFrom, _oldTo, insertedFrom, insertedTo) => {
          from = Math.min(from, insertedFrom);
          to = Math.max(to, insertedTo);
        });
      }
    }
  }
  return from < to ? { from, to } : undefined;
}

/** Return true when the paste needs a catalog lookup before it can be resolved. */
function replacePastedSkills(
  transaction: Transaction,
  range: PasteRange,
  { skills, hiddenSkillNames }: Pick<ComposerTiptapInputProps, "skills" | "hiddenSkillNames">,
): boolean {
  let matcher: RegExp | undefined;
  let needsCatalog = false;
  const hidden = new Set(hiddenSkillNames);
  const matches: ReferenceReplacement[] = [];
  transaction.doc.nodesBetween(range.from, range.to, (block, position) => {
    if (block.type.spec.code || needsCatalog) return false;
    if (!block.isTextblock) return;

    // Formatting can split a single word across nodes. Keep one character
    // on either side of the paste to check boundaries inside existing prose.
    const start = Math.max(0, range.from - position - 2);
    const end = Math.min(block.content.size, range.to - position);
    const base = position + 1 + start;
    let text = "";
    block.nodesBetween(start, end, (node, offset) => {
      const from = Math.max(0, start - offset);
      const to = Math.min(node.nodeSize, end - offset);
      if (node.type.name === "hardBreak") text += "\n";
      else if (node.isText && !node.marks.some((mark) => mark.type.spec.code)) text += node.text!.slice(from, to);
      else text += "\uFFFC".repeat(to - from);
      return false;
    });
    if (!/(?:^|\s)\$\S/.test(text)) return false;
    if (!skills?.length) {
      needsCatalog = true;
      return false;
    }

    const { byName } = indexMentionSkills(skills);
    // Prefer the whole name when a shorter one ends at punctuation, e.g. ce:preview.
    matcher ??= skillLabelMatcher([...byName.keys()].sort((a, b) => b.length - a.length));
    const shared = findSharedSkillNames(skills);
    for (const match of text.matchAll(matcher)) {
      const from = base + match.index + match[1]!.length;
      const to = from + match[2]!.length;
      if (from < range.from || to > range.to) continue;
      const name = match[2]!.slice(1);
      const skill = byName.get(name);
      if (!skill?.path || hidden.has(name) || isSharedSkillName(shared, name)) continue;
      matches.push({ from, to, token: createComposerSkillToken(skill, 0) });
    }
    return false;
  });
  if (matches.length) applyPastedReferences(transaction, matches);
  return needsCatalog;
}

// ProseMirror copies the path to the root on every replacement. Rebuild the
// affected branches once and replace just the span from first to last label.
function applyPastedReferences(transaction: Transaction, matches: ReferenceReplacement[]): void {
  const { doc, selection } = transaction;
  let index = 0;
  const rebuild = (parent: ProseMirrorNode, start: number): ProseMirrorNode => {
    const children: ProseMirrorNode[] = [];
    parent.forEach((node, offset) => {
      const position = start + offset;
      const end = position + node.nodeSize;
      let match = matches[index];
      if (!match || end <= match.from) {
        children.push(node);
        return;
      }
      if (!node.isText) {
        children.push(rebuild(node, position + 1));
        return;
      }
      // Only the first piece of a label split across marks emits the chip.
      let cursor = position;
      while (match && match.from < end) {
        if (cursor < match.from) children.push(node.cut(cursor - position, match.from - position));
        if (match.from >= position) {
          const marks = node.marks.filter((mark) => !mark.type.spec.code);
          children.push(doc.type.schema.nodes.mention.create(getSkillMentionAttrs(match.token), null, marks));
        }
        cursor = match.to;
        if (cursor > end) break;
        match = matches[++index];
      }
      if (cursor < end) children.push(node.cut(cursor - position));
    });
    return parent.type.create(parent.attrs, children, parent.marks);
  };

  const from = matches[0]!.from;
  const to = matches[matches.length - 1]!.to;
  const updated = rebuild(doc, 0);
  const removed = doc.content.size - updated.content.size;
  transaction.replace(from, to, updated.slice(from, to - removed));

  // While a catalog was loading the operator may have moved the caret or
  // selected text between labels. Map each endpoint through the labels only.
  if (selection instanceof TextSelection && selection.from < to && selection.to > from) {
    const map = (pos: number) => {
      let delta = 0;
      for (const match of matches) {
        if (pos <= match.from) break;
        if (pos < match.to) return match.from - delta + 1;
        delta += match.to - match.from - 1;
      }
      return pos - delta;
    };
    transaction.setSelection(TextSelection.create(transaction.doc, map(selection.anchor), map(selection.head)));
  }
}

function replacePastedLinks(
  transaction: Transaction,
  range: PasteRange,
  links: ReturnType<typeof useThreadLinks>,
  hydrate: ComposerTiptapInputProps["hydratePastedLinks"],
): void {
  const { doc } = transaction;
  const matches: ReferenceReplacement[] = [];
  doc.nodesBetween(range.from, range.to, (block, position) => {
    if (block.type.spec.code) return false;
    if (!block.isTextblock) return;

    let text = "";
    let parts: {
      serialization?: ReturnType<typeof getMarkdownTextSerialization>;
      start: number;
      end: number;
      position: number;
    }[] = [];
    let partIndex = 0;
    const positionAt = (offset: number): number => {
      while (parts[partIndex]!.end < offset) partIndex += 1;
      const part = parts[partIndex]!;
      const local = offset - part.start;
      return part.position + (part.serialization
        ? getTextOffsetAtMarkdownDraftOffset(part.serialization, local)
        : local);
    };
    const replace = () => {
      // A link can span multiple inline nodes, for example when its label
      // contains a code span. Parse their Markdown together before replacing
      // anything. Existing chips split runs, so a paste cannot swallow one.
      const references = findComposerThreadReferences(text, links).map((reference) => ({
        from: reference.start,
        to: reference.end,
        token: createComposerThreadToken(reference.link, 0, reference.fallbackLabel, reference.ref),
      }));
      if (hydrate && text.includes("](")) {
        const { draft, skillTokens } = hydrate(text);
        const explicit = hydratedLinkRanges(text, draft, skillTokens);
        for (const reference of explicit ?? []) {
          if (reference.token.kind !== "thread") references.push(reference);
        }
        references.sort((a, b) => a.from - b.from);
      }
      let previousEnd = 0;
      for (const reference of references) {
        if (reference.from < previousEnd) continue;
        const from = positionAt(reference.from);
        const to = positionAt(reference.to);
        previousEnd = reference.to;
        if (from < range.from || to > range.to) continue;
        matches.push({ from, to, token: reference.token });
      }
      partIndex = 0;
      text = "";
      parts = [];
    };
    block.forEach((node, offset) => {
      const serialization = node.isText ? getMarkdownTextSerialization(node) : undefined;
      const markdown = serialization?.serialized ?? (node.type.name === "hardBreak" ? "\n" : undefined);
      if (markdown === undefined) {
        replace();
        return;
      }
      const start = text.length;
      text += markdown;
      parts.push({ serialization, start, end: text.length, position: position + 1 + offset });
    });
    replace();
    return false;
  });
  if (matches.length) applyPastedReferences(transaction, matches);
}

function ComposerThreadChipTitle(props: { editor: TiptapEditor; path: string; link: ResolvedThreadLink; destination: ThreadLinkRef }) {
  const { editor, path } = props;
  const link = useComposerThreadReference(props.link, props.destination);
  useLayoutEffect(() => {
    const update = () => {
      for (const chip of editor.view.dom.querySelectorAll<HTMLElement>("[data-thread-chip]")) {
        if (chip.dataset.skillPath !== path) continue;
        const name = composerThreadLabel(link, chip.dataset.label);
        if (chip.dataset.skillName !== name) chip.dataset.skillName = name;
        if (chip.dataset.resolvedInstanceId !== link.instanceId) {
          if (link.instanceId) chip.dataset.resolvedInstanceId = link.instanceId;
          else delete chip.dataset.resolvedInstanceId;
        }
        const tooltip = `${name}\n${path}`;
        if (chip.dataset.tooltip !== tooltip) chip.dataset.tooltip = tooltip;
        const label = chip.querySelector(".thread-chip__label");
        const text = `#${name.replace(/^#/, "")}`;
        if (label && label.textContent !== text) label.textContent = text;
      }
    };
    // Titles are view metadata. Keep them out of the draft and undo history.
    update();
    const onTransaction: Parameters<typeof editor.on<"transaction">>[1] = ({ transaction }) => {
      if (transaction.docChanged) update();
    };
    editor.on("transaction", onTransaction);
    return () => { editor.off("transaction", onTransaction); };
  }, [editor, path, link]);
  return null;
}

export const ComposerTiptapInput = forwardRef<
  ComposerInputHandle,
  ComposerTiptapInputProps
>(function ComposerTiptapInput(props, ref) {
  const propsRef = useRef(props);
  const threadLinks = useThreadLinks();
  const threadLinksRef = useRef(threadLinks);
  threadLinksRef.current = threadLinks;
  const threadPaths = JSON.stringify([...new Set(props.skillTokens
    .flatMap((token) => token.kind === "thread" && token.path ? [token.path] : []))]);
  const resolvedThreadChips = useMemo(() => {
    const paths = JSON.parse(threadPaths) as string[];
    return paths.flatMap((path) => {
      const destination = resolveComposerThreadHref(path, threadLinks);
      return destination ? [{ path, ...destination }] : [];
    });
  }, [threadLinks, threadPaths]);
  const editorRef = useRef<TiptapEditor | null>(null);
  const pendingSkillPaste = useRef<{
    doc: ProseMirrorNode;
    range: PasteRange;
    scope?: string;
    requested: boolean;
  } | undefined>(undefined);
  const [threadContextMenu, setThreadContextMenu] =
    useState<ComposerThreadContextMenuState>();
  const selectionIndexRef = useRef(props.value.length);
  const referenceSelectionKeyRef = useRef("");
  const pendingExternalSignatureRef = useRef<string | undefined>(undefined);
  const pendingSelectionIndexRef = useRef<number | undefined>(undefined);
  // The far end of a pending selection: a saved prompt selects its first {{field}}.
  const pendingSelectionEndRef = useRef<number | undefined>(undefined);
  const appliedSelectionRequestIdRef = useRef<string | undefined>(undefined);
  const deletedSingleSkillRef = useRef<DeletedSingleSkillState | undefined>(
    undefined,
  );
  const controlledUndoStackRef = useRef<ControlledHistoryEntry[]>([]);
  const controlledRedoStackRef = useRef<ControlledHistoryEntry[]>([]);
  const applyingControlledHistoryRef = useRef(false);
  const controlledChangeInProgressRef = useRef(false);
  const imeComposingKeyRef = useRef(false);
  const handledCaptureKeyEventsRef = useRef(new WeakSet<Event>());
  const readMode: TiptapReadMode = props.markdownConversion ? "markdown" : "text";
  const propsSignature = getContentSignature({
    value: props.value,
    skillTokens: props.skillTokens,
  });
  const extensions = useMemo(
    () => [
      props.markdownConversion ? MarkdownStarterKit : PlainTextStarterKit,
      ...(props.markdownConversion ? [FlexibleCodeBlockInputRules] : []),
      IgnoreUnderlineShortcut,
      SkillMention,
      Extension.create({
        name: "composerReferencePaste",
        // Observe the final paste and the position maps from all inline
        // Markdown rules before resolving labels or saving a pending draft.
        priority: 1,
        addProseMirrorPlugins() {
          return [new Plugin({
            appendTransaction(transactions, _oldState, state) {
              const links = threadLinksRef.current;
              if (!transactions.some((transaction) => transaction.getMeta("paste"))) return null;
              const range = pastedReferenceRange(transactions);
              if (!range) return null;
              const transaction = state.tr;
              const current = propsRef.current;
              // Explicit links take precedence. Map through them before saving
              // a pending paste so the cold catalog sees the same chips.
              if (links || current.hydratePastedLinks) {
                replacePastedLinks(transaction, range, links, current.hydratePastedLinks);
              }
              if (current.skills) {
                const mapped = { from: transaction.mapping.map(range.from), to: transaction.mapping.map(range.to) };
                if (replacePastedSkills(transaction, mapped, current)) {
                  pendingSkillPaste.current = {
                    doc: transaction.doc, range: mapped, scope: current.skillPasteScope, requested: false,
                  };
                }
              }
              return transaction.docChanged ? transaction : null;
            },
          })];
        },
      }),
      Extension.create({
        name: "composerEmojiShortcodeExpansion",
        addProseMirrorPlugins() {
          return [new Plugin({
            props: {
              handleDOMEvents: {
                compositionstart: () => {
                  imeComposingKeyRef.current = true;
                  return false;
                },
                compositionend: () => {
                  imeComposingKeyRef.current = false;
                  return false;
                },
              },
              handleTextInput(view, from, to, text) {
                if (propsRef.current.readOnly || propsRef.current.disabled) {
                  return false;
                }
                if (text === ":") {
                  preloadEmojiCatalog();
                }
                if (
                  text !== ":"
                  || from !== to
                  || view.composing
                  || imeComposingKeyRef.current
                  || view.state.storedMarks?.some((mark) => mark.type.spec.code)
                ) {
                  return false;
                }
                const context = readPlainTailBeforeCaret(view.state.doc, from);
                if (!context) {
                  return false;
                }
                const suffix = readFollowingBoundaryText(view.state.doc, to);
                const match = findExactEmojiShortcodeBeforeColon(context.prefix, suffix, {
                  atLineStart: context.atLineStart,
                  getCurrentLine: context.getCurrentLine,
                  isInsidePriorFence: context.isInsidePriorFence,
                });
                if (!match) {
                  return false;
                }
                const replaceFrom = from - (match.end - match.start);
                view.dispatch(
                  view.state.tr.insertText(match.entry.emoji, replaceFrom, to).scrollIntoView(),
                );
                return true;
              },
            },
          })];
        },
      }),
      Extension.create({
        name: "composerCommandChip",
        addProseMirrorPlugins() {
          const readDraftDecorations = (doc: ProseMirrorNode): DecorationSet =>
            addHiddenSkillDecorations(doc, buildCommandChipDecorations(
              doc,
              propsRef.current.commandChip,
              propsRef.current.markdownConversion ? "markdown" : "text",
            ), propsRef.current.hiddenSkillNames);
          return [
            // Rebuilt only when the document or the chip changes; a caret
            // move maps nothing and must not re-walk the document.
            new Plugin<DecorationSet>({
              key: commandChipPluginKey,
              state: {
                init: (_config, state) => readDraftDecorations(state.doc),
                apply: (tr, previous, _oldState, newState) =>
                  tr.docChanged || tr.getMeta(commandChipPluginKey)
                    ? readDraftDecorations(newState.doc)
                    : previous,
              },
              props: {
                decorations: (state) => commandChipPluginKey.getState(state),
              },
            }),
          ];
        },
      }),
    ],
    [props.markdownConversion],
  );
  const editorDocument = useMemo(
    () => props.editorDocument && withoutRemovedMarks(props.editorDocument),
    [props.editorDocument],
  );

  propsRef.current = props;
  const getControlledHistoryEntry = useCallback((
    currentEditor: TiptapEditor,
  ): ControlledHistoryEntry => ({
    ...readTiptapContent(currentEditor, readMode),
    editorDocument: currentEditor.getJSON(),
    selectionIndex: selectionIndexRef.current,
  }), [readMode]);
  const pushControlledUndoEntry = (currentEditor: TiptapEditor): void => {
    if (applyingControlledHistoryRef.current) {
      return;
    }
    const entry = getControlledHistoryEntry(currentEditor);
    const stack = controlledUndoStackRef.current;
    const previous = stack.at(-1);
    if (
      previous &&
      getContentSignature(previous) === getContentSignature(entry)
    ) {
      return;
    }
    stack.push(entry);
    if (stack.length > 100) {
      stack.shift();
    }
  };
  const restoreControlledHistoryEntry = useCallback((
    currentEditor: TiptapEditor,
    entry: ControlledHistoryEntry,
  ): void => {
    applyingControlledHistoryRef.current = true;
    closeEditorHistory(currentEditor);
    currentEditor.commands.setContent(entry.editorDocument, { emitUpdate: false });
    closeEditorHistory(currentEditor);
    selectionIndexRef.current = entry.selectionIndex;
    flushSync(() => {
      propsRef.current.onChange(entry.value, entry.skillTokens, {
        editorDocument: entry.editorDocument,
      });
    });
    applyingControlledHistoryRef.current = false;
    requestAnimationFrame(() => {
      try {
        if (currentEditor.isDestroyed) {
          return;
        }
        currentEditor.commands.focus();
        currentEditor.commands.setTextSelection(
          getPositionAtDraftIndex(currentEditor, entry.selectionIndex, readMode),
        );
      } catch {
        // jsdom and detached editor states can fail selection mapping.
      }
    });
  }, [readMode]);
  const applySelectionRequest = (
    currentEditor: TiptapEditor,
    request: ComposerTiptapInputProps["selectionRequest"] | undefined,
  ): void => {
    if (!request || appliedSelectionRequestIdRef.current === request.id) {
      return;
    }
    appliedSelectionRequestIdRef.current = request.id;
    selectionIndexRef.current = request.index;
    currentEditor.commands.focus();
    setEditorSelectionAtDraftRange(currentEditor, request.index, request.index, readMode);
  };
  const runUndoOrRedo = useCallback((
    currentEditor: TiptapEditor,
    direction: "undo" | "redo",
  ): boolean => {
    const sourceStack =
      direction === "undo"
        ? controlledUndoStackRef.current
        : controlledRedoStackRef.current;
    const targetStack =
      direction === "undo"
        ? controlledRedoStackRef.current
        : controlledUndoStackRef.current;
    const entry = sourceStack.pop();
    if (entry) {
      targetStack.push(getControlledHistoryEntry(currentEditor));
      restoreControlledHistoryEntry(currentEditor, entry);
      return true;
    }

    const beforeSignature = getContentSignature(
      readTiptapContent(currentEditor, readMode),
    );
    const handled =
      direction === "undo"
        ? currentEditor.commands.undo()
        : currentEditor.commands.redo();
    const afterSignature = getContentSignature(
      readTiptapContent(currentEditor, readMode),
    );
    if (handled && beforeSignature !== afterSignature) {
      return true;
    }

    return handled;
  }, [getControlledHistoryEntry, readMode, restoreControlledHistoryEntry]);
  const initialContent = useMemo(
    () =>
      editorDocument ??
      buildTiptapContent(props.value, props.skillTokens, {
        markdownConversion: props.markdownConversion,
      }),
    [],
  );
  // Tiptap compares editorProps by reference. Keep the view options stable
  // across draft edits and read the current input handlers through propsRef.
  const editorProps = useMemo<EditorOptions["editorProps"]>(
    () => ({
      // TipTap installs its editable plugin after constructing the DOM view.
      // Guard that first view too, before any layout effect or plugin runs.
      editable: () => !propsRef.current.disabled && !propsRef.current.readOnly,
      attributes: {
        // ARIA 1.2 textbox + listbox autocomplete pattern. We
        // deliberately do NOT set aria-expanded here — that attribute
        // is invalid on role="textbox" (per the spec, it belongs on
        // role="combobox"), and axe-core flags it under
        // aria-allowed-attr. The popup's open/closed state is still
        // conveyed via aria-controls being present (and pointing at
        // the visible listbox) when autocomplete is open, and absent
        // otherwise; the layout effect below mirrors that.
        // aria-controls / aria-activedescendant are only set when
        // truthy — an empty IDREF is itself an axe violation.
        ...(props.ariaActiveDescendant
          ? { "aria-activedescendant": props.ariaActiveDescendant }
          : {}),
        ...(props.ariaControls
          ? { "aria-controls": props.ariaControls }
          : {}),
        "aria-autocomplete": "list",
        "aria-label": props.label,
        ...(props.readOnly ? { "aria-readonly": "true" } : {}),
        ...(!props.disabled || props.readOnly ? { tabindex: "0" } : {}),
        class: `composer-tiptap-input__editor${props.disabled ? " is-disabled" : ""}`,
        "data-placeholder": props.placeholder,
        id: props.id,
        role: "textbox",
      },
      handleClick: (_view, _pos, event) => {
        if (propsRef.current.readOnly) return false;
        propsRef.current.onClick?.(event as unknown as MouseEvent<HTMLDivElement>);
        return false;
      },
      handleDOMEvents: {
        dragover: (_view, event) => {
          if (propsRef.current.readOnly) {
            event.preventDefault();
            return true;
          }
          propsRef.current.onDragOver?.(event as unknown as DragEvent<HTMLDivElement>);
          return event.defaultPrevented;
        },
        drop: (_view, event) => {
          if (propsRef.current.readOnly) {
            event.preventDefault();
            return true;
          }
          propsRef.current.onDrop?.(event as unknown as DragEvent<HTMLDivElement>);
          return event.defaultPrevented;
        },
        keydown: (_view, event) => {
          // Let the browser select, copy, and scroll, without running editor
          // commands (including undo and the composer's submit shortcuts).
          if (propsRef.current.readOnly) return true;
          imeComposingKeyRef.current = event.isComposing || event.keyCode === 229;
          if (imeComposingKeyRef.current) {
            return true;
          }
          const currentEditorForHint = editorRef.current;
          if (
            currentEditorForHint &&
            acceptInlineCompletion(
              currentEditorForHint,
              propsRef.current.inlineCompletion,
              event,
            )
          ) {
            event.preventDefault();
            return true;
          }
          const macPlatform = isMacPlatform();
          if (
            event.key.toLowerCase() === "y" &&
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            !event.shiftKey
          ) {
            const currentEditor = editorRef.current;
            if (!currentEditor) {
              return false;
            }
            event.preventDefault();
            return runUndoOrRedo(currentEditor, "redo");
          }

          if (
            event.key.toLowerCase() === "z" &&
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            event.shiftKey
          ) {
            const currentEditor = editorRef.current;
            if (!currentEditor) {
              return false;
            }
            event.preventDefault();
            return runUndoOrRedo(currentEditor, "redo");
          }

          if (
            event.key.toLowerCase() === "z" &&
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            !event.shiftKey &&
            deletedSingleSkillRef.current
          ) {
            const deleted = deletedSingleSkillRef.current;
            deletedSingleSkillRef.current = undefined;
            event.preventDefault();
            const currentEditor = editorRef.current;
            if (!currentEditor) {
              return true;
            }
            closeEditorHistory(currentEditor);
            currentEditor.commands.setContent(deleted.editorDocument, {
              emitUpdate: false,
            });
            closeEditorHistory(currentEditor);
            selectionIndexRef.current = deleted.selectionIndex;
            flushSync(() => {
              propsRef.current.onChange(deleted.value, deleted.skillTokens, {
                editorDocument: deleted.editorDocument,
              });
            });
            currentEditor.commands.setTextSelection(
              getPositionAtDraftIndex(currentEditor, deleted.selectionIndex, readMode),
            );
            return true;
          }

          if (
            event.key.toLowerCase() === "a" &&
            ((macPlatform && event.metaKey && !event.ctrlKey) ||
              (!macPlatform && event.ctrlKey && !event.metaKey)) &&
            !event.altKey &&
            !event.shiftKey
          ) {
            event.preventDefault();
            editorRef.current?.commands.selectAll();
            return true;
          }

          if (
            macPlatform &&
            event.key.toLowerCase() === "a" &&
            event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey
          ) {
            return true;
          }

          if (
            (event.key === "Backspace" || event.key === "Delete") &&
            propsRef.current.value.trim().length === 0 &&
            propsRef.current.skillTokens.length === 1
          ) {
            event.preventDefault();
            const currentEditor = editorRef.current;
            if (!currentEditor) {
              return true;
            }
            deletedSingleSkillRef.current = {
              editorDocument: currentEditor.getJSON(),
              selectionIndex: selectionIndexRef.current,
              skillTokens: propsRef.current.skillTokens,
              value: propsRef.current.value,
            };
            closeEditorHistory(currentEditor);
            currentEditor.commands.setContent(buildTiptapContent("", []), {
              emitUpdate: false,
            });
            closeEditorHistory(currentEditor);
            flushSync(() => {
              propsRef.current.onChange("", [], {
                editorDocument: currentEditor.getJSON(),
              });
            });
            return true;
          }

          if (
            event.key.toLowerCase() === "z" &&
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            !event.shiftKey
          ) {
            const currentEditor = editorRef.current;
            if (!currentEditor) {
              return false;
            }
            event.preventDefault();
            return runUndoOrRedo(currentEditor, "undo");
          }

          if (
            propsRef.current.markdownConversion &&
            event.key === "ArrowLeft" &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey
          ) {
            propsRef.current.onKeyDown?.(event as unknown as KeyboardEvent<HTMLDivElement>);
            if (event.defaultPrevented) {
              return true;
            }
            const currentEditor = editorRef.current;
            if (currentEditor && insertParagraphBeforeInitialBlock(currentEditor)) {
              event.preventDefault();
              return true;
            }
            return false;
          }

          if (
            (event.key === "ArrowUp" || event.key === "ArrowDown")
            && handledCaptureKeyEventsRef.current.has(event)
          ) {
            return false;
          }

          if (
            propsRef.current.markdownConversion &&
            event.key === "ArrowRight" &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey
          ) {
            const currentEditor = editorRef.current;
            if (currentEditor && insertPlainSpaceAtTextblockEnd(currentEditor)) {
              event.preventDefault();
              return true;
            }
          }

          if (
            propsRef.current.markdownConversion &&
            event.key === "Enter" &&
            (event.shiftKey || event.altKey)
          ) {
            event.preventDefault();
            const currentEditor = editorRef.current;
            if (!currentEditor) {
              return false;
            }
            return event.altKey
              ? insertWysiwygSoftBreak(currentEditor)
              : insertWysiwygLineBreak(currentEditor);
          }
          propsRef.current.onKeyDown?.(event as unknown as KeyboardEvent<HTMLDivElement>);
          return event.defaultPrevented;
        },
        paste: (_view, event) => {
          if (propsRef.current.readOnly) {
            event.preventDefault();
            return true;
          }
          const currentEditor = editorRef.current;
          const links = threadLinksRef.current;
          if (currentEditor && links && !selectionIsInsideNode(currentEditor, "codeBlock")
            && !currentEditor.isActive("code")) {
            const text = event.clipboardData?.getData?.("text/plain").trim() ?? "";
            const reference = findComposerThreadReferences(text, links)[0];
            const standalone = !/\s/.test(text) ? resolveComposerThreadHref(text, links) : undefined;
            const destination = standalone ?? (reference?.start === 0 && reference.end === text.length
              ? reference
              : undefined);
            const thread = destination?.link ?? resolveThreadIdText(text, links);
            if (thread && insertMentionTokenAtSelection({
              editor: currentEditor,
              readMode: propsRef.current.markdownConversion ? "markdown" : "text",
              token: createComposerThreadToken(thread, 0, reference?.fallbackLabel, destination?.ref),
            })) {
              event.preventDefault();
              return true;
            }
          }
          propsRef.current.onPaste?.(event as unknown as ClipboardEvent<HTMLDivElement>);
          if (event.defaultPrevented) {
            return true;
          }
          if (!currentEditor || !propsRef.current.markdownConversion) {
            return false;
          }
          // A paste must not absorb the typing that prepared its destination,
          // even when it arrives inside the history grouping delay.
          closeEditorHistory(currentEditor);
          const handled = pastePlainTextIntoActiveBlock(
            currentEditor,
            event as unknown as ClipboardEvent<HTMLDivElement>,
          ) || pastePlainMarkdownText(
            currentEditor,
            event as unknown as ClipboardEvent<HTMLDivElement>,
          );
          if (handled) {
            closeEditorHistory(currentEditor);
          }
          return handled;
        },
      },
    }),
    [
      props.ariaActiveDescendant,
      props.ariaControls,
      props.disabled,
      props.id,
      props.label,
      props.placeholder,
      props.readOnly,
      runUndoOrRedo,
    ],
  );
  const editor = useEditor({
    // The mounted editor must never authorize input before the parent does.
    // Applying disabled only in the layout effect exposes Tiptap's default
    // editable DOM during initial attachment.
    editable: !props.disabled && !props.readOnly,
    content: initialContent,
    editorProps,
    enableInputRules: props.markdownConversion ? true : false,
    enablePasteRules: props.markdownConversion ? true : false,
    extensions,
    onUpdate: ({ editor: nextEditor }) => {
      const next = readTiptapContent(nextEditor, readMode);
      const pendingSignature = pendingExternalSignatureRef.current;
      if (
        pendingSignature &&
        getContentSignature({
          value: next.value,
          skillTokens: next.skillTokens,
        }) !== pendingSignature
      ) {
        return;
      }
      pendingExternalSignatureRef.current = undefined;
      if (
        !pendingSignature &&
        !controlledChangeInProgressRef.current &&
        !applyingControlledHistoryRef.current
      ) {
        controlledUndoStackRef.current = [];
        controlledRedoStackRef.current = [];
      }
      selectionIndexRef.current = getDraftIndexAtPosition(
        nextEditor,
        nextEditor.state.selection.from,
        readMode,
      );
        recordRendererUpdate(RendererUpdateEvent.editorPublish);
        propsRef.current.onChange(next.value, next.skillTokens, {
        editorDocument: nextEditor.getJSON(),
      });
    },
    onSelectionUpdate: ({ editor: nextEditor }) => {
      selectionIndexRef.current = getDraftIndexAtPosition(
        nextEditor,
        nextEditor.state.selection.from,
        readMode,
      );
    },
    onTransaction: ({ editor: nextEditor, transaction }) => {
      const notify = propsRef.current.onReferenceSelectionChange;
      if (!notify || (!transaction.docChanged && !transaction.selectionSet)) return;
      const references = readReferenceTriggers(nextEditor);
      const emoji = readEmojiTrigger(nextEditor);
      const key = references["#"] || references["@"] || emoji
        ? JSON.stringify({ ...references, ":": emoji })
        : "";
      if (key === referenceSelectionKeyRef.current) return;
      referenceSelectionKeyRef.current = key;
      // Normal document edits already rerender the host via onChange.
      // Replacing a selection with identical text can set docChanged even
      // though Tiptap sees equal documents and skips its update event.
      if (!transaction.docChanged
        || transaction.getMeta("preventUpdate")
        || transaction.before.eq(nextEditor.state.doc)) notify();
    },
  });
  const pullRequestTooltip = useComposerPullRequestHover(editor?.view.dom);

  editorRef.current = editor;

  useEffect(() => {
    const pending = pendingSkillPaste.current;
    if (!editor || !pending) return;
    // A late catalog must never rewrite a subsequent edit or another workspace.
    if (editor.state.doc !== pending.doc || props.skillPasteScope !== pending.scope) {
      pendingSkillPaste.current = undefined;
      return;
    }
    if (!props.skills?.length) {
      if (!pending.requested) {
        pending.requested = true;
        void props.onEnsureSkillsLoaded?.();
      }
      return;
    }
    pendingSkillPaste.current = undefined;
    const transaction = editor.state.tr;
    replacePastedSkills(transaction, pending.range, props);
    if (transaction.docChanged) editor.view.dispatch(transaction.setMeta("addToHistory", false));
  }, [editor, props]);

  // A new editor opens on a draft the operator is coming back to, and the
  // next keystroke continues it. ProseMirror starts a document's selection at
  // its start, so handing focus to a fresh editor (a row click, a ⌘K jump)
  // put the caret before the draft's first word. The caret moves to the end
  // when such a handoff first focuses an editor, not when it mounts: the
  // autocomplete triggers read the caret, so a draft ending in `$skill` or
  // with a `#` on its last line would otherwise open its menu, and start a
  // thread search, on an editor nobody is typing in. Only an untouched
  // selection moves: a click or Tab places the caret itself, a selection set
  // before the first focus stands, and a kept editor keeps its caret.
  const settledCaretEditorsRef = useRef(new WeakSet<TiptapEditor>());
  // A layout effect declared ahead of the controlled sync and selection
  // requests below, so a selection they set on mount is already recorded.
  useLayoutEffect(() => {
    if (!editor) return;
    const settled = settledCaretEditorsRef.current;
    if (editor.isFocused) settled.add(editor);
    const settle = (): void => {
      settled.add(editor);
    };
    const settleOnSelection = ({ transaction }: { transaction: Transaction }): void => {
      if (transaction.selectionSet) settled.add(editor);
    };
    editor.on("focus", settle);
    editor.on("transaction", settleOnSelection);
    return () => {
      editor.off("focus", settle);
      editor.off("transaction", settleOnSelection);
    };
  }, [editor]);
  const placeCaretForFirstFocus = (target: TiptapEditor): void => {
    const settled = settledCaretEditorsRef.current;
    if (settled.has(target) || target.isDestroyed) return;
    settled.add(target);
    const { state } = target;
    const end = Selection.atEnd(state.doc);
    if (state.selection.eq(end)) return;
    target.view.dispatch(state.tr.setSelection(end).setMeta("addToHistory", false));
  };

  useEffect(() => {
    if (!editor) return;
    return getDesktopApi()?.onPasteWithoutFormattingRequested?.((text) => {
      if (!editor.view.dom.contains(document.activeElement)) return false;
      // Claim disabled/read-only composers without editing or falling back.
      if (!propsRef.current.readOnly && !propsRef.current.disabled) {
        insertLiteralClipboardText(editor, text);
      }
      return true;
    });
  }, [editor]);

  useLayoutEffect(() => {
    if (!editor) {
      return;
    }

    // Parsing the initial Markdown/document can normalize the draft. Publish
    // that once when the editor is created, before controlled-value syncing,
    // rather than relying on editability updates to report it as a user edit.
    const initial = readTiptapContent(editor, readMode);
    if (getContentSignature(initial) !== getContentSignature(propsRef.current)) {
      recordRendererUpdate(RendererUpdateEvent.editorNormalize);
      propsRef.current.onChange(initial.value, initial.skillTokens, {
        editorDocument: editor.getJSON(),
      });
    }
  }, [editor, readMode]);

  useLayoutEffect(() => {
    if (!editor) {
      return;
    }

    // Editability and autocomplete ARIA changes are not draft edits. An update
    // here can replay stale content before the controlled-value effect runs,
    // toggling autocomplete and feeding a nested React update loop. It would
    // also clear the parent's send error when a failed check unlocks.
    editor.setEditable(!props.disabled && !props.readOnly, false);
    editor.view.dom.setAttribute("id", props.id);
    editor.view.dom.setAttribute("aria-label", props.label);
    if (props.readOnly) {
      editor.view.dom.setAttribute("aria-readonly", "true");
    } else {
      editor.view.dom.removeAttribute("aria-readonly");
    }
    // A long draft scrolls inside the wrapper. Keep the active editor a
    // named Tab stop so keyboard users can reach and scroll that content.
    if (props.disabled && !props.readOnly) {
      editor.view.dom.removeAttribute("tabindex");
    } else {
      editor.view.dom.setAttribute("tabindex", "0");
    }
    // aria-expanded is deliberately NOT set on the textbox role — see
    // the editorProps.attributes block above for the rationale. The
    // ariaExpanded prop is still consumed via the aria-controls /
    // aria-activedescendant mirroring below, which is what conveys
    // popup state to screen readers under the ARIA 1.2 textbox +
    // autocomplete pattern.
    if (props.ariaActiveDescendant) {
      editor.view.dom.setAttribute("aria-activedescendant", props.ariaActiveDescendant);
    } else {
      editor.view.dom.removeAttribute("aria-activedescendant");
    }
    if (props.ariaControls) {
      editor.view.dom.setAttribute("aria-controls", props.ariaControls);
    } else {
      editor.view.dom.removeAttribute("aria-controls");
    }
  }, [
    editor,
    props.ariaActiveDescendant,
    props.ariaControls,
    props.ariaExpanded,
    props.disabled,
    props.readOnly,
    props.id,
    props.label,
  ]);

  useLayoutEffect(() => {
    if (!editor) {
      return;
    }

    const editorDom = editor.view.dom as HTMLElement & {
      selectionEnd?: number;
      selectionStart?: number;
      setSelectionRange?: (start: number, end?: number) => void;
      value?: string;
    };
    Object.defineProperty(editorDom, "value", {
      configurable: true,
      get: () => propsRef.current.value,
      set: (nextValue) => {
        if (propsRef.current.readOnly) return;
        const value = String(nextValue ?? "");
        pushControlledUndoEntry(editor);
        controlledRedoStackRef.current = [];
        controlledChangeInProgressRef.current = true;
        selectionIndexRef.current = value.length;
        editor.commands.setContent(
          buildTiptapContent(value, [], {
            markdownConversion: propsRef.current.markdownConversion,
          }),
          { emitUpdate: false },
        );
        // Report the parsed draft once. Reporting the raw value after Tiptap's
        // update would overwrite normalized whitespace and misalign chip indexes.
        const next = readTiptapContent(editor, readMode);
        flushSync(() => {
          propsRef.current.onChange(next.value, next.skillTokens, {
            editorDocument: editor.getJSON(),
          });
        });
        controlledChangeInProgressRef.current = false;
      },
    });
    Object.defineProperty(editorDom, "selectionStart", {
      configurable: true,
      get: () => getSelectionDraftRange(editor, readMode).start,
    });
    Object.defineProperty(editorDom, "selectionEnd", {
      configurable: true,
      get: () => getSelectionDraftRange(editor, readMode).end,
    });
    Object.defineProperty(editorDom, "setSelectionRange", {
      configurable: true,
      value: (start: number, end = start) => {
        selectionIndexRef.current = start;
        try {
          setEditorSelectionAtDraftRange(editor, start, end, readMode);
        } catch {
          // jsdom does not implement the layout APIs ProseMirror uses when
          // scrolling selections; the stored selection index is enough there.
        }
      },
    });

    return () => {
      delete editorDom.value;
      delete editorDom.selectionStart;
      delete editorDom.selectionEnd;
      delete editorDom.setSelectionRange;
    };
  }, [editor, readMode]);

  // A layout effect, so the editor shows the controlled value in the same
  // commit as the rest of the composer. A send that awaits reference
  // inspection clears the draft outside the key press; as a passive effect
  // this sync then ran after a paint, and that frame drew the sent text, now
  // under the empty draft's placeholder, without the references row.
  useLayoutEffect(() => {
    if (!editor) {
      return;
    }

    let current = readTiptapContent(editor, readMode);
    let currentSignature = getContentSignature(current);
    const currentEditorDocumentSignature = JSON.stringify(editor.getJSON());
    const nextEditorDocumentSignature = editorDocument
      ? JSON.stringify(editorDocument)
      : undefined;
    if (currentSignature === propsSignature) {
      if (
        !nextEditorDocumentSignature ||
        currentEditorDocumentSignature === nextEditorDocumentSignature
      ) {
        pendingExternalSignatureRef.current = undefined;
        return;
      }
    }

    let loadedEditorDocument = false;
    recordRendererUpdate(RendererUpdateEvent.editorControlledSync);
    if (
      nextEditorDocumentSignature &&
      currentEditorDocumentSignature !== nextEditorDocumentSignature
    ) {
      pendingExternalSignatureRef.current = propsSignature;
      pushControlledUndoEntry(editor);
      controlledRedoStackRef.current = [];
      closeEditorHistory(editor);
      editor.commands.setContent(editorDocument!, { emitUpdate: false });
      closeEditorHistory(editor);
      applySelectionRequest(editor, props.selectionRequest);
      current = readTiptapContent(editor, readMode);
      currentSignature = getContentSignature(current);
      loadedEditorDocument = true;
      if (currentSignature === propsSignature) {
        pendingExternalSignatureRef.current = undefined;
        return;
      }
    }

    pendingExternalSignatureRef.current = propsSignature;
    if (!loadedEditorDocument) {
      pushControlledUndoEntry(editor);
      controlledRedoStackRef.current = [];
    }
    const inserted = applyExternalReferenceHydration({
      current,
      editor,
      nextSkillTokens: props.skillTokens,
      nextValue: props.value,
      readMode,
    }) || applyExternalSkillInsertion({
      current,
      editor,
      nextSkillTokens: props.skillTokens,
      nextValue: props.value,
      readMode,
      selectionIndex: selectionIndexRef.current,
    });
    const insertedSignature = inserted
      ? getContentSignature(readTiptapContent(editor, readMode))
      : undefined;
    if (inserted && insertedSignature === propsSignature) {
      pendingSelectionIndexRef.current = undefined;
      pendingExternalSignatureRef.current = undefined;
      return;
    }

    pendingExternalSignatureRef.current = undefined;
    if (nextEditorDocumentSignature && loadedEditorDocument) {
      if (JSON.stringify(editor.getJSON()) !== nextEditorDocumentSignature) {
        closeEditorHistory(editor);
        editor.commands.setContent(editorDocument!, { emitUpdate: false });
        closeEditorHistory(editor);
      }
      const restored = readTiptapContent(editor, readMode);
      const restoredEditorDocument = editor.getJSON();
      recordRendererUpdate(RendererUpdateEvent.editorControlledPublish);
      propsRef.current.onChange(restored.value, restored.skillTokens, {
        editorDocument: restoredEditorDocument,
      });
      applySelectionRequest(editor, props.selectionRequest);
      return;
    }

    pendingExternalSignatureRef.current = propsSignature;
    closeEditorHistory(editor);
    editor.commands.setContent(
      buildTiptapContent(props.value, props.skillTokens, {
        markdownConversion: props.markdownConversion,
      }),
      { emitUpdate: false },
    );
    closeEditorHistory(editor);
    pendingExternalSignatureRef.current = undefined;

    if (pendingSelectionIndexRef.current !== undefined) {
      const nextSelectionIndex = pendingSelectionIndexRef.current;
      const nextSelectionEnd = pendingSelectionEndRef.current ?? nextSelectionIndex;
      pendingSelectionIndexRef.current = undefined;
      pendingSelectionEndRef.current = undefined;
      selectionIndexRef.current = nextSelectionIndex;
      setEditorSelectionAtDraftRange(editor, nextSelectionIndex, nextSelectionEnd, readMode);
    } else {
      applySelectionRequest(editor, props.selectionRequest);
    }
    // `propsSignature` stands for `props.value` and `props.skillTokens`: it
    // holds every field this sync compares. The token array itself is
    // rebuilt whenever the Composer re-renders with a new skill catalog or
    // profile (a navigation update), and keying on that identity re-read and
    // serialized the whole document before each such paint.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    editor,
    editorDocument,
    props.selectionRequest,
    propsSignature,
    readMode,
  ]);

  useLayoutEffect(() => {
    if (
      !editor ||
      !props.selectionRequest ||
      appliedSelectionRequestIdRef.current === props.selectionRequest.id
    ) {
      return;
    }

    appliedSelectionRequestIdRef.current = props.selectionRequest.id;
    selectionIndexRef.current = props.selectionRequest.index;
    editor.commands.focus();
    setEditorSelectionAtDraftRange(
      editor,
      props.selectionRequest.index,
      props.selectionRequest.index,
      readMode,
    );
  }, [editor, props.selectionRequest, readMode]);

  // `$skill` and `@directory` chips are Tiptap DOM, so their hover is
  // delegated from the editor root instead of wired per chip. `pointerover`
  // and `pointerout` bubble; a move between one chip's own children is
  // neither an enter nor a leave.
  useEffect(() => {
    if (!editor) {
      return;
    }
    const root = editor.view.dom;
    const skillChipAt = (target: EventTarget | null): HTMLElement | null =>
      target instanceof Element
        ? target.closest<HTMLElement>(".skill-chip.composer-tiptap-input__mention")
        : null;
    const directoryChipAt = (target: EventTarget | null): HTMLElement | null =>
      target instanceof Element
        ? target.closest<HTMLElement>(".directory-chip.composer-tiptap-input__mention")
        : null;
    const onDirectoryPointerOver = (event: PointerEvent): void => {
      const chip = directoryChipAt(event.target);
      const path = chip?.getAttribute("data-skill-path");
      if (!chip || !path || chip === directoryChipAt(event.relatedTarget)) {
        return;
      }
      propsRef.current.onDirectoryChipPointerEnter?.(
        { path, label: chip.getAttribute("data-skill-name") || path },
        chip,
      );
    };
    const onDirectoryPointerOut = (event: PointerEvent): void => {
      const chip = directoryChipAt(event.target);
      if (!chip || chip === directoryChipAt(event.relatedTarget)) {
        return;
      }
      propsRef.current.onDirectoryChipPointerLeave?.();
    };
    root.addEventListener("pointerover", onDirectoryPointerOver);
    root.addEventListener("pointerout", onDirectoryPointerOut);
    const onPointerOver = (event: PointerEvent): void => {
      const chip = skillChipAt(event.target);
      const name = chip?.getAttribute("data-skill-name");
      if (!chip || !name || chip === skillChipAt(event.relatedTarget)) {
        return;
      }
      const path = chip.getAttribute("data-skill-path");
      const origin = parseSkillOriginAttribute(
        chip.getAttribute("data-skill-origin"),
      );
      propsRef.current.onSkillChipPointerEnter?.(
        {
          name,
          ...(path ? { path } : {}),
          ...(origin ? { origin } : {}),
        },
        chip,
      );
    };
    const onPointerOut = (event: PointerEvent): void => {
      const chip = skillChipAt(event.target);
      if (!chip || chip === skillChipAt(event.relatedTarget)) {
        return;
      }
      propsRef.current.onSkillChipPointerLeave?.();
    };
    root.addEventListener("pointerover", onPointerOver);
    root.addEventListener("pointerout", onPointerOut);
    return () => {
      root.removeEventListener("pointerover", onDirectoryPointerOver);
      root.removeEventListener("pointerout", onDirectoryPointerOut);
      root.removeEventListener("pointerover", onPointerOver);
      root.removeEventListener("pointerout", onPointerOut);
    };
  }, [editor]);

  useEffect(() => {
    if (!editor) {
      return;
    }

    editor.view.dom
      .querySelectorAll<HTMLElement>(".composer-tiptap-input__mention")
      .forEach((node) => {
        const attrs = Object.fromEntries(
          Array.from(node.attributes).map((attribute) => [
            attribute.name,
            attribute.value,
          ]),
        );
        if (
          attrs["data-mention-kind"] === "directory" ||
          attrs["data-mention-kind"] === "file"
        ) {
          const path = attrs["data-skill-path"];
          if (path) {
            node.setAttribute(
              "data-tooltip",
              attrs["data-mention-kind"] === "file"
                ? buildFileReferenceTooltip(path)
                : buildDirectoryReferenceTooltip(path),
            );
          }
          return;
        }
        if (attrs["data-mention-kind"] === "thread") {
          const label =
            attrs["data-skill-name"] || node.textContent || "Thread";
          const path = attrs["data-skill-path"];
          if (path) {
            node.setAttribute("data-tooltip", `${label}\n${path}`);
          }
          return;
        }
        if (attrs["data-mention-kind"] === "pull-request"
          || attrs["data-mention-kind"] === "instance") return;
        // `data-skill-name`, not the text: a chip that names its origin
        // carries the origin label after the name.
        const tooltip = buildSkillTooltip(
          getSkillSummary({
            name: attrs["data-skill-name"] || node.textContent?.replace(/^\$/, ""),
            path: attrs["data-skill-path"],
          }),
        );
        if (tooltip) {
          node.setAttribute("data-tooltip", tooltip);
        }
      });
  }, [editor, props.skillTokens]);

  // The plugin reads the chip from props, so a new chip with no edit of its
  // own needs a transaction before ProseMirror redraws the decorations.
  const commandChipText = props.commandChip?.text;
  const commandChipTooltip = props.commandChip?.tooltip;
  const hiddenSkillNamesKey = JSON.stringify(props.hiddenSkillNames ?? []);
  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    editor.view.dispatch(editor.state.tr.setMeta(commandChipPluginKey, true));
  }, [commandChipText, commandChipTooltip, editor, hiddenSkillNamesKey]);

  useImperativeHandle(ref, () => ({
    appendPlainText: (text, options) => {
      if (!editor?.isEditable || propsRef.current.readOnly || !text) return false;
      const paragraph = editor.schema.nodes.paragraph;
      const content = paragraph.create(null, splitTextContent(text).map((node) => editor.schema.nodeFromJSON(node)));
      // Insert a separate paragraph so marks, inline chips and the active
      // selection in the existing draft keep their meaning.
      const appended = editor.isEmpty
        ? editor.commands.setContent(content.toJSON())
        : editor.commands.insertContentAt(editor.state.doc.content.size, content.toJSON(), {
          updateSelection: false,
        });
      // Dictation hands the keyboard back with the caret after its text.
      if (appended && options?.focusEnd) editor.commands.focus("end");
      return appended;
    },
    appendQuote: (quote) => {
      if (!editor?.isEditable || propsRef.current.readOnly || !quote.trim()) return false;
      // Markdown drafts get a real quote block; a plain-text draft keeps the
      // `> ` markers as text, a blank line before them as in Markdown.
      const quoteContent: JSONContent[] = readMode === "markdown"
        ? buildMarkdownTiptapContent(quote).content ?? []
        : [{ type: "paragraph", content: splitTextContent(quote) }];
      const wasEmpty = editor.isEmpty;
      const { doc } = editor.state;
      const lastBlock = doc.lastChild;
      const endsBlank = lastBlock?.type.name === "paragraph" && lastBlock.content.size === 0;
      // A Markdown draft that already ends in an empty line (the one an
      // earlier quote left for the caret) takes the quote above that line: a
      // blank paragraph there would read as extra blank lines between quotes.
      const aboveTrailingLine = readMode === "markdown" && endsBlank && !wasEmpty;
      const content: JSONContent[] = [
        ...(readMode === "text" && !wasEmpty && !endsBlank ? [{ type: "paragraph" }] : []),
        ...quoteContent,
        // The caret goes below the quote, so typing never extends it.
        ...(aboveTrailingLine ? [] : [{ type: "paragraph" }]),
      ];
      const insertAt = aboveTrailingLine && lastBlock
        ? doc.content.size - lastBlock.nodeSize
        : doc.content.size;
      const appended = wasEmpty
        ? editor.commands.setContent({ type: "doc", content })
        : editor.commands.insertContentAt(insertAt, content, {
          updateSelection: false,
        });
      if (!appended) return false;
      // Synchronously, so a click that quoted hands the keyboard straight
      // to the line under the quote; the focus command waits a frame.
      editor.view.dispatch(
        editor.state.tr.setSelection(Selection.atEnd(editor.state.doc)).scrollIntoView(),
      );
      editor.view.focus();
      return true;
    },
    deleteSelection: () => {
      if (propsRef.current.readOnly) return;
      editor?.commands.deleteSelection();
    },
    focus: (options) => {
      if (!editor || editor.isDestroyed) {
        return;
      }
      if (
        getContentSignature(readTiptapContent(editor, readMode)) !== propsSignature
      ) {
        pendingExternalSignatureRef.current = propsSignature;
      }
      placeCaretForFirstFocus(editor);
      if (options?.synchronous) {
        // A committed-editor handoff must check ownership and apply focus in
        // one turn. Tiptap's command queues focus for the next animation frame.
        editor.view.focus();
        if (editor.view.hasFocus()) {
          editor.commands.scrollIntoView();
        }
      } else {
        editor.commands.focus();
      }
    },
    getEmojiTrigger: () => editor ? readEmojiTrigger(editor) : undefined,
    getReferenceTriggers: () => editor ? readReferenceTriggers(editor) : {},
    insertMentionToken: (token) => {
      if (!editor || propsRef.current.readOnly) {
        return false;
      }
      return insertMentionTokenAtSelection({ editor, readMode, token });
    },
    get isSelectionAtStart() {
      return editor
        ? isSelectionAtDocumentStart(editor.state)
        : selectionIndexRef.current === 0;
    },
    replaceEmojiTrigger: (emoji) => {
      if (editor?.isEditable && !propsRef.current.readOnly) {
        replaceEditorEmojiTrigger(editor, emoji);
      }
    },
    replaceReference: (sigil, tokens) => {
      if (editor?.isEditable && !propsRef.current.readOnly) {
        replaceEditorReference(editor, sigil, tokens);
      }
    },
    get selectionEnd() {
      return editor
        ? getSelectionDraftRange(editor, readMode).end
        : selectionIndexRef.current;
    },
    get selectionStart() {
      return editor
        ? getSelectionDraftRange(editor, readMode).start
        : selectionIndexRef.current;
    },
    get skillTokenCount() {
      return editor
        ? readTiptapContent(editor, readMode).skillTokens.length
        : props.skillTokens.length;
    },
    get value() {
      return editor ? readTiptapContent(editor, readMode).value : props.value;
    },
    setSelectionRange: (start: number, end = start) => {
      if (!editor) {
        return;
      }
      const current = readTiptapContent(editor, readMode);
      if (getContentSignature(current) !== propsSignature) {
        pendingExternalSignatureRef.current = propsSignature;
        pendingSelectionIndexRef.current = start;
        pendingSelectionEndRef.current = end;
        selectionIndexRef.current = start;
        return;
      }
      selectionIndexRef.current = start;
      setEditorSelectionAtDraftRange(editor, start, end, readMode);
    },
  }));

  return (
    <div
      className={`composer-tiptap-input${props.value || props.skillTokens.length > 0 ? "" : " is-empty"}${props.readOnly ? " is-readonly" : ""}${props.inlineHint ? " has-inline-hint" : ""}`}
      data-inline-completion={props.inlineCompletion}
      data-inline-hint={props.inlineHint}
      data-placeholder={props.placeholder}
      data-testid="composer-tiptap-input"
      data-value={props.value}
      // ProseMirror owns the editor's own attributes, so the hint rides in a
      // custom property that the last paragraph's ::after inherits.
      style={props.inlineHint
        ? { "--composer-inline-hint": JSON.stringify(props.inlineHint) } as CSSProperties
        : undefined}
      onContextMenu={(event) => {
        const target = event.target instanceof Element
          ? event.target.closest<HTMLElement>('[data-mention-kind="thread"]')
          : null;
        if (!target || !event.currentTarget.contains(target)) {
          return;
        }

        const link = parseThreadUrl(target.dataset.skillPath ?? "");
        if (!link) {
          return;
        }

        if (!link.instanceId && target.dataset.resolvedInstanceId) {
          link.instanceId = target.dataset.resolvedInstanceId;
        }
        event.preventDefault();
        event.stopPropagation();
        window.getSelection()?.removeAllRanges();
        const rect = target.getBoundingClientRect();
        setThreadContextMenu({
          label: target.dataset.skillName || target.textContent || link.threadId,
          link: { ...propsRef.current.resolveThreadLink?.(link), ...link },
          position: {
            x: event.clientX,
            y: event.clientY,
            anchorTop: rect.top,
          },
          returnFocusTo: editor?.view.dom ?? target,
        });
      }}
      onKeyDownCapture={(event) => {
        if (
          !editor
          || event.defaultPrevented
          || propsRef.current.readOnly
          || (event as { isComposing?: boolean }).isComposing
          || event.nativeEvent?.isComposing
          || event.keyCode === 229
        ) {
          return;
        }
        if (
          event.key.toLowerCase() === "v" && event.shiftKey && !event.altKey
          && (isMacPlatform() ? event.metaKey : event.ctrlKey)
        ) {
          const paste = getDesktopApi()?.pasteWithoutFormatting;
          if (paste) {
            event.preventDefault();
            event.stopPropagation();
            paste();
            return;
          }
        }
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          if (event.nativeEvent) {
            handledCaptureKeyEventsRef.current.add(event.nativeEvent);
          }
          // Let Composer handle autocomplete and active prior-prompt recovery
          // cycling BEFORE block-boundary escapes so ArrowUp/ArrowDown on a
          // recalled prompt starting with a block keeps cycling history.
          propsRef.current.onKeyDown?.(event as unknown as KeyboardEvent<HTMLDivElement>);
          if (event.defaultPrevented) {
            event.stopPropagation();
            return;
          }
          if (
            props.markdownConversion &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey
          ) {
            const escaped = event.key === "ArrowUp"
              ? insertParagraphBeforeInitialBlock(editor)
              : insertParagraphAfterTrailingBlock(editor);
            if (escaped) {
              event.preventDefault();
              event.stopPropagation();
              return;
            }
          }
          return;
        }
        if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
          propsRef.current.onKeyDown?.(event as unknown as KeyboardEvent<HTMLDivElement>);
          if (event.defaultPrevented) {
            event.stopPropagation();
          }
          return;
        }
        if (
          event.key.toLowerCase() === "z" &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey &&
          deletedSingleSkillRef.current
        ) {
          return;
        }
        if (
          event.key.toLowerCase() === "y" &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey
        ) {
          event.preventDefault();
          event.stopPropagation();
          runUndoOrRedo(editor, "redo");
          return;
        }
        if (
          event.key.toLowerCase() === "z" &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey
        ) {
          event.preventDefault();
          event.stopPropagation();
          runUndoOrRedo(editor, event.shiftKey ? "redo" : "undo");
        }
      }}
    >
      {editor && resolvedThreadChips.map(({ link, path, ref }) => (
        <ComposerThreadChipTitle key={path} editor={editor} path={path} link={link} destination={ref} />
      ))}
      <EditorContent editor={editor} />
      {pullRequestTooltip}
      {threadContextMenu ? (
        <ChipContextMenu
          items={threadCopyTargets(
            threadContextMenu.link,
            threadContextMenu.label,
          )}
          onClose={() => setThreadContextMenu(undefined)}
          position={threadContextMenu.position}
          returnFocusTo={threadContextMenu.returnFocusTo}
        />
      ) : null}
    </div>
  );
});
