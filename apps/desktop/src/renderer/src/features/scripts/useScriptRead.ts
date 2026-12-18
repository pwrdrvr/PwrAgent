import { useEffect, useState } from "react";
import type { ScriptWorkbenchApi, ScriptWorkbenchResponse } from "@pwragent/shared/script-workbench";
import { ScriptReads } from "./script-reads";
import type { ReadRequest } from "./workbench-model";

export const offline: ScriptWorkbenchResponse = {
  op: "error", code: "unavailable", message: "The local owner could not respond. Reopen Scripts to reconnect.",
};

// Only for metadata and source reads. A new key hides the old value in
// render, before React even runs the previous effect's cleanup.
export function useScriptRead(api: ScriptWorkbenchApi, request: ReadRequest | undefined, revision = 0) {
  const key = request && JSON.stringify(request);
  const [value, setValue] = useState<{
    key: string; revision: number; api: ScriptWorkbenchApi; result: ScriptWorkbenchResponse;
  }>();
  const [reads] = useState(() => new ScriptReads());
  useEffect(() => {
    setValue(undefined);
    if (key) void reads.load(() => api(JSON.parse(key)).catch(() => offline),
      result => setValue({ key, revision, api, result }));
    return () => reads.cancel();
  }, [api, key, reads, revision]);
  return value && key === value.key && revision === value.revision && api === value.api ? value.result : undefined;
}
