/**
 * Grok writes its plan to the session's `plan.md` with its edit tools, then
 * calls `exit_plan_mode`. The live request carries the plan, but Grok's own
 * replay of that call does not (a 1.0.92 capture: `rawOutput` is null after
 * an abandoned request, `PlanReady.plan_content` after an approved one). The
 * plan.md edits are replayed in full, so the plan is rebuilt from them. Both
 * a live window and a reload see the same events, so both draw the same plan.
 */

// `~/.grok/sessions/<encoded cwd>/<session id>/plan.md`: exactly two segments
// under `sessions`, so a repository file such as `sessions/notes/plan.md`
// that Grok edits while working never stands in for the plan.
const PLAN_FILE = /[\\/]sessions[\\/][^\\/]+[\\/][^\\/]+[\\/]plan\.md$/;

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

// Grok's read-only tools (1.0.92 capture). Any other call that names the
// plan file may have changed it.
const READ_ONLY_VARIANTS = new Set(["ReadFile", "ListDir", "Grep"]);
const EDIT_FIELDS = ["content", "old_string", "oldString", "new_string", "newString"];

/**
 * True when the call can change the file it names: it carries edit fields,
 * or is a tool other than a known read. An unknown edit is then dropped
 * rather than followed with the text from before it.
 */
function changesFile(input: Record<string, unknown>): boolean {
  if (EDIT_FIELDS.some((field) => field in input)) return true;
  const variant = readString(input, "variant");
  return variant !== undefined && !READ_ONLY_VARIANTS.has(variant);
}

/** Applies Grok's search-and-replace edit, with no `$` pattern expansion. */
function replaceText(text: string, search: string, replacement: string, all: boolean): string | undefined {
  if (!text.includes(search)) return undefined;
  if (all) return text.split(search).join(replacement);
  const index = text.indexOf(search);
  return text.slice(0, index) + replacement + text.slice(index + search.length);
}

export class GrokExitPlanTracker {
  /** Each plan file's text, or undefined once an edit to it could not be followed. */
  private readonly planTexts = new Map<string, string | undefined>();
  /** The plan file Grok edited last. */
  private planPath: string | undefined;
  /** Edit inputs seen before their call completed, by tool call id. */
  private readonly pendingEdits = new Map<string, { path: string; input: Record<string, unknown> }>();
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
    const written = this.planPath === undefined ? undefined : this.planTexts.get(this.planPath);
    // The file comes first so a live call and its replay agree; an approved
    // call's report fills in when the file was never seen or not followed.
    const plan = (written ?? reported)?.trim();
    if (!plan) return undefined;
    this.shownCalls.add(toolCallId);
    return plan;
  }

  private followPlanFileEdit(update: Record<string, unknown>, toolCallId: string): void {
    if (this.appliedEdits.has(toolCallId)) return;
    const input = asRecord(update.rawInput);
    const path = readString(input, "file_path", "filePath", "path");
    if (input && path && PLAN_FILE.test(path) && changesFile(input)) this.pendingEdits.set(toolCallId, { path, input });
    const edit = this.pendingEdits.get(toolCallId);
    const status = readString(update, "status");
    if (!edit || (status !== "completed" && status !== "failed")) return;
    this.pendingEdits.delete(toolCallId);
    if (status === "failed") return;
    this.appliedEdits.add(toolCallId);
    this.planPath = edit.path;
    this.planTexts.set(edit.path, editedText(this.planTexts.get(edit.path), edit.input));
  }
}

/** The plan file after one completed edit, or undefined when it cannot be followed. */
function editedText(text: string | undefined, input: Record<string, unknown>): string | undefined {
  const content = readString(input, "content");
  if (content !== undefined) return content;
  const search = readString(input, "old_string", "oldString");
  const replacement = readString(input, "new_string", "newString");
  if (search === undefined || replacement === undefined) return undefined;
  if (search === "") return replacement;
  return text === undefined ? undefined : replaceText(text, search, replacement, input.replace_all === true);
}
