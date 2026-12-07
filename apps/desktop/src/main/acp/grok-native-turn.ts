// Official Grok 1.0.104 starts these prompts on the parent session. A
// scheduled fire's child has its own session and an ordinary UUID prompt.
export function isGrokWakePrompt(id: unknown): id is string {
  return typeof id === "string" && /^(task|subagent)-completed-.+/.test(id);
}

export function isGrokWakeFailure(reason: unknown): boolean {
  return reason === "error" || reason === "failed" || reason === "rate_limit";
}

export class GrokTurnTargetChanged extends Error {
  constructor(operation: string, readonly activeTurnId?: string) {
    super(`The Grok turn finished before ${operation}`);
  }
}

export class GrokSessionPrompts {
  readonly settled = new Set<string>();
  readonly awaited = new Set<string>();
  readonly schedules = new Set<string>();
  readonly responseSignatures = new Set<string>();
  running?: string;
}
