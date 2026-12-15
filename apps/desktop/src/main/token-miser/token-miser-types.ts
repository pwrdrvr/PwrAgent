import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";

export const TOKEN_MISER_DEFAULT_THRESHOLD_CHARACTERS = 2_000;
// Keep this aligned with codex_utils_string::APPROX_BYTES_PER_TOKEN. Codex
// budgets model-visible tool output in UTF-8 bytes, not JavaScript UTF-16 code
// units, so non-ASCII output must use the same accounting basis.
export const TOKEN_MISER_ESTIMATED_BYTES_PER_TOKEN = 4;
export const TOKEN_MISER_MODEL_VISIBLE_CAP_TOKENS = 10_000;
export const TOKEN_MISER_HELPER_INPUT_CAP_TOKENS = 20_000;
export const TOKEN_MISER_CODE_MODE_MAX_RESPONSE_BYTES = 64 * 1024;
export const TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES =
  TOKEN_MISER_MODEL_VISIBLE_CAP_TOKENS
  * TOKEN_MISER_ESTIMATED_BYTES_PER_TOKEN;
/** Antigravity `run_command` truncates tool output at 10 KiB before model delivery. */
export const TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES = 10_240;
/** Claude Code `Bash` inline output cap (`BASH_MAX_OUTPUT_LENGTH` default). */
export const TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES = 30_000;
/** Claude Code `Bash` error-result cap observed on nonzero exits. */
export const TOKEN_MISER_CLAUDE_ERROR_MODEL_VISIBLE_CAP_BYTES = 10_000;
/** OpenCode `bash` truncates tool output at 50 KiB (`Truncate.MAX_BYTES`) before model delivery. */
export const TOKEN_MISER_OPENCODE_MODEL_VISIBLE_CAP_BYTES = 51_200;
export const TOKEN_MISER_HELPER_INPUT_CAP_BYTES =
  TOKEN_MISER_HELPER_INPUT_CAP_TOKENS
  * TOKEN_MISER_ESTIMATED_BYTES_PER_TOKEN;

export function tokenMiserProviderModelVisibleCapBytes(
  backend: AppServerBackendKind,
  options?: { exitCode?: number },
): number {
  if (backend === "acp:antigravity") {
    return TOKEN_MISER_ANTIGRAVITY_MODEL_VISIBLE_CAP_BYTES;
  }
  if (backend === "acp:opencode") {
    return TOKEN_MISER_OPENCODE_MODEL_VISIBLE_CAP_BYTES;
  }
  if (backend === "claude") {
    return options?.exitCode !== undefined && options.exitCode !== 0
      ? TOKEN_MISER_CLAUDE_ERROR_MODEL_VISIBLE_CAP_BYTES
      : TOKEN_MISER_CLAUDE_MODEL_VISIBLE_CAP_BYTES;
  }
  return TOKEN_MISER_MODEL_VISIBLE_CAP_BYTES;
}

export function tokenMiserMetadataBackend(
  entry: Pick<TokenMiserObjectMetadata, "backend" | "captureBackend">,
): AppServerBackendKind {
  return entry.backend ?? entry.captureBackend ?? "codex";
}
const TOKEN_MISER_CODE_MODE_PAYLOAD_KEYS = new Set([
  "version",
  "thread_id",
  "turn_id",
  "call_id",
  "cell_id",
  "script",
  "parent_intent",
  "actionable_state",
  "script_status",
  "max_output_tokens",
  "model_visible_overhead_characters",
  "content_items",
]);
const TOKEN_MISER_CODE_MODE_TEXT_ITEM_KEYS = new Set(["type", "text"]);
const TOKEN_MISER_ACTIONABLE_STATE_KEYS = new Set(["version", "entries"]);
const TOKEN_MISER_ACTIONABLE_STATE_ENTRY_KEYS = new Set([
  "session_id",
  "process_id",
  "chunk_id",
  "state",
  "exit_code",
  "required_follow_up",
]);
const TOKEN_MISER_REQUIRED_FOLLOW_UP_KEYS = new Set([
  "operation",
  "arguments",
]);
const TOKEN_MISER_WRITE_STDIN_ARGUMENT_KEYS = new Set([
  "session_id",
  "chars",
]);
const TOKEN_MISER_CODE_MODE_ACCEPTANCE_KEYS = new Set([
  "version",
  "response_id",
  "thread_id",
  "turn_id",
  "call_id",
  "cell_id",
]);
const TOKEN_MISER_POST_TOOL_USE_ACCEPTANCE_KEYS = new Set([
  "version",
  "response_id",
  "session_id",
  "turn_id",
  "tool_use_id",
]);

export type TokenMiserPostToolUsePayload = {
  session_id: string;
  turn_id: string;
  hook_event_name: "PostToolUse";
  tool_name: string;
  tool_use_id: string;
  /**
   * True for a result consumed inside Code Mode; false for a result that the
   * direct PostToolUse hook can replace. Older Codex builds omit this marker,
   * so its presence is the protocol opt-in that makes direct gating safe.
   */
  is_code_mode_nested: boolean;
  /** Present only when the fork will acknowledge a selected replacement. */
  token_miser_acceptance_version: 1;
  /** Advertises the opt-in exact-output field without changing tool_response. */
  token_miser_exact_tool_response_version?: 1;
  /** Full stable hook response used only by the capability-gated Token Miser hook. */
  token_miser_exact_tool_response?: unknown;
  /** Present on Codex builds that can join nested calls to an outer cell. */
  token_miser_grouping_version?: 1;
  /** Stable group key shared with the outer reducer request's `cell_id`. */
  code_mode_cell_id?: string;
  /** Runtime-local member identity within `code_mode_cell_id`. */
  code_mode_tool_call_id?: string;
  /** Most recent model-visible assistant narration before this call. */
  parent_intent?: string;
  tool_input?: unknown;
  tool_response: unknown;
};

export type TokenMiserSummary = {
  summary: string;
  usefulDetails: string[];
  /**
   * Legacy helper guidance retained for stored-object compatibility. New
   * summaries are deliberately factual and omit continuation guidance.
   */
  suggestedNextStep?: string;
};

export type TokenMiserGroupMemberSummary = {
  objectId: string;
  toolCallId: string;
  toolName: string;
  summary: string;
};

export type TokenMiserHelperUsage = {
  accountKey?: string;
  helperBackend?: AppServerBackendKind;
  helperThreadId?: string;
  helperTurnId?: string;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  tokenUsage?: unknown;
};

export type TokenMiserSummarySource =
  | "helper_summary"
  | "deterministic_digest"
  | "gate_pass_through"
  | "helper_pass_through"
  | "policy_pass_through";

export type TokenMiserHelperRouteReason =
  | "over_cap"
  | "size_threshold"
  | "gate_summary"
  | "ungated";

export type TokenMiserGateScores = {
  miss: number;
  summary: number;
  noise: number;
  needsExactText?: number;
};

export type TokenMiserObjectMetadata = {
  version: 1;
  objectId: string;
  threadId: string;
  turnId: string;
  toolUseId: string;
  toolName: string;
  /** Owning backend for automatic reductions. Omitted on historical Codex records. */
  backend?: AppServerBackendKind;
  /** Native bounded capture metadata. These records have no reducer gate or cached replay. */
  captureBackend?: AppServerBackendKind;
  createdAt: number;
  /** Legacy field name; new records store UTF-8 bytes for Codex token estimates. */
  originalCharacters: number;
  baselineParentTokens: number;
  /** Legacy field name; new records store UTF-8 bytes for Codex token estimates. */
  replacementCharacters: number;
  /** Legacy field name; new records store UTF-8 bytes for Codex token estimates. */
  retrievedCharacters: number;
  /** Subset of retrievedCharacters delivered as focused answers, in UTF-8 bytes. */
  focusedSummaryCharacters?: number;
  /** Versioned opt-in so pre-replay-accounting objects are not tracked forever. */
  replayTrackingVersion?: 2;
  parentRequestsObservedAfterGate?: number;
  lastParentCumulativeInputTokens?: number;
  cachedReplayCount?: number;
  cachedBaselineTokens?: number;
  cachedRevealedTokens?: number;
  /** Full cached prompts charged once per model request that retrieves a saved result.
   * Included in cachedRevealedTokens as conservative retrieval overhead. */
  retrievalRequestCachedTokens?: number;
  /** Full uncached input tokens charged once per model request that retrieves a saved result. */
  retrievalRequestUncachedTokens?: number;
  /** Full output tokens charged once per model request that retrieves a saved result. */
  retrievalRequestOutputTokens?: number;
  replayTrackingStoppedAt?: number;
  parentRequestEpoch?: string;
  summary: TokenMiserSummary;
  /** Content-free quality/routing telemetry for fleet audits (never stores raw output text). */
  summarySource?: TokenMiserSummarySource;
  summaryCharacters?: number;
  usefulDetailCount?: number;
  helperRouteReason?: TokenMiserHelperRouteReason;
  gateScores?: TokenMiserGateScores;
  /** Whether the parent received a summary or the ordinary original result. */
  disposition?: "summarized" | "passed_through";
  /** Code Mode cell identity for a grouped parallel reduction. */
  groupId?: string;
  groupMembers?: TokenMiserGroupMemberSummary[];
  helperUsage?: TokenMiserHelperUsage;
  /**
   * The model whose context this gate protected, captured at creation.
   *
   * Pricing needs the parent's rate, and the usage line that normally carries
   * it can be absent: a native review runs on the parent thread with no usage
   * line of its own, and mid-turn the parent's line may not be priced yet.
   * Stamping the model here lets a gate price without one.
   */
  parentModel?: string;
  parentServiceTier?: string;
};

export type TokenMiserHookOutput = {
  continue: false;
  stopReason: string;
  hookSpecificOutput: {
    hookEventName: "PostToolUse";
    additionalContext?: string;
    /** Opaque fork acknowledgement id; ignored by unsupported Codex builds. */
    response_id?: string;
  };
};

export type TokenMiserCodeModeTextContentItem = {
  type: "input_text";
  text: string;
};

export type TokenMiserCodeModeActionableState = {
  version: 1;
  entries: Array<{
    session_id: number;
    process_id: number;
    chunk_id: string;
    state: "running" | "completed";
    exit_code: number | null;
    required_follow_up: {
      operation: "write_stdin";
      arguments: {
        session_id: number;
        chars: string;
      };
    } | null;
  }>;
};

export type TokenMiserCodeModeObservation = {
  version: 1;
  observationId: string;
  threadId: string;
  turnId: string;
  callId: string;
  cellId: string;
  createdAt: number;
  outputCharacters: number;
  outputPreview?: string;
  outputPreviewTruncated?: boolean;
  maxOutputTokens: number;
  scriptStatus: string;
  script?: string;
  retrieval: boolean;
  /** Null means the runtime supplied no nested invocation capture. */
  capturedNestedInvocationCount: number | null;
  capturedCommandInvocationCount?: number;
  capturedPollingInvocationCount?: number;
  capturedPatchInvocationCount?: number;
  capturedOtherInvocationCount?: number;
};

/**
 * Version 1 of the script-to-model reduction request emitted by the
 * PwrAgent Codex fork. Non-text content is deliberately outside this host
 * implementation: images, audio, and encrypted content must reach Codex's
 * fail-open path unchanged rather than being flattened or silently lost.
 */
export type TokenMiserCodeModeOutputPayload = {
  version: 1;
  thread_id: string;
  turn_id: string;
  call_id: string;
  cell_id: string;
  script?: string;
  /** Most recent model-visible assistant narration before this cell. */
  parent_intent?: string;
  /** Codex-owned continuation state that every response must echo exactly. */
  actionable_state?: TokenMiserCodeModeActionableState;
  script_status: string;
  max_output_tokens: number;
  /** Codex-owned framing and trusted guidance appended around the replacement. */
  model_visible_overhead_characters: number;
  content_items: TokenMiserCodeModeTextContentItem[];
};

export type TokenMiserCodeModeReductionOutput = {
  replacement: TokenMiserCodeModeTextContentItem[];
  response_id: string;
  actionable_state?: TokenMiserCodeModeActionableState;
} | {
  replacement: null;
};

/**
 * Codex sends this only after it has parsed and selected a replacement.
 * PwrAgent does not publish a gate or its savings before this acknowledgement.
 */
export type TokenMiserCodeModeAcceptancePayload = {
  version: 1;
  response_id: string;
  thread_id: string;
  turn_id: string;
  call_id: string;
  cell_id: string;
};

/**
 * The Codex fork sends this only after selecting the hook replacement as the
 * model-visible result. PwrAgent does not publish a direct-hook gate before
 * this acknowledgement.
 */
export type TokenMiserPostToolUseAcceptancePayload = {
  version: 1;
  response_id: string;
  session_id: string;
  turn_id: string;
  tool_use_id: string;
};

export function estimateTokenCount(bytes: number): number {
  return Math.ceil(
    Math.max(0, bytes) / TOKEN_MISER_ESTIMATED_BYTES_PER_TOKEN,
  );
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function takeUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return "";
  }
  // Every UTF-16 code unit encodes to at least 1 UTF-8 byte, so text.length > maxBytes
  // guarantees utf8ByteLength(text) > maxBytes without scanning the whole string.
  if (text.length <= maxBytes && utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  let bytes = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    const code = text.charCodeAt(i);
    let charBytes: number;
    let step = 1;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      } else {
        // Lone high surrogate encodes as U+FFFD (3 UTF-8 bytes).
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) {
      break;
    }
    bytes += charBytes;
    i += step;
  }
  return text.slice(0, i);
}

export function takeUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return "";
  }
  if (text.length <= maxBytes && utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    const code = text.charCodeAt(i - 1);
    let charBytes: number;
    let step = 1;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xdc00 && code <= 0xdfff && i - 2 >= 0) {
      const prev = text.charCodeAt(i - 2);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charBytes = 4;
        step = 2;
      } else {
        // Lone low surrogate encodes as U+FFFD (3 UTF-8 bytes).
        charBytes = 3;
      }
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) {
      break;
    }
    bytes += charBytes;
    i -= step;
  }
  return text.slice(i);
}

export function serializeToolResponse(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined) {
    return "null";
  }
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
}

export function isTokenMiserPostToolUsePayload(
  value: unknown,
): value is TokenMiserPostToolUsePayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.hook_event_name === "PostToolUse"
    && typeof record.session_id === "string"
    && record.session_id.length > 0
    && typeof record.turn_id === "string"
    && record.turn_id.length > 0
    && typeof record.tool_name === "string"
    && record.tool_name.length > 0
    && typeof record.tool_use_id === "string"
    && record.tool_use_id.length > 0
    && typeof record.is_code_mode_nested === "boolean"
    && record.token_miser_acceptance_version === 1
    && record.token_miser_exact_tool_response_version === 1
    && Object.prototype.hasOwnProperty.call(
      record,
      "token_miser_exact_tool_response",
    )
    && (
      record.token_miser_grouping_version === undefined
      || record.token_miser_grouping_version === 1
    )
    && (
      record.code_mode_cell_id === undefined
      || isNonEmptyString(record.code_mode_cell_id)
    )
    && (
      record.code_mode_tool_call_id === undefined
      || isNonEmptyString(record.code_mode_tool_call_id)
    )
    && (
      record.parent_intent === undefined
      || (
        typeof record.parent_intent === "string"
        && hasAtMostUnicodeScalars(record.parent_intent, 4_000)
      )
    )
    && (
      record.is_code_mode_nested === false
      || record.token_miser_grouping_version !== 1
      || (
        isNonEmptyString(record.code_mode_cell_id)
        && isNonEmptyString(record.code_mode_tool_call_id)
      )
    )
    && Object.prototype.hasOwnProperty.call(record, "tool_response")
  );
}

function isCodeModeActionableState(
  value: unknown,
): value is TokenMiserCodeModeActionableState {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return hasOnlyKeys(record, TOKEN_MISER_ACTIONABLE_STATE_KEYS)
    && record.version === 1
    && Array.isArray(record.entries)
    && record.entries.length > 0
    && record.entries.length <= 64
    && record.entries.every(isCodeModeActionableStateEntry);
}

function isCodeModeActionableStateEntry(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return hasOnlyKeys(record, TOKEN_MISER_ACTIONABLE_STATE_ENTRY_KEYS)
    && isInt32(record.session_id)
    && isInt32(record.process_id)
    && isNonEmptyString(record.chunk_id)
    && record.chunk_id.length <= 1_000
    && (record.state === "running" || record.state === "completed")
    && (record.exit_code === null || isInt32(record.exit_code))
    && (
      record.required_follow_up === null
      || isCodeModeRequiredFollowUp(record.required_follow_up)
    );
}

function isCodeModeRequiredFollowUp(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    !hasOnlyKeys(record, TOKEN_MISER_REQUIRED_FOLLOW_UP_KEYS)
    || record.operation !== "write_stdin"
    || !record.arguments
    || typeof record.arguments !== "object"
  ) {
    return false;
  }
  const args = record.arguments as Record<string, unknown>;
  return hasOnlyKeys(args, TOKEN_MISER_WRITE_STDIN_ARGUMENT_KEYS)
    && isInt32(args.session_id)
    && typeof args.chars === "string"
    && args.chars.length <= 10_000;
}

function isInt32(value: unknown): value is number {
  return Number.isInteger(value)
    && (value as number) >= -2_147_483_648
    && (value as number) <= 2_147_483_647;
}

export function isTokenMiserCodeModeOutputPayload(
  value: unknown,
): value is TokenMiserCodeModeOutputPayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    hasOnlyKeys(record, TOKEN_MISER_CODE_MODE_PAYLOAD_KEYS)
    && record.version === 1
    && isNonEmptyString(record.thread_id)
    && isNonEmptyString(record.turn_id)
    && isNonEmptyString(record.call_id)
    && isNonEmptyString(record.cell_id)
    && (record.script === undefined || typeof record.script === "string")
    && (
      record.parent_intent === undefined
      || (
        typeof record.parent_intent === "string"
        && hasAtMostUnicodeScalars(record.parent_intent, 4_000)
      )
    )
    && (
      record.actionable_state === undefined
      || isCodeModeActionableState(record.actionable_state)
    )
    && isNonEmptyString(record.script_status)
    && Number.isSafeInteger(record.max_output_tokens)
    && (record.max_output_tokens as number) > 0
    && Number.isSafeInteger(record.model_visible_overhead_characters)
    && (record.model_visible_overhead_characters as number) >= 0
    && (record.model_visible_overhead_characters as number) <= 16_384
    && Array.isArray(record.content_items)
    && record.content_items.length > 0
    && record.content_items.every(isCodeModeTextContentItem)
  );
}

export function isTokenMiserCodeModeAcceptancePayload(
  value: unknown,
): value is TokenMiserCodeModeAcceptancePayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    hasOnlyKeys(record, TOKEN_MISER_CODE_MODE_ACCEPTANCE_KEYS)
    && record.version === 1
    && isNonEmptyString(record.response_id)
    && isNonEmptyString(record.thread_id)
    && isNonEmptyString(record.turn_id)
    && isNonEmptyString(record.call_id)
    && isNonEmptyString(record.cell_id)
  );
}

export function isTokenMiserPostToolUseAcceptancePayload(
  value: unknown,
): value is TokenMiserPostToolUseAcceptancePayload {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    hasOnlyKeys(record, TOKEN_MISER_POST_TOOL_USE_ACCEPTANCE_KEYS)
    && record.version === 1
    && isNonEmptyString(record.response_id)
    && isNonEmptyString(record.session_id)
    && isNonEmptyString(record.turn_id)
    && isNonEmptyString(record.tool_use_id)
  );
}

function isCodeModeTextContentItem(
  value: unknown,
): value is TokenMiserCodeModeTextContentItem {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    hasOnlyKeys(record, TOKEN_MISER_CODE_MODE_TEXT_ITEM_KEYS)
    && record.type === "input_text"
    && typeof record.text === "string"
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hasAtMostUnicodeScalars(value: string, maximum: number): boolean {
  let count = 0;
  for (const _character of value) {
    count += 1;
    if (count > maximum) {
      return false;
    }
  }
  return true;
}

function hasOnlyKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  return Object.keys(record).every((key) => allowedKeys.has(key));
}

/**
 * Last observed result of Codex-side activation, written next to the objects so
 * the Settings screen can read it without a live channel to the backend and it
 * survives a restart.
 */
export type TokenMiserActivationStatus = {
  state: "active" | "unavailable";
  reason?: string;
  observedAt: number;
};

export const TOKEN_MISER_ACTIVATION_FILENAME = "activation.json";
/** Opt-in diagnostic samples, beside `activation.json` in the Token Miser state dir. */
export const TOKEN_MISER_DIAGNOSTICS_DIRNAME = "diagnostics";
