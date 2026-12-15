// A thread status has no turn ID. Give turn/failed a short head start
// without delaying actionable errors or losing a standalone system error.
const PAIRING_WINDOW_MS = 350;

export function createCodexSystemErrorGate() {
  type Entry = { timer: ReturnType<typeof setTimeout> } & (
    | { kind: "pending"; turnId?: string; show: () => void }
    | { kind: "detailed"; turnId: string }
  );
  const entries = new Map<string, Entry>();
  const active = new Map<string, string>();

  function clear(scope: string) {
    const entry = entries.get(scope);
    if (entry) clearTimeout(entry.timer);
    entries.delete(scope);
  }

  return {
    activeTurn(scope: string) {
      return active.get(scope);
    },
    status(scope: string, show: () => void) {
      // A duplicate must neither extend the delay nor revive a dismissed error.
      if (entries.has(scope)) return;
      const timer = setTimeout(() => {
        entries.delete(scope);
        show();
      }, PAIRING_WINDOW_MS);
      entries.set(scope, { kind: "pending", timer, turnId: active.get(scope), show });
    },
    detail(scope: string, turnId: string) {
      // An older failure can be replayed while another turn is running.
      const expected = active.get(scope) ?? entries.get(scope)?.turnId;
      if (expected && expected !== turnId) return;
      active.delete(scope);
      clear(scope);
      const timer = setTimeout(() => entries.delete(scope), PAIRING_WINDOW_MS);
      entries.set(scope, { kind: "detailed", timer, turnId });
    },
    started(scope: string, turnId: string) {
      active.set(scope, turnId);
      const entry = entries.get(scope);
      if (!entry || entry.turnId === turnId) return;
      // A new turn closes the previous pairing window. Its failure cannot
      // explain the earlier status, so deliver any outstanding fallback now.
      clear(scope);
      if (entry.kind === "pending") entry.show();
    },
    finished(scope: string, turnId: string) {
      if (active.get(scope) === turnId) active.delete(scope);
    },
    dispose() {
      active.clear();
      for (const scope of entries.keys()) clear(scope);
    },
  };
}
