import { findLocalNavigationThread } from "@pwragent/owner-core/navigation-query-projection";
import { parseCodexProviderModelId } from "@pwragent/shared/codex-model-providers";
import { selectedCodexSpeed } from "@pwragent/shared/codex-speed";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { decodeValue, projectValue } from "@pwragent/shared/contracts/pwf3-schema";
import { threadSettingsRequest, threadSettingsSnapshot, type ThreadSettingsSnapshot } from "@pwragent/shared/contracts/pwf3-thread-settings";
import { orderProviderAccessOptions } from "@pwragent/shared/provider-access-levels";
import { resolveProviderAccessControl } from "@pwragent/shared/provider-access-mode";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { threadAccessRevision, threadModelRevision } from "../app-server/thread-settings-state";
import { describeLaunch } from "./connect-launch";
import { refusal, type ConnectCaller, type ConnectThreadOwner } from "./connect-threads";

type Registry = Pick<DesktopBackendRegistry, "readThreadSettingsState" | "listBackends">;

/** The same owner catalog and access control as the desktop composer. No defaults are saved here. */
export async function describeThreadSettings(registry: Registry, owner: string,
  thread: { backend: AppServerBackendKind; threadId: string }): Promise<ThreadSettingsSnapshot> {
  const state = await registry.readThreadSettingsState(thread);
  const { backends } = await registry.listBackends();
  const backend = backends.find(row => row.kind === thread.backend);
  if (!backend) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
  const provider = state.saved.model && thread.backend === "codex" ? parseCodexProviderModelId(state.saved.model).providerId : undefined;
  const catalog = (backend.launchpadOptions?.models ?? []).filter(model => thread.backend !== "codex"
    || parseCodexProviderModelId(model.id).providerId === provider);
  const launch = describeLaunch({ ...backend, launchpadOptions: { ...backend.launchpadOptions, models: catalog } }, {
    backend: thread.backend, model: state.saved.model, executionMode: state.applied,
  });
  const control = resolveProviderAccessControl({ backend, state: { executionMode: state.applied, acpRuntime: state.runtime } });
  const queuedControl = state.queued && resolveProviderAccessControl({ backend,
    state: { executionMode: state.queued.mode, acpRuntime: state.queued.nativeMode
      ? { ...state.runtime, currentModeId: state.queued.nativeMode } : state.runtime } });
  const portable = (settings: { model?: string; reasoningEffort?: string }) => ({ model: settings.model, effort: settings.reasoningEffort });
  return {
    owner, thread, backendLabel: backend.label, writable: false,
    turnId: state.turnId, queuedMessages: state.queuedMessages,
    model: {
      revision: threadModelRevision(state), saved: portable(state.saved), effective: state.effective && portable(state.effective),
      next: portable(state.next), unavailable: !!state.saved.model && !catalog.some(model => model.id === state.saved.model),
      speed: selectedCodexSpeed(state.overlay ?? {}),
      models: launch.models.map(model => ({ ...model,
        ...(model.id === state.saved.model ? { effort: state.saved.reasoningEffort } : {}),
      })), more: launch.more, pending: state.pendingModel,
    },
    ...(control && { access: {
      revision: threadAccessRevision(state), applied: control.value,
      queued: queuedControl?.value ?? state.queued?.nativeMode ?? state.queued?.mode,
      editable: state.accessEditable,
      options: orderProviderAccessOptions(control.options).slice(0, 32).map(option => ({
        value: option.value, label: option.label, fullAccess: option.executionMode === "full-access", mode: option.executionMode,
        available: option.available,
        timing: state.accessTiming[option.executionMode],
      })),
    } }),
  };
}

export class ConnectSettingsRefusal extends Error {
  constructor(readonly code: E, message: string) { super(message.slice(0, 400)); }
}

export async function readConnectThreadSettings(owner: ConnectThreadOwner, params: DetCbor, caller: ConnectCaller, signal: AbortSignal) {
  const request = decodeValue(threadSettingsRequest, params);
  const check = () => {
    signal.throwIfAborted();
    if (request.owner !== caller.owner || !caller.allows(3n)) throw refusal(E.ERR_SCOPE_DENIED);
  };
  check();
  if (!owner.settings || !isAppServerBackendKind(request.thread.backend)) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
  const index = await owner.index(signal);
  check();
  if (!findLocalNavigationThread(index, request.thread.backend, request.thread.threadId)) throw refusal(E.ERR_SCOPE_DENIED);
  const result = await owner.settings({ ...request.thread, backend: request.thread.backend }, caller.owner);
  check();
  const writable = caller.settingsWritable?.() ?? (caller.allows(15n) && caller.settingsAllowed?.() === true);
  return projectValue(threadSettingsSnapshot, { ...result, writable,
    reason: writable ? undefined : !caller.allows(15n) ? "This iPhone is paired as read only."
      : "Allow thread settings for this iPhone on the paired computer to change these settings.",
  }).wire;
}
