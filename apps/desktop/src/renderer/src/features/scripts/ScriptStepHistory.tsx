import type { ScriptStepReceipt } from "@pwragent/shared/scripts";

const outcomes = {
  completed: "Completed",
  failed: "Failed",
  unconfirmed: "Unconfirmed",
} satisfies Record<ScriptStepReceipt["outcome"], string>;

export function ScriptStepHistory({ steps }: { steps?: readonly ScriptStepReceipt[] }) {
  if (!steps?.length) return null;
  return <div role="group" aria-label="Script steps">
    <strong>Script steps</strong>
    {steps.map(step => <details key={step.labelDigest}>
      <summary>{step.kind} · {outcomes[step.outcome]}{step.replayed && " · Replayed"} · {step.labelDigest.slice(0, 12)}</summary>
      <small>Label SHA-256</small>
      <code>{step.labelDigest}</code>
      {step.replayed && <p>The owner reused the recorded outcome without dispatching another call.</p>}
    </details>)}
  </div>;
}
