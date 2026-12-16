/**
 * Grok writes its plan to the session's `plan.md` with its edit tools, then
 * calls `exit_plan_mode`. The live request carries the plan, but Grok's own
 * replay of that call does not (a 1.0.92 capture: `rawOutput` is null after
 * an abandoned request, `PlanReady.plan_content` after an approved one). The
 * plan.md edits are replayed in full, so the plan is rebuilt from them. Both
 * a live window and a reload see the same events, so both draw the same plan.
 */

const PLAN_FILE = /[\\/]sessions[\\/].+[\\/]plan\.md$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(record: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function grokToolName(update: Record<string, unknown>): string | undefined {
  return readString(asRecord(asRecord(update._meta)?.["x.ai/tool"]), "name");
}

/** True for Grok's `exit_plan_mode` tool call, live or replayed. */
export function isGrokExitPlanCall(update: Record<string, unknown>): boolean {
  return grokToolName(update) === "exit_plan_mode"
    || readString(asRecord(update.rawInput), "variant") === "ExitPlanMode";
}

/** Replaces the first occurrence only, with no `$` pattern expansion. */
function replaceOnce(text: string, search: string, replacement: string): string | undefined {
  const index = text.indexOf(search);
  return index === -1 ? undefined : text.slice(0, index) + replacement + text.slice(index + search.length);
}

export class GrokExitPlanTracker {
  /** The plan file's text, or undefined once an edit could not be followed. */
  private planText: string | undefined;
  /** Edit inputs seen before their call completed, by tool call id. */
  private readonly pendingEdits = new Map<string, Record<string, unknown>>();
  private readonly appliedEdits = new Set<string>();
  private readonly shownCalls = new Set<string>();

  /**
   * Follows one `tool_call` / `tool_call_update`. Returns the plan to show
   * when the update is Grok's `exit_plan_mode` call, once per call.
   */
  observe(update: Record<string, unknown>, toolCallId: string | undefined): string | undefined {
    if (!toolCallId) return undefined;
    this.followPlanFileEdit(update, toolCallId);
    if (!isGrokExitPlanCall(update) || this.shownCalls.has(toolCallId)) return undefined;
    const reported = readString(asRecord(asRecord(update.rawOutput)?.PlanReady), "plan_content", "planContent");
    // The file comes first so a live call and its replay agree; an approved
    // call's report fills in when the file was never seen.
    const plan = (this.planText ?? reported)?.trim();
    if (!plan) return undefined;
    this.shownCalls.add(toolCallId);
    return plan;
  }

  private followPlanFileEdit(update: Record<string, unknown>, toolCallId: string): void {
    if (this.appliedEdits.has(toolCallId)) return;
    const input = asRecord(update.rawInput);
    if (input && PLAN_FILE.test(readString(input, "file_path", "filePath", "path") ?? "")) {
      this.pendingEdits.set(toolCallId, input);
    }
    const edit = this.pendingEdits.get(toolCallId);
    if (!edit || readString(update, "status") !== "completed") return;
    this.pendingEdits.delete(toolCallId);
    this.appliedEdits.add(toolCallId);
    const content = readString(edit, "content");
    if (content !== undefined) {
      this.planText = content;
      return;
    }
    const search = readString(edit, "old_string", "oldString");
    const replacement = readString(edit, "new_string", "newString");
    if (search === undefined || replacement === undefined) return;
    this.planText = search === ""
      ? replacement
      : this.planText === undefined ? undefined : replaceOnce(this.planText, search, replacement);
  }
}
