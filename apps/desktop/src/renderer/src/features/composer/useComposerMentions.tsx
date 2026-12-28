import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import type { AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadJumpCandidate } from "@pwragent/shared/thread-jump-match";
import { CelestialIcon, FolderIcon, PullRequestIcon, ThreadIcon } from "../../icons";
import { filterAtReferenceCandidates, type InstanceReference } from "../../lib/instance-references";
import { InstanceGlyph } from "../federation/InstanceGlyph";
import { useFederationInstanceNameLookup } from "../../lib/federation-display-label";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  buildDirectoryReferenceInsertText,
  findDirectoryReferenceTrigger,
} from "../../lib/directory-references";
import { directoryLabelHints } from "../../lib/directory-label-hints";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import {
  buildHashReferenceOptions,
  describeHashReferenceThread,
  findHashReferenceTrigger,
  formatHashReferenceThreadLabel,
  formatHashReferenceThreadTooltip,
  hashReferenceOptionKey,
  isHashReferenceQueryCold,
  retireHashReferenceQuery,
  HASH_ANCHOR_COLD_QUERY_LENGTH,
} from "../../lib/hash-references";
import {
  observeHashReferencePullRequests,
  useHashReferencePreferences,
} from "../../lib/hash-reference-preferences";
import { formatRelativeTime } from "../navigation/thread-time";
import { HashReferencePickerHeader } from "./HashReferencePickerHeader";
import { useHashReferenceDismissal } from "./useHashReferenceDismissal";
import { buildSkillTooltip, findSkillTrigger } from "../../lib/skill-mentions";
import {
  EMOJI_AUTOCOMPLETE_LIMIT,
  findEmojiShortcodeTrigger,
  searchEmojiShortcodes,
} from "../../lib/emoji-shortcodes";
import { useEmojiShortcodeCatalog } from "../../lib/useEmojiShortcodeCatalog";
import { useComposerThreadSearch, type ViewerThreadSearch } from "./useComposerThreadSearch";
import type {
  ComposerInputHandle,
  ComposerSkillToken,
} from "./ComposerInputTypes";
import {
  adjustSkillTokenIndexesForTextChange,
  applySkillOriginVisibility,
  createComposerAtReferenceToken,
  createComposerPullRequestToken,
  createComposerSkillToken,
  createComposerThreadToken,
  filterSkillAutocompleteCandidates,
  getComposerSkillTokensSignature,
  resolveThreadSummaryReference,
  serializeDraftWithSkillTokens,
} from "./composer-mention-tokens";
import {
  filterSlashCommandCandidates,
  findSlashCommandTrigger,
  normalizeSlashCommandName,
  slashCommandMatchesText,
  type ComposerSlashCommand,
} from "./composer-slash-commands";
import { describeLeadingCommand } from "./composer-command-chip";
import type { ComposerCommandChip } from "./ComposerInputTypes";
import { HighlightedAutocompleteLabel } from "./HighlightedAutocompleteLabel";
import { SKILLS_UNAVAILABLE, SkillPickerHeader } from "./SkillPickerHeader";
import { isSkillOriginShortcut, SkillOriginChip, useSkillOriginCard } from "./SkillOriginChip";

/**
 * The populations a compact composer's mention popovers pick from.
 *
 * Every field is optional and an absent one simply retires its trigger
 * character back to prose — a host that supplies nothing gets exactly the
 * literal `$`, `/`, `@`, and `#` behaviour the compact composer had before
 * mentions
 * existed. That is deliberate: `CompactComposer` is shared, and a required
 * source would be a breaking change for the next surface that adopts it.
 *
 * Populations are values, not fetches: the host decides where they come
 * from and how they are cached. The two `ensure*` callbacks are how a
 * popover says "I am open now" so a host can load lazily instead of paying
 * for a list the operator may never ask for.
 */
export type ComposerMentionSources = {
  /** Slash commands offered by PwrAgent and the active provider. */
  commands?: readonly ComposerSlashCommand[];
  /**
   * Identity key of the thread being written in. Never offered as a `#`
   * candidate — referencing the current thread tells the agent nothing it
   * does not already have.
   */
  currentThreadKey?: string;
  /** Selected thread attachments remain available outside the search page. */
  currentThread?: ThreadJumpCandidate;
  /** Tracked directories behind `@`. */
  directories?: readonly Pick<NavigationDirectorySummary,
    "key" | "kind" | "label" | "path" | "latestUpdatedAt"
  >[];
  ownerRankedDirectoryQuery?: string;
  /** Federation machines/profiles behind `@`. */
  instances?: readonly InstanceReference[];
  /** Called when `@` or `#` opens a popover. */
  ensureNavigationLoaded?: (query?: string) => void;
  releaseNavigationLoaded?: () => void;
  navigationLoading?: boolean;
  navigationSettledQuery?: string;
  /** Called when `$` or `/` opens a popover. */
  ensureSkillsLoaded?: (options?: { force?: boolean; includeCommands?: boolean }) => void;
  skillCatalogTargetKey?: string;
  /** Why the last skill listing failed; undefined once one succeeds. */
  skillError?: string;
  skillLoading?: boolean;
  /**
   * Peer thread search behind `#`. Omitted leaves `#` local-only; the
   * shared hook otherwise falls back to this window's own bridge.
   */
  searchRemoteThreads?: DesktopApi["jumpSearchRemoteThreads"];
  /** In a remote window, also search the viewing machine for named references. */
  viewerSearch?: ViewerThreadSearch;
  /** Skills behind `$`. Thread-scoped, so the host owns this fetch. */
  skills?: readonly AppServerSkillSummary[];
  /** Local threads (and, through them, pull requests) behind `#`. */
  threads?: readonly ThreadJumpCandidate[];
};

/** A draft and its chips, together — the pair a failed send must restore. */
export type ComposerMentionDraft = {
  draft: string;
  skillTokens: ComposerSkillToken[];
};

export type ComposerMentions = {
  /** Canonical text for the highlighted runnable slash command. */
  activeCommandText?: string;
  /** `aria-activedescendant` for the editor while a popover is open. */
  activeOptionId?: string;
  clear: () => void;
  /** The provider command the draft starts with, drawn as a chip. */
  commandChip?: ComposerCommandChip;
  /** The arguments that command takes, drawn after it until one is typed. */
  commandInlineHint?: string;
  /** The plain draft; mention chips are zero-width in it. */
  draft: string;
  handleChange: (value: string, skillTokens?: ComposerSkillToken[]) => void;
  /** Returns whether the popover consumed the key. */
  handleKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => boolean;
  inputRef: RefObject<ComposerInputHandle | null>;
  /** `aria-controls` for the editor while a popover is open. */
  listboxId?: string;
  onReferenceSelectionChange?: () => void;
  /** Hover for the draft's `$skill` chips; pass both to the editor. */
  onSkillChipPointerEnter: (
    skill: AppServerSkillSummary,
    anchor: HTMLElement,
  ) => void;
  onSkillChipPointerLeave: () => void;
  open: boolean;
  /**
   * The origin card behind both the popover's chips and the draft's. Render
   * it whether or not a popover is open: it portals to the body, and a draft
   * chip's card has no popover to live in.
   */
  originCard: ReactNode;
  popover: ReactNode;
  /** Put a failed send's draft back, unless the operator has typed since. */
  restore: (snapshot: ComposerMentionDraft) => void;
  /**
   * Stable between renders unless a token actually changed: the editor
   * re-syncs its whole document whenever this prop changes identity.
   */
  skillTokens: ComposerSkillToken[];
  snapshot: ComposerMentionDraft;
  /** Outgoing text: the draft with every chip spliced back as markdown. */
  text: string;
};

type MentionKind = "commands" | "directories" | "emoji" | "hash" | "skills";

const NO_COMMANDS: readonly ComposerSlashCommand[] = [];
const NO_DIRECTORIES: readonly NavigationDirectorySummary[] = [];
const NO_INSTANCES: readonly InstanceReference[] = [];
const NO_SKILLS: readonly AppServerSkillSummary[] = [];
const NO_THREADS: readonly ThreadJumpCandidate[] = [];

/**
 * Mention and command autocomplete for a compact composer.
 *
 * The full composer's popovers are woven through a 12,000-line component
 * that also owns queued turns, review mode, attachments, and draft
 * recovery. This is the same behaviour with none of that: the trigger
 * detection, candidate ranking, token minting, and markdown serialization
 * are all the shared modules the full composer calls, and what lives here
 * is only the part that is genuinely about *this* surface — which popover
 * is open, which row is highlighted, and where the caret lands after an
 * insert.
 *
 * The hook owns the draft as well as the tokens because an insert has to
 * move both at once: a mention chip is zero-width in the plain draft, so a
 * token whose index is applied a render later than the text it sits in
 * would splice its markdown at the wrong offset.
 *
 * The popover renders *inside* the host's field rather than through a
 * portal. On the star map that is what keeps it inside `.star-map-chat-card`,
 * which is the selector every camera-gesture guard tests against —
 * `isStarMapTypingTarget`, `shouldPanOnWheel`, `shouldStartCanvasPan`. A
 * body portal would sit outside all three and arrow keys over an open list
 * would fly the camera.
 */
export function useComposerMentions(params: {
  /**
   * Mirrors the host's own disabled state. A disabled composer still
   * forwards keys from a field that was focused before it was disabled, so
   * without this a popover stays live and Enter commits a chip into a
   * composer that is refusing new text.
   */
  disabled?: boolean;
  sources?: ComposerMentionSources;
}): ComposerMentions {
  const { sources } = params;
  const instanceNames = useFederationInstanceNameLookup();
  const inputRef = useRef<ComposerInputHandle | null>(null);
  const listboxId = useId();
  const currentFederation = sources?.currentThread?.federation;
  const skillOriginCard = useSkillOriginCard({
    remoteInstanceLabel: currentFederation?.ref.target.scope === "remote"
      ? currentFederation.instanceLabel
      : undefined,
    skills: sources?.skills,
  });
  // One state, not two: an insert has to move the draft and its tokens in
  // the same commit, and a bounced send has to put both back or neither.
  const [content, setContent] = useState<ComposerMentionDraft>(() => ({
    draft: "",
    skillTokens: [],
  }));
  const { draft, skillTokens } = content;
  const [activeIndex, setActiveIndex] = useState(0);
  const [, setReferenceSelectionRevision] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | undefined>(
    undefined,
  );
  /**
   * `#` anchors that have run long with nothing to show. Unlike `$` and
   * `@`, a `#` query spans spaces, so nothing else retires it and a `#`
   * mid-sentence would keep the picker armed — and the peer search
   * re-firing — for the rest of the line.
   */
  const [coldHashAnchors, setColdHashAnchors] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  /**
   * The stale echo an in-flight programmatic insert is expected to produce.
   *
   * `ComposerTiptapInput` re-emits its still-pre-insert content through
   * `onChange` when the editability sync runs, which lands after the
   * `flushSync` below has already committed the new draft. Swallowing that
   * one echo is what stops the two sides ping-ponging the insert away.
   */
  const pendingProgrammaticChangeRef = useRef<
    { staleDraft: string; staleSkillTokensSignature: string } | undefined
  >(undefined);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const skills = sources?.skills ?? NO_SKILLS;
  const commands = sources?.commands ?? NO_COMMANDS;
  const directories = sources?.directories ?? NO_DIRECTORIES;
  const instances = sources?.instances ?? NO_INSTANCES;
  const threads = sources?.threads ?? NO_THREADS;

  // Read live from the editor rather than from tracked state: the caret
  // moves on clicks and arrow keys that never produce an `onChange`, and a
  // trigger resolved against a stale caret opens the wrong popover.
  const selectionStart = Math.min(
    inputRef.current?.selectionStart ?? draft.length,
    draft.length,
  );
  const skillTrigger = findSkillTrigger(draft, selectionStart);
  const slashTrigger = findSlashCommandTrigger(draft, selectionStart);
  const referenceTriggers = inputRef.current?.getReferenceTriggers();
  const directoryTrigger = referenceTriggers
    ? referenceTriggers["@"]
    : findDirectoryReferenceTrigger(draft, selectionStart);
  const emojiTrigger = inputRef.current
    ? inputRef.current.getEmojiTrigger()
    : findEmojiShortcodeTrigger(draft, selectionStart);
  const rawHashTrigger = referenceTriggers
    ? referenceTriggers["#"]
    : findHashReferenceTrigger(draft, selectionStart);
  const hashDismissal = useHashReferenceDismissal(rawHashTrigger);
  const hashTrigger =
    rawHashTrigger
    && !isHashReferenceQueryCold(coldHashAnchors, rawHashTrigger.query)
    && !hashDismissal.dismissed
      ? rawHashTrigger
      : undefined;
  const hashTriggerLive = Boolean(hashTrigger);

  const skillQuery = skillTrigger?.query;
  const slashQuery = slashTrigger?.query;
  const directoryQuery = directoryTrigger?.query;
  const emojiQuery = emojiTrigger?.query;
  const hashQuery = hashTrigger?.query;
  const emojiCatalog = useEmojiShortcodeCatalog(emojiTrigger !== undefined);

  // Opt-in, and gated on the query as well as the callback: the shared
  // search hook otherwise resolves this window's own bridge, which would
  // have a host that supplies no sources at all firing a federated search
  // the first time someone typed `#` in a sentence.
  const remoteSearch = sources?.searchRemoteThreads;
  const {
    available: remoteSearchAvailable,
    loading: remoteSearchLoading,
    results: remoteThreads,
    settledQuery: remoteSettledQuery,
  } = useComposerThreadSearch({
    query: remoteSearch || sources?.viewerSearch ? (hashQuery ?? "") : "",
    viewerSearch: sources?.viewerSearch,
    search: remoteSearch,
  });

  const skillOptions = useMemo(
    () =>
      skillQuery === undefined
        ? []
        : filterSkillAutocompleteCandidates(skills, skillQuery),
    [skillQuery, skills],
  );
  const commandOptions = useMemo(
    () =>
      slashQuery === undefined
        ? []
        : filterSlashCommandCandidates(commands, slashQuery),
    [commands, slashQuery],
  );
  const ownerRankedDirectoryQuery = sources?.ownerRankedDirectoryQuery;
  const directoryOptions = useMemo(
    () =>
      directoryQuery === undefined
        ? []
        : filterAtReferenceCandidates(directories, instances, directoryQuery, ownerRankedDirectoryQuery),
    [directories, instances, directoryQuery, ownerRankedDirectoryQuery],
  );
  const directoryHints = useMemo(
    () => directoryLabelHints(directoryOptions.flatMap((directory) =>
      directory.kind === "instance"
        ? []
        : [{
          key: directory.key,
          label: formatDirectoryDisplayLabel(directory) ?? directory.label,
          path: directory.path,
        }])),
    [directoryOptions],
  );
  const emojiOptions = useMemo(
    () =>
      emojiQuery === undefined
        ? []
        : searchEmojiShortcodes(emojiQuery, emojiCatalog, EMOJI_AUTOCOMPLETE_LIMIT),
    [emojiCatalog, emojiQuery],
  );
  const {
    numericOrder: hashNumericOrder,
    hasSeenPullRequests: hasSeenHashPullRequests,
    setNumericOrder: setHashNumericOrder,
  } = useHashReferencePreferences();
  useEffect(() => {
    if (hasSeenHashPullRequests) return;
    observeHashReferencePullRequests([
      sources?.currentThread,
      ...threads,
      ...remoteThreads,
    ]);
  }, [hasSeenHashPullRequests, remoteThreads, sources?.currentThread, threads]);

  const hashOptions = useMemo(
    () =>
      hashQuery === undefined
        ? []
        : buildHashReferenceOptions({
            currentThreadKey: sources?.currentThreadKey,
            currentThread: sources?.currentThread,
            localThreads: threads,
            localOwnerMatched: sources?.navigationSettledQuery === hashQuery.trim().toLowerCase(),
            numericOrder: hashNumericOrder,
            query: hashQuery,
            remoteThreads,
            remoteOwnerMatched: remoteSettledQuery === hashQuery.trim(),
          }),
    [hashNumericOrder, hashQuery, remoteThreads, remoteSettledQuery, sources?.currentThread, sources?.currentThreadKey, sources?.navigationSettledQuery, threads],
  );
  const hashOptionKeys = useMemo(
    () => hashOptions.map(hashReferenceOptionKey),
    [hashOptions],
  );
  const hashSelectionScope = hashQuery === undefined
    ? undefined
    : JSON.stringify([sources?.currentThreadKey ?? "", hashQuery, hashNumericOrder]);
  const [hashSelection, setHashSelection] = useState<{ scope: string; key: string }>();
  const selectedHashKey = hashSelection?.scope === hashSelectionScope ? hashSelection?.key : undefined;
  const activeHashIndex = selectedHashKey === undefined
    ? 0
    : Math.max(0, hashOptionKeys.indexOf(selectedHashKey));

  // Skills keep an empty picker open so a missing result can be refreshed.
  // Other triggers still yield when they have no candidates.
  const kind: MentionKind | undefined =
    skillTrigger && (skillOptions.length > 0 || sources?.ensureSkillsLoaded)
      ? "skills"
      : slashTrigger && commandOptions.length > 0
        ? "commands"
      : directoryTrigger && directoryOptions.length > 0
        ? "directories"
        : emojiTrigger && emojiOptions.length > 0
          ? "emoji"
          : hashTrigger && hashOptions.length > 0
            ? "hash"
            : undefined;
  const query =
    kind === "skills"
      ? (skillQuery ?? "")
      : kind === "commands"
        ? (slashQuery ?? "")
      : kind === "directories"
        ? (directoryQuery ?? "")
        : kind === "emoji"
          ? (emojiQuery ?? "")
          : (hashQuery ?? "");
  const optionCount =
    kind === "skills"
      ? skillOptions.length
      : kind === "commands"
        ? commandOptions.length
      : kind === "directories"
        ? directoryOptions.length
        : kind === "emoji"
          ? emojiOptions.length
          : kind === "hash"
            ? hashOptions.length
            : 0;
  const activeTrigger =
    kind === "skills"
      ? skillTrigger
      : kind === "commands"
        ? slashTrigger
      : kind === "directories"
        ? directoryTrigger
        : kind === "emoji"
          ? emojiTrigger
          : kind === "hash"
            ? hashTrigger
            : undefined;
  /**
   * Identity of the popover Escape retires: its kind, the trigger's
   * position, and the query.
   *
   * The offsets are not decoration. Keyed on the query alone, dismissing
   * `$dep` once would suppress every later `$dep` in the same message —
   * and, with the retirement below, a backspace-and-retype of the same
   * word too. The full composer keys its `dismissedAutocompleteKey` the
   * same way for the same reason.
   */
  const dismissKey = activeTrigger
    ? `${kind}:${activeTrigger.start}:${activeTrigger.end}:${query}`
    : undefined;
  const open =
    Boolean(kind) && !params.disabled && dismissKey !== dismissedKey;
  const dismissableHashStart = kind === "hash" ? hashTrigger?.start : undefined;
  const dismissHashAt = hashDismissal.dismiss;
  const dismissPopover = useCallback((): void => {
    if (dismissableHashStart !== undefined) {
      dismissHashAt(dismissableHashStart);
    } else {
      setDismissedKey(dismissKey);
    }
  }, [dismissHashAt, dismissKey, dismissableHashStart]);
  const activeOption = kind === "hash"
    ? Math.min(activeHashIndex, Math.max(optionCount - 1, 0))
    : Math.min(activeIndex, Math.max(optionCount - 1, 0));

  // Pin the visible `#` option by identity key so async owner/peer arrivals
  // cannot silently jump the highlight before Enter or Tab.
  const visibleHashKey = open && kind === "hash"
    ? hashOptionKeys[activeOption]
    : undefined;
  if (
    visibleHashKey !== hashSelection?.key
    || (visibleHashKey !== undefined && hashSelection?.scope !== hashSelectionScope)
  ) {
    setHashSelection(
      visibleHashKey !== undefined && hashSelectionScope !== undefined
        ? { scope: hashSelectionScope, key: visibleHashKey }
        : undefined,
    );
  }

  const skillPickerScope = sources?.skillCatalogTargetKey ?? sources?.currentThreadKey ?? "";
  const isSlashSkillPicker = !skillTrigger && Boolean(slashTrigger);
  const skillPickerLoadKey = skillTrigger
    ? `${skillPickerScope}:skills:${skillTrigger.start}`
    : slashTrigger
      ? `${skillPickerScope}:slash:${slashTrigger.start}`
      : undefined;
  const loadedSkillPickerRef = useRef<string | undefined>(undefined);
  const navigationTriggered = Boolean(directoryTrigger || hashTrigger);
  const ensureSkillsLoaded = sources?.ensureSkillsLoaded;
  const ensureNavigationLoaded = sources?.ensureNavigationLoaded;
  const releaseNavigationLoaded = sources?.releaseNavigationLoaded;
  const navigationQuery = directoryQuery ?? hashTrigger?.query ?? "";
  // Keyed on the trigger existing, NOT on there being candidates: an empty
  // population is exactly the state a load is supposed to fix.
  useEffect(() => {
    if (!skillPickerLoadKey) {
      loadedSkillPickerRef.current = undefined;
      return;
    }
    if (!ensureSkillsLoaded || loadedSkillPickerRef.current === skillPickerLoadKey) return;
    loadedSkillPickerRef.current = skillPickerLoadKey;
    ensureSkillsLoaded(isSlashSkillPicker ? { includeCommands: true } : undefined);
  }, [ensureSkillsLoaded, isSlashSkillPicker, skillPickerLoadKey]);
  useEffect(() => {
    if (navigationTriggered) ensureNavigationLoaded?.(navigationQuery);
  }, [ensureNavigationLoaded, navigationTriggered, navigationQuery]);
  useEffect(() => {
    if (!navigationTriggered) return;
    return () => releaseNavigationLoaded?.();
  }, [navigationTriggered, releaseNavigationLoaded]);

  // Have the peers answered about *this* query? `loading` is set inside the
  // search hook's effect, so for one commit after a keystroke it still
  // reads `false` while holding the previous query's results.
  const remoteSearchSettled =
    (!remoteSearch && !sources?.viewerSearch)
    || !remoteSearchAvailable
    || (!remoteSearchLoading
      && remoteSettledQuery === (rawHashTrigger?.query ?? "").trim());
  const rawHashQuery = rawHashTrigger?.query;
  const localSearchSettled = sources?.navigationLoading === undefined
    || (!sources.navigationLoading
      && sources.navigationSettledQuery === (rawHashQuery ?? "").trim().toLowerCase());
  useEffect(() => {
    if (
      rawHashQuery === undefined
      // Only a live `#` can go cold. A dismissed one has no rows because
      // Escape hid them, not because its query matched nothing.
      || !hashTriggerLive
      || rawHashQuery.length < HASH_ANCHOR_COLD_QUERY_LENGTH
      || !remoteSearchSettled
      || !localSearchSettled
      || hashOptions.length > 0
    ) {
      return;
    }
    setColdHashAnchors((current) =>
      retireHashReferenceQuery(current, rawHashQuery),
    );
  }, [hashOptions.length, hashTriggerLive, localSearchSettled, rawHashQuery, remoteSearchSettled]);

  // Cold anchors belong to one composing session: a run that matched
  // nothing must not suppress `#` in the next message.
  useEffect(() => {
    if (draft.trim().length > 0) return;
    setColdHashAnchors((current) => (current.size === 0 ? current : new Set()));
  }, [draft]);

  // A dismissal belongs to the trigger it was made against. Without this
  // it outlives that trigger and silently suppresses a later popover the
  // operator never dismissed.
  useEffect(() => {
    if (!dismissedKey) return;
    if (!dismissKey || dismissKey !== dismissedKey) setDismissedKey(undefined);
  }, [dismissKey, dismissedKey]);

  // The highlight belongs to one query. Resetting it here rather than in
  // `handleChange` is deliberate: the editor re-emits unchanged content on
  // caret moves, and resetting there sent every arrow key straight back to
  // the first row.
  useEffect(() => {
    setActiveIndex(0);
  }, [dismissKey]);

  // The popover deliberately survives a blur — clicking into the card's
  // transcript to check something should not throw away a half-typed
  // mention. But the editor's key handler is then out of the loop, so
  // without a window-scope listener Escape stops closing the popover and
  // it sits over the transcript with no way out but editing the draft.
  useEffect(() => {
    if (!open) return;
    const dismissOnEscape = (event: globalThis.KeyboardEvent): void => {
      // Already handled by the editor path, which prevents the default.
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      dismissPopover();
    };
    window.addEventListener("keydown", dismissOnEscape);
    return () => window.removeEventListener("keydown", dismissOnEscape);
  }, [dismissPopover, open]);

  useEffect(() => {
    if (!open) return;
    // Optional call, not decoration: jsdom does not implement it, so an
    // unguarded call takes down every renderer test that opens a popover.
    optionRefs.current[activeOption]?.scrollIntoView?.({ block: "nearest" });
  }, [activeOption, open]);

  const handleChange = (
    nextDraft: string,
    nextSkillTokens?: ComposerSkillToken[],
  ): void => {
    const pending = pendingProgrammaticChangeRef.current;
    if (pending && nextSkillTokens) {
      if (
        nextDraft === pending.staleDraft
        && getComposerSkillTokensSignature(nextSkillTokens)
          === pending.staleSkillTokensSignature
      ) {
        return;
      }
      pendingProgrammaticChangeRef.current = undefined;
    }
    // Bail on an unchanged emit rather than committing an equal-but-new
    // object. The editor re-emits its current content on transactions that
    // changed nothing the composer cares about — a caret move is enough —
    // and each of those would otherwise hand `ComposerTiptapInput` a fresh
    // `skillTokens` identity and make it re-sync its whole document.
    setContent((current) => {
      const tokens = nextSkillTokens ?? current.skillTokens;
      if (
        current.draft === nextDraft
        && (tokens === current.skillTokens
          || getComposerSkillTokensSignature(tokens)
            === getComposerSkillTokensSignature(current.skillTokens))
      ) {
        return current;
      }
      return { draft: nextDraft, skillTokens: tokens };
    });
  };

  /**
   * Replace an autocomplete trigger with a mention chip.
   *
   * The chip is zero-width in the plain draft, so the trigger text is
   * removed and a token minted at that offset instead. Always leave one
   * space after the chip — including at the end of the draft — and park
   * the caret after it, so typing straight on cannot glue onto the chip's
   * serialized markdown.
   */
  const insertToken = (
    trigger: { end: number; start: number },
    createToken: (index: number) => ComposerSkillToken,
  ): void => {
    const input = inputRef.current;
    if (!input) return;

    const caret = Math.min(input.selectionStart ?? draft.length, draft.length);
    const selectionEnd = Math.min(input.selectionEnd ?? caret, draft.length);
    const before = draft.slice(0, trigger.start);
    const after = draft.slice(Math.max(trigger.end, selectionEnd));
    const nextAfter = /^[^\S\r\n]/.test(after) ? after : ` ${after}`;
    const nextDraft = `${before}${nextAfter}`;
    const tokenIndex = before.length;
    const nextSelection = tokenIndex + 1;
    const nextSkillTokens = [
      ...adjustSkillTokenIndexesForTextChange({
        currentDraft: draft,
        nextDraft,
        skillTokens,
      }),
      createToken(tokenIndex),
    ];

    pendingProgrammaticChangeRef.current = {
      staleDraft: draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
    };
    flushSync(() => {
      setContent({ draft: nextDraft, skillTokens: nextSkillTokens });
      setActiveIndex(0);
    });
    requestAnimationFrame(() => {
      const currentInput = inputRef.current;
      if (currentInput?.value !== nextDraft) return;
      currentInput.focus();
      currentInput.setSelectionRange(nextSelection, nextSelection);
    });
  };

  const insertCommand = (
    trigger: { end: number; start: number },
    command: ComposerSlashCommand,
  ): void => {
    const input = inputRef.current;
    if (!input) return;

    const caret = Math.min(input.selectionStart ?? draft.length, draft.length);
    const selectionEnd = Math.min(input.selectionEnd ?? caret, draft.length);
    const before = draft.slice(0, trigger.start);
    const after = draft.slice(Math.max(trigger.end, selectionEnd));
    const insertText = `/${normalizeSlashCommandName(command.name)}`;
    const trailingSpace = /^\s/.test(after) ? "" : " ";
    const nextDraft = `${before}${insertText}${trailingSpace}${after}`;
    const nextSelection = before.length + insertText.length + trailingSpace.length;
    const nextSkillTokens = adjustSkillTokenIndexesForTextChange({
      currentDraft: draft,
      nextDraft,
      skillTokens,
    });

    pendingProgrammaticChangeRef.current = {
      staleDraft: draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
    };
    flushSync(() => {
      setContent({ draft: nextDraft, skillTokens: nextSkillTokens });
      setActiveIndex(0);
    });
    requestAnimationFrame(() => {
      const currentInput = inputRef.current;
      if (currentInput?.value !== nextDraft) return;
      currentInput.focus();
      currentInput.setSelectionRange(nextSelection, nextSelection);
    });
  };

  const commit = (index: number): void => {
    if (kind === "skills" && skillTrigger) {
      const skill = skillOptions[index] ?? skillOptions[0];
      if (skill) {
        insertToken(skillTrigger, (at) => createComposerSkillToken(skill, at, skills));
      }
      return;
    }
    if (kind === "commands" && slashTrigger) {
      const command = commandOptions[index] ?? commandOptions[0];
      if (command) {
        insertCommand(slashTrigger, command);
      }
      return;
    }
    if (kind === "directories" && directoryTrigger) {
      const directory = directoryOptions[index] ?? directoryOptions[0];
      if (directory?.path) {
        inputRef.current?.replaceReference("@", [createComposerAtReferenceToken(directory, 0)]);
      }
      return;
    }
    if (kind === "emoji" && emojiTrigger) {
      const entry = emojiOptions[index] ?? emojiOptions[0];
      if (!entry) return;
      if (inputRef.current) {
        inputRef.current.replaceEmojiTrigger(entry.emoji);
        return;
      }
      const before = draft.slice(0, emojiTrigger.start);
      const after = draft.slice(emojiTrigger.end);
      const trailingSpace = /^\s/.test(after) || /^[\p{Pe}\p{Pf}]/u.test(after) ? "" : " ";
      const nextDraft = `${before}${entry.emoji}${trailingSpace}${after}`;
      const nextSkillTokens = adjustSkillTokenIndexesForTextChange({
        currentDraft: draft,
        nextDraft,
        skillTokens,
      });
      setContent({ draft: nextDraft, skillTokens: nextSkillTokens });
      setActiveIndex(0);
      return;
    }
    if (kind === "hash" && hashTrigger) {
      const option = hashOptions[index] ?? hashOptions[0];
      if (!option) return;
      inputRef.current?.replaceReference("#", [
        option.kind === "thread"
          ? createComposerThreadToken(
              resolveThreadSummaryReference(option.thread),
              0,
            )
          : createComposerPullRequestToken(option.pullRequest, 0),
      ]);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>): boolean => {
    const composing = Boolean(
      (event as { isComposing?: boolean }).isComposing
      || event.nativeEvent?.isComposing
      || event.keyCode === 229,
    );
    if (!open || event.defaultPrevented || composing) {
      return false;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      // Closing the picker must not clear the star map's card selection.
      event.stopPropagation();
      dismissPopover();
      return true;
    }
    if (optionCount === 0) return false;

    if (kind === "commands" && isSkillOriginShortcut(event)) {
      const skill = commandOptions[activeOption]?.skill;
      const anchor = optionRefs.current[activeOption];
      if (skill && anchor && skillOriginCard.openFromKeyboard(skill, anchor, event.currentTarget)) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const nextIndex = (activeOption + 1) % optionCount;
      if (kind === "hash" && hashSelectionScope !== undefined) {
        const nextKey = hashOptionKeys[nextIndex];
        if (nextKey !== undefined) setHashSelection({ scope: hashSelectionScope, key: nextKey });
      } else {
        setActiveIndex(nextIndex);
      }
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const nextIndex = (activeOption - 1 + optionCount) % optionCount;
      if (kind === "hash" && hashSelectionScope !== undefined) {
        const nextKey = hashOptionKeys[nextIndex];
        if (nextKey !== undefined) setHashSelection({ scope: hashSelectionScope, key: nextKey });
      } else {
        setActiveIndex(nextIndex);
      }
      return true;
    }
    if (
      (event.key === "Enter" && !event.shiftKey && !event.altKey)
      || (event.key === "Tab" && !event.shiftKey)
    ) {
      if (
        event.key === "Enter"
        && kind === "commands"
        && slashTrigger
        && commandOptions.some((command) =>
          slashCommandMatchesText(command, `/${slashTrigger.query}`)
        )
      ) {
        // An exact command is already runnable. Leave Enter to the composer
        // send path; Tab and pointer selection still perform insertion so
        // autocomplete remains useful while the operator is composing one.
        return false;
      }
      event.preventDefault();
      commit(activeOption);
      return true;
    }
    return false;
  };

  const optionId = (index: number): string => `${listboxId}-option-${index}`;

  const renderOption = (index: number, content: ReactNode, extra?: {
    className?: string;
    describedBy?: string;
    keyShortcuts?: string;
    title?: string;
  }): ReactNode => (
    <button
      aria-describedby={extra?.describedBy}
      aria-keyshortcuts={extra?.keyShortcuts}
      aria-selected={index === activeOption}
      className={`compact-composer__mention-option${
        extra?.className ? ` ${extra.className}` : ""
      }${index === activeOption ? " is-active" : ""}`}
      id={optionId(index)}
      key={optionId(index)}
      ref={(node) => {
        optionRefs.current[index] = node;
      }}
      role="option"
      tabIndex={-1}
      title={extra?.title}
      type="button"
      // `mousedown` default would blur the editor before the click lands,
      // and the trigger offsets are resolved against a live caret.
      onMouseDown={(event) => {
        event.preventDefault();
        commit(index);
      }}
      onClick={() => commit(index)}
    >
      {content}
    </button>
  );

  let options: ReactNode = null;
  let label = "";
  if (kind === "skills") {
    label = "Skills";
    options = skillOptions.map((skill, index) =>
      renderOption(
        index,
        <>
          <span className="compact-composer__mention-title">
            <HighlightedAutocompleteLabel
              label={`$${skill.name}`}
              query={query ? `$${query}` : "$"}
            />
            {skill.origin ? (
              <SkillOriginChip
                origin={skill.origin}
                {...skillOriginCard.chipHandlers(skill)}
              />
            ) : null}
          </span>
          <span className="compact-composer__mention-meta">
            {skill.shortDescription || skill.description || skill.path}
          </span>
        </>,
        {
          describedBy: skillOriginCard.describedBy(skill),
          title: buildSkillTooltip(skill) || undefined,
        },
      ),
    );
  } else if (kind === "commands") {
    label = "Commands";
    options = commandOptions.map((command, index) => {
      const name = normalizeSlashCommandName(command.name);
      const { skill } = command;
      return renderOption(
        index,
        <>
          <span className="compact-composer__mention-title">
            <HighlightedAutocompleteLabel
              label={`/${name}`}
              query={query ? `/${query}` : "/"}
            />
            {command.argumentHint ? (
              <span className="composer__autocomplete-argument-hint">
                {command.argumentHint}
              </span>
            ) : null}
            {skill?.origin ? (
              <SkillOriginChip origin={skill.origin} {...skillOriginCard.chipHandlers(skill)} />
            ) : null}
          </span>
          <span className="compact-composer__mention-meta">
            {[skill?.origin ? undefined : command.sourceLabel, command.description].filter(Boolean).join(" · ")}
          </span>
        </>,
        {
          describedBy: skill ? skillOriginCard.describedBy(skill) : undefined,
          keyShortcuts: skill ? "Shift+F10" : undefined,
        },
      );
    });
  } else if (kind === "directories") {
    label = "Projects and instances";
    options = directoryOptions.map((directory, index) =>
      renderOption(
        index,
        <>
          <span className="compact-composer__mention-title">
            {directory.kind === "instance" ? (
              directory.icon
                ? <CelestialIcon icon={directory.icon} size={12} />
                : <InstanceGlyph instanceId={directory.instanceId} size={12} />
            ) : <FolderIcon size={12} aria-hidden="true" />}
            <HighlightedAutocompleteLabel
              label={directory.kind === "instance"
                ? directory.shortLabel ?? directory.label
                : formatDirectoryDisplayLabel(directory) ?? directory.label}
              query={query}
            />
            {directory.kind !== "instance" && directoryHints.has(directory.key) ? (
              <>
                {" "}
                <span className="directory-label-hint">{directoryHints.get(directory.key)}</span>
              </>
            ) : null}
          </span>
          <span className="compact-composer__mention-meta">
            {directory.kind === "instance"
              ? `Federation · ${directory.status}`
              : buildDirectoryReferenceInsertText(directory)}
          </span>
        </>,
        directory.kind === "instance"
          ? { title: `${directory.label} · ${directory.status}` }
          : undefined,
      ),
    );
  } else if (kind === "emoji") {
    label = "Emoji";
    options = emojiOptions.map((entry, index) =>
      renderOption(
        index,
        <>
          <span className="compact-composer__mention-emoji" aria-hidden="true">
            {entry.emoji}
          </span>
          <span className="compact-composer__mention-title">
            <HighlightedAutocompleteLabel
              label={`:${entry.shortcode}:`}
              matchAnywhere
              query={query}
            />
          </span>
          <span className="compact-composer__mention-meta">
            {entry.name}
          </span>
        </>,
        { className: "compact-composer__mention-option--emoji" },
      ),
    );
  } else if (kind === "hash") {
    label = "Threads and pull requests";
    options = hashOptions.map((option, index) => {
      if (option.kind === "thread") {
        const thread = option.thread;
        const meta = describeHashReferenceThread(thread, query);
        const target = thread.federation?.ref.target;
        const instance = option.remote && thread.federation?.instanceLabel
          ? instanceNames(
              target?.scope === "remote" ? target.instanceId : "",
              thread.federation.instanceLabel,
            )
          : undefined;
        const tooltip = formatHashReferenceThreadTooltip(thread);
        return renderOption(
          index,
          <>
            <span className="compact-composer__mention-title">
              <ThreadIcon size={12} aria-hidden="true" />
              <span className="composer__autocomplete-label">
                <HighlightedAutocompleteLabel
                  label={`#${formatHashReferenceThreadLabel(thread).replace(/^#/, "")}`}
                  matchAnywhere
                  query={query.trim()}
                />
              </span>
              {/* No date tooltip of its own: the row already has one. */}
              {thread.updatedAt ? (
                <span className="composer__autocomplete-time">
                  {formatRelativeTime(thread.updatedAt)}
                </span>
              ) : null}
            </span>
            {/* The full composer separates peer rows with an "Other
                instances" divider and an instance chip. Two rows fit in a
                card's popover, so the instance rides in the meta line
                instead of spending one of them on a heading. */}
            <span className="compact-composer__mention-meta">
              {instance
                ? `${instance.label}${meta ? ` · ${meta}` : ""}`
                : meta}
            </span>
          </>,
          // The meta line draws the short name; the row's tooltip names the
          // machine in full.
          { title: instance && instance.label !== instance.fullLabel
            ? `${tooltip}\nOn ${instance.fullLabel}`
            : tooltip },
        );
      }
      const pullRequest = option.pullRequest;
      return renderOption(
        index,
        <>
          <span className="compact-composer__mention-title">
            <PullRequestIcon size={12} aria-hidden="true" />
            <HighlightedAutocompleteLabel
              label={`#${pullRequest.number}`}
              matchAnywhere
              query={query.trim()}
            />
          </span>
          <span className="compact-composer__mention-meta">
            {`${pullRequest.org}/${pullRequest.repo} · ${pullRequest.title}`}
          </span>
        </>,
        { title: pullRequest.title },
      );
    });
  }

  // Rebuilt every render, so a shrinking list cannot leave a scroll target
  // pointing at a row that is gone.
  optionRefs.current.length = optionCount;

  const popover = open ? (
    <div className="compact-composer__mention-list">
      {kind === "skills" && ensureSkillsLoaded ? (
        <SkillPickerHeader
          loading={sources?.skillLoading}
          onDismiss={() => {
            setDismissedKey(dismissKey);
            inputRef.current?.focus();
          }}
          onRefresh={() => ensureSkillsLoaded({ force: true })}
        />
      ) : null}
      {kind === "hash" && hasSeenHashPullRequests ? (
        <HashReferencePickerHeader
          numericOrder={hashNumericOrder}
          onChangeNumericOrder={setHashNumericOrder}
          onDismiss={() => {
            dismissPopover();
            inputRef.current?.focus();
          }}
        />
      ) : null}
      {kind === "skills" && optionCount === 0 ? (
        <p className="composer__skill-picker-empty" role="status">
          {sources?.skillLoading ? "Loading skills…" : sources?.skillError ? SKILLS_UNAVAILABLE : "No matching skills."}
        </p>
      ) : null}
      <div
        aria-label={label}
        className="compact-composer__mention-options"
        id={listboxId}
        role="listbox"
        aria-busy={kind === "skills" ? sources?.skillLoading : undefined}
      >
        {options}
      </div>
    </div>
  ) : null;
  const activeCommand =
    open && kind === "commands"
      ? commandOptions[activeOption] ?? commandOptions[0]
      : undefined;
  const leadingCommand = describeLeadingCommand({
    commands: commands.filter((command) => command.chip),
    draft,
    showHint: !(open && kind === "commands"),
    skillTokens,
  });

  return {
    activeCommandText: activeCommand
      ? `/${normalizeSlashCommandName(activeCommand.name)}`
      : undefined,
    activeOptionId: open ? optionId(activeOption) : undefined,
    commandChip: leadingCommand.chip,
    commandInlineHint: leadingCommand.hint,
    clear: () => {
      pendingProgrammaticChangeRef.current = undefined;
      setContent({ draft: "", skillTokens: [] });
      setActiveIndex(0);
      setDismissedKey(undefined);
      hashDismissal.clear();
    },
    draft,
    handleChange,
    handleKeyDown,
    inputRef,
    listboxId: open ? listboxId : undefined,
    onReferenceSelectionChange: () =>
      setReferenceSelectionRevision((revision) => revision + 1),
    onSkillChipPointerEnter: skillOriginCard.hoverAnchor,
    onSkillChipPointerLeave: skillOriginCard.leaveAnchor,
    open,
    originCard: skillOriginCard.cardNode,
    popover,
    restore: (previous) => {
      // Only if the operator has not started something new in the meantime;
      // their fresh text outranks a bounced message.
      setContent((current) =>
        current.draft.length > 0 || current.skillTokens.length > 0
          ? current
          : previous,
      );
    },
    // Chips minted before the catalog loaded learn whether their name is
    // shared as soon as it does; the draft's own state is untouched.
    skillTokens: applySkillOriginVisibility(skillTokens, skills),
    snapshot: content,
    text: serializeDraftWithSkillTokens(draft, skillTokens),
  };
}
