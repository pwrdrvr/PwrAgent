import type { HookCallbackMatcher, HookEvent } from "@anthropic-ai/claude-agent-sdk";

export type ClaudeTokenMiserHooksHandler = {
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
 * - `PreToolUse` on `Bash`: wraps eligible commands via `updatedInput` (with
 *   no permission override so `canUseTool` and native rules stay intact) so
 *   both exit 0 and exit != 0 noisy outputs are reduced before Claude's native
 *   truncation cap drops failure assertions.
 * - `PostToolUse` on `Bash`: confirms delivered reductions and cleans up slots.
 * - `PostToolUseFailure` on `Bash`: confirms delivered reductions on exit != 0.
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
        const prepared = await handler.prepareBashCommand({
          toolUseId: input.tool_use_id,
          command,
          runInBackground: toolInput?.run_in_background === true,
        }).catch(() => undefined);
        if (!prepared) {
          return {};
        }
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
        if (input.tool_name === "Bash") {
          const output = extractBashResponseText(input.tool_response);
          await handler.confirmBashCompletion({
            toolUseId: input.tool_use_id,
            output,
          }).catch(() => undefined);
          return {};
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
