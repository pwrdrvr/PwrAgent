import {
  inboxLimits,
  type InboxAnswers,
  type InboxChoice,
  type InboxField,
  type InboxFieldAnswer,
  type InboxRequestDetail,
  type InboxSection,
} from "./action-inbox";
import { approvalChoices, type ApprovalChoice } from "./approval-choices";
import { MCP_CANCEL_REQUEST_LABEL } from "./mcp-elicitation-purpose";
import { codexAsyncQuestionItemId, formatCodexAsyncQuestionReply } from "./codex-async-questions";
import type { SubmitServerRequestRequest } from "./contracts/agent";
import type {
  AppServerThreadEntry,
  AppServerToolRequestUserInputNotification,
} from "./contracts/normalized-app-server";
import {
  buildMcpElicitationResponse,
  canAcceptMcpElicitation,
  readMcpMetaText,
  readMcpToolParams,
  redactDisplayValue,
  updateMcpFieldValue,
  type PendingMcpField,
  type PendingMcpInteractionState,
} from "./mcp-elicitation";
import { blockedThreads } from "./dependency-request-waits";
import { operatorWaitLabel, type OperatorWait } from "./operator-waits";
import { buildPendingApprovalViewModel } from "./pending-approval-model";
import {
  buildPendingRequestApprovalContext,
  pendingRequestNeedsTranscriptEntries,
} from "./pending-request-response";
import {
  buildQuestionnaireResponse,
  canSubmitQuestionnaire,
  createQuestionnaireState,
  type PendingQuestionnaireAnswer,
  type PendingQuestionnaireQuestion,
} from "./questionnaire";

/**
 * What an owner sends to a viewer that decides a request away from its
 * thread's card, and how it turns that decision into the response the card
 * would send. Both sides of a decision run here, on the owner, so a viewer
 * never builds a response of its own.
 */

/** The answers that are not an approval's own choices. */
export const INBOX_SUBMIT_CHOICE = "submit";
export const INBOX_DISMISS_CHOICE = "dismiss";

/** All the text one request may send. Past this it cannot be allowed from a list. */
export const MAX_INBOX_DETAIL_LENGTH = 48_000;

export const INBOX_REQUEST_TOO_LONG = "This request is too long to show in full here. Open its thread on the computer to allow it.";

export type InboxRequestOptions = {
  directoryPaths?: string[];
  /** The thread's latest entries, for an edit whose request does not list its files. */
  entries?: AppServerThreadEntry[];
};

export function inboxNeedsTranscript(wait: OperatorWait): boolean {
  return wait.request !== undefined && pendingRequestNeedsTranscriptEntries(wait.request);
}

export function buildInboxRequestDetail(
  wait: OperatorWait,
  options: InboxRequestOptions = {},
): InboxRequestDetail {
  const detail = wait.kind === "approval" ? approvalDetail(wait, options)
    : wait.kind === "question" ? questionDetail(wait)
      : wait.kind === "questionnaire" ? questionnaireDetail(wait)
        : wait.kind === "dependency" ? dependencyDetail(wait)
          : mcpDetail(wait);
  return complete({ label: operatorWaitLabel(wait), title: wait.title, ...detail });
}

/** Cut an oversized request, and never offer to allow what was cut. */
function complete(detail: InboxRequestDetail): InboxRequestDetail {
  let left = MAX_INBOX_DETAIL_LENGTH - JSON.stringify([detail.fields, detail.choices]).length;
  let cut = left < 0 || detail.fields.length > inboxLimits.fields
    || detail.fields.some(({ options }) => options !== undefined && options.length > inboxLimits.options);
  const sections: InboxSection[] = [];
  for (const section of detail.sections) {
    const size = section.text.length + (section.label?.length ?? 0) + 32;
    if (size > left || sections.length === inboxLimits.sections) {
      cut = true;
      if (left > 400) sections.push({ ...section, text: wholeCharacters(section.text, left - 200) });
      break;
    }
    left -= size;
    sections.push(section);
  }
  if (!cut) return detail;
  return {
    ...detail,
    sections,
    fields: [],
    choices: detail.choices.filter((choice) => choice.effect !== "allow"),
    note: INBOX_REQUEST_TOO_LONG,
  };
}

function wholeCharacters(text: string, length: number): string {
  const end = /[\uD800-\uDBFF]/u.test(text.charAt(length - 1)) ? length - 1 : length;
  return text.slice(0, end);
}

type Body = Omit<InboxRequestDetail, "label" | "title"> & { title?: string };

function presentChoices(wait: OperatorWait): InboxChoice[] {
  const offered = approvalChoices(wait);
  if (!offered) return [];
  const present = (choice: ApprovalChoice, role: InboxChoice["role"]): InboxChoice =>
    ({ id: choice.id, label: choice.label, effect: choice.effect, role });
  return [
    ...(offered.accept ? [present(offered.accept, "primary")] : []),
    ...(offered.decline ? [present(offered.decline, "decline")] : []),
    ...offered.alternatives.map((choice) => present(choice, "other")),
  ];
}

function approvalDetail(wait: OperatorWait, options: InboxRequestOptions): Body {
  const request = wait.request!;
  const context = buildPendingRequestApprovalContext(request, options);
  const model = buildPendingApprovalViewModel({
    request, context, actions: [], directoryPaths: options.directoryPaths,
  });
  const sections: InboxSection[] = model.warnings.map((text) => ({ kind: "warning", text }));
  if (model.prose) sections.push({ kind: "text", text: model.prose });
  if (model.codePreview) sections.push({ kind: "code", text: model.codePreview.code });
  const folder = ["cwd", "workingDirectory", "working_directory", "workdir"]
    .map((key) => request.params[key]).find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (folder) sections.push({ kind: "fact", label: "Folder", text: folder });
  const { name, role } = model.subAgent ?? {};
  if (model.subAgent) {
    sections.push({ kind: "fact", label: "Sub-agent", text: [name, role].filter(Boolean).join(" · ") || "Unnamed" });
  }
  let label = "";
  for (const fact of model.facts) {
    // A list of paths names only its first row. Repeat it, as each row stands alone here.
    label = fact.label || label;
    const text = fact.fullValue ?? fact.value;
    sections.push({ kind: "fact", label, text: fact.badge ? `${fact.badge}: ${text}` : text });
  }
  let unseen = 0;
  for (const file of context?.files ?? []) {
    if (file.diff) sections.push({ kind: "diff", label: file.displayPath, text: file.diff });
    else unseen++;
  }
  if (!context?.files?.length && context?.diff) {
    sections.push({ kind: "diff", ...(context.displayPath ? { label: context.displayPath } : {}), text: context.diff });
  }
  if (unseen || (model.kind === "file" && !sections.some((section) => section.kind === "diff"))) {
    sections.unshift({ kind: "warning", text: unseen && unseen < (context?.files?.length ?? 0)
      ? "Some of these changes can’t be shown here. Open the thread on the computer to read them."
      : "These changes can’t be shown here. Open the thread on the computer to read them." });
  }
  return { title: model.title, sections, fields: [], choices: presentChoices(wait) };
}

/**
 * Read only. The wait can belong to a third computer, which has not verified
 * the viewer, so releasing it stays on a desktop.
 */
function dependencyDetail(wait: OperatorWait): Body {
  const request = wait.dependency!;
  return {
    sections: [{ kind: "text", text: request.note }, { kind: "fact", label: "Blocks", text: blockedThreads(request) }],
    fields: [], choices: [],
    note: "Reply in its thread. To release the wait instead, open the thread on a computer.",
  };
}

function mcpDetail(wait: OperatorWait): Body {
  const mcp = wait.mcp;
  if (!mcp) {
    return { sections: [], fields: [], choices: [],
      note: "PwrAgent can’t show this request here. Open its thread on the computer." };
  }
  const sections: InboxSection[] = [{ kind: "text", text: mcp.message }];
  const subtitle = readMcpMetaText(mcp._meta, "subtitle");
  if (subtitle) sections.push({ kind: "text", text: subtitle });
  if (readMcpMetaText(mcp._meta, "riskLevel") === "high") {
    sections.unshift({ kind: "warning", text: "This action is marked high risk. Check it before you allow it." });
  }
  if (mcp.computerUse?.warning) sections.unshift({ kind: "warning", text: mcp.computerUse.warning });
  sections.push({ kind: "fact", label: "Server", text: readMcpMetaText(mcp._meta, "connector_name") ?? mcp.serverName });
  if (mcp.computerUse?.appName) sections.push({ kind: "fact", label: "App", text: mcp.computerUse.appName });
  const description = readMcpMetaText(mcp._meta, "tool_description");
  if (description) sections.push({ kind: "fact", label: "Tool", text: description });
  for (const param of readMcpToolParams(mcp._meta)) {
    sections.push({ kind: "code", label: param.label,
      text: redactDisplayValue(param.value, { key: param.key, label: param.location ? undefined : param.label }) });
  }
  if (mcp.url) {
    sections.push({ kind: "code", label: "Link", text: mcp.url.fullUrl });
    if (mcp.url.internationalHost) {
      sections.unshift({ kind: "warning", text: "This address uses international characters. It may imitate another site." });
    }
    // The sign-in finishes in a browser that can reach the computer that asked.
    return { sections, fields: [], choices: presentChoices(wait),
      note: mcp.url.blockedReason ?? "Open this link from its thread on the computer." };
  }
  if (wait.kind === "mcp-approval") return { sections, fields: [], choices: presentChoices(wait) };
  const fields = mcp.form?.fields ?? [];
  const unsupported = fields.find((field) => field.kind === "secret" || (field.kind === "unsupported" && field.required));
  const refuse: InboxChoice[] = [
    { id: "decline", label: "Decline", effect: "decline", role: "decline" },
    { id: "cancel", label: MCP_CANCEL_REQUEST_LABEL, effect: "cancel", role: "other" },
  ];
  if (unsupported) {
    return { sections, fields: [], choices: refuse, note: unsupported.kind === "secret"
      ? `This form asks for “${unsupported.label}”. PwrAgent won’t send a password or key this way.`
      : `PwrAgent can’t show “${unsupported.label}” here. Open the thread on the computer.` };
  }
  return {
    sections, fields: fields.flatMap(formField),
    choices: [{ id: INBOX_SUBMIT_CHOICE, label: "Send", effect: "allow", role: "primary" }, ...refuse],
  };
}

function formField(field: PendingMcpField): InboxField[] {
  if (field.kind === "secret" || field.kind === "unsupported") return [];
  const base = {
    id: field.key, label: field.label, required: field.required,
    ...(field.description ? { description: field.description } : {}),
  };
  switch (field.kind) {
    case "string": return [{ ...base, kind: "text", value: field.value ? [field.value] : [] }];
    case "number": return [{ ...base, kind: "number", value: field.value === null ? [] : [String(field.value)] }];
    case "boolean": return [{ ...base, kind: "boolean", value: [String(field.value)] }];
    case "singleSelect": return [{ ...base, kind: "single", options: field.options, value: field.value ? [field.value] : [] }];
    case "multiSelect": return [{ ...base, kind: "multi", options: field.options, value: field.value }];
  }
}

function questionnaireOf(wait: OperatorWait) {
  return createQuestionnaireState(wait.request as AppServerToolRequestUserInputNotification);
}

function questionnaireDetail(wait: OperatorWait): Body {
  const state = questionnaireOf(wait);
  if (!state) {
    return { sections: [], fields: [], choices: [],
      note: "PwrAgent can’t show these questions here. Open their thread on the computer." };
  }
  return {
    sections: [],
    fields: state.questions.map((question): InboxField => ({
      id: question.id, label: question.question, required: true,
      ...(question.header && question.header !== question.question ? { description: question.header } : {}),
      kind: !question.options.length ? "text" : question.multiSelect ? "multi" : "single",
      ...(question.options.length ? { options: question.options.map((option) => ({
        value: option.label, label: option.label,
        ...(option.description ? { description: option.description } : {}),
        ...(option.preview ? { preview: option.preview } : {}),
      })) } : {}),
      ...(question.allowFreeform && question.options.length ? { other: true } : {}),
      ...(question.secret ? { secret: true } : {}),
    })),
    choices: [{ id: INBOX_SUBMIT_CHOICE, label: state.questions.length === 1 ? "Send answer" : "Send answers",
      effect: "allow", role: "primary" }],
  };
}

function questionDetail(wait: OperatorWait): Body {
  const questions = wait.question?.questions ?? [];
  return {
    sections: [],
    fields: questions.map((question, index): InboxField => ({
      id: String(index), label: question.title, required: questions.length === 1,
      kind: question.options?.length ? "single" : "text",
      ...(question.options?.length ? {
        options: question.options.map((option) => ({ value: option, label: option })), other: true,
      } : {}),
    })),
    choices: [
      { id: INBOX_SUBMIT_CHOICE, label: questions.length === 1 ? "Send answer" : "Send answers", effect: "allow", role: "primary" },
      { id: INBOX_DISMISS_CHOICE, label: "Dismiss", effect: "decline", role: "decline" },
    ],
  };
}

/** What an owner does with a decision it accepted. */
export type InboxDecision =
  | { type: "respond"; response: SubmitServerRequestRequest["response"] }
  | { type: "reply"; text: string }
  | { type: "dismiss" };

/** A decision the request does not offer. The message is for the operator. */
export class InboxDecisionError extends Error {}

/**
 * Turn a viewer's decision into the owner's action. The detail the viewer
 * saw is built again here, so an answer it did not offer is refused.
 */
export function resolveInboxDecision(
  wait: OperatorWait,
  choice: string,
  answers: InboxAnswers,
  options: InboxRequestOptions = {},
): InboxDecision {
  const detail = buildInboxRequestDetail(wait, options);
  if (!detail.choices.some((offered) => offered.id === choice)) {
    throw new InboxDecisionError(detail.note ?? "This request doesn’t offer that answer.");
  }
  const known = new Set(detail.fields.map((field) => field.id));
  for (const id of answers.keys()) {
    if (choice !== INBOX_SUBMIT_CHOICE || !known.has(id)) {
      throw new InboxDecisionError("This request doesn’t take that answer.");
    }
  }
  if (choice === INBOX_DISMISS_CHOICE) return { type: "dismiss" };
  if (choice === INBOX_SUBMIT_CHOICE) {
    if (wait.kind === "question") return { type: "reply", text: questionReply(wait, answers) };
    return { type: "respond", response: wait.kind === "questionnaire"
      ? questionnaireResponse(wait, answers) : formResponse(wait.mcp!, answers) };
  }
  if (wait.kind === "mcp-input" && !wait.mcp?.url) {
    return { type: "respond", response: buildMcpElicitationResponse(wait.mcp!, choice === "cancel" ? "cancel" : "decline") };
  }
  const offered = approvalChoices(wait)!;
  const chosen = [offered.accept, offered.decline, ...offered.alternatives].find((entry) => entry?.id === choice)!;
  return { type: "respond", response: chosen.buildResponse() };
}

function formResponse(mcp: PendingMcpInteractionState, answers: InboxAnswers) {
  let state = mcp;
  for (const field of mcp.form?.fields ?? []) {
    const answer = answers.get(field.key);
    if (!answer) continue;
    state = updateMcpFieldValue(state, field.key, fieldValue(field, answer));
  }
  if (!canAcceptMcpElicitation(state)) throw new InboxDecisionError("Some answers are missing or don’t fit. Check them and send again.");
  return buildMcpElicitationResponse(state, "accept");
}

function fieldValue(field: PendingMcpField, { values }: InboxFieldAnswer) {
  const [value = ""] = values;
  if (field.kind === "multiSelect") return values;
  if (field.kind === "boolean") return value === "true";
  if (field.kind !== "number") return value;
  if (!value.trim()) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new InboxDecisionError(`“${field.label}” needs a number.`);
  return number;
}

function questionnaireResponse(wait: OperatorWait, answers: InboxAnswers) {
  const state = questionnaireOf(wait)!;
  const answered = {
    ...state,
    answers: state.questions.map((question) => questionnaireAnswer(question, answers.get(question.id))),
  };
  if (!canSubmitQuestionnaire(answered)) throw new InboxDecisionError("Answer every question first.");
  return buildQuestionnaireResponse(answered);
}

/** What was typed: beside the options, or as a field without any. */
function typedAnswer(answer: InboxFieldAnswer | undefined, options: readonly unknown[] | null | undefined): string {
  return answer?.text?.trim() || (!options?.length && answer?.values[0]?.trim()) || "";
}

function questionnaireAnswer(
  question: PendingQuestionnaireQuestion,
  answer: InboxFieldAnswer | undefined,
): PendingQuestionnaireAnswer | null {
  if (!answer) return null;
  const text = typedAnswer(answer, question.options);
  if (text && !question.allowFreeform) throw new InboxDecisionError("Choose one of the listed answers.");
  const chosen = question.options.filter((option) => answer.values.includes(option.label));
  if (question.options.length && answer.values.some((value) => !question.options.some((option) => option.label === value))) {
    throw new InboxDecisionError("Choose one of the listed answers.");
  }
  if (question.multiSelect && !(question.otherAnswerExclusive && text)) {
    return { kind: "multi", optionKeys: chosen.map((option) => option.key), text };
  }
  if (text) return { kind: "text", value: text };
  const [option] = chosen;
  return option ? { kind: "option", optionKey: option.key, value: option.label } : null;
}

function questionReply(wait: OperatorWait, answers: InboxAnswers): string {
  const question = wait.question!;
  const text = formatCodexAsyncQuestionReply(question.questions.flatMap((entry, index) => {
    const answer = answers.get(String(index));
    const typed = typedAnswer(answer, entry.options);
    const value = typed || answer?.values[0]?.trim() || "";
    if (!typed && value && !entry.options?.includes(answer!.values[0]!)) {
      throw new InboxDecisionError("Choose one of the listed answers.");
    }
    return value ? [{ questionItemId: codexAsyncQuestionItemId(question.messageId, index), question: entry.title, answer: value }] : [];
  }));
  if (!text) throw new InboxDecisionError("Write an answer first.");
  return text;
}
