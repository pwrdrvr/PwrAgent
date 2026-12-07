import type { HookCallbackMatcher, HookEvent } from "@anthropic-ai/claude-agent-sdk";

export type ClaudeTokenMiserHooksHandler = {
  /**
   * Returns true when the live Claude session is running in `auto` permission
   * mode. In `auto` mode, PreToolUse must not rewrite `Bash` inputs because
   * Claude Code's server-side auto-mode classifier rejects tool calls whose
   * input was modified by a hook after review.
   */
  isAutoPermissionMode?: () => boolean;
  /**
   * Returns true when a PreToolUse Bash wrapper slot is pending for `toolUseId`.
   */
  hasPendingBashSlot?: (toolUseId: string) => boolean;
  prepareBashCommand: (params: {
    toolUseId: string;
    command: string;
    runInBackground?: boolean;
  }) => Promise<{ wrappedCommand: string } | undefined>;
  confirmBashCompletion: (params: {
    toolUseId: string;
    output?: string;
    rejected?: boolean;
  }) => Promise<void>;
  reducePostToolUseOutput: (params: {
    toolUseId: string;
    toolName: string;
    commandLabel: string;
    output: string;
  }) => Promise<string | undefined>;
};

const CLAUDE_POST_TOOL_REDUCIBLE_TOOLS = new Set(["Grep", "Glob"]);
const MAX_TRACKED_TOOL_USE_IDS = 256;

function rememberBoundedId(set: Set<string>, id: string): void {
  if (set.has(id)) {
    return;
  }
  if (set.size >= MAX_TRACKED_TOOL_USE_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(id);
}

function isClaudeAutoPermissionMode(
  handler: ClaudeTokenMiserHooksHandler,
  input: { permission_mode?: string },
): boolean {
  return handler.isAutoPermissionMode?.() === true || input.permission_mode === "auto";
}

function isNonReducibleBashResponse(response: unknown, extractedOutput: string): boolean {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return false;
  }
  const record = response as {
    isImage?: unknown;
    backgroundTaskId?: unknown;
    persistedOutputPath?: unknown;
    persistedOutputSize?: unknown;
    rawOutputPath?: unknown;
    structuredContent?: unknown;
  };
  if (record.isImage === true) {
    return true;
  }
  if (typeof record.backgroundTaskId === "string" && record.backgroundTaskId.length > 0) {
    return true;
  }
  if (Array.isArray(record.structuredContent) && record.structuredContent.length > 0) {
    return true;
  }
  // If Claude Code already persisted the full output to disk or inline output
  // is truncated below persistedOutputSize, skip PostToolUse reduction so we
  // neither drop the persisted file pointer nor store a truncated preview as
  // exact retrievable lines.
  if (typeof record.persistedOutputPath === "string" && record.persistedOutputPath.length > 0) {
    return true;
  }
  if (typeof record.rawOutputPath === "string" && record.rawOutputPath.length > 0) {
    return true;
  }
  if (
    typeof record.persistedOutputSize === "number"
    && Number.isFinite(record.persistedOutputSize)
    && record.persistedOutputSize > Buffer.byteLength(extractedOutput, "utf8")
  ) {
    return true;
  }
  return false;
}

function buildUpdatedBashToolOutput(response: unknown, reduced: string): unknown {
  if (typeof response === "string") {
    return reduced;
  }
  if (response && typeof response === "object" && !Array.isArray(response)) {
    const record = response as Record<string, unknown>;
    if (typeof record.stdout === "string" || typeof record.stderr === "string") {
      return {
        ...record,
        stdout: reduced,
        stderr: "",
      };
    }
  }
  return undefined;
}

function extractBashResponseText(response: unknown): string {
  if (typeof response === "string") {
    return response;
  }
  if (!response || typeof response !== "object") {
    return "";
  }
  const record = response as { stdout?: unknown; stderr?: unknown };
  const parts: string[] = [];
  if (typeof record.stdout === "string" && record.stdout) {
    parts.push(record.stdout);
  }
  if (typeof record.stderr === "string" && record.stderr) {
    parts.push(record.stderr);
  }
  return parts.join("\n");
}

function buildPostToolCommandLabel(toolName: string, toolInput: unknown): string {
  if (!toolInput || typeof toolInput !== "object") {
    return toolName;
  }
  const input = toolInput as Record<string, unknown>;
  if (toolName === "Grep" && typeof input.pattern === "string") {
    const scope = typeof input.path === "string" ? ` in ${input.path}` : "";
    return `Grep "${input.pattern}"${scope}`;
  }
  if (toolName === "Glob" && typeof input.pattern === "string") {
    const scope = typeof input.path === "string" ? ` in ${input.path}` : "";
    return `Glob "${input.pattern}"${scope}`;
  }
  return toolName;
}

/**
 * Automatic Token Miser hooks for Claude Code:
 * - `PreToolUse` on `Bash`:
 *   - Outside `auto` permission mode (`default`, `bypassPermissions`, etc.),
 *     wraps eligible commands via `updatedInput` (with no permission override
 *     so `canUseTool` and native rules stay intact) so both exit 0 and
 *     exit != 0 noisy outputs are reduced before Claude's native truncation
 *     cap drops failure assertions.
 *   - In `auto` permission mode, skips `updatedInput` rewriting so Claude's
 *     server-side auto-mode classifier reviews and allows the original command
 *     without rejecting hook-modified inputs.
 * - `PostToolUse` on `Bash`: confirms delivered reductions and cleans up slots
 *   for wrapped calls, or reduces oversized unwrapped `auto`-mode outputs via
 *   `updatedToolOutput`.
 * - `PostToolUseFailure` on `Bash`: confirms delivered reductions on exit != 0
 *   (the SDK's `PostToolUseFailureHookSpecificOutput` only accepts
 *   `additionalContext`, not `updatedToolOutput`).
 * - `PostToolUse` on `Grep|Glob`: reduces oversized listings via
 *   `updatedToolOutput` while never touching `Read`, `Edit`, `Write`, or
 *   PwrAgent retrieval tools.
 */
export function claudeTokenMiserHooks(
  handler: ClaudeTokenMiserHooksHandler | undefined,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  if (!handler) {
    return {};
  }
  const wrappedBashToolUseIds = new Set<string>();
  const autoSkippedBashToolUseIds = new Set<string>();
  const settledPostToolUseIds = new Set<string>();
  return {
    PreToolUse: [{
      matcher: "Bash",
      hooks: [async (input) => {
        if (input.hook_event_name !== "PreToolUse" || input.tool_name !== "Bash") {
          return {};
        }
        const toolInput = input.tool_input as Record<string, unknown> | undefined;
        const command = typeof toolInput?.command === "string" ? toolInput.command : "";
        if (!command.trim() || !input.tool_use_id) {
          return {};
        }
        settledPostToolUseIds.delete(input.tool_use_id);
        if (isClaudeAutoPermissionMode(handler, input)) {
          rememberBoundedId(autoSkippedBashToolUseIds, input.tool_use_id);
          return {};
        }
        const prepared = await handler.prepareBashCommand({
          toolUseId: input.tool_use_id,
          command,
          runInBackground: toolInput?.run_in_background === true,
        }).catch(() => undefined);
        if (!prepared) {
          return {};
        }
        rememberBoundedId(wrappedBashToolUseIds, input.tool_use_id);
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            updatedInput: {
              ...toolInput,
              command: prepared.wrappedCommand,
            },
          },
        };
      }],
    }],
    PostToolUse: [{
      matcher: "Bash|Grep|Glob",
      hooks: [async (input) => {
        if (input.hook_event_name !== "PostToolUse" || !input.tool_use_id) {
          return {};
        }
        if (input.tool_name !== "Bash" && !CLAUDE_POST_TOOL_REDUCIBLE_TOOLS.has(input.tool_name)) {
          return {};
        }
        if (settledPostToolUseIds.has(input.tool_use_id)) {
          return {};
        }
        rememberBoundedId(settledPostToolUseIds, input.tool_use_id);
        if (input.tool_name === "Bash") {
          const output = extractBashResponseText(input.tool_response);
          const wasWrapped = wrappedBashToolUseIds.delete(input.tool_use_id)
            || handler.hasPendingBashSlot?.(input.tool_use_id) === true;
          const wasAutoSkipped = autoSkippedBashToolUseIds.delete(input.tool_use_id);
          if (wasWrapped) {
            await handler.confirmBashCompletion({
              toolUseId: input.tool_use_id,
              output,
            }).catch(() => undefined);
            return {};
          }
          const inAutoMode = wasAutoSkipped || isClaudeAutoPermissionMode(handler, input);
          if (!inAutoMode) {
            await handler.confirmBashCompletion({
              toolUseId: input.tool_use_id,
              output,
            }).catch(() => undefined);
            return {};
          }
          const toolInput = input.tool_input as Record<string, unknown> | undefined;
          if (toolInput?.run_in_background === true || isNonReducibleBashResponse(input.tool_response, output)) {
            return {};
          }
          const command = typeof toolInput?.command === "string" ? toolInput.command.trim() : "";
          if (!command || !output) {
            return {};
          }
          const reduced = await handler.reducePostToolUseOutput({
            toolUseId: input.tool_use_id,
            toolName: "Bash",
            commandLabel: command,
            output,
          }).catch(() => undefined);
          if (!reduced) {
            return {};
          }
          const updatedToolOutput = buildUpdatedBashToolOutput(input.tool_response, reduced);
          return updatedToolOutput !== undefined
            ? { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput } }
            : {};
        }
        if (!CLAUDE_POST_TOOL_REDUCIBLE_TOOLS.has(input.tool_name)) {
          return {};
        }
        const response = input.tool_response;
        if (typeof response === "string") {
          const reduced = await handler.reducePostToolUseOutput({
            toolUseId: input.tool_use_id,
            toolName: input.tool_name,
            commandLabel: buildPostToolCommandLabel(input.tool_name, input.tool_input),
            output: response,
          }).catch(() => undefined);
          return reduced
            ? { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: reduced } }
            : {};
        }
        if (response && typeof response === "object" && !Array.isArray(response)) {
          const record = response as Record<string, unknown>;
          if (typeof record.content === "string" && record.content.length > 0) {
            const reduced = await handler.reducePostToolUseOutput({
              toolUseId: input.tool_use_id,
              toolName: input.tool_name,
              commandLabel: buildPostToolCommandLabel(input.tool_name, input.tool_input),
              output: record.content,
            }).catch(() => undefined);
            if (reduced) {
              return {
                hookSpecificOutput: {
                  hookEventName: "PostToolUse",
                  updatedToolOutput: { ...record, content: reduced },
                },
              };
            }
          }
          if (Array.isArray(record.filenames)) {
            const filenames = record.filenames.filter(
              (entry): entry is string => typeof entry === "string",
            );
            if (filenames.length > 0) {
              const reduced = await handler.reducePostToolUseOutput({
                toolUseId: input.tool_use_id,
                toolName: input.tool_name,
                commandLabel: buildPostToolCommandLabel(input.tool_name, input.tool_input),
                output: filenames.join("\n"),
              }).catch(() => undefined);
              return reduced
                ? {
                    hookSpecificOutput: {
                      hookEventName: "PostToolUse",
                      updatedToolOutput: { ...record, filenames: [reduced] },
                    },
                  }
                : {};
            }
          }
        }
        return {};
      }],
    }],
    PostToolUseFailure: [{
      matcher: "Bash",
      hooks: [async (input) => {
        if (input.hook_event_name !== "PostToolUseFailure" || input.tool_name !== "Bash" || !input.tool_use_id) {
          return {};
        }
        wrappedBashToolUseIds.delete(input.tool_use_id);
        autoSkippedBashToolUseIds.delete(input.tool_use_id);
        rememberBoundedId(settledPostToolUseIds, input.tool_use_id);
        await handler.confirmBashCompletion({
          toolUseId: input.tool_use_id,
          output: typeof input.error === "string" ? input.error : "",
          rejected: input.is_interrupt === true,
        }).catch(() => undefined);
        return {};
      }],
    }],
  };
}
