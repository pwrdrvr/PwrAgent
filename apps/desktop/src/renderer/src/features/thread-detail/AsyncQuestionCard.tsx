import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { codexAsyncQuestionItemId, type CodexAsyncQuestion } from "@pwragent/shared/codex-async-questions";
import {
  asyncQuestionDraftAnswer,
  formatAsyncQuestionDraftReply,
  initialAsyncQuestionDrafts,
  type AsyncQuestionDraft,
} from "./async-question-drafts";
import { resizeFreeformTextarea } from "./PendingQuestionnaire";
import { isAnswerSubmitKey } from "./freeform-answer-keys";

export const ViewerQuestionDrafts = createContext<{
  scope: string;
  values: Map<string, AsyncQuestionDraft[]>;
} | undefined>(undefined);

type AsyncQuestionCardProps = {
  messageId: string;
  questions: readonly CodexAsyncQuestion[];
  /** Answers found in the transcript, by question item id or message id. */
  replies?: ReadonlyMap<string, string>;
  /** Answers the composer took that the transcript may not show yet. */
  sentAnswers?: ReadonlyMap<string, string>;
  dismissed?: boolean;
  /** Resolves true once the composer has taken the reply. */
  onAnswer?: (text: string) => Promise<boolean>;
  onDismissedChange?: (dismissed: boolean) => void;
  renderTitle: (title: string) => ReactNode;
};

/**
 * Presents the questions Codex asked through `request_user_input_async`.
 * Codex keeps working while they wait, so answering is optional: the
 * operator can answer any of them, dismiss them, or ignore them. Every
 * question takes typed text, and the agent's first option is its
 * recommendation, preselected as Codex's own clients do.
 */
export function AsyncQuestionCard(props: AsyncQuestionCardProps) {
  const viewer = useContext(ViewerQuestionDrafts);
  const draftKey = JSON.stringify([viewer?.scope, props.messageId, props.questions]);
  const [localDrafts, setDrafts] = useState(() => initialAsyncQuestionDrafts(props.questions));
  const drafts = viewer
    ? viewer.values.get(draftKey) ?? initialAsyncQuestionDrafts(props.questions)
    : localDrafts;
  const [sending, setSending] = useState(false);

  const answers = props.questions.map((_, index) =>
    props.replies?.get(codexAsyncQuestionItemId(props.messageId, index))
    ?? props.replies?.get(props.messageId)
    ?? props.sentAnswers?.get(codexAsyncQuestionItemId(props.messageId, index))
  );
  const openIndexes = props.questions.flatMap((_, index) =>
    answers[index] === undefined ? [index] : []
  );
  useEffect(() => {
    if (openIndexes.length === 0) viewer?.values.delete(draftKey);
  }, [draftKey, openIndexes.length, viewer]);
  const readyIndexes = openIndexes.filter((index) => asyncQuestionDraftAnswer(drafts[index]));
  const answering = Boolean(props.onAnswer) && !props.dismissed && openIndexes.length > 0;
  const status = openIndexes.length === 0
    ? props.questions.every((_, index) =>
        props.replies?.has(codexAsyncQuestionItemId(props.messageId, index))
        || props.replies?.has(props.messageId)
      )
      ? "Answered"
      : "Sent"
    : props.dismissed
      ? "Dismissed"
      : undefined;

  const updateDraft = (index: number, update: Partial<AsyncQuestionDraft>): void => {
    const next = drafts.map((draft, i) => i === index ? { ...draft, ...update } : draft);
    viewer?.values.set(draftKey, next);
    setDrafts(next);
  };

  const submit = async (): Promise<void> => {
    if (!props.onAnswer || sending) {
      return;
    }
    const text = formatAsyncQuestionDraftReply(
      props.messageId,
      props.questions,
      drafts,
      readyIndexes,
    );
    if (!text) {
      return;
    }
    setSending(true);
    try {
      // The host records accepted answers and passes them back as
      // `sentAnswers`, since a queued reply reaches the transcript only
      // after the turn ends.
      if (await props.onAnswer(text) && readyIndexes.length === openIndexes.length
        && viewer?.values.get(draftKey) === drafts) {
        viewer.values.delete(draftKey);
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="transcript-async-questions"
      role="group"
      aria-label={props.questions.length === 1 ? "Question from Codex" : "Questions from Codex"}
    >
      <div className="transcript-async-questions__header">
        <span className="chip chip--mode">
          {props.questions.length === 1 ? "Question" : "Questions"}
        </span>
        {status ? (
          <span className="transcript-async-questions__status">{status}</span>
        ) : null}
      </div>
      {props.questions.map((question, index) => (
        <AsyncQuestionItem
          key={`${props.messageId}:${index}`}
          answer={answers[index]}
          answering={answering}
          busy={sending}
          draft={drafts[index] ?? { text: "" }}
          question={question}
          renderTitle={props.renderTitle}
          onDraftChange={(update) => updateDraft(index, update)}
          onSubmit={() => {
            if (readyIndexes.length > 0) void submit();
          }}
        />
      ))}
      {answering ? (
        <div className="transcript-questionnaire__actions">
          <button
            className="button button--primary"
            disabled={sending || readyIndexes.length === 0}
            type="button"
            onClick={() => {
              void submit();
            }}
          >
            Answer
          </button>
          {props.onDismissedChange ? (
            <button
              className="button button--ghost"
              disabled={sending}
              type="button"
              onClick={() => props.onDismissedChange?.(true)}
            >
              Dismiss
            </button>
          ) : null}
        </div>
      ) : null}
      {props.dismissed && openIndexes.length > 0 && props.onAnswer ? (
        <div className="transcript-questionnaire__actions">
          <button
            className="button button--ghost"
            type="button"
            onClick={() => props.onDismissedChange?.(false)}
          >
            Show questions
          </button>
        </div>
      ) : null}
    </div>
  );
}

function AsyncQuestionItem(props: {
  answer?: string;
  answering: boolean;
  busy: boolean;
  draft: AsyncQuestionDraft;
  question: CodexAsyncQuestion;
  renderTitle: (title: string) => ReactNode;
  onDraftChange: (update: Partial<AsyncQuestionDraft>) => void;
  onSubmit: () => void;
}) {
  const titleId = useId();
  const freeformRef = useRef<HTMLTextAreaElement | null>(null);
  const options = props.question.options ?? [];
  const controlsVisible = props.answering && props.answer === undefined;

  useLayoutEffect(() => {
    resizeFreeformTextarea(freeformRef.current);
  }, [props.draft.text, controlsVisible]);

  return (
    <div
      className="transcript-async-questions__question"
      role="group"
      aria-labelledby={titleId}
    >
      <div id={titleId} className="transcript-message__text transcript-async-questions__title">
        {props.renderTitle(props.question.title)}
      </div>
      {props.answer !== undefined ? (
        <p className="transcript-async-questions__answer">
          <span className="transcript-async-questions__answer-label">Answer</span>
          <span>{props.answer}</span>
        </p>
      ) : controlsVisible ? (
        <>
          {options.length > 0 ? (
            <div className="transcript-questionnaire__options">
              {options.map((option, optionIndex) => {
                // Typed text replaces the chosen option.
                const selected = !props.draft.text.trim() && props.draft.option === option;
                return (
                  <button
                    key={`${optionIndex}:${option}`}
                    className={`transcript-questionnaire__option${selected ? " is-selected" : ""}`}
                    type="button"
                    aria-pressed={selected}
                    disabled={props.busy}
                    // Pressing the chosen option again leaves the question
                    // out of the answer.
                    onClick={() => props.onDraftChange({
                      option: selected ? undefined : option,
                      text: "",
                    })}
                  >
                    <span className="transcript-questionnaire__option-label">
                      <span className="transcript-questionnaire__option-key">
                        {String.fromCharCode(65 + (optionIndex % 26))}
                      </span>
                      <span>{option}</span>
                      {optionIndex === 0 && options.length > 1 ? (
                        <span className="transcript-questionnaire__recommended">
                          Recommended
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
          <label className="transcript-questionnaire__freeform">
            <span>{options.length > 0 ? "Or type an answer" : "Your answer"}</span>
            <textarea
              ref={freeformRef}
              value={props.draft.text}
              disabled={props.busy}
              rows={1}
              onChange={(event) => {
                resizeFreeformTextarea(event.currentTarget);
                props.onDraftChange({ text: event.target.value });
              }}
              onKeyDown={(event) => {
                if (!isAnswerSubmitKey(event)) return;
                // Enter answers, as it sends from the composer; Shift+Enter
                // keeps the newline.
                event.preventDefault();
                props.onSubmit();
              }}
            />
          </label>
        </>
      ) : options.length > 0 ? (
        <ul className="transcript-async-questions__options">
          {options.map((option, optionIndex) => (
            <li key={`${optionIndex}:${option}`}>{option}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
