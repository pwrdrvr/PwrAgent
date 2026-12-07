/**
 * `{{name}}` fields in a saved prompt's text. Picking a prompt that has
 * them selects the first, so typing fills it in; Tab then selects the next
 * field after the selection and Shift+Tab the one before. When no field is
 * left in that direction, the key does what it always does (Tab leaves the
 * composer), and the fields are finished: Tab never traps focus.
 */
export type PromptField = {
  start: number;
  end: number;
  name: string;
};

/** `{{` then a name on one line without braces, then `}}`. */
const FIELD = /\{\{([^{}\n]{1,80})\}\}/g;

export function promptFields(text: string): PromptField[] {
  const fields: PromptField[] = [];
  for (const match of text.matchAll(FIELD)) {
    const name = match[1]!.trim();
    if (!name) continue;
    fields.push({ start: match.index, end: match.index + match[0].length, name });
  }
  return fields;
}

/** The first field in `[from, to)`, to select after inserting a prompt there. */
export function firstPromptField(text: string, from: number, to: number): PromptField | undefined {
  return promptFields(text).find((field) => field.start >= from && field.end <= to);
}

export type PromptFieldKey = {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
};

export type PromptFieldKeyAction =
  /** Select this field and claim the key. */
  | { type: "select"; field: PromptField }
  /** No field that way: the key keeps its usual meaning, and fields end. */
  | { type: "finish" }
  | undefined;

/**
 * What Tab does while a prompt's fields are being filled. Forward goes to
 * the first field starting at or after the selection's end; backward to the
 * last field ending at or before its start. A field the operator already
 * typed over is no longer a field, so filling them in order never revisits
 * one. Other keys, and Tab with Alt, Ctrl or Meta, are left alone.
 */
export function promptFieldKeyAction(params: {
  event: PromptFieldKey;
  active: boolean;
  text: string;
  selectionStart: number;
  selectionEnd: number;
}): PromptFieldKeyAction {
  const { event } = params;
  if (!params.active || event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return undefined;
  const fields = promptFields(params.text);
  const field = event.shiftKey
    ? fields.filter((candidate) => candidate.end <= params.selectionStart).at(-1)
    : fields.find((candidate) => candidate.start >= params.selectionEnd);
  return field ? { type: "select", field } : { type: "finish" };
}
