/** Owner-only, ephemeral. Never serialize an authorization callback on a queue item. */
export interface FactoryTurnPin {
  model: string;
  reasoningEffort?: string;
  worktreePath: string;
  authorize(): Promise<void>;
}

export function factoryReasoningEffort(model: string) {
  return /-terra$/i.test(model) ? "medium" : undefined;
}

export async function assertFactoryTurnPin(
  pin: FactoryTurnPin, settings: { model?: string; reasoningEffort?: string }, cwd: string | undefined,
) {
  const effort = pin.reasoningEffort ?? factoryReasoningEffort(pin.model);
  if (!pin.model || settings.model !== pin.model || (effort && effort !== settings.reasoningEffort)
    || !pin.worktreePath || cwd !== pin.worktreePath) {
    throw new Error("Factory turn model, reasoning effort or worktree changed. Confirm the execution plan.");
  }
  await pin.authorize();
}
