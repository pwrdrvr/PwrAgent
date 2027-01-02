import { useEffect, useRef, useState } from "react";
import { formatExactDecisionUsd } from "@pwragent/shared/decision-models";
import type { FactoryConditionalMergeGate } from "@pwragent/shared/factory-autopilot";
import type { FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import { useDesktopApi } from "../../lib/desktop-api";
import { stageTurnLink } from "./factory-stage-link";

type TraceProps = {
  reference: string;
  peerInstanceId?: string;
  run: FactoryWorkflowRun;
  head?: string;
  base?: string;
  policyKey?: string;
  hideCurrentReason?: boolean;
};

function money(amount?: number) {
  return amount === undefined ? "Unavailable" : formatExactDecisionUsd(amount);
}

export function FactoryStageTrace({ reference, peerInstanceId, run, head, base, policyKey, hideCurrentReason }: TraceProps) {
  const api = useDesktopApi();
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(false);
  const epoch = useRef(0);
  useEffect(() => () => { epoch.current++; }, []);
  async function open(turnId: string) {
    const ticket = ++epoch.current;
    setReading(true);
    setError(undefined);
    try {
      const url = api?.readThread && await stageTurnLink(
        api.readThread, reference, turnId, () => epoch.current === ticket, peerInstanceId,
      );
      if (epoch.current !== ticket) return;
      if (!url || !api?.openFactoryThread) throw new Error("Turn unavailable in the last ten transcript pages. Open the owning thread to inspect its history.");
      await api.openFactoryThread(url);
    } catch (cause) {
      if (epoch.current === ticket) setError(cause instanceof Error ? cause.message : "Unable to open the turn.");
    } finally {
      if (epoch.current === ticket) setReading(false);
    }
  }
  const turnLink = (id: string) => (
    <button type="button" className="factory-link-btn" disabled={reading} onClick={() => void open(id)}>Open turn {id}</button>
  );
  const labels = new Map(run.log?.map((entry) => [entry.stepId, entry.stepLabel]));
  const stepLabel = (id: string) => labels.get(id) ?? id;
  const attempts = run.log?.flatMap(({ attempt, headOid }) => attempt ? [{ ...attempt, headOid }] : []) ?? [];
  const failedStale = run.failed
    ? (head && run.failed.headOid && head !== run.failed.headOid ? "Head changed"
      : base && run.failed.baseOid && base !== run.failed.baseOid ? "Base changed"
      : policyKey && run.failed.policyKey && policyKey !== run.failed.policyKey ? "Policy changed"
      : undefined)
    : undefined;
  return (
    <div className="factory-stage-trace">
      <strong>Stage history · {run.workflowId}</strong>
      {run.running && (
        run.running.uxHold || run.running.quotaHold
          ? <p>Waiting · {stepLabel(run.running.stepId)} {run.running.turnId && turnLink(run.running.turnId)}</p>
          : <p>Running · {stepLabel(run.running.stepId)} {run.running.turnId && turnLink(run.running.turnId)}</p>
      )}
      {run.failed && (
        failedStale
          ? <p>{stepLabel(run.failed.stepId)} failed{run.failed.headOid ? <> at <code>{run.failed.headOid.slice(0, 10)}</code></> : null} · {failedStale}</p>
          : hideCurrentReason
            ? <p>{stepLabel(run.failed.stepId)} failed{run.failed.headOid ? <> at <code>{run.failed.headOid.slice(0, 10)}</code></> : null}</p>
            : <p>Held at {stepLabel(run.failed.stepId)} · {run.failed.reason}</p>
      )}
      {attempts.length > 0 && (
        <details>
          <summary>Recent model attempts · {attempts.length}</summary>
          <ol>
            {attempts.map((attempt, index) => (
              <li key={attempt.turnId + "-" + index}>
                {attempt.role} · <code>{attempt.headOid?.slice(0, 10)}</code> · {turnLink(attempt.turnId)}
                <p>{attempt.model}{attempt.reasoningEffort && " · " + attempt.reasoningEffort} · Reserved up to {money(attempt.reservedUsd)}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
      {run.done.map((step, index) => {
        const stale = head && head !== step.headOid ? "Head changed"
          : base && base !== step.baseOid ? "Base changed"
          : policyKey && policyKey !== step.policyKey ? "Policy changed" : undefined;
        return (
          <details key={step.stepId + "-" + index}>
            <summary>{labels.get(step.stepId) ?? step.stepId} · <code>{step.headOid.slice(0, 10)}</code>
              {stale && " · " + stale}
            </summary>
            <p>{new Date(step.at).toLocaleString()}</p>
            <p>Commit · <code>{step.headOid}</code></p>
            <p>Base · <code>{step.baseOid ?? "Unavailable"}</code></p>
            <p>Policy · <code>{step.policyKey ?? "Unavailable"}</code></p>
            {step.reviewId && <p>Review · <code>{step.reviewId}</code></p>}
            {step.reviewedHeadOid && <p>Verified through · <code>{step.reviewedHeadOid}</code></p>}
            {step.turnId && turnLink(step.turnId)}
            <p>Model · {step.model ?? "Unavailable"} · Spend · {money(step.spendUsd)}</p>
            {step.fallback && <p>Fallback · {step.fallback}</p>}
            {step.detail && <p>{step.detail}</p>}
            {step.verification && (
              <>
                <p>Check receipt · <code>{step.verification.claimId}</code></p>
                {step.verification.commands.map((check, i) => (
                  <p key={i}><code>{check.command}</code> · Exit {check.exitCode} · Output digest <code>{check.outputDigest}</code></p>
                ))}
              </>
            )}
          </details>
        );
      })}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function PublishedStageTrace({ gate, head, base }: {
  gate: FactoryConditionalMergeGate;
  head?: string;
  base?: string;
}) {
  const read = useDesktopApi()?.readFactoryStageHistory;
  const [run, setRun] = useState<FactoryWorkflowRun>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const risk = gate.assessment;
  async function load() {
    if (!read || pending) return;
    setPending(true);
    setError(undefined);
    try {
      const result = await read(gate.threadRef);
      if (!result || result.backend !== gate.threadBackend || result.threadId !== gate.threadId) {
        throw new Error("No retained history for this thread.");
      }
      setRun(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The owning machine is unavailable.");
    } finally {
      setPending(false);
    }
  }
  return (
    <section className="factory-stage-trace">
      <h3>PR Late · {risk?.band ?? "Unclassified"}</h3>
      <p>Recommendation · {gate.recommendation === "merge" ? "Would merge" : gate.recommendation === "human_review" ? "Human review" : "Hold"}</p>
      <p>Merge gate · {gate.status} · {gate.reason ?? "Reason unavailable"}</p>
      <p>Human approvals · {gate.filledHumanSeats ?? "—"} of {gate.requiredHumanSeats ?? "—"}</p>
      <p>Reviewed commit · <code>{gate.reviewedHeadOid ?? "Unconfirmed"}</code></p>
      {risk ? (
        <>
          <p>{risk.reason}</p>
          <p>Head · <code>{risk.headOid}</code> · {stamp(head, risk.headOid)}</p>
          <p>Base · <code>{risk.baseOid}</code> · {stamp(base, risk.baseOid)}</p>
          <p>{risk.provider} {risk.model ?? "Model unavailable"} · Estimated spend · {money(risk.spendUsd)} · Reservation ceiling · {money(risk.reservedUsd)}</p>
          {risk.fallback && <p>Fallback · {risk.fallback}</p>}
          {risk.routeReason && <p>{risk.routeReason}</p>}
          <details>
            <summary>Change evidence · +{risk.additions ?? "—"} −{risk.deletions ?? "—"}</summary>
            <p>{risk.intent ?? "Intent unavailable"}</p>
            <p>Tests · {risk.tests.join(", ") || "Unavailable"}</p>
            <p>Reviews · {risk.reviews.join(", ") || "Unavailable"}</p>
            {risk.protectedPaths.length > 0 && <p>Protected · {risk.protectedPaths.join(", ")}</p>}
            {risk.files.map((file) => <p key={file.path}>{file.previousPath && file.previousPath + " → "}{file.path} · +{file.additions} −{file.deletions}</p>)}
            {risk.diffSha256 && <code>{risk.diffSha256}</code>}
          </details>
        </>
      ) : <p>Assessment unavailable</p>}
      {read && <button type="button" className="button button--secondary factory-btn--sm" onClick={() => void load()} disabled={pending}>
        {pending ? "Reading history…" : run ? "Refresh stage history" : "Show stage history"}
      </button>}
      {error && <p role="alert">{error}</p>}
      {run && <FactoryStageTrace reference={gate.threadRef} run={run} head={head} base={base} />}
    </section>
  );
}

function stamp(current?: string, recorded?: string) {
  return !current || !recorded ? "Unconfirmed" : current === recorded ? "Current" : "Stale";
}
