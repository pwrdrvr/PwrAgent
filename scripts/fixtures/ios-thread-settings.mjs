// Synthetic settings, never read from an operator conversation.
export function settingsFixture({ writable = true, connect = 29, running = false } = {}) {
  return {
    owner: "owner", thread: { backend: "codex", threadId: "fixture" }, backendLabel: "Codex", writable,
    reason: writable ? undefined : "Allow thread settings for this iPhone on the paired computer.",
    turnId: running ? "synthetic-turn" : undefined, queuedMessages: false,
    model: { revision: "model-before", saved: { model: "a", effort: "low" }, effective: running ? { model: "a", effort: "low" } : undefined,
      next: { model: "a", effort: "low" }, unavailable: false, speed: "standard", more: 0, pending: false,
      models: ["a", "b"].map(id => ({ id, label: "Fixture " + id.toUpperCase(), effort: "low", efforts: ["low", "high"], speeds: ["standard"] })) },
    access: { revision: "access-before", applied: "default", editable: true, options: ["default", "auto", "full-access"].map(value => ({
      value, mode: value, label: value === "full-access" ? "Full Access" : value === "auto" ? "Auto" : "Default Access",
      fullAccess: value === "full-access", available: true, timing: running ? "boundary" : "now",
    })) },
  };
}
