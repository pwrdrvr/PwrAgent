import { useRef, useState } from "react";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { MaterializeDirectoryLaunchpadResponse } from "@pwragent/shared/contracts/agent";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { DesktopApi } from "../../lib/desktop-api";

import { factoryTaskStarter } from "./factory-start-task";

export function FactoryProjectBrief({ project, api }: { project: FactoryProjectOption; api: DesktopApi }) {
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [thread, setThread] = useState<MaterializeDirectoryLaunchpadResponse>();
  const [sent, setSent] = useState(false);
  const submitting = useRef(false);
  if (!api.materializeDirectoryLaunchpad || !api.submitThreadReply || !api.getNavigationLaunchpadConfig) return null;

  async function submit() {
    if (submitting.current || !brief.trim()) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const text = [
        `Draft a project specification for ${project.label} from this brief:`, brief.trim(),
        "Include the intended outcome, acceptance criteria, constraints, risks and open decisions. Put the spec in this thread and raise a to-do for me to review it before implementation.",
      ].join("\n\n");
      if (thread) {
        await api.submitThreadReply!({ backend: thread.backend, threadId: thread.threadId, input: [{ type: "text", text }] });
      } else {
        const start = await factoryTaskStarter(api, project);
        const result = await start(text, false);
        setThread(result);
        const failure = result.turnStartFailure ?? result.codexEnvironmentStartupFailure ?? result.codexSkillProfilePersistenceFailure;
        if (failure) throw new Error(failure.message);
      }
      setSent(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the project brief");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="factory-preparation" aria-label="New project brief">
      <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <label className="factory-field">
          What should {project.label} deliver?
          <textarea className="settings-input" rows={3} value={brief} disabled={busy || sent}
            onChange={(event) => setBrief(event.target.value)} />
        </label>
        <div className="factory-actions">
          {sent ? <span role="status">Brief delivered to the planning thread.</span> : (
            <button type="submit" className="button button--primary" disabled={busy || !brief.trim() || Boolean(thread?.codexEnvironmentStartupFailure || thread?.codexSkillProfilePersistenceFailure)}>
              {busy ? "Sending…" : "Draft specification"}
            </button>
          )}
          {thread && !busy ? (
            <button className="button button--secondary" type="button" onClick={() => {
              setBrief(""); setThread(undefined); setSent(false); setError("");
            }}>Another brief</button>
          ) : null}
          {thread && api.openFactoryThread ? (
            <button type="button" className="button button--secondary" onClick={() => {
              void api.openFactoryThread!(buildThreadUrl(thread)).catch((cause: unknown) =>
                setError(cause instanceof Error ? cause.message : "Could not open planning thread"));
            }}>Open planning thread</button>
          ) : null}
        </div>
        {error ? <p role="alert" className="factory-warning">{error}</p> : null}
      </form>
    </section>
  );
}
