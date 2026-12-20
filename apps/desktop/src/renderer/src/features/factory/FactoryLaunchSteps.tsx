import {
  FACTORY_PR_LATE_SKILLS,
  MAX_FACTORY_PROMPT_TEXT_LENGTH,
  MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH,
  resolveStepPromptText,
  type FactoryPromptSnippet,
  type FactoryWorkflowStep,
} from "@pwragent/shared/factory-workflow";
import { Select } from "../../components/Select";

export function FactoryLaunchSteps({ steps, onChange, projectKey, snippets, disabled }: {
  steps: FactoryWorkflowStep[];
  onChange: (next: FactoryWorkflowStep[]) => void;
  projectKey: string;
  snippets: readonly FactoryPromptSnippet[];
  disabled: boolean;
}) {
  const reviewIndex = steps.findIndex((step) => step.kind === "review");
  const update = (index: number, patch: Partial<FactoryWorkflowStep>) =>
    onChange(steps.map((step, i) => i === index ? { ...step, ...patch } : step));
  function move(from: number, to: number) {
    const next = [...steps];
    next.splice(to, 0, ...next.splice(from, 1));
    onChange(next);
  }
  function addPrompt() {
    const next = [...steps];
    next.splice(reviewIndex, 0, {
      id: "prompt-" + crypto.randomUUID(), label: "Additional check",
      kind: "prompt", when: "always", text: "", gate: "auto", enabled: true,
    });
    onChange(next);
  }
  return (
    <section>
      <h3>Before publication</h3>
      <p>Start on a clean branch ahead of its base after the coding turn ends. Keep drafts closed until verification passes.</p>
      <ol className="factory-launch-steps">
        {steps.map((step, index) => {
          const extra = step.kind === "prompt" && step.id !== "investigate";
          const prompt = resolveStepPromptText(step, projectKey, snippets);
          return (
            <li key={step.id}>
              <strong>{step.label}</strong>
              {step.kind === "prompt" && (
                <>
                  {extra ? (
                    <div className="factory-launch-actions">
                      <label>Step name
                        <input value={step.label} maxLength={MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH}
                          onChange={(event) => update(index, { label: event.target.value })} />
                      </label>
                      <button type="button" className="factory-link-btn" disabled={index <= 2}
                        onClick={() => move(index, index - 1)}>Move up</button>
                      <button type="button" className="factory-link-btn" disabled={index + 1 >= reviewIndex}
                        onClick={() => move(index, index + 1)}>Move down</button>
                      <button type="button" className="factory-link-btn"
                        onClick={() => onChange(steps.filter((row) => row.id !== step.id))}>Remove</button>
                    </div>
                  ) : <p>Required on the owner · {FACTORY_PR_LATE_SKILLS.join(" · ")}</p>}
                  <label>{extra ? step.label + " prompt" : "Investigation prompt"}
                    <textarea rows={extra ? 3 : 6} maxLength={MAX_FACTORY_PROMPT_TEXT_LENGTH} value={prompt.text}
                      onChange={(event) => update(index, { text: event.target.value, snippetId: undefined })} />
                  </label>
                  {step.snippetId && <p>Snippet · {prompt.snippetName ?? "Unavailable"}. Editing saves a project copy.</p>}
                </>
              )}
              {step.kind === "review" && (
                <label>Independent review with auto-fix
                  <Select value={step.resolveFindings === false ? "off" : String(step.fixRounds ?? 2)} disabled={disabled}
                    options={[{ value: "off", label: "No automatic repairs" },
                      ...[1, 2, 3].map((n) => ({ value: String(n), label: n === 1 ? "1 repair round" : n + " repair rounds" }))]}
                    onChange={(value) => update(index, value === "off" ? { resolveFindings: false }
                      : { resolveFindings: true, fixRounds: Number(value) })} />
                </label>
              )}
              {step.kind !== "open_pr" && (
                <button type="button" className="factory-link-btn" aria-pressed={step.gate === "pause"}
                  aria-label={"Pause after step · " + (step.gate === "pause" ? "On" : "Off") + " · " + step.label} onClick={() => update(index, { gate: step.gate === "pause" ? "auto" : "pause" })}>
                  {step.gate === "pause" ? "Pause after step · On" : "Pause after step · Off"}
                </button>
              )}
              {index === reviewIndex - 1 && <button type="button" className="button button--secondary factory-btn--sm"
                disabled={steps.length >= 128} onClick={addPrompt}>Add prompt before review</button>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
