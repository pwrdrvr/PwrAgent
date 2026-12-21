import { useEffect, useState } from "react";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { getDesktopApi } from "../../lib/desktop-api";

export function EffectiveGrants({ grants }: { grants: string[] }) {
  return grants.length ? <div className="persona-effective-grants">
    <strong className="settings-nav__group-label">Effective grants</strong>
    <div className="persona-row">
      {grants.map((grant) => <code className="chip persona-grant-chip" key={grant}>{grant}</code>)}
    </div>
  </div> : null;
}

export function ThreadGrants({ backend, threadId, executionMode }: TaskThread & { executionMode?: ThreadExecutionMode }) {
  const [grants, setGrants] = useState<string[]>([]);
  useEffect(() => {
    const api = getDesktopApi();
    if (!api?.readWorkerGrants) return;
    let generation = 0;
    async function readGrants() {
      const request = ++generation;
      try {
        const items = await api?.readWorkerGrants?.({ backend, threadId });
        if (request === generation) setGrants(items ?? []);
      } catch {
        if (request === generation) setGrants([]);
      }
    }
    const refresh = () => { void readGrants(); };
    const unsubscribe = api.onPersonaDirectoryChanged?.(refresh);
    window.addEventListener("focus", refresh);
    refresh();
    return () => {
      generation++;
      window.removeEventListener("focus", refresh);
      unsubscribe?.();
    };
  }, [backend, threadId, executionMode]);
  return <EffectiveGrants grants={grants} />;
}
