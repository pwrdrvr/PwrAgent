import { useState } from "react";
import type { FactoryChangedFileGroupName } from "@pwragent/shared/factory-proof";
import {
  CheckIcon,
  GaugeIcon,
  HistoryIcon,
  ReviewIcon,
} from "../../icons";
import type { FactoryQueueItem } from "./factory-queue-model";

const FILE_GROUP_ORDER: readonly FactoryChangedFileGroupName[] = ["Logic", "Tests", "Docs"];

function formatCiProof(item: FactoryQueueItem): { tone: "ok" | "bad" | "warn" | "info"; value: string; detail?: string } {
  const { evidence, row } = item;
  if (!row.pr) return { tone: "info", value: "No checks yet", detail: "Spec or local branch" };
  if (evidence && evidence.revisionState === "current") {
    const checkReceipts = evidence.receipts.filter((r) => r.kind === "test" || r.kind === "integration");
    const failing = checkReceipts.filter((r) => r.status === "failed" || r.status === "conflict");
    const passed = checkReceipts.filter((r) => r.status === "current");
    const pending = checkReceipts.filter((r) => r.status === "pending");
    if (failing.length > 0) {
      return {
        tone: "bad",
        value: `${failing.length} failed · ${failing[0]!.name}`,
        detail: failing.length > 1 ? failing.slice(1, 4).map((r) => r.name).join(", ") : undefined,
      };
    }
    if (pending.length > 0 || evidence.ci === "pending") {
      return {
        tone: "warn",
        value: checkReceipts.length > 0 ? `${passed.length}/${checkReceipts.length} · running` : "Checks running",
        detail: pending[0]?.name,
      };
    }
    if (evidence.ci === "passed" || (checkReceipts.length > 0 && passed.length === checkReceipts.length)) {
      return {
        tone: "ok",
        value: checkReceipts.length > 0 ? `${passed.length}/${checkReceipts.length} passed` : "Checks passed",
        detail: item.headOid ? `At ${item.headOid.slice(0, 7)}` : undefined,
      };
    }
    if (evidence.ci === "failed" || evidence.ci === "conflict") {
      return { tone: "bad", value: "CI failed", detail: "Inspect failing logs below" };
    }
  }
  const rollup = row.pr.activity?.checks;
  if (rollup === "passed") {
    return { tone: "ok", value: "Checks passed", detail: item.headOid ? `Head ${item.headOid.slice(0, 7)}` : undefined };
  }
  if (rollup === "failed") {
    return { tone: "bad", value: "Checks failed", detail: "Open Evidence & CI for logs" };
  }
  if (rollup === "pending") {
    return { tone: "warn", value: "Checks running", detail: "Waiting on required status" };
  }
  return { tone: "info", value: "No checks yet", detail: row.pr.draft ? "Runs when ready" : "Not reported for head" };
}

function formatReviewProof(item: FactoryQueueItem): { tone: "ok" | "bad" | "warn" | "info"; value: string; detail: string } {
  const { row, headOid } = item;
  if (!row.pr) return { tone: "info", value: "Spec only", detail: "Nothing to review yet" };
  const local = row.pr.localState;
  const coverage = local?.reviewCoverage;
  const short = headOid ? headOid.slice(0, 7) : undefined;
  if (local?.managedReview === "running") {
    return { tone: "info", value: "Review running", detail: short ? `Running on ${short}` : "Independent review in flight" };
  }
  if (local?.managedReview === "open_findings") {
    const count = Math.max(1, local.openReviewFindings ?? 1);
    return {
      tone: "warn",
      value: `${count} open ${count === 1 ? "finding" : "findings"}`,
      detail: "Settle before landing",
    };
  }
  if (coverage?.verdict === "covered") {
    const exact = coverage.reasonCode === "exact_head";
    return {
      tone: "ok",
      value: exact ? "Covered · exact head" : "Covered",
      detail: coverage.reason || (short ? `Managed review on ${short}` : "0 open findings"),
    };
  }
  if (local?.managedReview === "settled") {
    return {
      tone: "ok",
      value: "Covered · exact head",
      detail: short ? `Managed review on ${short} · 0 open` : "0 open findings",
    };
  }
  if (coverage?.verdict === "needs_review" && coverage.reason) {
    return {
      tone: "info",
      value: "Needs review",
      detail: coverage.reason,
    };
  }
  if (row.pr.draft) {
    return { tone: "info", value: "Not reviewed yet", detail: "Review runs once marked ready" };
  }
  return {
    tone: "info",
    value: "Needs review",
    detail: short ? `No managed review covers ${short}` : "No managed review yet",
  };
}

function formatFlagTone(flag: string): "bad" | "warn" {
  return flag === "migrations" || flag === "secrets" ? "bad" : "warn";
}

function formatFlagLabel(flag: string): string {
  switch (flag) {
    case "migrations": return "MIGRATION";
    case "ci-workflows": return "CI WORKFLOW";
    case "policy": return "ALWAYS-HUMAN";
    case "auth": return "AUTH";
    case "secrets": return "SECRETS";
    default: return flag.toUpperCase();
  }
}

export function FactoryProofStrip(props: {
  item: FactoryQueueItem;
  loading?: boolean;
}) {
  const { item, loading } = props;
  const [openGroup, setOpenGroup] = useState<FactoryChangedFileGroupName | null>(null);
  const { blast, fileGroups, rollback, summary } = item;
  const totalListedFiles = fileGroups.Logic.length + fileGroups.Tests.length + fileGroups.Docs.length;
  const fileCount = blast.totalFiles || item.row.pr?.activity?.size?.files || 0;
  const additions = blast.additions || item.row.pr?.activity?.size?.additions || 0;
  const deletions = blast.deletions || item.row.pr?.activity?.size?.deletions || 0;

  const ci = formatCiProof(item);
  const review = formatReviewProof(item);
  const blastFlags = blast.sensitiveFlags;
  const blastTone: "ok" | "warn" | "bad" = blastFlags.some((flag) => formatFlagTone(flag) === "bad")
    ? "bad"
    : blastFlags.length > 0 || blast.alwaysHumanMatches.length > 0
      ? "warn"
      : "ok";
  const rollbackCareful = rollback.kind !== "clean_revert" || !item.row.pr;

  const summaryRepeatsTitle = item.row.title.length > 0 && summary.startsWith(item.row.title);
  const displaySummary = summaryRepeatsTitle && (blast.areas.length > 0 || fileCount > 0)
    ? [
      blast.areas.length > 0 ? `Touches ${blast.areas.join(", ")}` : undefined,
      fileCount > 0 ? `${fileCount} ${fileCount === 1 ? "file" : "files"} (+${additions} −${deletions})` : undefined,
      rollback.kind === "clean_revert" ? "clean revert" : rollback.label.toLowerCase(),
    ].filter(Boolean).join(" · ")
    : summary;

  return (
    <section className="factory-proof" aria-label="Proof" data-testid="factory-proof-strip">
      <p className="factory-proof__summary">{displaySummary}</p>

      {totalListedFiles > 0 ? (
        <div className="factory-proof__groups" role="group" aria-label="Changed file groups">
          {FILE_GROUP_ORDER.map((groupName) => {
            const list = fileGroups[groupName];
            const isOpen = openGroup === groupName;
            return (
              <button
                key={groupName}
                type="button"
                className={list.length === 0 ? "factory-proof__group-btn is-zero" : "factory-proof__group-btn"}
                aria-expanded={isOpen}
                disabled={list.length === 0}
                onClick={() => setOpenGroup(isOpen ? null : groupName)}
              >
                {groupName} · <span className="factory-num">{list.length}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {openGroup && fileGroups[openGroup].length > 0 ? (
        <ul className="factory-proof__files">
          {fileGroups[openGroup].map((file) => (
            <li key={file.path}>
              <span className="factory-proof__file-path" title={file.path}>{file.path}</span>
              <span className="factory-num">
                <span className="factory-diff-add">+{file.additions}</span>{" "}
                <span className="factory-diff-del">−{file.deletions}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="factory-proof__grid">
        <div className="factory-proof-chip" data-tone={loading ? "info" : ci.tone}>
          <span className="factory-proof-chip__label">
            <CheckIcon size={12} />
            CI
          </span>
          <span className="factory-proof-chip__value factory-num">
            {loading ? "—" : ci.value}
            {!loading && ci.detail ? <small>{ci.detail}</small> : null}
          </span>
        </div>

        <div className="factory-proof-chip" data-tone={loading ? "info" : review.tone}>
          <span className="factory-proof-chip__label">
            <ReviewIcon size={12} />
            Review
          </span>
          <span className="factory-proof-chip__value">
            {loading ? "—" : review.value}
            {!loading ? <small>{review.detail}</small> : null}
          </span>
        </div>

        <div className="factory-proof-chip" data-tone={loading ? "info" : blastTone}>
          <span className="factory-proof-chip__label">
            <GaugeIcon size={12} />
            Blast radius
          </span>
          <span className="factory-proof-chip__value factory-num">
            {loading ? (
              "—"
            ) : fileCount > 0 ? (
              <>
                {fileCount} {fileCount === 1 ? "file" : "files"} (
                <span className="factory-diff-add">+{additions}</span>{" "}
                <span className="factory-diff-del">−{deletions}</span>)
              </>
            ) : item.row.pr ? "Diff pending" : "Spec"}
            {!loading ? (
              <small>{blast.areas.length > 0 ? blast.areas.join(", ") : "Repository"}</small>
            ) : null}
            {!loading && blastFlags.length > 0 ? (
              <span className="factory-proof-chip__flags">
                {blastFlags.map((flag) => (
                  <span key={flag} className="factory-proof-flag" data-tone={formatFlagTone(flag)}>
                    {formatFlagLabel(flag)}
                  </span>
                ))}
              </span>
            ) : null}
          </span>
        </div>

        <div className="factory-proof-chip" data-tone={loading ? "info" : rollbackCareful ? "bad" : "ok"}>
          <span className="factory-proof-chip__label">
            <HistoryIcon size={12} />
            Rollback
          </span>
          <span className="factory-proof-chip__value">
            {loading
              ? "—"
              : !item.row.pr
                ? "Design decision"
                : rollback.kind === "careful_migration"
                  ? "Schema migration — careful"
                  : rollback.label}
            {!loading ? <small>{!item.row.pr ? "Approving starts implementation" : rollback.reason}</small> : null}
          </span>
        </div>
      </div>
    </section>
  );
}
