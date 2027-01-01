import { createHash } from "node:crypto";
import type { BackendAcpSessionRuntimeState } from "@pwragent/shared/contracts/backend";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";

export type ThreadSettingsMutationGuard = {
  expectedRevision: string;
  authorize(): void;
};

export type ThreadSettingsState = {
  overlay?: ThreadOverlayState;
  saved: { model?: string; reasoningEffort?: string };
  next: { model?: string; reasoningEffort?: string };
  effective?: { model?: string; reasoningEffort?: string };
  turnId?: string;
  queuedMessages: boolean;
  pendingModel: boolean;
  applied: ThreadExecutionMode;
  accessEditable: boolean;
  accessRuntimeMode?: string;
  accessTiming: Record<ThreadExecutionMode, "now" | "boundary">;
  queued?: { mode: ThreadExecutionMode; nativeMode?: string; queueId?: string; queuedAt: number };
  runtime?: BackendAcpSessionRuntimeState;
};

const revision = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Separate revisions: an access change cannot overwrite a model edit, and a
// model edit need not make an otherwise independent access selection stale.
export function threadModelRevision(state: Pick<ThreadSettingsState, "overlay" | "saved">): string {
  const { overlay, saved } = state;
  return revision([saved.model, saved.reasoningEffort, overlay?.modelSettingsManuallyUpdatedAt,
    overlay?.serviceTier, overlay?.fastMode, overlay?.cyberAccessProgram]);
}

export function threadAccessRevision(state: Pick<ThreadSettingsState, "overlay" | "applied" | "queued" | "accessRuntimeMode">): string {
  return revision([state.applied, state.queued, state.accessRuntimeMode,
    state.overlay?.permissionTransitionLog?.at(-1)]);
}

export class ThreadSettingsConflict extends Error {
  constructor() { super("These settings changed on the computer. Review its current settings before saving."); }
}

export function checkThreadSettingsRevision(expected: string, actual: string): void {
  if (expected !== actual) throw new ThreadSettingsConflict();
}
