import {
  formatReviewTriageUsd,
  type FactoryReviewBatchRoute,
  type FactoryReviewTriageBatch,
  type FactoryReviewTriageSnapshot,
} from "@pwragent/shared/factory-review-triage";
import {
  CheckIcon,
  ChevronRightIcon,
  CommitIcon,
  InfoIcon,
  LockIcon,
  RefreshIcon,
  ReviewIcon,
} from "../../icons";
import { FactoryChip, FactoryScanner } from "./FactoryPrimitives";

const ROUTE_LABELS: Record<FactoryReviewBatchRoute, string> = {
  agent: "Tier 2 agent",
  clear: "Cleared at Tier 1",
  human: "Always human",
  skip: "Not in delta",
};

function formatDurationMs(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem === 0 ? `${minutes}m` : `${minutes}m ${rem}s`;
}

function effectiveBatchRoute(batch: FactoryReviewTriageBatch): FactoryReviewBatchRoute {
  // Hard UI invariant: protected (alwaysHuman) paths NEVER show Cleared at Tier 1 or Not in delta.
  if (batch.alwaysHumanMatches.length > 0) return "human";
  return batch.route;
}

function ScopeChip({ triage }: { triage: FactoryReviewTriageSnapshot }) {
  const headShort = triage.headOid.slice(0, 7);
  const lastShort = triage.lastReviewedHeadOid?.slice(0, 7);

  if (triage.scope === "delta" && lastShort) {
    return (
      <FactoryChip
        tone="info"
        icon={<CommitIcon size={12} />}
        title={`Re-review input: ${lastShort}..${headShort}`}
      >
        Delta re-review · {triage.commitCount} {triage.commitCount === 1 ? "commit" : "commits"} since{" "}
        <code>{lastShort}</code>
      </FactoryChip>
    );
  }

  if (triage.scope === "full_fallback" && lastShort) {
    return (
      <FactoryChip
        tone="warning"
        icon={<RefreshIcon size={12} />}
        title={`${lastShort} is not an ancestor of ${headShort}`}
      >
        Full diff · <code>{lastShort}</code> no longer an ancestor
      </FactoryChip>
    );
  }

  return (
    <FactoryChip tone="quiet" icon={<ReviewIcon size={12} />}>
      Full diff · first review
    </FactoryChip>
  );
}

function ScoreBar({ score, threshold }: { score: number | null; threshold: number }) {
  if (score === null) {
    return <span className="factory-rt-route" data-route="clear">—</span>;
  }
  const clamped = Math.max(0, Math.min(1, score));
  const hot = clamped >= threshold;
  return (
    <span className="factory-rt-score" data-hot={hot ? "true" : "false"}>
      <span
        className="factory-rt-score__track"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={clamped}
        aria-label={`Concern score ${clamped.toFixed(2)}, threshold ${threshold.toFixed(2)}`}
      >
        <span className="factory-rt-score__fill" style={{ width: `${clamped * 100}%` }} />
        <span className="factory-rt-score__thr" style={{ left: `${threshold * 100}%` }} aria-hidden="true" />
      </span>
      <span className="factory-rt-score__n">{clamped.toFixed(2)}</span>
    </span>
  );
}

export function FactoryReviewTriageSection(props: {
  triage?: FactoryReviewTriageSnapshot;
  currentHeadOid?: string;
  hasPr: boolean;
}) {
  const { triage, currentHeadOid, hasPr } = props;
  if (!triage) {
    if (!hasPr) return null;
    const headShort = currentHeadOid?.slice(0, 7);
    return (
      <section className="factory-sect factory-rt" aria-labelledby="factory-ev-review-triage">
        <div className="factory-sect__h">
          <h3 id="factory-ev-review-triage">Review triage</h3>
          {headShort ? (
            <span className="factory-sect__aside">
              verdict binds to <code>{headShort}</code> only
            </span>
          ) : null}
        </div>
        <p className="factory-context">
          {headShort
            ? <>No Tier-1 review triage recorded for <code>{headShort}</code> yet. Clean diffs skip Tier-2 agent turns when permitted by policy; protected paths always require full independent review.</>
            : "No Tier-1 review triage recorded yet."}
        </p>
      </section>
    );
  }

  const normalizedHead = currentHeadOid?.trim().toLowerCase();
  const normalizedTriageHead = triage.headOid.trim().toLowerCase();
  const headMoved = Boolean(normalizedHead && normalizedHead !== normalizedTriageHead);
  const displayHeadShort = (normalizedHead ?? normalizedTriageHead).slice(0, 7);
  const triageHeadShort = normalizedTriageHead.slice(0, 7);
  const lastReviewedShort = triage.lastReviewedHeadOid?.slice(0, 7);
  const baseShort = triage.baseOid?.slice(0, 7);

  const normalizedBatches = triage.batches.map((batch) => ({
    ...batch,
    route: effectiveBatchRoute(batch),
  }));
  const hasProtected =
    triage.protectedPaths.length > 0
    || normalizedBatches.some((batch) => batch.route === "human");
  const showTier2SkippedClean =
    !headMoved
    && !hasProtected
    && triage.tier2SkippedClean
    && triage.verdict === "clean";
  const flaggedCount = normalizedBatches.filter((batch) => batch.route === "agent").length;

  const commitsRows = triage.commitsTable.map((entry) => {
    const entryOid = entry.oid.trim().toLowerCase();
    const isActiveHead = !headMoved && entry.isHead && entryOid === normalizedTriageHead;
    const isSuperseded = headMoved || entry.superseded || !isActiveHead;
    const verdictText = headMoved && entry.isHead ? "superseded" : entry.verdict;
    return {
      ...entry,
      shortOid: entryOid.slice(0, 7),
      isActiveHead,
      isSuperseded,
      verdictText,
    };
  });

  const t1Total = commitsRows.reduce((sum, entry) => sum + Math.max(0, entry.tier1Usd), 0);
  const t2Total = commitsRows.reduce((sum, entry) => sum + Math.max(0, entry.tier2Usd), 0);

  return (
    <section className="factory-sect factory-rt" aria-labelledby="factory-ev-review-triage">
      <div className="factory-sect__h">
        <h3 id="factory-ev-review-triage">Review triage</h3>
        <span className="factory-sect__aside">
          verdict binds to <code>{displayHeadShort}</code> only
        </span>
      </div>

      <div className="factory-rt-head">
        <ScopeChip triage={triage} />
        {hasProtected ? (
          <FactoryChip tone="warning" icon={<LockIcon size={12} />}>
            Protected path · full independent review
          </FactoryChip>
        ) : showTier2SkippedClean ? (
          <FactoryChip tone="success" icon={<CheckIcon size={12} />}>
            Tier 2 skipped · clean, low-risk
          </FactoryChip>
        ) : null}
      </div>

      <div className="factory-rt-tiers" role="group" aria-label="Review tiers">
        <div className="factory-rt-tier">
          <span className="factory-rt-tier__k">Tier 1 · {triage.tier1.modelLabel}</span>
          <span className="factory-rt-tier__v factory-num">
            {normalizedBatches.length} {normalizedBatches.length === 1 ? "batch" : "batches"} · {triage.tier1.calls}{" "}
            {triage.tier1.calls === 1 ? "call" : "calls"}
          </span>
          <span className="factory-rt-tier__s factory-num">
            {formatReviewTriageUsd(triage.tier1.estimatedUsd)} · {formatDurationMs(triage.tier1.durationMs)}
          </span>
        </div>
        <div className="factory-rt-tier">
          <span className="factory-rt-tier__k">Tier 2 · agent review</span>
          <span className="factory-rt-tier__v factory-num">
            {flaggedCount} of max {triage.tier2.maxAgentBatches} batches
          </span>
          <span className="factory-rt-tier__s factory-num">
            {formatReviewTriageUsd(triage.tier2.estimatedUsd)} · {headMoved ? "superseded" : triage.tier2.statusLabel}
          </span>
        </div>
        <div className="factory-rt-tier">
          <span className="factory-rt-tier__k">This PR so far</span>
          <span className="factory-rt-tier__v factory-num">
            {formatReviewTriageUsd(t1Total + t2Total)}
          </span>
          <span className="factory-rt-tier__s factory-num">
            {formatReviewTriageUsd(t1Total)} triage · {formatReviewTriageUsd(t2Total)} agent
          </span>
        </div>
      </div>

      {headMoved ? (
        <div className="factory-callout" data-tone="warning" role="status">
          <RefreshIcon size={14} />
          <span>
            <strong>Head moved to <code>{displayHeadShort}</code>.</strong> Prior triage for{" "}
            <code>{triageHeadShort}</code> is superseded and does not clear the new head commit.
          </span>
        </div>
      ) : triage.scope === "full_fallback" && lastReviewedShort ? (
        <div className="factory-callout" data-tone="warning">
          <RefreshIcon size={14} />
          <span>
            <strong>
              {baseShort ? <>Rebased onto <code>{baseShort}</code>.</> : "History rewritten."}
            </strong>{" "}
            The last reviewed head <code>{lastReviewedShort}</code> is not an ancestor of{" "}
            <code>{triageHeadShort}</code>, so the delta cannot be trusted. Triage and agent review run on
            the full diff; earlier clearances no longer count.
          </span>
        </div>
      ) : triage.scope === "delta" && lastReviewedShort ? (
        <div className="factory-callout" data-tone="info">
          <InfoIcon size={14} />
          <span>
            Input is <code>{lastReviewedShort}..{triageHeadShort}</code> plus surrounding context. The
            clearance on <code>{lastReviewedShort}</code> was invalidated when the head moved; this verdict
            applies to <code>{triageHeadShort}</code> only.
          </span>
        </div>
      ) : null}

      <details className="factory-fold" open>
        <summary>
          <ChevronRightIcon size={12} />
          <span>Claims extracted from the PR</span>
        </summary>
        <ul className="factory-rt-claims">
          <li>
            <span>Intent</span>
            <span>{triage.claims.intent || "Not stated"}</span>
          </li>
          <li>
            <span>Stated risk</span>
            <span>{triage.claims.statedRisk || "Not stated"}</span>
          </li>
          <li>
            <span>Touched areas</span>
            <span>{triage.claims.touchedAreas.length > 0 ? triage.claims.touchedAreas.join(", ") : "None listed"}</span>
          </li>
          {triage.claims.breakingChanges ? (
            <li>
              <span>Breaking</span>
              <span>{triage.claims.breakingChanges}</span>
            </li>
          ) : null}
        </ul>
      </details>

      {normalizedBatches.length > 0 ? (
        <div className="factory-scroll-x">
          <table className="factory-rt-batches">
            <caption className="factory-sr">
              Hunk batches by category with Tier 1 concern score and route
            </caption>
            <colgroup>
              <col style={{ width: "84px" }} />
              <col style={{ width: "48px" }} />
              <col style={{ width: "140px" }} />
              <col />
              <col style={{ width: "112px" }} />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Category</th>
                <th scope="col">{triage.unitMode === "files" ? "Files" : "Hunks"}</th>
                <th scope="col">Score · ≥ {triage.threshold.toFixed(2)} flags</th>
                <th scope="col">Why</th>
                <th scope="col">Route</th>
              </tr>
            </thead>
            <tbody>
              {normalizedBatches.map((batch) => (
                <tr key={batch.category} data-route={batch.route}>
                  <td>
                    <span className="factory-rt-cat">
                      {batch.route === "human" ? <LockIcon size={12} /> : null}
                      <span>{batch.category}</span>
                    </span>
                  </td>
                  <td className="factory-num">{batch.hunks}</td>
                  <td>
                    <ScoreBar score={batch.score} threshold={triage.threshold} />
                  </td>
                  <td className="factory-rt-why">{batch.note}</td>
                  <td>
                    <span
                      className="factory-rt-route"
                      data-route={batch.route === "skip" ? "clear" : batch.route}
                    >
                      {ROUTE_LABELS[batch.route]}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {triage.findings.length > 0 ? (
        <div className="factory-sect">
          <div className="factory-sect__h">
            <h4>Tier 2 findings</h4>
            <span className="factory-sect__aside">max 3 per batch</span>
          </div>
          {triage.findings.map((finding) => (
            <div className="factory-rt-finding" key={finding.id}>
              <div className="factory-rt-finding__h">
                <FactoryChip tone={finding.severity === "block" ? "danger" : "warning"}>
                  {finding.severity}
                </FactoryChip>
                <strong>{finding.title}</strong>
                {finding.status === "running" ? (
                  <span className="factory-harness factory-rt-finding__live">
                    <FactoryScanner
                      remote={Boolean(finding.remote)}
                      label={finding.hostLabel
                        ? `Review running on ${finding.hostLabel}`
                        : finding.remote
                          ? "Review running on a peer"
                          : "Review running here"}
                    />
                    <span>draft · review running</span>
                  </span>
                ) : null}
              </div>
              {finding.location ? (
                <span className="factory-rt-finding__loc">{finding.location}</span>
              ) : null}
              <p>{finding.body}</p>
            </div>
          ))}
        </div>
      ) : null}

      {commitsRows.length > 0 ? (
        <div className="factory-sect">
          <div className="factory-sect__h">
            <h4>Cost per commit</h4>
            <span className="factory-sect__aside">USD · estimates from provider usage</span>
          </div>
          <div className="factory-scroll-x">
            <table className="factory-rt-commits">
              <caption className="factory-sr">
                Estimated Tier 1 and Tier 2 review costs per commit
              </caption>
              <thead>
                <tr>
                  <th scope="col">Commit</th>
                  <th scope="col">Scope</th>
                  <th scope="col" className="factory-rt-r">Tier 1</th>
                  <th scope="col" className="factory-rt-r">Tier 2</th>
                  <th scope="col" className="factory-rt-r">Total</th>
                  <th scope="col">Verdict</th>
                </tr>
              </thead>
              <tbody>
                {commitsRows.map((entry) => (
                  <tr
                    key={`${entry.oid}:${entry.reviewedAt}`}
                    data-head={entry.isActiveHead ? "true" : "false"}
                    data-superseded={entry.isSuperseded ? "true" : "false"}
                  >
                    <td>
                      <code>{entry.shortOid}</code>
                      {entry.isActiveHead ? <span className="factory-sr"> (head)</span> : null}{" "}
                      <span className="factory-rt-commits__msg">{entry.message}</span>
                    </td>
                    <td>{entry.scope}</td>
                    <td className="factory-rt-r">{formatReviewTriageUsd(entry.tier1Usd)}</td>
                    <td className="factory-rt-r">{formatReviewTriageUsd(entry.tier2Usd)}</td>
                    <td className="factory-rt-r">{formatReviewTriageUsd(entry.tier1Usd + entry.tier2Usd)}</td>
                    <td className="factory-rt-commits__verdict">{entry.verdictText}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total</td>
                  <td />
                  <td className="factory-rt-r">{formatReviewTriageUsd(t1Total)}</td>
                  <td className="factory-rt-r">{formatReviewTriageUsd(t2Total)}</td>
                  <td className="factory-rt-r">{formatReviewTriageUsd(t1Total + t2Total)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      ) : null}
    </section>
  );
}
