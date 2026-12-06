import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { claudeTokenMiserHooks } from "../claude/claude-token-miser-hooks";

type Mode = "default" | "auto" | "bypassPermissions" | "plan";

type Step = {
  preMode: Mode;
  postMode: Mode;
  useHookInputPermissionMode: boolean;
  eligibleForPreWrap: boolean;
  runInBackground: boolean;
  responseShape:
    | "string"
    | "bashObject"
    | "bashObjectPersisted"
    | "bashObjectRawPath"
    | "bashObjectTruncatedSize"
    | "bashStructuredContent"
    | "bashImage"
    | "bashBackground";
  outcome: "post" | "postDuplicate" | "failure";
  oversizedOutput: boolean;
};

const modeArb = fc.constantFrom<Mode>("default", "auto", "bypassPermissions", "plan");

const stepArb: fc.Arbitrary<Step> = fc.record({
  preMode: modeArb,
  postMode: modeArb,
  useHookInputPermissionMode: fc.boolean(),
  eligibleForPreWrap: fc.boolean(),
  runInBackground: fc.boolean(),
  responseShape: fc.constantFrom(
    "string",
    "bashObject",
    "bashObjectPersisted",
    "bashObjectRawPath",
    "bashObjectTruncatedSize",
    "bashStructuredContent",
    "bashImage",
    "bashBackground",
  ),
  outcome: fc.constantFrom("post", "postDuplicate", "failure"),
  oversizedOutput: fc.boolean(),
});

describe("claudeTokenMiserHooks permission-mode invariants", () => {
  it("never rewrites Bash PreToolUse in auto mode and routes unwrapped auto-mode Bash through PostToolUse without double-reducing wrapped calls", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 12 }),
        async (steps) => {
          let liveMode: Mode = "default";
          const activeSlots = new Map<string, string>();
          let prepareCalls = 0;
          let confirmCalls = 0;
          let reduceCalls = 0;

          const hooks = claudeTokenMiserHooks({
            isAutoPermissionMode: () => liveMode === "auto",
            hasPendingBashSlot: (toolUseId) => activeSlots.has(toolUseId),
            prepareBashCommand: async ({ toolUseId, command }) => {
              prepareCalls += 1;
              if (!command.startsWith("eligible:")) {
                return undefined;
              }
              activeSlots.set(toolUseId, command);
              return { wrappedCommand: `wrapped(${command})` };
            },
            confirmBashCompletion: async ({ toolUseId }) => {
              confirmCalls += 1;
              activeSlots.delete(toolUseId);
            },
            reducePostToolUseOutput: async ({ toolUseId, output }) => {
              reduceCalls += 1;
              if (output.length < 1_000) {
                return undefined;
              }
              return `[Token Miser] reduced ${toolUseId}`;
            },
          });

          const preHook = hooks.PreToolUse![0]!.hooks[0]!;
          const postHook = hooks.PostToolUse![0]!.hooks[0]!;
          const failHook = hooks.PostToolUseFailure![0]!.hooks[0]!;

          for (let index = 0; index < steps.length; index++) {
            const step = steps[index]!;
            const toolUseId = `tu-${index}`;
            const command = step.eligibleForPreWrap ? `eligible:cmd-${index}` : `ineligible:cmd-${index}`;
            const preInputMode = step.useHookInputPermissionMode ? step.preMode : undefined;
            // When testing hook-input-only auto detection, keep liveMode non-auto
            // so `input.permission_mode === "auto"` is exercised independently.
            liveMode = step.useHookInputPermissionMode && step.preMode === "auto"
              ? "default"
              : step.preMode;

            const prePrepareBefore = prepareCalls;
            const preResult = await preHook(
              {
                hook_event_name: "PreToolUse",
                session_id: "s-prop",
                transcript_path: "/tmp/t",
                cwd: "/tmp",
                ...(preInputMode ? { permission_mode: preInputMode } : {}),
                tool_name: "Bash",
                tool_input: {
                  command,
                  ...(step.runInBackground ? { run_in_background: true } : {}),
                },
                tool_use_id: toolUseId,
              },
              toolUseId,
              { signal: new AbortController().signal },
            );
            const preSpecific = (preResult as {
              hookSpecificOutput?: { updatedInput?: { command?: string } };
            }).hookSpecificOutput;

            const wasAutoAtPre = step.preMode === "auto";
            const expectedWrapped = !wasAutoAtPre && step.eligibleForPreWrap;

            if (wasAutoAtPre) {
              expect(preSpecific?.updatedInput).toBeUndefined();
              expect(prepareCalls).toBe(prePrepareBefore);
              expect(activeSlots.has(toolUseId)).toBe(false);
            } else if (expectedWrapped) {
              expect(preSpecific?.updatedInput?.command).toBe(`wrapped(${command})`);
              expect(prepareCalls).toBe(prePrepareBefore + 1);
              expect(activeSlots.has(toolUseId)).toBe(true);
            } else {
              expect(preSpecific?.updatedInput).toBeUndefined();
              expect(prepareCalls).toBe(prePrepareBefore + 1);
              expect(activeSlots.has(toolUseId)).toBe(false);
            }

            const postInputMode = step.useHookInputPermissionMode ? step.postMode : undefined;
            liveMode = step.useHookInputPermissionMode && step.postMode === "auto"
              ? "default"
              : step.postMode;

            const reduceBefore = reduceCalls;
            const confirmBefore = confirmCalls;

            if (step.outcome === "failure") {
              const failResult = await failHook(
                {
                  hook_event_name: "PostToolUseFailure",
                  session_id: "s-prop",
                  transcript_path: "/tmp/t",
                  cwd: "/tmp",
                  ...(postInputMode ? { permission_mode: postInputMode } : {}),
                  tool_name: "Bash",
                  tool_input: { command },
                  tool_use_id: toolUseId,
                  error: "command failed",
                },
                toolUseId,
                { signal: new AbortController().signal },
              );
              expect(failResult).toEqual({});
              expect(activeSlots.has(toolUseId)).toBe(false);
              expect(reduceCalls).toBe(reduceBefore);
              continue;
            }

            const rawText = step.oversizedOutput ? "noisy line\n".repeat(200) : "ok\n";
            const toolResponse: unknown = (() => {
              switch (step.responseShape) {
                case "string":
                  return rawText;
                case "bashObject":
                  return { stdout: rawText, stderr: "warn", interrupted: false };
                case "bashObjectPersisted":
                  return {
                    stdout: rawText,
                    stderr: "",
                    interrupted: false,
                    persistedOutputPath: "/tmp/persisted.txt",
                    persistedOutputSize: 50_000,
                  };
                case "bashObjectRawPath":
                  return {
                    stdout: rawText,
                    stderr: "",
                    interrupted: false,
                    rawOutputPath: "/tmp/raw.txt",
                  };
                case "bashObjectTruncatedSize":
                  return {
                    stdout: rawText,
                    stderr: "",
                    interrupted: false,
                    persistedOutputSize: Buffer.byteLength(rawText, "utf8") + 10_000,
                  };
                case "bashStructuredContent":
                  return {
                    stdout: rawText,
                    stderr: "",
                    interrupted: false,
                    structuredContent: [{ type: "text", text: "structured" }],
                  };
                case "bashImage":
                  return { stdout: rawText, stderr: "", interrupted: false, isImage: true };
                case "bashBackground":
                  return { stdout: rawText, stderr: "", interrupted: false, backgroundTaskId: "bg-1" };
              }
            })();

            const postResult = await postHook(
              {
                hook_event_name: "PostToolUse",
                session_id: "s-prop",
                transcript_path: "/tmp/t",
                cwd: "/tmp",
                ...(postInputMode ? { permission_mode: postInputMode } : {}),
                tool_name: "Bash",
                tool_input: {
                  command,
                  ...(step.runInBackground ? { run_in_background: true } : {}),
                },
                tool_response: toolResponse,
                tool_use_id: toolUseId,
              },
              toolUseId,
              { signal: new AbortController().signal },
            );
            const postSpecific = (postResult as {
              hookSpecificOutput?: { hookEventName?: string; updatedToolOutput?: unknown };
            }).hookSpecificOutput;

            expect(activeSlots.has(toolUseId)).toBe(false);

            // Redelivered PostToolUse for the same toolUseId must always be a no-op,
            // even if permissionMode switches to auto before the duplicate arrives.
            if (step.outcome === "postDuplicate") {
              const reduceAfterFirst = reduceCalls;
              const confirmAfterFirst = confirmCalls;
              liveMode = "auto";
              const dupResult = await postHook(
                {
                  hook_event_name: "PostToolUse",
                  session_id: "s-prop",
                  transcript_path: "/tmp/t",
                  cwd: "/tmp",
                  permission_mode: "auto",
                  tool_name: "Bash",
                  tool_input: {
                    command,
                    ...(step.runInBackground ? { run_in_background: true } : {}),
                  },
                  tool_response: toolResponse,
                  tool_use_id: toolUseId,
                },
                toolUseId,
                { signal: new AbortController().signal },
              );
              expect(dupResult).toEqual({});
              expect(reduceCalls).toBe(reduceAfterFirst);
              expect(confirmCalls).toBe(confirmAfterFirst);
            }

            if (expectedWrapped) {
              // Wrapped commands must confirm their PreToolUse slot and NEVER double-reduce.
              expect(confirmCalls).toBe(confirmBefore + 1);
              expect(reduceCalls).toBe(reduceBefore);
              expect(postSpecific?.updatedToolOutput).toBeUndefined();
              continue;
            }

            const autoApplicable = wasAutoAtPre || step.postMode === "auto";
            const reducibleResponse = !step.runInBackground
              && (step.responseShape === "string" || step.responseShape === "bashObject");

            if (autoApplicable && reducibleResponse) {
              expect(reduceCalls).toBe(reduceBefore + 1);
              if (step.oversizedOutput) {
                expect(postSpecific?.hookEventName).toBe("PostToolUse");
                if (step.responseShape === "string") {
                  expect(postSpecific?.updatedToolOutput).toBe(`[Token Miser] reduced ${toolUseId}`);
                } else {
                  const updated = postSpecific?.updatedToolOutput as Record<string, unknown>;
                  expect(updated).toMatchObject({
                    stdout: `[Token Miser] reduced ${toolUseId}`,
                    stderr: "",
                    interrupted: false,
                  });
                }
              } else {
                expect(postSpecific?.updatedToolOutput).toBeUndefined();
              }
            } else {
              expect(reduceCalls).toBe(reduceBefore);
              expect(postSpecific?.updatedToolOutput).toBeUndefined();
            }
          }
        },
      ),
    );
  });
});
