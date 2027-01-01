import { transcriptImagePreviewUrl } from "@pwragent/shared/transcript-image-sources";
import { codexAudioAttachmentLabel } from "@pwragent/shared/codex-audio";
import { mayContainLinearPastedImages } from "@pwragent/shared/linear-paste";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type {
  NavigationLaunchpadFileAttachment,
  NavigationLaunchpadImageAttachment,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { ChevronUpIcon, CloseIcon } from "../../icons";
import { formatExecutionModeLabel } from "../../lib/execution-mode";
import {
  normalizeImageFile,
  type ImageFallbackRequest,
  type ImageFallbackResponse,
} from "../../lib/image-normalization";
import {
  formatPastedImageAlt,
  formatPastedImageName,
  getComposerFilesFromDataTransfer,
  hasAnyFiles,
  getAnimationPreservingImageType,
  readFileAsImageDataUrl,
} from "./composer-image-files";
import { ComposerTiptapInput } from "./ComposerTiptapInput";
import { useDismissableMenu } from "./ComposerDropdown";
import { ModelSettingsPicker, type ModelSettingsPickerProps } from "./ModelSettingsPicker";
import { AccessPicker, type AccessPickerProps } from "./AccessPicker";
import {
  useComposerMentions,
  type ComposerMentionSources,
} from "./useComposerMentions";
import { isPlatformPrimaryAccel } from "../../lib/keyboard-accel";
import { usePreferSteer } from "../../lib/follow-up-behavior";
import {
  COMMAND_NEEDS_OWN_TURN,
  describeSendDelivery,
  resolveEnterDelivery,
  useSendDeliveryTooltip,
} from "./steer-shortcut";
import {
  hasLinearPastedImages,
  readLinearPastedImagesResponse,
  requestLinearPastedImages,
  type FetchLinearPastedImages,
} from "./linear-pasted-images";
import type { ComposerDraftStore } from "./useComposerDraftStore";
import { useComposerQuoteTarget } from "./composer-quote-targets";

export type CompactComposerAction = {
  disabled?: boolean;
  key: string;
  label: string;
  onSelect: () => void;
};

/**
 * The model pill on the strip: model, effort and speed, as every other
 * composer shows them. The card portals its panel out of the card, so it
 * is not clipped by the card's edges.
 */
export type CompactComposerModelSettings = Omit<ModelSettingsPickerProps, "size" | "id">;

/**
 * The access picker on the strip: the composer's shield and stepped level
 * bar, as a card-sized chip. The host supplies it only when its thread's
 * access can actually change, and routes every commit through the Full
 * Access gate (`useExecutionModeSelection`).
 */
export type CompactComposerAccess = Pick<
  AccessPickerProps,
  "backend" | "control" | "disabled" | "needsConfirmation" | "onCommit"
>;

/**
 * What the strip can change beyond the model pill (`modelSettings`) and the
 * host's plain actions: Access. It renders only when supplied, so a host
 * exposes exactly what its thread can actually change.
 */
export type CompactComposerSettingsMenu = {
  /**
   * Called when the settings menu or the access picker opens. Lazy on
   * purpose: a card the operator only reads must not pay for a backend
   * describe it never shows.
   */
  onOpen?: () => void;
  access?: CompactComposerAccess;
};

/** A queued message the host took back so the operator can edit it. */
export type CompactComposerDraftRestore = {
  id: number;
  draft: string;
  imageAttachments: NavigationLaunchpadImageAttachment[];
  fileAttachments: NavigationLaunchpadFileAttachment[];
};

export type CompactComposerProps = {
  preserveImageBytes?: boolean;
  busy?: boolean;
  /**
   * Whether a steer can reach the running turn at all. False turns the steer
   * chord off (and drops it from Queue's tooltip) rather than letting the
   * operator fire a steer that is guaranteed to bounce. Queue does not
   * depend on it.
   */
  canSteer?: boolean;
  canAttachLocalFiles?: boolean;
  disabled?: boolean;
  /** Extra class on the root, for a host that sizes the field differently. */
  className?: string;
  /** Shared draft store for a failed submission displaced by newer text. */
  draftStore?: ComposerDraftStore;
  draftScopeKey?: string;
  /**
   * Loads a message into the field, after anything already typed there, so
   * taking a queued message back never costs the operator a draft. Applied
   * once per `id`; the host clears it in `onDraftRestoreApplied`, so a
   * remount does not load it a second time.
   */
  draftRestore?: CompactComposerDraftRestore;
  onDraftRestoreApplied?: (id: number) => void;
  executionMode?: ThreadExecutionMode;
  /**
   * Downloads the images in text pasted from Linear. Without it, such a
   * paste stays plain text.
   */
  fetchLinearPastedImages?: FetchLinearPastedImages;
  /**
   * Whether the active model/runtime accepts image input. `undefined` keeps
   * the backward-compatible assumption that images are supported; only an
   * explicit `false` gates paste, drop, and send.
   */
  imagesSupported?: boolean;
  /** Absent for non-Codex composers. */
  codexAudioSupported?: boolean;
  /** Model/runtime label used in the image-capability feedback. */
  imagesUnsupportedLabel?: string;
  /**
   * Populations the `$` / `/` / `@` / `#` popovers pick from. Optional on
   * purpose: a host that supplies nothing keeps the trigger characters as
   * literal prose, so adopting this component never requires them.
   */
  mentionSources?: ComposerMentionSources;
  /** The model pill, leading the strip. Without it the strip has none. */
  modelSettings?: CompactComposerModelSettings;
  getPathForFile?: (file: File) => string;
  normalizeImageForUpload?: (
    request: ImageFallbackRequest,
  ) => Promise<ImageFallbackResponse>;
  onAttachmentError?: (message?: string) => void;
  onInterrupt?: () => void;
  /**
   * Resolve `false` to hand the text back to the input — a send that never
   * reached the backend must not cost the operator what they typed.
   */
  onSend: (
    text: string,
    images?: NavigationLaunchpadImageAttachment[],
    files?: NavigationLaunchpadFileAttachment[],
  ) => void | boolean | Promise<boolean | void>;
  /**
   * Delivers into the running turn. Follow-up behavior chooses whether this
   * or `onSend`, which queues, is primary. Same `false` contract as `onSend`.
   */
  onSteer?: (
    text: string,
    images?: NavigationLaunchpadImageAttachment[],
    files?: NavigationLaunchpadFileAttachment[],
  ) => void | boolean | Promise<boolean | void>;
  /**
   * Why a steer would fail right now, when the host knows. With Follow-up
   * behavior on Steer, the primary action then queues and its tooltip gives
   * the reason. On Queue, the accelerator still reaches `onSteer`, which
   * reports the refusal.
   */
  steerBlockedReason?: string;
  pastedImageMaxPatches?: number;
  placeholder?: string;
  /** The field's accessible name. Defaults to `Message <threadTitle>`. */
  label?: string;
  /** The primary button's idle text. Defaults to Send (Queue while busy). */
  sendLabel?: string;
  /** Rendered at the bottom of the settings chip's menu. */
  secondaryActions?: CompactComposerAction[];
  /** Access and the menu's open hook; see the type's doc comment. */
  settingsMenu?: CompactComposerSettingsMenu;
  threadTitle: string;
  /**
   * The thread this draft belongs to (`threadSummaryIdentityKey`). With it,
   * the Quote button on that thread's transcript adds to this draft.
   */
  quoteThreadKey?: string;
};

const MAX_COMPACT_COMPOSER_IMAGE_ATTACHMENTS = 5;
const MAX_COMPACT_COMPOSER_FILE_ATTACHMENTS = 20;

/**
 * Composer for surfaces with no vertical budget — currently the star map's
 * floating chat cards.
 *
 * This is deliberately NOT a variant of `Composer.tsx`. That component is
 * ~12,000 lines and needs the backend list, skills, directories,
 * launchpad state, and provider defaults that a floating card has no
 * access to. The two share a contract (send text, stop a running turn),
 * not an implementation.
 *
 * It does share the *input*: `ComposerTiptapInput` in markdown mode, the
 * same editor the full composer types into. A card that renders a fully
 * formatted transcript but takes replies through a plain textarea teaches
 * the operator that backticks and fences do not work here, which is the
 * opposite of true. The editor is not the expensive part of a card — each
 * one already mounts a whole `TranscriptList` — so cards mount it eagerly
 * rather than hydrating it on focus, which would cost a click and a caret
 * every time the operator moved between cards.
 *
 * Mentions and slash commands come from `useComposerMentions`, driven by
 * whatever populations the host can honestly supply through `mentionSources`.
 * Nothing about the pickers is re-implemented here: the triggers, ranking,
 * token minting and markdown serialization are the same modules the full
 * composer calls.
 *
 * Model and access render on a status strip below the field — a strip, not
 * ambient text inside the field, because the field scrolls at max height
 * and anything pinned inside it ends up painting over the draft. The model
 * pill (`ModelSettingsPicker`, the same control as the thread composer's)
 * leads it, then the access picker (`AccessPicker`, the composer's shield
 * and level bar), then a chip opening the host's secondary actions. The
 * strip stays one line: those on the left, Stop / Send pills on the right.
 */
export function CompactComposer(props: CompactComposerProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [imageAttachments, setImageAttachments] = useState<
    NavigationLaunchpadImageAttachment[]
  >([]);
  const [fileAttachments, setFileAttachments] = useState<
    NavigationLaunchpadFileAttachment[]
  >([]);
  const [normalizingImageBatches, setNormalizingImageBatches] = useState(0);
  // Which delivery is in flight, so the button names the one under way.
  const [sending, setSending] = useState<false | "send" | "steer">(false);
  const sendingRef = useRef(false);
  const normalizingImages = normalizingImageBatches > 0;
  const hasAttachments =
    imageAttachments.length > 0 || fileAttachments.length > 0;
  const mentionSources = useMemo<ComposerMentionSources | undefined>(() => {
    const sources = props.mentionSources;
    if (
      !hasAttachments
      || !sources?.commands?.some((command) => command.requiresNoAttachments)
    ) {
      return sources;
    }
    return {
      ...sources,
      commands: sources.commands.filter(
        (command) => !command.requiresNoAttachments,
      ),
    };
  }, [hasAttachments, props.mentionSources]);
  const mentions = useComposerMentions({
    disabled: props.disabled,
    sources: mentionSources,
  });
  useComposerQuoteTarget(props.quoteThreadKey, mentions.inputRef);
  const latestMentionSnapshotRef = useRef(mentions.snapshot);
  const latestImageAttachmentsRef = useRef(imageAttachments);
  const latestFileAttachmentsRef = useRef(fileAttachments);
  latestMentionSnapshotRef.current = mentions.snapshot;
  latestImageAttachmentsRef.current = imageAttachments;
  latestFileAttachmentsRef.current = fileAttachments;
  // A Linear download outlives the render that started it; the result
  // belongs only to the thread it was pasted into.
  const draftScopeKeyRef = useRef(props.draftScopeKey);
  draftScopeKeyRef.current = props.draftScopeKey;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Click-away and Escape close the menu, same hook as the composer
  // dropdowns. Without it the menu survives a click on the transcript
  // behind it and covers the conversation.
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const menuRef = useDismissableMenu<HTMLDivElement>(menuOpen, closeMenu);
  const {
    canAttachLocalFiles = true,
    getPathForFile,
    normalizeImageForUpload,
    onAttachmentError,
    onSend,
    onSteer,
    pastedImageMaxPatches,
    preserveImageBytes,
  } = props;
  const steerAvailable = Boolean(props.busy && onSteer);
  const canSteerNow = steerAvailable && props.canSteer !== false;
  const preferSteer = usePreferSteer();
  // A command runs only from the start of a prompt, so it takes its own turn.
  const steerBlockedReason = props.steerBlockedReason
    ?? (mentions.commandChip || mentions.activeCommandText ? COMMAND_NEEDS_OWN_TURN : undefined);
  const steerFirst = preferSteer === true && canSteerNow && !steerBlockedReason;
  const sendTooltip = useSendDeliveryTooltip(
    describeSendDelivery({
      canSteer: canSteerNow,
      preferSteer,
      steerFirst,
      steerBlockedReason: steerAvailable ? steerBlockedReason : undefined,
    }),
  );
  const imagesSupported = props.imagesSupported !== false;
  const imagesUnsupportedMessage = `${
    props.imagesUnsupportedLabel ?? "This mode"
  } doesn't support image attachments.`;
  // Image normalization is asynchronous. A model can change while it is in
  // flight, so completion must consult the live gate rather than the value
  // captured when the paste began.
  const imagesSupportedRef = useRef(imagesSupported);
  const imagesUnsupportedMessageRef = useRef(imagesUnsupportedMessage);
  imagesSupportedRef.current = imagesSupported;
  imagesUnsupportedMessageRef.current = imagesUnsupportedMessage;
  // Several cards can be open at once and the editor puts this on a DOM
  // `id`; a shared literal would give the map duplicate ids.
  const inputId = `compact-composer-${useId()}`;

  const settings = props.settingsMenu;
  const settingsOnOpen = settings?.onOpen;

  const access = settings?.access;
  // Without a picker, the thread's access is a readout on the strip.
  const accessReadout = !access && props.executionMode
    ? formatExecutionModeLabel(props.executionMode)
    : undefined;

  const send = useCallback(async (
    commandText?: string,
    delivery: "send" | "steer" = "send",
  ) => {
    if (sendingRef.current || props.disabled) return;
    const steerWith = delivery === "steer" ? onSteer : undefined;
    const deliver = steerWith ?? onSend;
    // The serialized text, not the plain draft: a mention chip is
    // zero-width until this splices its markdown back in.
    const text = (commandText ?? mentions.text).trim();
    if (
      (!text && imageAttachments.length === 0 && fileAttachments.length === 0)
      || normalizingImages
    ) return;
    if (!imagesSupported && imageAttachments.length > 0) {
      onAttachmentError?.(imagesUnsupportedMessage);
      return;
    }
    // Clear optimistically so the input frees up immediately, then put the
    // draft back — chips and all — if the send turned out to fail.
    const previous = mentions.snapshot;
    const previousImages = imageAttachments;
    const previousFiles = fileAttachments;
    sendingRef.current = true;
    setSending(steerWith ? "steer" : "send");
    mentions.clear();
    setImageAttachments([]);
    setFileAttachments([]);
    latestMentionSnapshotRef.current = { draft: "", skillTokens: [] };
    latestImageAttachmentsRef.current = [];
    latestFileAttachmentsRef.current = [];
    try {
      const delivered = await (
        previousImages.length > 0 || previousFiles.length > 0
          ? deliver(text, previousImages, previousFiles)
          : deliver(text)
      );
      if (delivered === false) {
        const currentMentionSnapshot = latestMentionSnapshotRef.current;
        const hasNewerDraft =
          currentMentionSnapshot.draft.trim().length > 0
          || currentMentionSnapshot.skillTokens.length > 0
          || latestImageAttachmentsRef.current.length > 0
          || latestFileAttachmentsRef.current.length > 0;
        if (hasNewerDraft) {
          if (props.draftStore && props.draftScopeKey) {
            props.draftStore.pushDraft(
              props.draftScopeKey,
              {
                draft: previous.draft,
                imageAttachments: previousImages,
                fileAttachments: previousFiles,
                skillTokens: previous.skillTokens,
              },
            );
          }
        } else {
          mentions.restore(previous);
          setImageAttachments(previousImages);
          setFileAttachments(previousFiles);
          latestMentionSnapshotRef.current = previous;
          latestImageAttachmentsRef.current = previousImages;
          latestFileAttachmentsRef.current = previousFiles;
        }
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [
    fileAttachments,
    imageAttachments,
    imagesSupported,
    imagesUnsupportedMessage,
    mentions,
    normalizingImages,
    onAttachmentError,
    onSend,
    onSteer,
    props.disabled,
    props.draftScopeKey,
    props.draftStore,
  ]);

  const appliedDraftRestoreIdRef = useRef<number | undefined>(undefined);
  const { draftRestore, onDraftRestoreApplied } = props;
  useEffect(() => {
    if (!draftRestore || appliedDraftRestoreIdRef.current === draftRestore.id) {
      return;
    }
    appliedDraftRestoreIdRef.current = draftRestore.id;
    const current = latestMentionSnapshotRef.current;
    const keepCurrent = current.draft.trim().length > 0;
    const next = {
      draft: keepCurrent
        ? `${current.draft.trimEnd()}\n\n${draftRestore.draft}`
        : draftRestore.draft,
      skillTokens: keepCurrent ? current.skillTokens : [],
    };
    const images = [
      ...latestImageAttachmentsRef.current,
      ...draftRestore.imageAttachments,
    ];
    const files = [
      ...latestFileAttachmentsRef.current,
      ...draftRestore.fileAttachments,
    ];
    mentions.clear();
    mentions.restore(next);
    setImageAttachments(images);
    setFileAttachments(files);
    latestMentionSnapshotRef.current = next;
    latestImageAttachmentsRef.current = images;
    latestFileAttachmentsRef.current = files;
    onDraftRestoreApplied?.(draftRestore.id);
    requestAnimationFrame(() => mentions.inputRef.current?.focus());
  }, [draftRestore, mentions, onDraftRestoreApplied]);

  useEffect(() => {
    if (!imagesSupported && imageAttachments.length > 0) {
      onAttachmentError?.(imagesUnsupportedMessage);
    }
  }, [
    imageAttachments.length,
    imagesSupported,
    imagesUnsupportedMessage,
    onAttachmentError,
  ]);

  const attachImages = useCallback(
    (pastedImages: ReturnType<typeof getComposerFilesFromDataTransfer>["images"]) => {
      if (pastedImages.length === 0) return;
      if (!imagesSupported) {
        onAttachmentError?.(imagesUnsupportedMessage);
        return;
      }
      const remaining =
        MAX_COMPACT_COMPOSER_IMAGE_ATTACHMENTS - imageAttachments.length;
      if (remaining <= 0) {
        onAttachmentError?.(
          `You can attach up to ${MAX_COMPACT_COMPOSER_IMAGE_ATTACHMENTS} images per message.`,
        );
        return;
      }
      const accepted = pastedImages.slice(0, remaining);
      if (accepted.length < pastedImages.length) {
        onAttachmentError?.(
          `You can attach up to ${MAX_COMPACT_COMPOSER_IMAGE_ATTACHMENTS} images per message.`,
        );
      }

      setNormalizingImageBatches((current) => current + 1);
      void Promise.all(
        accepted.map(async ({ file, type }, index) => {
          const fallbackName = formatPastedImageName(type, index);
          const preservedType = await getAnimationPreservingImageType(file, type);
          if (preservedType) {
            return {
              id: `pasted-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
              name: file.name || fallbackName,
              size: file.size,
              type: preservedType,
              url: await readFileAsImageDataUrl(file, preservedType),
            };
          }

          const normalized = await normalizeImageFile(file, {
            preserveOriginalIfLarger: preserveImageBytes,
            fallback: normalizeImageForUpload,
            maxPatchCount: pastedImageMaxPatches,
            sourceMimeType: type,
          });
          return {
            height: normalized.height,
            id: `pasted-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
            name: file.name || fallbackName,
            size: normalized.size,
            type: normalized.mimeType,
            url: normalized.dataUrl,
            width: normalized.width,
          };
        }),
      )
        .then((attachments) => {
          if (!imagesSupportedRef.current) {
            onAttachmentError?.(imagesUnsupportedMessageRef.current);
            return;
          }
          setImageAttachments((current) => [
            ...current,
            ...attachments.filter(
              (attachment) =>
                !current.some((existing) => existing.url === attachment.url),
            ),
          ].slice(0, MAX_COMPACT_COMPOSER_IMAGE_ATTACHMENTS));
        })
        .catch((error: unknown) => {
          onAttachmentError?.(
            error instanceof Error
              ? error.message
              : "The pasted image could not be read.",
          );
        })
        .finally(() => {
          setNormalizingImageBatches((current) => Math.max(0, current - 1));
        });
    },
    [
      imageAttachments.length,
      imagesSupported,
      imagesUnsupportedMessage,
      normalizeImageForUpload,
      onAttachmentError,
      pastedImageMaxPatches,
      preserveImageBytes,
    ],
  );

  const attachLocalFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      if (!canAttachLocalFiles) {
        onAttachmentError?.(
          "Local files cannot be attached to a thread on another instance.",
        );
        return;
      }

      const knownPaths = new Set(
        fileAttachments.map((attachment) => attachment.path),
      );
      const resolved: NavigationLaunchpadFileAttachment[] = [];
      let unresolved = 0;
      for (const file of files) {
        const path = getPathForFile?.(file) ?? "";
        if (!path) {
          unresolved += 1;
          continue;
        }
        if (knownPaths.has(path)) continue;
        knownPaths.add(path);
        resolved.push({
          id: `${path}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
          label: file.name || path.split(/[\\/]/).pop() || path,
          path,
        });
      }
      if (unresolved > 0) {
        onAttachmentError?.(
          "Could not resolve a local path for the pasted file.",
        );
      }
      if (resolved.length === 0) return;

      const remaining =
        MAX_COMPACT_COMPOSER_FILE_ATTACHMENTS - fileAttachments.length;
      if (resolved.length > remaining) {
        onAttachmentError?.(
          `You can attach up to ${MAX_COMPACT_COMPOSER_FILE_ATTACHMENTS} files per message.`,
        );
      }
      setFileAttachments((current) => [
        ...current,
        ...resolved.slice(0, Math.max(0, remaining)),
      ]);
    },
    [
      canAttachLocalFiles,
      fileAttachments,
      getPathForFile,
      onAttachmentError,
    ],
  );

  const attachTransferredFiles = useCallback(
    (dataTransfer: DataTransfer): boolean => {
      const { images, files } = getComposerFilesFromDataTransfer(dataTransfer);
      if (images.length === 0 && files.length === 0) return false;
      onAttachmentError?.(undefined);
      attachLocalFiles(files);
      attachImages(images);
      return true;
    },
    [attachImages, attachLocalFiles, onAttachmentError],
  );

  // Read at the end of a download, which a re-render may have outlived.
  const attachImagesRef = useRef(attachImages);
  attachImagesRef.current = attachImages;
  const fetchLinearPastedImages = props.fetchLinearPastedImages;
  const attachLinearPastedImages = useCallback(
    async (text: string): Promise<void> => {
      if (!fetchLinearPastedImages || !imagesSupported || !hasLinearPastedImages(text)) {
        return;
      }
      const scopeKey = draftScopeKeyRef.current;
      // Hold Send while they download, as a pasted screenshot does while it
      // resizes; `attachImages` takes over the hold before this releases it.
      setNormalizingImageBatches((current) => current + 1);
      try {
        const response = await requestLinearPastedImages(fetchLinearPastedImages, text);
        if (!mountedRef.current || draftScopeKeyRef.current !== scopeKey) return;
        const outcome = readLinearPastedImagesResponse(response);
        if (!outcome) return;
        if (outcome.notice) {
          onAttachmentError?.(`${outcome.notice.title}. ${outcome.notice.message}`);
        }
        attachImagesRef.current(outcome.files);
      } finally {
        if (mountedRef.current) {
          setNormalizingImageBatches((current) => Math.max(0, current - 1));
        }
      }
    },
    [fetchLinearPastedImages, imagesSupported, onAttachmentError],
  );

  // A disabled composer takes no attachments, as its editor takes no text.
  // One that did let a screenshot arrive mid-send, and a failed send then
  // treated it as a newer draft and dropped what the operator had typed.
  const disabled = props.disabled;
  const onPaste = useCallback(
    (event: ClipboardEvent<HTMLElement>) => {
      if (disabled) {
        event.preventDefault();
        return;
      }
      if (attachTransferredFiles(event.clipboardData)) {
        event.preventDefault();
        return;
      }
      const text = event.clipboardData.getData("text/plain");
      if (mayContainLinearPastedImages(text)) {
        // The text pastes as usual; its images follow once they download.
        void attachLinearPastedImages(text);
      }
    },
    [attachLinearPastedImages, attachTransferredFiles, disabled],
  );

  const onDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!hasAnyFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = disabled ? "none" : "copy";
  }, [disabled]);

  const onDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (disabled) {
        // Still claimed, so the window never navigates to the dropped file.
        if (hasAnyFiles(event.dataTransfer)) event.preventDefault();
        return;
      }
      if (attachTransferredFiles(event.dataTransfer)) {
        event.preventDefault();
      }
    },
    [attachTransferredFiles, disabled],
  );

  // The editor forwards the keys it does not claim itself: Enter without
  // Shift or Alt (both of which insert a newline), the arrows, and anything
  // it has no binding for — Escape and Tab among them.
  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        (event as { isComposing?: boolean }).isComposing
        || event.nativeEvent?.isComposing
        || event.keyCode === 229
      ) {
        return;
      }
      if (
        event.key === "Enter"
        && !event.shiftKey
        && !event.altKey
        && !event.metaKey
        && !event.ctrlKey
        && mentions.activeCommandText
      ) {
        // Enter runs the highlighted command in one step, matching the main
        // composer. Tab and pointer selection still flow through the mention
        // hook below and insert the command for further editing.
        event.preventDefault();
        void send(mentions.activeCommandText);
        return;
      }
      // An open mention popover claims the arrows, Enter, Tab, and Escape
      // before the send path sees them.
      if (mentions.handleKeyDown(event)) return;
      if (event.key !== "Enter") return;
      const accel = isPlatformPrimaryAccel(event);
      // Any other modified Enter (Ctrl on macOS, the Windows key elsewhere)
      // stays inert rather than reading as a plain send.
      if ((event.metaKey || event.ctrlKey) && !accel) return;
      // The button checks this too. A disabled `<textarea>` used to swallow
      // the keydown for us; the editor only stops taking new text, and still
      // forwards Enter from a field that was focused before it was disabled.
      if (sendingRef.current) {
        event.preventDefault();
        return;
      }
      if (props.disabled) return;
      event.preventDefault();
      // With no running turn to steer into, either key is an ordinary send.
      // On Queue, the accelerator does nothing in a turn that cannot take a
      // steer, rather than quietly queueing. On Steer, it always queues.
      const delivery = resolveEnterDelivery({
        accel,
        canSteer: steerFirst,
        preferSteer,
      });
      if (delivery === "steer" && steerAvailable) {
        if (canSteerNow) void send(undefined, "steer");
        return;
      }
      void send();
    },
    [canSteerNow, mentions, preferSteer, props.disabled, send, steerAvailable, steerFirst],
  );

  const toggleMenu = useCallback(() => {
    if (!menuOpen) settingsOnOpen?.();
    setMenuOpen(!menuOpen);
  }, [menuOpen, settingsOnOpen]);

  const sendDisabled =
    props.disabled
    || sending !== false
    || normalizingImages
    || (!imagesSupported && imageAttachments.length > 0)
    || (
      mentions.text.trim().length === 0
      && imageAttachments.length === 0
      && fileAttachments.length === 0
    );

  const actions = props.secondaryActions ?? [];
  const hasMenu = actions.length > 0;

  // Built only while the menu is open: this component re-renders per
  // keystroke, and a closed menu must not cost an element tree per key.
  const menuBody = (): ReactNode =>
    actions.map((action) => (
      <button
        className="compact-composer__menu-item"
        disabled={action.disabled}
        key={action.key}
        onClick={() => {
          closeMenu();
          action.onSelect();
        }}
        role="menuitem"
        type="button"
      >
        {action.label}
      </button>
    ));

  const accessReadoutNode = accessReadout ? (
    props.executionMode === "full-access" ? (
      <span className="compact-composer__danger-pill">{accessReadout}</span>
    ) : (
      <span className="compact-composer__chip-segment">{accessReadout}</span>
    )
  ) : null;

  return (
    <div className={["compact-composer", props.className].filter(Boolean).join(" ")}>
      <div className="compact-composer__field">
        <ComposerTiptapInput
          ref={mentions.inputRef}
          ariaActiveDescendant={mentions.activeOptionId}
          ariaControls={mentions.listboxId}
          ariaExpanded={mentions.open}
          commandChip={mentions.commandChip}
          inlineHint={mentions.commandInlineHint}
          disabled={props.disabled}
          id={inputId}
          label={props.label ?? `Message ${props.threadTitle}`}
          markdownConversion
          onChange={mentions.handleChange}
          onDragOver={onDragOver}
          onDrop={onDrop}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onReferenceSelectionChange={mentions.onReferenceSelectionChange}
          onSkillChipPointerEnter={mentions.onSkillChipPointerEnter}
          onSkillChipPointerLeave={mentions.onSkillChipPointerLeave}
          placeholder={props.placeholder ?? "Reply…"}
          skillTokens={mentions.skillTokens}
          value={mentions.draft}
        />
        {/* Inside the field, not portalled to the body: on the star map
            that is what keeps the list within `.star-map-chat-card`, the
            selector every camera-gesture guard tests against. */}
        {mentions.popover}
        {mentions.originCard}
      </div>

      {imageAttachments.length > 0 ? (
        <div
          aria-label="Pasted images"
          className="compact-composer__attachments"
          role="group"
        >
          {imageAttachments.map((attachment, index) => (
            <div className="compact-composer__attachment" key={attachment.id}>
              <img
                alt={formatPastedImageAlt(attachment, index)}
                className="compact-composer__attachment-preview"
                src={transcriptImagePreviewUrl(attachment.url)}
              />
              <button
                aria-label={`Remove ${attachment.name}`}
                className="compact-composer__attachment-remove"
                onClick={() => {
                  setImageAttachments((current) =>
                    current.filter((candidate) => candidate.id !== attachment.id),
                  );
                }}
                type="button"
              >
                <CloseIcon aria-hidden="true" size={10} />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {fileAttachments.length > 0 ? (
        <div
          aria-label="Attached files"
          className="compact-composer__files"
          role="group"
        >
          {fileAttachments.map((attachment) => (
            <span className="compact-composer__file" key={attachment.id}>
              <span className="compact-composer__file-label">
                {attachment.label}
                {props.codexAudioSupported !== undefined && codexAudioAttachmentLabel(
                  attachment.label, attachment.originalInput?.mimeType, props.codexAudioSupported,
                )}
              </span>
              <button
                aria-label={`Remove ${attachment.label}`}
                className="compact-composer__file-remove"
                onClick={() => {
                  setFileAttachments((current) =>
                    current.filter((candidate) => candidate.id !== attachment.id),
                  );
                }}
                type="button"
              >
                <CloseIcon aria-hidden="true" size={9} />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <div className="compact-composer__strip">
        {props.modelSettings ? (
          <div
            className="compact-composer__model"
            // The pill's panel portals out of the card's DOM but not out of
            // its React tree. On the Star Map the card's ancestors handle
            // pointerdown (canvas pan, marquee) and keydown (Escape drops
            // the selection), and the panel sits outside every container
            // `shouldStartCanvasPan` tests for, so a drag on the effort bar
            // would pan the map under it. Input from the panel stops here;
            // the pill's own input still reaches the card, which raises it.
            onKeyDown={(event) => {
              if (!event.currentTarget.contains(event.target as Node)) event.stopPropagation();
            }}
            onPointerDown={(event) => {
              if (!event.currentTarget.contains(event.target as Node)) event.stopPropagation();
            }}
          >
            <ModelSettingsPicker {...props.modelSettings} size="card" />
          </div>
        ) : null}
        {access ? (
          <div
            className="compact-composer__access"
            // The picker's panel portals out of the card's DOM but not out
            // of its React tree; input from it stops here, as the model
            // pill's does, so a drag on the level bar never pans the map.
            onKeyDown={(event) => {
              if (!event.currentTarget.contains(event.target as Node)) event.stopPropagation();
            }}
            onPointerDown={(event) => {
              if (!event.currentTarget.contains(event.target as Node)) event.stopPropagation();
            }}
          >
            <AccessPicker
              {...access}
              scope="this thread"
              size="card"
              onOpenChange={(open) => {
                if (open) settingsOnOpen?.();
              }}
            />
          </div>
        ) : accessReadoutNode ? (
          // No picker (the host cannot change this thread's access), so
          // the access is plain readable text, with no interactive affordance.
          <span
            aria-label={`Access: ${accessReadout}`}
            className="compact-composer__chip compact-composer__chip--static"
            role="img"
          >
            {accessReadoutNode}
          </span>
        ) : null}
        {hasMenu ? (
          <div className="compact-composer__menu" ref={menuRef}>
            <button
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              aria-label="Thread settings"
              className={[
                "compact-composer__chip",
                "tooltip-target",
                menuOpen ? "is-open" : "",
              ].filter(Boolean).join(" ")}
              data-tooltip={menuOpen ? undefined : "Thread settings"}
              onClick={toggleMenu}
              type="button"
            >
              <span aria-hidden="true">⋯</span>
              <span
                aria-hidden="true"
                className="compact-composer__chip-chevron"
              >
                <ChevronUpIcon size={10} />
              </span>
            </button>
            {/* Same in-card anchoring rule as the mention popover above. */}
            {menuOpen ? (
              <div
                aria-label="Thread settings"
                className="compact-composer__menu-list"
                role="menu"
              >
                {menuBody()}
              </div>
            ) : null}
          </div>
        ) : null}

        <span className="compact-composer__spacer" />

        {props.busy && props.onInterrupt ? (
          <button
            className="compact-composer__stop"
            onClick={props.onInterrupt}
            type="button"
          >
            Stop
          </button>
        ) : null}
        {/* A live turn never leaves Stop as the only control: the primary
            action queues behind it or steers into it, and the tooltip names
            the key for the other one. */}
        <button
          {...sendTooltip.buttonProps}
          className="compact-composer__send"
          disabled={sendDisabled}
          onClick={() => void send(undefined, steerFirst ? "steer" : "send")}
          type="button"
        >
          {sending === "steer"
            ? "Steering…"
            : sending === "send"
              ? "Sending…"
              : props.busy
                ? steerFirst ? "Steer" : "Queue"
                : props.sendLabel ?? "Send"}
        </button>
        {sendTooltip.tooltipNode}
      </div>
    </div>
  );
}
