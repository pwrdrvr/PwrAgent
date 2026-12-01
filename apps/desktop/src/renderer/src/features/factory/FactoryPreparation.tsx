import { useRef, useState } from "react";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRow } from "./factory-board";
import type { factoryTaskStarter } from "./factory-start-task";
import { rememberFactoryHandoff } from "./factory-handoffs";
import { prepareForFinalMerge, preparationMessage, type SubmitPreparation } from "./prepare-for-merge";

import "./factory-preparation.css";

type Entry = { selected?: boolean; feedback?: string; error?: string };
type Receipt = { receipt: string; threadRef: string; error?: string };

export interface PreparationItem {
  key: string;
  revisionKey?: string;
  projectKey?: string;
  pr: { number: number; url: string; title: string };
  target?: Parameters<typeof prepareForFinalMerge>[1];
  reason?: string;
  status?: string;
  createThread?: boolean;
}

export function boardPreparationItems(rows: FactoryRow[], canStart: boolean, projectKey?: string): PreparationItem[] {
  return rows.flatMap((row) => {
    const pr = row.pr;
    if (!pr || pr.lifecycle !== "open") return [];
    const threads = pr.localState?.threads ?? [];
    const ref = row.linkedThread?.threadRef ?? (threads.length === 1 ? threads[0]?.threadRef : undefined);
    const link = ref && parseThreadUrl(ref);
    const target = link && link.backend && !link.instanceId && !link.profile
      ? { backend: link.backend, threadId: link.threadId } : undefined;
    const createThread = canStart && !ref && !threads.length && pr.firstParty;
    const reason = !pr.firstParty ? "External contribution"
      : target || createThread ? undefined : threads.length > 1 ? "Choose a thread from the sidebar" : "Attach this PR to a thread to prepare it";
    return [{
      key: JSON.stringify([pr.url, pr.revision?.headOid, ref]),
      revisionKey: JSON.stringify([pr.url, pr.revision?.headOid]),
      pr, target, reason, createThread, projectKey, status: row.reason,
    }];
  });
}

export function FactoryPreparation(props: { items: PreparationItem[]; submit: SubmitPreparation; preselected?: boolean;
  starter?: () => ReturnType<typeof factoryTaskStarter>; openThread?: (ref: string) => Promise<void>;
}) {
  const [entries, setEntries] = useState<Record<string, Entry>>(() => props.preselected
    ? Object.fromEntries(props.items.filter((item) => !item.reason).map(({ key }) => [key, { selected: true }]))
    : {});
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [receipts, setReceipts] = useState<Record<string, Receipt>>({});
  const items = props.items.map((item) => ({ ...item, entry: entries[item.key], accepted: receipts[item.revisionKey ?? item.key] }));
  const eligible = items.filter((item) => !item.reason && !item.accepted);
  const selected = eligible.filter((item) => item.entry?.selected);
  function update(key: string, patch: Entry) {
    setEntries((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  }

  async function dispatch() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      // All new threads in one handoff share one read of this project's settings.
      let starter: ReturnType<typeof factoryTaskStarter> | undefined;
      await Promise.all(selected.map(async ({ key, revisionKey = key, target, pr, entry, createThread, projectKey }) => {
        function accepted(result: Receipt) {
          void rememberFactoryHandoff(projectKey, pr, result.threadRef);
          setReceipts((prev) => ({ ...prev, [revisionKey]: result }));
          update(key, { selected: false, error: undefined });
        }
        try {
          if (createThread && props.starter) {
            starter ??= props.starter();
            const start = await starter;
            const result = await start(preparationMessage(pr.url, entry?.feedback), true);
            const problem = result.turnStartFailure?.message ?? result.codexEnvironmentStartupFailure?.message
              ?? result.codexSkillProfilePersistenceFailure?.message;
            accepted({
              threadRef: buildThreadUrl(result), error: problem,
              receipt: problem ? "Thread needs attention" : "Started in new worktree",
            });
            return;
          }
          if (!target) throw new Error("Choose an owning thread for this pull request.");
          const result = await prepareForFinalMerge(props.submit, target, pr.url, entry?.feedback);
          accepted({ threadRef: buildThreadUrl(target), receipt: result.queueStatus === "started" ? "Started in thread" : "Queued in thread" });
        } catch (error) {
          update(key, { error: error instanceof Error ? error.message : "Could not send to thread" });
        }
      }));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="factory-preparation" aria-label="Prepare pull requests">
      <p>Resolve review findings, check CI and assess risk. Look in Project to-dos for the final decision or a blocker.</p>
      <fieldset disabled={busy}>
        <div className="factory-preparation-controls">
          <button className="button button--secondary" type="button" disabled={!eligible.length}
            onClick={() => {
              const all = selected.length === eligible.length;
              setEntries((prev) => {
                const next = { ...prev };
                for (const { key } of eligible) next[key] = { ...next[key], selected: !all };
                return next;
              });
            }}>{eligible.length && selected.length === eligible.length ? "Clear selection" : "Select eligible"}</button>
          <button className="button button--primary" type="button" disabled={!selected.length}
            onClick={() => void dispatch()}>{busy ? "Sending…" : `Prepare ${selected.length} for final merge`}</button>
        </div>
        {items.map(({ key, reason, pr, entry, createThread, accepted, status }) => (
          <div key={key} className="factory-preparation-item">
            <div className="factory-preparation-pr">
              <label><input type="checkbox" checked={Boolean(entry?.selected && !accepted)} disabled={Boolean(reason || accepted)}
                onChange={(event) => update(key, { selected: event.target.checked })} /> #{pr.number} {pr.title}</label>
              {status && !reason ? <div className="factory-context">{status}</div> : null}
            </div>
            {entry?.selected && !accepted ? <input className="settings-input" aria-label={`Feedback for #${pr.number}`}
              placeholder="Optional feedback" value={entry.feedback ?? ""}
              onChange={(event) => update(key, { feedback: event.target.value })} /> : null}
            {createThread && !accepted ? <span className="factory-context">New worktree</span> : null}
            {accepted && props.openThread ? (
              <button type="button" className="button button--secondary" onClick={() => {
                void props.openThread!(accepted.threadRef).catch((cause: unknown) =>
                  update(key, { error: cause instanceof Error ? cause.message : "Could not open thread" }));
              }}>Open thread</button>
            ) : null}
            {accepted || reason ? <span className="factory-context" role="status">{accepted?.receipt ?? reason}</span> : null}
            {entry?.error || accepted?.error ? <span className="factory-warning" role="alert">{entry?.error ?? accepted?.error}</span> : null}
          </div>
        ))}
      </fieldset>
    </section>
  );
}
