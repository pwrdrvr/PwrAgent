import { useEffect, useRef, useState } from "react";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { MaterializeDirectoryLaunchpadResponse } from "@pwragent/shared/contracts/agent";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { DesktopApi } from "../../lib/desktop-api";

import { rememberFactoryBriefHandoff } from "./factory-handoffs";
import { factoryTaskStarter } from "./factory-start-task";
import { formatFactoryError } from "./prepare-for-merge";

export function projectBriefMessage(projectLabel: string, brief: string): string {
  return [
    `Draft a project specification for ${projectLabel} from this brief:`,
    brief.trim(),
    "Keep this pass planning-only: do not edit files or start implementation yet. Include the intended outcome, acceptance criteria, constraints, risks and open decisions in this thread. Raise one to-do card with a stable key summarizing the open decisions for me to review before implementation (omit unchecked items unless there are concrete decisions I must settle).",
  ].join("\n\n");
}

export function FactoryProjectBrief({
  project,
  api,
  initialBrief,
  initialBriefNonce,
  onOpenDecisions,
}: {
  project: FactoryProjectOption;
  api: DesktopApi;
  initialBrief?: string;
  initialBriefNonce?: number;
  onOpenDecisions?: () => void;
}) {
  const [prevProjectKey, setPrevProjectKey] = useState(project.key);
  const [prevInitialNonce, setPrevInitialNonce] = useState(initialBriefNonce);
  const [brief, setBrief] = useState(() => initialBrief ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [thread, setThread] = useState<MaterializeDirectoryLaunchpadResponse>();
  const [sent, setSent] = useState(false);
  const submitting = useRef(false);
  const requestSeqRef = useRef(0);
  const activeProjectKeyRef = useRef(project.key);
  activeProjectKeyRef.current = project.key;
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  if (prevProjectKey !== project.key) {
    setPrevProjectKey(project.key);
    setPrevInitialNonce(initialBriefNonce);
    setBrief(initialBrief ?? "");
    setBusy(false);
    setError("");
    setThread(undefined);
    setSent(false);
    submitting.current = false;
    requestSeqRef.current += 1;
  } else if (initialBriefNonce !== undefined && initialBriefNonce !== prevInitialNonce) {
    setPrevInitialNonce(initialBriefNonce);
    setBrief(initialBrief ?? "");
    setBusy(false);
    setError("");
    setThread(undefined);
    setSent(false);
    submitting.current = false;
    requestSeqRef.current += 1;
  }

  if (!api.materializeDirectoryLaunchpad || !api.submitThreadReply || !api.getNavigationLaunchpadConfig) return null;

  const envFailure = Boolean(
    thread?.codexEnvironmentStartupFailure || thread?.codexSkillProfilePersistenceFailure,
  );

  async function submit() {
    if (submitting.current || envFailure || !brief.trim()) return;
    submitting.current = true;
    const requestedProjectKey = project.key;
    const seq = ++requestSeqRef.current;
    const isCurrent = () => mountedRef.current
      && activeProjectKeyRef.current === requestedProjectKey
      && requestSeqRef.current === seq;
    setBusy(true);
    setError("");
    try {
      const trimmed = brief.trim();
      const text = projectBriefMessage(project.label, trimmed);
      let activeThread = thread;
      if (activeThread) {
        await api.submitThreadReply!({ backend: activeThread.backend, threadId: activeThread.threadId, input: [{ type: "text", text }] });
      } else {
        const start = await factoryTaskStarter(api, project);
        if (!isCurrent()) return;
        const result = await start(text, false);
        activeThread = result;
        if (isCurrent()) setThread(result);
        const failure = result.turnStartFailure ?? result.codexEnvironmentStartupFailure ?? result.codexSkillProfilePersistenceFailure;
        if (failure) {
          void rememberFactoryBriefHandoff(project.key, trimmed, buildThreadUrl(result), "attention");
          throw new Error(failure.message);
        }
      }
      void rememberFactoryBriefHandoff(project.key, trimmed, buildThreadUrl(activeThread), "started");
      if (isCurrent()) setSent(true);
    } catch (cause) {
      if (isCurrent()) {
        setError(formatFactoryError(cause, "Could not send the project brief."));
      }
    } finally {
      if (isCurrent()) {
        submitting.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <section className="factory-preparation factory-brief" aria-label="New project brief">
      <p className="factory-preparation-intro">
        Starts a planning thread in <strong>{project.label}</strong> without editing code. The agent drafts the intended outcome, acceptance criteria, constraints, risks, and open decisions, then raises a review card in Project to-dos before implementation begins.
      </p>
      <form className="factory-brief-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <label className="factory-field factory-brief-field">
          <span>What should {project.label} deliver?</span>
          <textarea
            className="settings-input factory-brief-textarea"
            rows={5}
            value={brief}
            disabled={busy || sent}
            placeholder={`Describe the outcome, constraints, and acceptance evidence for ${project.label}…`}
            onChange={(event) => setBrief(event.target.value)}
          />
        </label>
        <div className="factory-actions">
          {sent ? (
            <span className="factory-card-pill" data-tone="success" role="status">
              Brief delivered to the planning thread.
            </span>
          ) : (
            <button
              type="submit"
              className="button button--primary"
              disabled={busy || !brief.trim() || Boolean(thread?.codexEnvironmentStartupFailure || thread?.codexSkillProfilePersistenceFailure)}
            >
              {busy ? "Sending…" : "Draft specification"}
            </button>
          )}
          {thread && api.openFactoryThread ? (
            <button
              type="button"
              className={sent ? "button button--primary" : "button button--secondary"}
              onClick={() => {
                const requestedProjectKey = project.key;
                void api.openFactoryThread!(buildThreadUrl(thread)).catch((cause: unknown) => {
                  if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
                    setError(formatFactoryError(cause, "Could not open planning thread."));
                  }
                });
              }}
            >
              Open planning thread
            </button>
          ) : null}
          {sent && onOpenDecisions ? (
            <button type="button" className="button button--secondary" onClick={onOpenDecisions}>
              View Project to-dos
            </button>
          ) : null}
          {thread && !busy ? (
            <button
              className="button button--secondary"
              type="button"
              onClick={() => {
                requestSeqRef.current += 1;
                submitting.current = false;
                setBrief(""); setThread(undefined); setSent(false); setError("");
              }}
            >
              Another brief
            </button>
          ) : null}
        </div>
        {error ? <p role="alert" className="factory-warning">{error}</p> : null}
      </form>
    </section>
  );
}
