import { useCallback, useEffect, useRef, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { factoryVerifyRecovery, isFactoryVerifyRunning } from "@pwragent/shared/factory-verify-recovery";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import type { DesktopApi } from "../../lib/desktop-api";

type VerifyApi = Pick<DesktopApi, "readFactoryLocalItems" | "advanceFactoryLocalStep" | "onAgentEvent" | "onThreadTodosChanged">;
type RecoveryProps = {
  api?: VerifyApi;
  loading?: boolean;
  error?: string;
  refresh: () => void;
  openThread?: (ref: string) => void;
};

function VerifyRow({ item, api, refresh, loading, error, openThread }: RecoveryProps & { item: FactoryLocalItem }) {
  const recovery = factoryVerifyRecovery(item);
  const [message, setMessage] = useState<string>();
  const pending = useRef(false);
  const [sending, setSending] = useState(false);
  function checkAgain() {
    pending.current = false;
    setMessage(undefined);
    refresh();
  }
  const advance = api?.advanceFactoryLocalStep;
  const retry = recovery?.retry;
  const verifying = isFactoryVerifyRunning(item);
  if (!recovery && !verifying) return null;

  async function send() {
    if (!advance || !retry || pending.current || loading || error) return;
    pending.current = true;
    setSending(true);
    setMessage("Starting Verify…");
    try {
      await advance({
        projectKey: item.projectKey, backend: item.backend, threadId: item.threadId,
        ...(item.peer ? { instanceId: item.peer.instanceId, ownerProjectKey: item.ownerProjectKey } : {}),
        ...retry,
      });
      setMessage("Verify started. Refresh to check progress.");
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : "Could not confirm whether Verify started.";
      setMessage(detail + " Check the owner before trying again.");
    } finally {
      setSending(false);
      // Never replay an uncertain command. A new owner observation can offer a new decision.
      refresh();
    }
  }

  const short = item.headOid?.slice(0, 10);
  return (
    <div className="turn-recovery-banner factory-verify-recovery">
      <div className="turn-recovery-banner__body">
        <div className="turn-recovery-banner__copy" role="status">
          <strong>{verifying ? "Verifying" : "Verify failed"} · {item.branch} · {short} · {item.peer?.instanceLabel ?? "This machine"}</strong>
          {openThread && <span>{item.title}</span>}
          {error || message ? <span>{error ?? message}</span> : recovery && <>
            <span>{recovery.explanation === "Verification failed." ? "" : recovery.explanation + " "}{recovery.detail}</span>
            {recovery.automatic && <span>If Verify passes, Factory may open the PR automatically.</span>}
            {retry && !advance && <span>Open Factory on the owning machine to retry.</span>}
          </>}
        </div>
      </div>
      {retry && advance && !error && !message && (
        <button className="button button--primary" type="button" onClick={() => void send()} disabled={loading}>
          Retry Verify at {short}
        </button>
      )}
      {(error || message || verifying || !retry) && (
        <button className="button button--secondary" type="button" disabled={loading || sending} onClick={checkAgain}>Refresh</button>
      )}
      {openThread && <button className="button button--ghost" type="button" onClick={() => openThread(item.threadRef)}>Open thread</button>}
    </div>
  );
}

export function FactoryVerifyBacklog({ items, ...props }: RecoveryProps & { items: FactoryLocalItem[] }) {
  const attempts = items.filter(item => factoryVerifyRecovery(item) || isFactoryVerifyRunning(item));
  if (!attempts.length) return null;
  return (
    <section>
      <h3 className="factory-backlog__intake-title">Verify before PR · {attempts.length}</h3>
      {attempts.map(item => <VerifyRow key={item.key + ":" + item.run?.failed?.at} item={item} {...props} />)}
    </section>
  );
}

export function ThreadVerifyRecovery({ thread, api, active }: {
  thread: NavigationThreadSummary;
  api?: VerifyApi;
  active: boolean;
}) {
  const { source: backend, id: threadId, gitWorkingState: git } = thread;
  const target = thread.federation?.ref.target;
  const instanceId = target?.scope === "remote" ? target.instanceId : undefined;
  const repositoryKey = thread.linkedDirectories[0]?.repositoryKey ?? thread.primaryGitRepository ?? git?.baseRepository;
  const read = api?.readFactoryLocalItems;
  const subscribe = api?.onAgentEvent;
  const subscribeTodos = api?.onThreadTodosChanged;
  const dirty = Boolean(git?.dirtyFiles);
  const untracked = Boolean(git?.untrackedFiles);
  const [generation, setGeneration] = useState(0);
  const refresh = useCallback(() => setGeneration(value => value + 1), []);
  const [item, setItem] = useState<FactoryLocalItem>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!read) return;
    let disposed = false;
    let timer: number | undefined;
    const load = async () => {
      if (document.hidden) return;
      setLoading(true);
      try {
        const items = await read({ projectKeys: [], verifyThread: { backend, threadId, instanceId, repositoryKey } });
        if (disposed) return;
        const current = items.find(row => row.backend === backend && row.threadId === threadId
          && row.peer?.instanceId === instanceId);
        setItem(current);
        setError(undefined);
        if (!active && current && isFactoryVerifyRunning(current)) timer = window.setTimeout(load, 5_000);
      } catch (cause) {
        if (!disposed) setError(cause instanceof Error ? cause.message : "Refresh Factory on the owner.");
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    void load();
    // Managed reviews and failure notices can settle after the implementing turn.
    const unsubscribeTodos = subscribeTodos?.(event => {
      if (event.federationTarget?.instanceId !== instanceId) return;
      if (event.backend === undefined || (event.backend === backend && event.threadId === threadId)) refresh();
    });
    const unsubscribe = subscribe?.(event => {
      const remote = event.federationTarget;
      if (event.backend !== backend || (remote?.scope === "remote" ? remote.instanceId : undefined) !== instanceId) return;
      const { method, params } = event.notification;
      if ((method === "thread/lock/updated" || method === "thread/pullRequests/updated")
        && params.threadId === threadId) refresh();
    });
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      unsubscribe?.();
      unsubscribeTodos?.();
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [read, backend, threadId, instanceId, repositoryKey, active, git?.headCommit, git?.baseTipCommit,
    dirty, untracked, thread.lock?.lockedAt, thread.federation?.peerStatus,
    generation, refresh, subscribe, subscribeTodos]);

  // Navigation can lag the owner's checkout. Changes trigger a fresh read above.
  if (!item) return null;
  return <VerifyRow key={item.key + ":" + item.run?.failed?.at}
    item={active ? { ...item, agentRunning: true } : item} api={api} refresh={refresh}
    error={thread.lock ? "This thread is locked. Unlock it on the owner before retrying." : error} loading={loading} />;
}
