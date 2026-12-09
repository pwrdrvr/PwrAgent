import { useMemo, useState } from "react";
import type { FederationHealthStatus, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  REMOTE_PROJECT_MANAGEMENT_CAPABILITY,
  type InvokeRemoteProject,
  type RegisteredRemoteProject,
} from "@pwragent/shared/contracts/remote-projects";
import type { RemoteProjectMenuActions } from "../chrome/NewThreadButton";
import { RemoteProjectDialog } from "./RemoteProjectDialog";

type Target = RemoteProjectMenuActions["targets"][number];

export function useRemoteProjects(
  health: FederationHealthStatus | undefined,
  machines: readonly Target[],
  invoke: InvokeRemoteProject | undefined,
  openProject: (target: FederationRemoteTarget, project: RegisteredRemoteProject) => Promise<void>,
  showThread: () => void,
) {
  const [dialog, setDialog] = useState<{ target: Target; returnFocus: { current: HTMLButtonElement | null } }>();
  const actions = useMemo<RemoteProjectMenuActions | undefined>(() => {
    if (!invoke || health?.memberContainment?.effectiveRole === "contained") return;
    const capable = new Set(health?.peers.filter((peer) => peer.status === "connected"
      && peer.capabilities.includes(REMOTE_PROJECT_MANAGEMENT_CAPABILITY)).map((peer) => peer.id));
    return {
      targets: machines.filter((target) => capable.has(target.instanceId)),
      open: (target, trigger) => setDialog({ target, returnFocus: { current: trigger } }),
    };
  }, [health, invoke, machines]);
  const content = dialog && invoke ? (
    <RemoteProjectDialog
      instanceId={dialog.target.instanceId}
      machine={dialog.target.shortLabel ?? dialog.target.label}
      invoke={invoke}
      returnFocus={dialog.returnFocus}
      onClose={() => setDialog(undefined)}
      onStartChat={(project) => {
        setDialog(undefined);
        showThread();
        void openProject({ scope: "remote", instanceId: dialog.target.instanceId }, project);
      }}
    />
  ) : null;
  return [actions, content] as const;
}
