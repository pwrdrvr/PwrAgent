import {
  type ClipboardEvent,
  type DragEvent,
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadLinkSource } from "../../lib/thread-links";
import { normalizeImageFile } from "../../lib/image-normalization";
import { CloseIcon } from "../../icons";
import {
  formatPastedImageAlt,
  formatPastedImageName,
  getAnimationPreservingImageType,
  getImageFilesFromDataTransfer,
  hasAnyFiles,
  readFileAsImageDataUrl,
} from "../composer/composer-image-files";
import { isAnswerSubmitKey } from "./freeform-answer-keys";
import { presentPendingRequestSubAgent } from "@pwragent/shared/pending-approval-model";
import { PendingRequestSubAgentLine } from "./PendingRequestSubAgentLine";
import {
  questionnaireHotkey,
  questionnaireHotkeyFocusAllowed,
  questionnaireHotkeyIndex,
} from "./questionnaire-hotkeys";
import {
  addQuestionnaireImages,
  answerQuestionnaireOption,
  answerQuestionnaireOptionAndAdvance,
  answerQuestionnaireText,
  canAdvanceQuestionnaire,
  canSubmitQuestionnaire,
  goToNextQuestion,
  goToPreviousQuestion,
  MAX_QUESTIONNAIRE_IMAGES,
  questionnaireImageCapacity,
  questionnaireOptionsBlockedByScreenshots,
  questionnaireQuestionImages,
  removeQuestionnaireImage,
  toggleQuestionnaireOption,
  type PendingQuestionnaireImage,
  type PendingQuestionnaireOption,
  type PendingQuestionnaireState,
} from "@pwragent/shared/questionnaire";

type PendingQuestionnaireProps = {
  busy?: boolean;
  /** Opens a Codex worker's transcript from the line naming the sub-agent that asked. */
  desktopApi?: Pick<DesktopApi, "openSubAgentTranscriptWindow">;
  threadLinkSource?: ThreadLinkSource;
  state: PendingQuestionnaireState;
  onChange: (state: PendingQuestionnaireState) => void;
  onSubmit: (state: PendingQuestionnaireState) => Promise<void> | void;
  /**
   * Apply a change to the request's current state rather than to the state
   * this card last rendered. A screenshot finishes preparing after the paste,
   * and a whole-state replacement built from an older render drops whatever
   * landed in between, such as a second screenshot.
   */
  onUpdate?: (
    requestId: string,
    updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState,
  ) => void;
  /**
   * Why screenshots cannot ride on this answer, such as an owner on an older
   * build. Pasting one then says so instead of attaching it.
   */
  imagesUnavailableReason?: string;
  normalizeImageForUpload?: DesktopApi["normalizeImageForUpload"];
};

type PreparedImage = Omit<PendingQuestionnaireImage, "questionId">;

let nextQuestionnaireImageId = 0;

/** Shrink a pasted screenshot as the composer does, keeping animation. */
async function prepareQuestionnaireImage(
  file: File,
  type: string,
  index: number,
  fallback: DesktopApi["normalizeImageForUpload"] | undefined,
): Promise<PreparedImage> {
  const fallbackName = formatPastedImageName(type, index);
  const id = `questionnaire-image-${(nextQuestionnaireImageId += 1)}`;
  const preservedType = await getAnimationPreservingImageType(file, type);
  if (preservedType) {
    return {
      id,
      name: file.name || fallbackName,
      mimeType: preservedType,
      dataUrl: await readFileAsImageDataUrl(file, preservedType),
    };
  }
  const normalized = await normalizeImageFile(file, {
    fallback,
    sourceMimeType: type,
  });
  const baseName = (file.name || fallbackName).replace(/\.[^.]*$/u, "") || "pasted-image";
  const extension = normalized.mimeType === "image/jpeg" ? "jpg" : normalized.mimeType.split("/")[1] || "png";
  return {
    id,
    name: `${baseName}.${extension}`,
    mimeType: normalized.mimeType,
    dataUrl: normalized.dataUrl,
  };
}

const FREEFORM_MAX_ROWS = 4;
const FREEFORM_FALLBACK_LINE_HEIGHT = 19;

export function resizeFreeformTextarea(element: HTMLTextAreaElement | null): void {
  if (!element) {
    return;
  }
  element.style.height = "auto";

  const computed = window.getComputedStyle(element);
  const rawLineHeight = Number.parseFloat(computed.lineHeight);
  const fontSize = Number.parseFloat(computed.fontSize) || 13;
  const lineHeight =
    Number.isFinite(rawLineHeight) && rawLineHeight > 0
      ? computed.lineHeight.endsWith("px")
        ? rawLineHeight
        : rawLineHeight * fontSize
      : FREEFORM_FALLBACK_LINE_HEIGHT;
  const paddingTop = Number.parseFloat(computed.paddingTop) || 0;
  const paddingBottom = Number.parseFloat(computed.paddingBottom) || 0;
  const borderTop = Number.parseFloat(computed.borderTopWidth) || 0;
  const borderBottom = Number.parseFloat(computed.borderBottomWidth) || 0;
  const maxHeight =
    lineHeight * FREEFORM_MAX_ROWS + paddingTop + paddingBottom + borderTop + borderBottom;
  const nextHeight = Math.min(element.scrollHeight, maxHeight);

  element.style.height = `${nextHeight}px`;
  element.style.overflowY = element.scrollHeight > maxHeight ? "auto" : "hidden";
}

export function PendingQuestionnaire(props: PendingQuestionnaireProps) {
  const subAgent = useMemo(() => presentPendingRequestSubAgent(props.state.subAgent), [props.state.subAgent]);
  const question = props.state.questions[props.state.currentIndex];
  const answer = props.state.answers[props.state.currentIndex];
  const promptRef = useRef<HTMLHeadingElement>(null);
  const focusAfterAdvance = useRef<{ requestId: string; index: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const target = focusAfterAdvance.current;
    if (target?.requestId === props.state.requestId && target.index === props.state.currentIndex) {
      promptRef.current?.focus();
    }
    focusAfterAdvance.current = undefined;
  }, [props.state.requestId, props.state.currentIndex]);
  const freeformRef = useRef<HTMLTextAreaElement | null>(null);
  // Both belong to the question the images were pasted into, which need not
  // be the one showing by the time they are ready.
  const [preparingByQuestion, setPreparingByQuestion] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [imageError, setImageError] = useState<{ questionId: string; message: string }>();
  // Without onUpdate, images finishing after the paste apply to the state
  // the card has rendered by then, not the state they were pasted into.
  const latestStateRef = useRef(props.state);
  latestStateRef.current = props.state;
  const textAnswer = answer?.kind === "text"
    ? answer.value
    : answer?.kind === "multi" ? answer.text : "";

  useLayoutEffect(() => {
    resizeFreeformTextarea(freeformRef.current);
  }, [textAnswer, props.state.currentIndex, question?.allowFreeform]);

  if (!question) {
    return null;
  }

  const isLastQuestion = props.state.currentIndex === props.state.questions.length - 1;
  let preparingImageCount = 0;
  for (const count of preparingByQuestion.values()) preparingImageCount += count;
  // Moving on or sending waits for every image; the placeholder shows only
  // under the question an image is joining.
  const preparingImages = preparingImageCount > 0;
  const preparingHere = (preparingByQuestion.get(question.id) ?? 0) > 0;
  const currentImageError = imageError?.questionId === question.id ? imageError.message : undefined;
  const canMoveNext = canAdvanceQuestionnaire(props.state) && !preparingImages;
  const canSubmit = canSubmitQuestionnaire(props.state) && !preparingImages;
  const questionImages = questionnaireQuestionImages(props.state);
  const optionsBlockedByScreenshots = questionnaireOptionsBlockedByScreenshots(props.state);
  const sendsOnChoice = isLastQuestion && !question.multiSelect;

  const change = (
    updater: (state: PendingQuestionnaireState) => PendingQuestionnaireState,
  ) => {
    if (props.onUpdate) {
      props.onUpdate(props.state.requestId, updater);
      return;
    }
    props.onChange(updater(props.state));
  };

  const submitOrAdvance = () => {
    if (props.busy) return;
    if (isLastQuestion) {
      if (canSubmit) void props.onSubmit(props.state);
      return;
    }
    if (canMoveNext) change(goToNextQuestion);
  };

  /** Returns whether the transfer carried images, so the caller keeps them out of the text. */
  const attachTransferredImages = (dataTransfer: DataTransfer): boolean => {
    const files = getImageFilesFromDataTransfer(dataTransfer);
    if (files.length === 0) return false;
    const questionId = question.id;
    if (props.imagesUnavailableReason) {
      setImageError({ questionId, message: props.imagesUnavailableReason });
      return true;
    }
    const capacity = questionnaireImageCapacity(props.state) - preparingImageCount;
    const accepted = files.slice(0, Math.max(0, capacity));
    setImageError(
      accepted.length < files.length
        ? { questionId, message: `You can attach up to ${MAX_QUESTIONNAIRE_IMAGES} screenshots.` }
        : undefined,
    );
    if (accepted.length === 0) return true;

    const requestId = props.state.requestId;
    const startIndex = (props.state.images?.length ?? 0) + preparingImageCount;
    const adjustPreparing = (delta: number) => {
      setPreparingByQuestion((current) => {
        const next = new Map(current);
        const count = Math.max(0, (next.get(questionId) ?? 0) + delta);
        if (count === 0) next.delete(questionId);
        else next.set(questionId, count);
        return next;
      });
    };
    adjustPreparing(accepted.length);
    void Promise.all(
      accepted.map(async ({ file, type }, index) =>
        await prepareQuestionnaireImage(
          file,
          type,
          startIndex + index,
          props.normalizeImageForUpload,
        )
      ),
    )
      .then((images) => {
        if (props.onUpdate) {
          // Keyed by request: once it is answered or replaced, they land nowhere.
          props.onUpdate(requestId, (current) => addQuestionnaireImages(current, questionId, images));
          return;
        }
        const current = latestStateRef.current;
        // The card moved on to another request; these belong to none of it.
        if (current.requestId !== requestId) return;
        props.onChange(addQuestionnaireImages(current, questionId, images));
      })
      .catch((error: unknown) => {
        setImageError({
          questionId,
          message: error instanceof Error ? error.message : "The screenshot could not be read.",
        });
      })
      .finally(() => {
        adjustPreparing(-accepted.length);
      });
    return true;
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (attachTransferredImages(event.clipboardData)) {
      event.preventDefault();
    }
  };

  const onDragOver = (event: DragEvent<HTMLTextAreaElement>) => {
    if (!hasAnyFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onDrop = (event: DragEvent<HTMLTextAreaElement>) => {
    if (attachTransferredImages(event.dataTransfer)) {
      event.preventDefault();
    }
  };

  return (
    <div className="transcript-questionnaire" role="group" aria-label="Pending input">
      <div className="transcript-questionnaire__header">
        <span className="chip chip--mode">
          Input needed
        </span>
        <span className="transcript-message__time">
          Question {props.state.currentIndex + 1} of {props.state.questions.length}
        </span>
      </div>
      {subAgent ? (
        <PendingRequestSubAgentLine
          desktopApi={props.desktopApi}
          subAgent={subAgent}
          threadLinkSource={props.threadLinkSource}
        />
      ) : null}

      <div className="transcript-questionnaire__prompt">
        {question.header ? <p className="eyebrow">{question.header}</p> : null}
        <h3 ref={promptRef} tabIndex={-1}>{question.question}</h3>
        {question.multiSelect ? (
          <p className="transcript-questionnaire__hint">Choose any that apply.</p>
        ) : null}
      </div>

      {question.options.length > 0 ? (
        <QuestionnaireOptions
          key={JSON.stringify([props.state.requestId, question.id])}
          options={question.options}
          answer={answer}
          blockedByScreenshots={optionsBlockedByScreenshots}
          disabled={Boolean(props.busy || optionsBlockedByScreenshots
            || (question.otherAnswerExclusive && preparingHere) || (sendsOnChoice && preparingImages))}
          onChoose={(optionKey) => {
            // A multi-select answer is done only when the operator
            // says so, so a choice never moves on by itself.
            if (question.multiSelect) {
              change((current) => toggleQuestionnaireOption(current, optionKey));
              return;
            }
            if (isLastQuestion) {
              const answered = answerQuestionnaireOption(props.state, optionKey);
              if (answered !== props.state) void props.onSubmit(answered);
              return;
            }

            focusAfterAdvance.current = { requestId: props.state.requestId, index: props.state.currentIndex + 1 };
            change((current) => answerQuestionnaireOptionAndAdvance(current, optionKey));
          }}
        />
      ) : null}

      {question.allowFreeform ? (
        <div className="transcript-questionnaire__freeform-field">
          <label className="transcript-questionnaire__freeform">
            <span>Other answer</span>
            <textarea
              ref={freeformRef}
              value={textAnswer}
              disabled={props.busy}
              rows={1}
              onChange={(event) => {
                resizeFreeformTextarea(event.currentTarget);
                const value = event.target.value;
                change((current) => answerQuestionnaireText(current, value));
              }}
              onKeyDown={(event) => {
                if (!isAnswerSubmitKey(event)) return;
                // Enter sends, as it does from the composer; Shift+Enter
                // keeps the newline.
                event.preventDefault();
                submitOrAdvance();
              }}
              onPaste={onPaste}
              onDragOver={onDragOver}
              onDrop={onDrop}
            />
          </label>
          {questionImages.length > 0 || preparingHere ? (
            <div
              aria-busy={preparingHere || undefined}
              aria-label="Screenshots"
              className="transcript-questionnaire__images"
              role="group"
            >
              {questionImages.map((image, index) => (
                <div className="transcript-questionnaire__image" key={image.id}>
                  <img
                    alt={formatPastedImageAlt(image, index)}
                    className="transcript-questionnaire__image-preview"
                    src={image.dataUrl}
                  />
                  <button
                    aria-label={`Remove ${image.name}`}
                    className="transcript-questionnaire__image-remove"
                    disabled={props.busy}
                    type="button"
                    onClick={() => {
                      // A limit or read error is about the set being changed.
                      setImageError(undefined);
                      change((current) => removeQuestionnaireImage(current, image.id));
                    }}
                  >
                    <CloseIcon aria-hidden="true" size={10} />
                  </button>
                </div>
              ))}
              {preparingHere ? (
                <span
                  aria-label="Preparing screenshot"
                  className="transcript-questionnaire__image transcript-questionnaire__image--pending"
                  role="img"
                />
              ) : null}
            </div>
          ) : null}
          {currentImageError ? (
            <p className="transcript-questionnaire__image-error" role="alert">
              {currentImageError}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="transcript-questionnaire__actions">
        <button
          className="button button--ghost"
          disabled={props.busy || props.state.currentIndex === 0}
          type="button"
          onClick={() => {
            change(goToPreviousQuestion);
          }}
        >
          Back
        </button>
        {isLastQuestion ? (
          <button
            className="button button--primary"
            disabled={props.busy || !canSubmit}
            type="button"
            onClick={() => {
              void props.onSubmit(props.state);
            }}
          >
            Submit
          </button>
        ) : (
          <button
            className="button button--primary"
            disabled={props.busy || !canMoveNext}
            type="button"
            onClick={() => {
              change(goToNextQuestion);
            }}
          >
            Next
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The badge says it, so the label need not. The answer still sends the
 * agent's own label, which is how it knows which option was chosen.
 */
function withoutRecommendedMarker(label: string): string {
  return label.replace(/\s*\(recommended\)\s*/gi, " ").trim() || label;
}

/**
 * The preview sits below every option, so the pointer crosses the later
 * options on its way there. A later option takes over the preview only after
 * the pointer rests on it this long; one above takes over at once.
 */
export const PREVIEW_HOVER_SWITCH_MS = 250;

function QuestionnaireOptions({
  options, answer, blockedByScreenshots, disabled, onChoose,
}: {
  options: PendingQuestionnaireOption[];
  answer: PendingQuestionnaireState["answers"][number] | undefined;
  blockedByScreenshots: boolean;
  disabled: boolean;
  onChoose: (key: string) => void;
}) {
  const screenshotChoiceHintId = useId();
  const previewId = useId();
  const [hoveredKey, setHoveredKey] = useState<string>();
  const [focusedKey, setFocusedKey] = useState<string>();
  const [inPreview, setInPreview] = useState(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const containerRef = useRef<HTMLDivElement>(null);
  const latestRef = useRef({ options, disabled, onChoose });
  latestRef.current = { options, disabled, onChoose };
  // 1 to 9 pick that option, as a click on it does, when focus is in this
  // card's transcript pane or nowhere in particular and not in a field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const container = containerRef.current;
      const current = latestRef.current;
      if (!container || current.disabled) return;
      const index = questionnaireHotkeyIndex(event, current.options.length);
      if (index === undefined) return;
      const card = container.closest(".transcript-questionnaire") ?? container;
      if (!questionnaireHotkeyFocusAllowed(document.activeElement, card)) return;
      event.preventDefault();
      current.onChoose(current.options[index].key);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  const consideredKey = inPreview ? focusedKey : hoveredKey ?? focusedKey;
  const hasPreviews = options.some((option) => option.preview);
  const preview = options.find((option) => option.key === consideredKey)?.preview;
  useEffect(() => () => clearTimeout(hoverTimerRef.current), []);
  const cancelHoverSwitch = () => {
    clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = undefined;
  };
  const hoverOption = (key: string) => {
    cancelHoverSwitch();
    const index = options.findIndex((option) => option.key === key);
    const shownIndex = options.findIndex((option) => option.key === consideredKey);
    if (preview && shownIndex >= 0 && index > shownIndex) {
      hoverTimerRef.current = setTimeout(() => {
        hoverTimerRef.current = undefined;
        setHoveredKey(key);
      }, PREVIEW_HOVER_SWITCH_MS);
      return;
    }
    setHoveredKey(key);
  };
  return (
    <div
      ref={containerRef}
      className="transcript-questionnaire__options"
      onMouseLeave={hasPreviews ? () => {
        cancelHoverSwitch();
        setHoveredKey(undefined);
      } : undefined}
      onBlur={hasPreviews ? (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocusedKey(undefined);
          setInPreview(false);
        }
      } : undefined}
    >
      {blockedByScreenshots ? (
        <p className="transcript-questionnaire__hint" id={screenshotChoiceHintId}>
          Remove the screenshots to choose an option.
        </p>
      ) : null}
      {options.map((option, index) => {
        const hotkey = questionnaireHotkey(index);
        const selected = answer?.kind === "multi"
          ? answer.optionKeys.includes(option.key)
          : answer?.kind === "option" && answer.optionKey === option.key;
        const previewed = Boolean(preview) && consideredKey === option.key;
        return (
          <Fragment key={option.key}>
            <button
              id={`${previewId}-${option.key}`}
              className={`transcript-questionnaire__option${
                selected ? " is-selected" : ""
              }${previewed ? " is-previewed" : ""}`}
              type="button"
              aria-pressed={selected}
              aria-keyshortcuts={hotkey}
              aria-describedby={blockedByScreenshots ? screenshotChoiceHintId
                : previewed ? previewId : undefined}
              onMouseEnter={hasPreviews ? () => hoverOption(option.key) : undefined}
              // A pointer that only passed over the option, into the gap below
              // it, did not rest on it.
              onMouseLeave={hasPreviews ? cancelHoverSwitch : undefined}
              onFocus={hasPreviews ? () => {
                cancelHoverSwitch();
                setInPreview(false);
                setFocusedKey(option.key);
                setHoveredKey(undefined);
              } : undefined}
              disabled={disabled}
              onClick={() => onChoose(option.key)}
            >
              <span className="transcript-questionnaire__option-label">
                <span
                  className={`transcript-questionnaire__option-key${
                    hotkey ? " transcript-questionnaire__option-key--hotkey" : ""
                  }`}
                >
                  {index + 1}
                </span>
                <span>{option.recommended ? withoutRecommendedMarker(option.label) : option.label}</span>
                {option.recommended ? (
                  <span className="transcript-questionnaire__recommended">
                    Recommended
                  </span>
                ) : null}
              </span>
              {option.description ? (
                <span className="transcript-questionnaire__option-description">
                  {option.description}
                </span>
              ) : null}
            </button>
            {previewed ? (
              <pre
                id={previewId}
                className="transcript-questionnaire__preview"
                tabIndex={0}
                role="region"
                aria-labelledby={`${previewId}-${option.key}`}
                onMouseEnter={cancelHoverSwitch}
                onFocus={() => { setFocusedKey(option.key); setInPreview(true); }}
              >{preview}</pre>
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}
