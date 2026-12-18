import type { ScriptScope } from "@pwragent/shared/scripts";

export type ScriptWorkbenchPin = {
  scriptId: string;
  version: number;
  digest?: string;
  scope?: ScriptScope;
  sourceHash?: string;
  actor?: NonNullable<import("@pwragent/shared/workflow-setup").WorkflowDesktopRequest["actor"]>;
};

type Listener = (pin?: ScriptWorkbenchPin) => void;

// Only the host in this renderer can accept the request. Never replay a stale
// destination when another host mounts or silently open an unpinned revision.
const listeners = new Set<Listener>();

export function subscribeScriptWorkbench(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function openScriptWorkbench(pin?: ScriptWorkbenchPin): boolean {
  if (!listeners.size) return false;
  for (const listener of listeners) listener(pin);
  return true;
}
