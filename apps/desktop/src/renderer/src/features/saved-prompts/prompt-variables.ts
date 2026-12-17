import { parsePromptVariables, promptTemplateTokenNames as templateTokenNames, type PromptVariable } from "@pwragent/shared/prompt-template";

/** One variable row in the editor, as typed. */
export type PromptVariableDraft = {
  /** Stable React key; never saved. */
  key: string;
  name: string;
  required: boolean;
  /** Only undefined means no default. */
  defaultValue?: string;
  /** Keep existing declarations structured until the operator edits this field. */
  choices: string | string[];
  description: string;
};

let nextDraftKey = 0;

export function newVariableDraft(name = ""): PromptVariableDraft {
  nextDraftKey += 1;
  return { key: `variable-${nextDraftKey}`, name, required: true, choices: "", description: "" };
}

export function variableDrafts(variables: readonly PromptVariable[] | undefined): PromptVariableDraft[] {
  return (variables ?? []).map((variable) => ({
    ...newVariableDraft(variable.name),
    // An undeclared `required` is required: previewPromptTemplate treats
    // only an explicit false as optional.
    required: variable.required !== false,
    defaultValue: variable.default,
    choices: variable.enum ?? [],
    description: variable.description ?? "",
  }));
}

export function choiceText(choices: PromptVariableDraft["choices"]): string {
  if (typeof choices === "string") return choices;
  const plain = choices.join(", ");
  return plain.startsWith("[") || choices.some(value => !value || value !== value.trim() || /[,\r\n]/.test(value))
    ? JSON.stringify(choices) : plain;
}

export function splitChoices(choices: PromptVariableDraft["choices"]): string[] | undefined {
  if (Array.isArray(choices)) return choices;
  if (choices.trimStart().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(choices);
      if (Array.isArray(parsed) && parsed.every(value => typeof value === "string")) return parsed;
    } catch {
      // Keep incomplete input editable, but never save it as different choices.
    }
    return undefined;
  }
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
  const variables: PromptVariable[] = [];
  for (const draft of drafts) {
    const choices = splitChoices(draft.choices);
    if (!choices) return { variables, error: "Enter choices as a JSON array of strings." };
    const variable: PromptVariable = { name: draft.name.trim(), required: draft.required };
    if (draft.defaultValue !== undefined) variable.default = draft.defaultValue;
    if (draft.description.trim()) variable.description = draft.description.trim();
    if (choices.length) variable.enum = choices;
    variables.push(variable);
  }
  try {
    return { variables: parsePromptVariables(variables) };
  } catch (error) {
    return { variables, error: error instanceof Error ? error.message : String(error) };
  }
}

export { templateTokenNames };

/**
 * Tokens the body uses that no variable declares. Dotted names (`repo.name`)
 * are context PwrAgent fills in, so they are never offered as variables.
 */
export function undeclaredTokenNames(body: string, drafts: readonly PromptVariableDraft[]): string[] {
  const declared = new Set(drafts.map((draft) => draft.name.trim()));
  return templateTokenNames(body).filter((name) => !name.includes(".") && !declared.has(name));
}
