import {
  ACP_PERMISSION_MODE_OPTION_ID,
  acpNativeAccessLevel,
  acpRecordedNativeMode,
  acpRuntimeModeIsFullAccess,
} from "@pwragent/shared/acp-permission-mode";
import type { BackendAcpRuntimeCapabilities, BackendAcpSessionRuntimeState } from "@pwragent/shared/contracts/backend";
import type { NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { mergeAcpRuntimeState } from "./acp-backend-adapter";
import {
  acpRuntimeModeDefaultsFromCapabilities,
  acpRuntimeStateRequiresFullAccess,
  resolveAcpLaunchRuntime,
} from "./thread-model-options";

export const NATIVE_ACCESS_REFUSAL = "The destination's native mode requires Full Access. Operator authorization is required for that launch.";
export const NATIVE_AUTO_PROMOTION_REFUSAL = "The destination's native mode requires Auto access, which exceeds this Default Access launch.";

/**
 * Returns true when an unrequested Default Access ACP launch would be silently
 * promoted to native Auto by owner-side capability defaults or the live session.
 */
export function promotesDefaultAcpLaunchToAuto(params: {
  backend: AppServerBackendKind;
  requestedRuntime?: BackendAcpSessionRuntimeState;
  effectiveRuntime?: BackendAcpSessionRuntimeState;
  runtimeCapabilities?: BackendAcpRuntimeCapabilities;
}): boolean {
  const requestedNative = acpRecordedNativeMode({
    acpRuntime: resolveAcpLaunchRuntime({
      backend: params.backend,
      executionMode: "default",
      runtime: params.requestedRuntime,
      runtimeCapabilities: params.runtimeCapabilities,
    }),
    runtimeCapabilities: params.runtimeCapabilities,
  });
  if (requestedNative && acpNativeAccessLevel(requestedNative) === "auto") {
    return false;
  }
  const effectiveNative = acpRecordedNativeMode({
    acpRuntime: resolveAcpLaunchRuntime({
      backend: params.backend,
      executionMode: "default",
      runtime: params.effectiveRuntime,
      runtimeCapabilities: params.runtimeCapabilities,
    }),
    runtimeCapabilities: params.runtimeCapabilities,
  });
  return Boolean(effectiveNative && acpNativeAccessLevel(effectiveNative) === "auto");
}

/** Check the selected or applied values without treating an incomplete menu
 * as evidence that an unknown Yolo option is harmless. */
export function exceedsRestrictedAcpAccess(
  runtime: BackendAcpSessionRuntimeState | undefined,
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  if (acpRuntimeStateRequiresFullAccess({ runtime, runtimeCapabilities })) return true;
  for (const [key, value] of Object.entries(runtime?.configValues ?? {})) {
    if (!acpRuntimeModeIsFullAccess(value)) continue;
    if (key === ACP_PERMISSION_MODE_OPTION_ID || runtimeCapabilities?.status !== "discovered") return true;
    const option = runtimeCapabilities.configOptions?.find(entry => entry.id === key);
    if ((option?.category !== "model" && option?.category !== "thought_level")
      || !option.values.some(choice => choice.value === value)) return true;
  }
  return false;
}

/** Both sides of materialization check the destination defaults. The owner
 * reads its own menu again before preparing the workspace. */
export function exceedsRestrictedAcpLaunchAccess(
  draft: Pick<NavigationLaunchpadDraft, "backend" | "executionMode" | "acpRuntime">,
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  if (draft.executionMode === "full-access") return false;
  if (draft.backend === "acp:qwen" && !runtimeCapabilities) return true;
  const runtime = resolveAcpLaunchRuntime({
    backend: draft.backend,
    executionMode: draft.executionMode,
    runtime: mergeAcpRuntimeState(acpRuntimeModeDefaultsFromCapabilities(runtimeCapabilities, 0), draft.acpRuntime),
    runtimeCapabilities,
  });
  // Defaults outside the mode category are not launch writes. Check them
  // only for admission, with an explicit selection taking precedence.
  const configValues = Object.fromEntries((runtimeCapabilities?.configOptions ?? []).flatMap(option =>
    option.currentValue && acpRuntimeModeIsFullAccess(option.currentValue)
      ? [[option.id, option.currentValue] as const] : []));
  return exceedsRestrictedAcpAccess(mergeAcpRuntimeState({ configValues }, runtime), runtimeCapabilities);
}
