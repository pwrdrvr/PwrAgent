import { useEffect, useState } from "react";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import { getDesktopApi } from "../../lib/desktop-api";

export function EffectiveGrants({ grants }: { grants: string[] }) {
  return grants.length ? <div>
    <strong>Effective grants</strong>
    {grants.map((grant) => <div key={grant}><code>{grant}</code></div>)}
  </div> : null;
}

export function ThreadGrants({ backend, threadId }: TaskThread) {
  const [grants, setGrants] = useState<string[]>([]);
  useEffect(() => {
    let current = true;
    void getDesktopApi()?.readWorkerGrants?.({ backend, threadId }).then((items) => {
      if (current) setGrants(items);
    }, () => {});
    return () => { current = false; };
  }, [backend, threadId]);
  return <EffectiveGrants grants={grants} />;
}
