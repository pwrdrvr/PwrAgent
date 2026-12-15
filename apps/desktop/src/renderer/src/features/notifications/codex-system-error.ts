// A thread status has no turn ID. Give turn/failed a short head start
// without delaying actionable errors or losing a standalone system error.
const PAIRING_WINDOW_MS = 350;

export function createCodexSystemErrorGate() {
  type Entry = { kind: "pending" | "detailed"; timer: ReturnType<typeof setTimeout> };
  const entries = new Map<string, Entry>();

  function clear(scope: string) {
    const entry = entries.get(scope);
    if (entry) clearTimeout(entry.timer);
    entries.delete(scope);
  }

  return {
    status(scope: string, show: () => void) {
      // A duplicate must neither extend the delay nor revive a dismissed error.
      if (entries.has(scope)) return;
      const timer = setTimeout(() => {
        entries.delete(scope);
        show();
      }, PAIRING_WINDOW_MS);
      entries.set(scope, { kind: "pending", timer });
    },
    detail(scope: string) {
      clear(scope);
      const timer = setTimeout(() => entries.delete(scope), PAIRING_WINDOW_MS);
      entries.set(scope, { kind: "detailed", timer });
    },
    started(scope: string) {
      if (entries.get(scope)?.kind === "detailed") clear(scope);
    },
    dispose() {
      for (const scope of entries.keys()) clear(scope);
    },
  };
}
