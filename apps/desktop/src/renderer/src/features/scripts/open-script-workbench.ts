import type { ScriptScope } from "@pwragent/shared/scripts";

export type ScriptWorkbenchPin = {
  scriptId: string;
  scope?: ScriptScope;
  sourceHash?: string;
  actor?: NonNullable<import("@pwragent/shared/workflow-setup").WorkflowDesktopRequest["actor"]>;
} & ({ version: number; digest?: string } | { version?: number; digest: string });

type Listener = (pin?: ScriptWorkbenchPin) => void;

// Only the host in this renderer can accept the request. Never replay a stale
// destination when another host mounts or silently open an unpinned revision.
const listeners = new Set<Listener>();

const availabilityListeners = new Set<() => void>();

export function hasScriptWorkbench() {
  return listeners.size > 0;
}

export function subscribeScriptWorkbenchAvailability(listener: () => void) {
  availabilityListeners.add(listener);
  return () => { availabilityListeners.delete(listener); };
}

export function subscribeScriptWorkbench(listener: Listener): () => void {
  listeners.add(listener);
  if (listeners.size === 1) for (const notify of availabilityListeners) notify();
  return () => {
    if (listeners.delete(listener) && !listeners.size) for (const notify of availabilityListeners) notify();
  };
}

export function openScriptWorkbench(pin?: ScriptWorkbenchPin): boolean {
  if (!listeners.size) return false;
  for (const listener of listeners) listener(pin);
  return true;
}
