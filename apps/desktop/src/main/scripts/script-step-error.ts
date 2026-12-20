import type { ScriptError } from "./script-bridge";

export class StepError extends Error {
  constructor(readonly code: ScriptError) {
    super(code);
  }
}
