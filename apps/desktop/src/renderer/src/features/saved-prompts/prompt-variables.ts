import { parsePromptVariables, type PromptVariable } from "@pwragent/shared/prompt-template";

/** One variable row in the editor, as typed. */
export type PromptVariableDraft = {
  /** Stable React key; never saved. */
  key: string;
  name: string;
  required: boolean;
  /** Empty means no default. */
  defaultValue: string;
  /** Comma-separated choices; empty means any text. */
  choices: string;
  description: string;
};

let nextDraftKey = 0;

export function newVariableDraft(name = ""): PromptVariableDraft {
  nextDraftKey += 1;
  return { key: `variable-${nextDraftKey}`, name, required: true, defaultValue: "", choices: "", description: "" };
}

export function variableDrafts(variables: readonly PromptVariable[] | undefined): PromptVariableDraft[] {
  return (variables ?? []).map((variable) => ({
    ...newVariableDraft(variable.name),
    // An undeclared `required` is required: previewPromptTemplate treats
    // only an explicit false as optional.
    required: variable.required !== false,
    defaultValue: variable.default ?? "",
    choices: (variable.enum ?? []).join(", "),
    description: variable.description ?? "",
  }));
}

export function splitChoices(choices: string): string[] {
  return choices.split(",").map((choice) => choice.trim()).filter(Boolean);
}

/**
 * The declarations the drafts describe, checked by the same parser the
 * prompt service runs, so the editor refuses what saving would refuse.
 */
export function variablesFromDrafts(drafts: readonly PromptVariableDraft[]): {
  variables: PromptVariable[];
  error?: string;
} {
  const variables = drafts.map((draft) => {
    const choices = splitChoices(draft.choices);
    const variable: PromptVariable = { name: draft.name.trim(), required: draft.required };
    if (draft.defaultValue) variable.default = draft.defaultValue;
    if (draft.description.trim()) variable.description = draft.description.trim();
    if (choices.length) variable.enum = choices;
    return variable;
  });
  try {
    return { variables: parsePromptVariables(variables) };
  } catch (error) {
    return { variables, error: error instanceof Error ? error.message : String(error) };
  }
}

const tokenName = /\{\{\s*([a-zA-Z_][a-zA-Z_0-9-]*(?:\.[a-zA-Z_][a-zA-Z_0-9-]*)*)\s*(?:\||\}\})/g;

/**
 * Names the body writes as `{{name}}` or `{{name | default:"…"}}`, in first
 * use order. A `\{{` is literal text, not a token.
 */
export function templateTokenNames(body: string): string[] {
  const names: string[] = [];
  for (const match of body.matchAll(tokenName)) {
    if (body[match.index - 1] === "\\") continue;
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

/**
 * Tokens the body uses that no variable declares. Dotted names (`repo.name`)
 * are context PwrAgent fills in, so they are never offered as variables.
 */
export function undeclaredTokenNames(body: string, drafts: readonly PromptVariableDraft[]): string[] {
  const declared = new Set(drafts.map((draft) => draft.name.trim()));
  return templateTokenNames(body).filter((name) => !name.includes(".") && !declared.has(name));
}
