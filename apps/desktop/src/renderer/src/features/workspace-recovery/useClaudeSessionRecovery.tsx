import { useEffect, useMemo, useState } from "react";
import type { DesktopApi } from "../../lib/desktop-api";

/** Check only the selected local thread. A new selection, even A → B → A,
 * must not inherit an earlier check or an in-flight recovery. The composer
 * shows while the check runs: nearly every session is still there, and the
 * check reads Claude's session files, so waiting on it delays every visit.
 * Only a confirmed missing session replaces the composer. */
export function useClaudeSessionRecovery(threadId: string | undefined, api: DesktopApi | undefined) {
  const check = api?.isClaudeResumeSessionMissing;
  const onAgentEvent = api?.onAgentEvent;
  const selection = useMemo(() => threadId && check ? { threadId, check } : undefined, [threadId, check]);
  const [result, setResult] = useState<{
    selection: NonNullable<typeof selection>;
    missing: boolean;
  }>();

  useEffect(() => {
    if (!selection) return;
    let current = true;
    const unsubscribe = onAgentEvent?.((event) => {
      if (event.backend !== "claude" || event.federationTarget?.scope === "remote"
        || event.notification.method !== "thread/claudeSession/recovered"
        || event.notification.params.threadId !== selection.threadId) return;
      // A committed recovery supersedes even a preflight still in flight.
      current = false;
      setResult({ selection, missing: false });
    });
    void selection.check({ threadId: selection.threadId }).then(
      (missing) => { if (current) setResult({ selection, missing }); },
      // A failed lookup is not evidence that Claude deleted the session.
      () => { if (current) setResult({ selection, missing: false }); },
    );
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [selection, onAgentEvent]);

  if (!selection || result?.selection !== selection || !result.missing) return null;
  return (
    <ClaudeSessionRecoveryCard
      key={selection.threadId}
      onContinue={api?.continueClaudeThreadInNewSession ? async () => {
        const request = { threadId: selection.threadId };
        try {
          await api.continueClaudeThreadInNewSession!(request);
        } catch (error) {
          // Another window may have continued already, or Claude's original
          // session may have returned. Preserve the error if still blocked.
          if (await selection.check(request).catch(() => true)) throw error;
        }
        setResult((previous) => previous === result ? { selection, missing: false } : previous);
      } : undefined}
    />
  );
}

function ClaudeSessionRecoveryCard({ onContinue }: { onContinue?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const resume = async () => {
    if (!onContinue || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onContinue();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setBusy(false);
    }
  };
  return (
    <section className="missing-worktree-card" aria-busy={busy}>
      <h2 className="missing-worktree-card__heading">Claude session no longer available</h2>
      <p className="missing-worktree-card__lede">
        The transcript is still here. A new Claude session will use the earlier messages without tool output.
      </p>
      {error ? <p className="missing-worktree-card__error" role="alert">{error}</p> : null}
      {onContinue ? (
        <div className="missing-worktree-card__actions">
          <button className="button button--primary" type="button" disabled={busy} onClick={() => void resume()}>
            {busy ? "Continuing…" : "Continue in a new session"}
          </button>
        </div>
      ) : null}
    </section>
  );
}
