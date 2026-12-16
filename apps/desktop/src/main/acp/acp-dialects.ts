import type {
  AppServerToolRequestUserInputQuestion,
  AppServerToolRequestUserInputResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import { grokAskUserQuestionInput } from "./acp-user-input.js";

export const GROK_INTERJECT_METHOD = "_x.ai/interject";
export const GROK_SUBAGENT_CANCEL_METHOD = "_x.ai/subagent/cancel";
export const GROK_TASK_KILL_METHOD = "_x.ai/task/kill";
export const GROK_SESSION_DELETE_METHOD = "_x.ai/session/delete";

const GROK_ASK_USER_QUESTION_METHODS = new Set([
  "_x.ai/ask_user_question",
  "x.ai/ask_user_question",
]);
const GROK_EXIT_PLAN_MODE_METHODS = new Set([
  "_x.ai/exit_plan_mode",
  "x.ai/exit_plan_mode",
]);
const GROK_MCP_ELICIT_METHODS = new Set([
  "_x.ai/mcp/elicit",
  "x.ai/mcp/elicit",
]);
const GROK_MCP_ELICIT_COMPLETE_METHODS = new Set([
  "_x.ai/mcp/elicit_complete",
  "x.ai/mcp/elicit_complete",
]);
const QWEN_USER_QUESTION_METHODS = new Set([
  "user_question",
  "qwen/user_question",
  "_qwen/user_question",
]);

type UserInputAnswers = AppServerToolRequestUserInputResponse["answers"];

export type AcpDialectUserQuestion = {
  sessionId: string;
  toolCallId?: string;
  questions: AppServerToolRequestUserInputQuestion[];
  formatResponse: (answers: UserInputAnswers | undefined) => unknown;
};

export type AcpDialectExitPlanModeRequest = {
  sessionId: string;
  toolCallId?: string;
  /** The plan the agent wrote, as Markdown. */
  planMarkdown?: string;
  /**
   * `accepted` lets the agent leave plan mode and start the work.
   * `abandoned` closes the request without a decision; `feedback` tells the
   * agent what happens next.
   */
  formatResponse: (outcome: "accepted" | "abandoned", feedback?: string) => unknown;
};

export type AcpDialectPermissionQuestion = {
  sessionId: string;
  toolCallId: string;
  questions: AppServerToolRequestUserInputQuestion[];
  formatPermissionOutcome: (answers: UserInputAnswers | undefined) => unknown;
};

export type AcpDialectTaskUpdate = {
  taskId: string;
  command?: string;
  cwd?: string;
  exitCode?: number;
  status: "in_progress" | "completed" | "failed" | "cancelled";
  title: string;
  detail?: string;
};

export interface AcpDialect {
  readonly id: string;
  readonly plainHttpMcp?: boolean;
  readonly vendorRequestMethods?: readonly string[];
  readonly vendorNotificationMethods?: readonly string[];
  supportsSystemPromptAppend?(rawCapabilities: Record<string, unknown> | undefined): boolean;
  parseUserQuestionRequest?(
    method: string,
    params: Record<string, unknown>,
  ): AcpDialectUserQuestion | undefined;
  parseExitPlanModeRequest?(
    method: string,
    params: Record<string, unknown>,
  ): AcpDialectExitPlanModeRequest | undefined;
  parseVendorElicitationRequest?(
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> | undefined;
  parseElicitationCompleteNotification?(
    method: string,
    params: Record<string, unknown>,
  ): { elicitationId: string } | undefined;
  parsePermissionAsQuestion?(
    params: Record<string, unknown>,
  ): AcpDialectPermissionQuestion | undefined;
  extractPermissionOptionWarning?(option: Record<string, unknown>): string | undefined;
  normalizeVendorTaskUpdate?(update: Record<string, unknown>): AcpDialectTaskUpdate | undefined;
}

export const GENERIC_ACP_DIALECT: AcpDialect = {
  id: "generic",
};

export const GROK_ACP_DIALECT: AcpDialect = {
  id: "grok",
  vendorRequestMethods: [
    "_x.ai/folder_trust/request",
    "x.ai/folder_trust/request",
    ...GROK_ASK_USER_QUESTION_METHODS,
    ...GROK_EXIT_PLAN_MODE_METHODS,
    ...GROK_MCP_ELICIT_METHODS,
  ],
  vendorNotificationMethods: [
    "_x.ai/session_notification",
    "x.ai/session_notification",
    "_x.ai/session/update", "x.ai/session/update",
    "_x.ai/task_backgrounded", "x.ai/task_backgrounded",
    "_x.ai/task_completed", "x.ai/task_completed",
    "_x.ai/models/update", "x.ai/models/update",
    "_x.ai/mcp/server_status", "x.ai/mcp/server_status",
    ...GROK_MCP_ELICIT_COMPLETE_METHODS,
  ],
  parseUserQuestionRequest(method, params) {
    if (!GROK_ASK_USER_QUESTION_METHODS.has(method)) {
      return undefined;
    }
    const input = grokAskUserQuestionInput(params);
    if (!input) {
      return undefined;
    }
    return {
      sessionId: input.sessionId,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      questions: input.questions,
      formatResponse: (answers) => (answers ? input.response(answers) : { outcome: "cancelled" }),
    };
  },
  parseExitPlanModeRequest(method, raw) {
    if (!GROK_EXIT_PLAN_MODE_METHODS.has(method)) {
      return undefined;
    }
    const params = unwrapParams(raw);
    const sessionId = readText(params.sessionId ?? params.session_id);
    if (!sessionId) {
      return undefined;
    }
    const toolCallId = readText(params.toolCallId ?? params.tool_call_id);
    // Grok sends the plan as `planContent`; older builds used the other names.
    const planMarkdown = readText(
      params.planContent ?? params.plan_content ?? params.plan ?? params.summary ?? params.message,
    );
    return {
      sessionId,
      ...(toolCallId ? { toolCallId } : {}),
      ...(planMarkdown ? { planMarkdown } : {}),
      formatResponse: (outcome, feedback) => ({
        outcome,
        ...(outcome === "accepted" ? { approved: true } : {}),
        ...(feedback?.trim() ? { feedback: feedback.trim() } : {}),
      }),
    };
  },
  parseVendorElicitationRequest(method, raw) {
    if (!GROK_MCP_ELICIT_METHODS.has(method)) {
      return undefined;
    }
    const params = unwrapParams(raw);
    const sessionId = readText(params.sessionId ?? params.session_id);
    const message = readText(params.message ?? params.prompt);
    if (!sessionId || !message) {
      return undefined;
    }
    const url = readText(params.url);
    const mode = readText(params.mode) ?? (url ? "url" : "form");
    const elicitationId =
      readText(params.elicitationId ?? params.elicitation_id ?? params.id)
      ?? (url ? `grok-elicit:${sessionId}` : undefined);
    return {
      ...params,
      sessionId,
      mode,
      message,
      ...(url ? { url } : {}),
      ...(elicitationId ? { elicitationId } : {}),
    };
  },
  parseElicitationCompleteNotification(method, raw) {
    if (!GROK_MCP_ELICIT_COMPLETE_METHODS.has(method)) {
      return undefined;
    }
    const params = unwrapParams(raw);
    const elicitationId = readText(params.elicitationId ?? params.elicitation_id);
    return elicitationId ? { elicitationId } : undefined;
  },
  normalizeVendorTaskUpdate(update) {
    const rawKind = readUpdateKind(update);
    if (!rawKind) {
      return undefined;
    }
    const normalizedKind = rawKind.startsWith("_x.ai/") ? rawKind.slice(1) : rawKind;
    if (!normalizedKind.startsWith("x.ai/task_")) {
      return undefined;
    }
    const snapshot = asRecord(update.task_snapshot);
    const fields = snapshot ?? update;
    const id = fields.taskId ?? fields.task_id ?? fields.id;
    const taskId = typeof id === "number" && Number.isSafeInteger(id) ? String(id) : readText(id);
    if (!taskId) return undefined;
    const title =
      readText(fields.description ?? fields.title ?? fields.command ?? fields.name)
      ?? `Background task ${taskId}`;
    const detail = readText(fields.output ?? fields.message ?? fields.error ?? fields.reason);
    let status: AcpDialectTaskUpdate["status"];
    switch (normalizedKind) {
      case "x.ai/task_completed":
      case "x.ai/task_finished":
        if (snapshot?.explicitly_killed === true) status = "cancelled";
        else if (snapshot?.signal || (typeof snapshot?.exit_code === "number" && snapshot.exit_code !== 0)) status = "failed";
        else status = "completed";
        break;
      case "x.ai/task_failed":
      case "x.ai/task_error":
        status = "failed";
        break;
      case "x.ai/task_killed":
      case "x.ai/task_cancelled":
      case "x.ai/task_canceled":
        status = "cancelled";
        break;
      default:
        status = "in_progress";
        break;
    }
    return {
      taskId,
      command: readText(fields.command),
      cwd: readText(fields.cwd),
      exitCode: typeof fields.exit_code === "number" ? fields.exit_code : undefined,
      status,
      title,
      ...(detail ? { detail } : {}),
    };
  },
};

export const ANTIGRAVITY_ACP_DIALECT: AcpDialect = {
  id: "antigravity",
  plainHttpMcp: true,
  supportsSystemPromptAppend(rawCapabilities) {
    const antigravity = asRecord(asRecord(rawCapabilities?._meta)?.antigravity);
    return asRecord(antigravity?.systemPrompt)?.append === true;
  },
  parsePermissionAsQuestion(params) {
    const sessionId = readText(params.sessionId ?? params.session_id);
    const toolCall = asRecord(params.toolCall);
    const toolCallId = readText(toolCall?.toolCallId ?? toolCall?.tool_call_id);
    if (!sessionId || !toolCall || !toolCallId) {
      return undefined;
    }
    const toolMeta = asRecord(toolCall._meta);
    const paramsMeta = asRecord(params._meta);
    const isInteraction =
      toolCallId.startsWith("interaction_")
      || toolMeta?.interaction === true
      || paramsMeta?.interaction === true;
    if (!isInteraction) {
      return undefined;
    }
    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options = rawOptions.flatMap((entry) => {
      const record = asRecord(entry);
      const optionId = readText(record?.optionId);
      if (!record || !optionId) {
        return [];
      }
      const label = readText(record.name) ?? optionId;
      const warning = ANTIGRAVITY_ACP_DIALECT.extractPermissionOptionWarning?.(record);
      const baseDescription = readText(record.description) ?? "";
      const description = warning
        ? baseDescription
          ? `${baseDescription} (${warning})`
          : warning
        : baseDescription;
      return [{ optionId, label, description }];
    });
    if (options.length === 0) {
      return undefined;
    }
    // Distinct labels are required so the questionnaire answer maps unambiguously.
    if (new Set(options.map((option) => option.label)).size !== options.length) {
      return undefined;
    }
    const prompt =
      readText(toolCall.title)
      ?? readText(params.message)
      ?? "Choose how Antigravity should proceed.";
    return {
      sessionId,
      toolCallId,
      questions: [
        {
          id: toolCallId,
          header: "Antigravity",
          question: prompt,
          isOther: false,
          isSecret: false,
          options: options.map((option) => ({
            label: option.label,
            description: option.description,
          })),
        },
      ],
      formatPermissionOutcome: (answers) => {
        if (!answers) {
          return { outcome: { outcome: "cancelled" } };
        }
        const rawAnswer = Object.hasOwn(answers, toolCallId) ? answers[toolCallId] : undefined;
        const chosenLabel = Array.isArray(rawAnswer?.answers)
          ? rawAnswer.answers.find((item): item is string => typeof item === "string" && item.trim().length > 0)?.trim()
          : undefined;
        const matched = chosenLabel
          ? options.find((option) => option.label === chosenLabel)
          : undefined;
        return matched
          ? { outcome: { outcome: "selected", optionId: matched.optionId } }
          : { outcome: { outcome: "cancelled" } };
      },
    };
  },
  extractPermissionOptionWarning(option) {
    const meta = asRecord(option._meta);
    const rawWarning = meta?.["agy.security.warning"];
    if (typeof rawWarning === "string" && rawWarning.trim()) {
      return rawWarning.trim();
    }
    const warningRecord = asRecord(rawWarning);
    if (!warningRecord) {
      return undefined;
    }
    const title = readText(warningRecord.title);
    const message = readText(warningRecord.message ?? warningRecord.description ?? warningRecord.reason);
    if (title && message) {
      return `${title}: ${message}`;
    }
    return message ?? title;
  },
};

export const QWEN_ACP_DIALECT: AcpDialect = {
  id: "qwen",
  vendorRequestMethods: [...QWEN_USER_QUESTION_METHODS],
  parseUserQuestionRequest(method, raw) {
    if (!QWEN_USER_QUESTION_METHODS.has(method)) {
      return undefined;
    }
    const params = unwrapParams(raw);
    const sessionId = readText(params.sessionId ?? params.session_id);
    if (!sessionId) {
      return undefined;
    }
    const toolCallId = readText(params.toolCallId ?? params.tool_call_id);
    const rawQuestions = Array.isArray(params.questions)
      ? params.questions
      : typeof params.question === "string"
        ? [params]
        : [];
    const parsed = rawQuestions.flatMap((entry, index) => {
      const record = asRecord(entry);
      const questionText = readText(record?.question ?? record?.prompt ?? record?.title);
      if (!record || !questionText) {
        return [];
      }
      const id = readText(record.id) ?? `q${index + 1}`;
      const header = readText(record.header) ?? "";
      const rawOptions = Array.isArray(record.options) ? record.options : [];
      const options = rawOptions.flatMap((opt) => {
        if (typeof opt === "string" && opt.trim()) {
          return [{ label: opt.trim(), description: "" }];
        }
        const optRecord = asRecord(opt);
        const label = readText(optRecord?.label ?? optRecord?.title ?? optRecord?.value);
        return label
          ? [{ label, description: readText(optRecord?.description) ?? "" }]
          : [];
      });
      const multiSelect = record.multiSelect === true || record.multi_select === true;
      return [{
        id,
        questionKey: questionText,
        question: {
          id,
          header,
          question: questionText,
          isOther: record.allowOther !== false,
          isSecret: false,
          options: options.length > 0 ? options : null,
          ...(multiSelect && options.length > 0 ? { multiSelect: true } : {}),
        } satisfies AppServerToolRequestUserInputQuestion,
      }];
    });
    if (parsed.length === 0) {
      return undefined;
    }
    return {
      sessionId,
      ...(toolCallId ? { toolCallId } : {}),
      questions: parsed.map((item) => item.question),
      formatResponse: (answers) => {
        if (!answers) {
          return { cancelled: true, answers: {} };
        }
        const mapped: Array<[string, string]> = [];
        for (const item of parsed) {
          const entry = Object.hasOwn(answers, item.id) ? answers[item.id] : undefined;
          const values = Array.isArray(entry?.answers)
            ? entry.answers
                .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
                .map((value) => value.trim())
            : [];
          if (values.length > 0) {
            mapped.push([item.questionKey, values.join(", ")]);
          }
        }
        return {
          cancelled: false,
          answers: Object.fromEntries(mapped),
        };
      },
    };
  },
};

const DIALECTS_BY_ID = new Map<string, AcpDialect>([
  ["grok", GROK_ACP_DIALECT],
  ["antigravity", ANTIGRAVITY_ACP_DIALECT],
  ["qwen", QWEN_ACP_DIALECT],
  ["qwen-code", QWEN_ACP_DIALECT],
]);

export function resolveAcpDialect(backendIdOrRegistryId: string): AcpDialect {
  const normalized = backendIdOrRegistryId.replace(/^acp:/, "").trim().toLowerCase();
  return DIALECTS_BY_ID.get(normalized) ?? GENERIC_ACP_DIALECT;
}

export function isGrokVendorTaskUpdate(update: Record<string, unknown>): boolean {
  const kind = readUpdateKind(update);
  if (!kind) return false;
  const normalized = kind.startsWith("_x.ai/") ? kind.slice(1) : kind;
  return normalized.startsWith("x.ai/task_");
}

function unwrapParams(raw: Record<string, unknown>): Record<string, unknown> {
  const nested = asRecord(raw.params);
  return nested && typeof raw.method === "string" ? nested : raw;
}

function readUpdateKind(update: Record<string, unknown>): string | undefined {
  const kind = update.sessionUpdate ?? update.session_update ?? update.kind ?? update.type;
  return typeof kind === "string" ? kind : undefined;
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
