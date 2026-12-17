import { useId, useMemo, useState } from "react";
import { previewPromptTemplate, type PromptVariable } from "@pwragent/shared/prompt-template";
import { Select } from "../../components/Select";
import {
  newVariableDraft,
  splitChoices,
  templateTokenNames,
  undeclaredTokenNames,
  type PromptVariableDraft,
} from "./prompt-variables";

/**
 * The variables a prompt declares: each one's name, whether a caller must
 * fill it in, a default, and an optional fixed list of choices. A token the
 * body uses but no row declares is offered for adding.
 */
export function PromptVariablesEditor(props: {
  body: string;
  drafts: PromptVariableDraft[];
  disabled?: boolean;
  error?: string;
  onChange: (drafts: PromptVariableDraft[]) => void;
}) {
  const { drafts, disabled } = props;
  const errorId = useId();
  const undeclared = undeclaredTokenNames(props.body, drafts);
  const update = (key: string, patch: Partial<PromptVariableDraft>) => {
    props.onChange(drafts.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)));
  };
  return (
    <fieldset className="prompt-variables" aria-describedby={props.error ? errorId : undefined}>
      <legend className="prompt-variables__legend">Variables</legend>
      {drafts.length === 0 ? (
        <p className="prompt-variables__empty">
          Workflows and scripts fill variables by name. The composer offers each {"{{token}}"} as a field.
        </p>
      ) : (
        <ul className="prompt-variables__rows">
          {drafts.map((draft, index) => {
            const label = draft.name.trim() || `variable ${index + 1}`;
            const choices = splitChoices(draft.choices);
            return (
              <li key={draft.key} className="prompt-variables__row">
                <input
                  aria-label={`Variable ${index + 1} name`}
                  className="settings-input prompt-variables__name"
                  disabled={disabled}
                  placeholder="name"
                  spellCheck={false}
                  value={draft.name}
                  onChange={(event) => update(draft.key, { name: event.target.value })}
                />
                <span className="prompt-variables__required">
                  {/* The settings-switch look without SettingsSwitch: a
                      variable's flag is part of this prompt, not a setting
                      Settings search should index or reveal. */}
                  <button
                    aria-checked={draft.required}
                    aria-label={`${label} required`}
                    className={`settings-switch${draft.required ? " is-on" : ""}`}
                    disabled={disabled}
                    role="switch"
                    type="button"
                    onClick={() => update(draft.key, { required: !draft.required })}
                  >
                    <span aria-hidden="true" className="settings-switch__track">
                      <span className="settings-switch__thumb" />
                    </span>
                  </button>
                  <span aria-hidden="true">Required</span>
                </span>
                <input
                  aria-label={`${label} choices`}
                  className="settings-input"
                  disabled={disabled}
                  placeholder="Choices (optional)"
                  title="Separate choices with commas. Leave blank to allow any text."
                  value={draft.choices}
                  onChange={(event) => update(draft.key, { choices: event.target.value })}
                />
                {choices.length ? (
                  <Select<string>
                    aria-label={`${label} default`}
                    className="settings-select"
                    disabled={disabled}
                    options={[
                      { value: "", label: "No default" },
                      ...(draft.defaultValue && !choices.includes(draft.defaultValue)
                        ? [{ value: draft.defaultValue, label: `${draft.defaultValue} (not a choice)`, disabled: true }]
                        : []),
                      ...choices.map((choice) => ({ value: choice, label: choice })),
                    ]}
                    value={draft.defaultValue}
                    onChange={(defaultValue) => update(draft.key, { defaultValue })}
                  />
                ) : (
                  <input
                    aria-label={`${label} default`}
                    className="settings-input"
                    disabled={disabled}
                    placeholder="No default"
                    value={draft.defaultValue}
                    onChange={(event) => update(draft.key, { defaultValue: event.target.value })}
                  />
                )}
                <button
                  aria-label={`Remove ${label}`}
                  className="button button--secondary prompt-variables__remove"
                  disabled={disabled}
                  type="button"
                  onClick={() => props.onChange(drafts.filter((each) => each.key !== draft.key))}
                >
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {props.error ? <p className="settings-row__error" id={errorId} role="alert">{props.error}</p> : null}
      <div className="prompt-variables__actions">
        <button
          className="button button--secondary"
          disabled={disabled}
          type="button"
          onClick={() => props.onChange([...drafts, newVariableDraft()])}
        >
          Add variable
        </button>
        {undeclared.map((name) => (
          <button
            key={name}
            aria-label={`Declare {{${name}}}`}
            className="button button--secondary prompt-variables__token"
            disabled={disabled}
            type="button"
            onClick={() => props.onChange([...drafts, newVariableDraft(name)])}
          >
            + {`{{${name}}}`}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * Fills the prompt with test values, the way a workflow or script renders
 * it, and says which variables are still missing or invalid. Dotted context
 * tokens (`{{repo.name}}`) are filled in by PwrAgent when the prompt runs.
 */
export function PromptPreview(props: { body: string; variables: readonly PromptVariable[]; label?: string }) {
  const headingId = useId();
  const [values, setValues] = useState<Record<string, string>>({});
  const result = useMemo(() => {
    const filled: Record<string, string> = Object.fromEntries(
      Object.entries(values).filter(([, value]) => value !== ""),
    );
    // Context PwrAgent fills in at run time reads as its own name here.
    for (const name of templateTokenNames(props.body)) {
      if (name.includes(".") && !props.variables.some((variable) => variable.name === name)) {
        filled[name] = `‹${name}›`;
      }
    }
    try {
      return previewPromptTemplate({ body: props.body, variables: [...props.variables] }, filled);
    } catch (error) {
      return { text: "", missing: [], resolved: [], errors: [error instanceof Error ? error.message : String(error)] };
    }
  }, [props.body, props.variables, values]);
  return (
    <section className="prompt-preview" aria-labelledby={headingId}>
      <h3 className="prompt-preview__heading" id={headingId}>{props.label ?? "Preview"}</h3>
      {props.variables.length ? (
        <div className="prompt-preview__values">
          {props.variables.map((variable) => (
            <label key={variable.name} className="prompt-preview__value">
              <span>
                {variable.name}
                {variable.required === false ? null : <span className="prompt-preview__mark"> required</span>}
              </span>
              {variable.enum?.length ? (
                <Select<string>
                  aria-label={`Test value for ${variable.name}`}
                  className="settings-select"
                  options={[
                    { value: "", label: variable.default ? `Default (${variable.default})` : "Not set" },
                    ...variable.enum.map((choice) => ({ value: choice, label: choice })),
                  ]}
                  value={values[variable.name] ?? ""}
                  onChange={(value) => setValues((current) => ({ ...current, [variable.name]: value }))}
                />
              ) : (
                <input
                  aria-label={`Test value for ${variable.name}`}
                  className="settings-input"
                  placeholder={variable.default ? `Default: ${variable.default}` : "Not set"}
                  value={values[variable.name] ?? ""}
                  onChange={(event) => {
                    const value = event.target.value;
                    setValues((current) => ({ ...current, [variable.name]: value }));
                  }}
                />
              )}
            </label>
          ))}
        </div>
      ) : null}
      <pre className="prompt-preview__text" aria-label="Rendered prompt" tabIndex={0}>{result.text || " "}</pre>
      <div className="prompt-preview__status" role="status">
        {result.errors.length ? (
          <ul className="prompt-preview__errors">
            {result.errors.map((error) => <li key={error}>{error}</li>)}
          </ul>
        ) : (
          <span className="prompt-preview__ok">
            {result.missing.length
              ? `Renders. Unset and optional: ${result.missing.join(", ")}.`
              : "Renders with every variable set."}
          </span>
        )}
      </div>
    </section>
  );
}
