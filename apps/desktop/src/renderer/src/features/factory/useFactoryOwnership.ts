import { useCallback, useEffect, useRef, useState } from "react";
import type { FactoryAutopilotCommand, FactoryProfileOwnerStatus } from "@pwragent/shared/factory-autopilot";

export function useFactoryOwnership(command?: (request: FactoryAutopilotCommand) => Promise<unknown>) {
  const [owner, setOwner] = useState<FactoryProfileOwnerStatus>();
  const [takingOver, setTakingOver] = useState(false);
  const revision = useRef(0);
  const read = useCallback(async (request: Extract<FactoryAutopilotCommand, {
    action: "owner_status" | "take_over_owner";
  }>) => {
    if (!command) return;
    const id = ++revision.current;
    const result = await command(request) as FactoryProfileOwnerStatus | undefined;
    if (id === revision.current && typeof result?.held === "boolean") {
      setOwner(result);
      return result;
    }
  }, [command]);

  const refresh = useCallback(async () => {
    try {
      await read({ action: "owner_status" });
    } catch {
      // The next command still checks the current owner in main.
    }
  }, [read]);

  useEffect(() => {
    const onFocus = () => { void refresh(); };
    onFocus();
    window.addEventListener("focus", onFocus);
    return () => {
      revision.current += 1;
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const takeOver = async () => {
    if (takingOver || !owner?.holder) return false;
    setTakingOver(true);
    try {
      return Boolean((await read({
        action: "take_over_owner", expectedOwnerInstanceId: owner.holder.runtimeInstanceId,
      }))?.held);
    } finally {
      setTakingOver(false);
    }
  };

  return { holder: owner?.holder, refresh, takeOver, takingOver };
}
