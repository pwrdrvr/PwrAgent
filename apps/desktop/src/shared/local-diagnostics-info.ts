import {
  isRemoteFederationTarget,
  sanitizeFederationAppVersion,
  sanitizeFederationBuildInfo,
  type FederationHealthStatus,
  type FederationHostInfo,
  type FederationTarget,
  type FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { type LaunchpadCreationStatus } from "@pwragent/shared/contracts/agent";
import type { AppBuildMetadata, AppMetadata } from "./app-metadata";

export type LocalThreadDiagnosticsContext = {
  startup?: Partial<LaunchpadCreationStatus> & { operationId: string; targetInstanceId?: string };
  backend?: AppServerBackendKind;
  federation?: NavigationThreadSummary["federation"];
  federationHealth?: FederationHealthStatus;
  federationWindowLabel?: string;
  federationWindowTarget?: FederationRemoteTarget;
  projectPath?: string;
  threadId?: string;
  title?: string;
};

export type StarMapDiagnosticsContext = {
  intakeTarget?: {
    federationTarget?: FederationTarget;
    instanceId: string;
    label: string;
  };
};

function available(value: string | undefined): string {
  return value?.trim() || "Unavailable";
}

export function buildAppIdentityDiagnosticsLines(
  metadata: Partial<AppBuildMetadata>,
  prefix = "",
): string[] {
  const identity = metadata.buildIdentity;
  const buildKind = identity?.kind === "development" ? "Development"
    : identity?.kind === "packaged" ? "Packaged" : "Unavailable";
  return [
    `${prefix}PwrAgent version: ${available(metadata.applicationVersion)}`,
    `${prefix}PwrAgent build: ${buildKind}`,
    ...(identity?.kind === "development" ? [
      `${prefix}PwrAgent development app path: ${available(identity.appPath)}`,
      `${prefix}PwrAgent development checkout path: ${available(identity.checkoutPath)}`,
      `${prefix}PwrAgent development branch (startup): ${identity.detachedHead ? "Detached HEAD" : available(identity.branch)}`,
      `${prefix}PwrAgent development commit SHA (startup): ${available(identity.commitSha)}`,
    ] : []),
  ];
}

function processIdLines(metadata: AppMetadata): string[] {
  return [
    `Main process PID: ${metadata.mainProcessId}`,
    ...(metadata.rendererProcessId === undefined
      ? []
      : [`Renderer process PID: ${metadata.rendererProcessId}`]),
  ];
}

function viewerSupportLines(metadata: AppMetadata): string[] {
  return [
    ...buildAppIdentityDiagnosticsLines(metadata, "Viewer "),
    `Viewer PwrAgent profile: ${metadata.activeProfileName}`,
    `Viewer main process PID: ${metadata.mainProcessId}`,
    ...(metadata.rendererProcessId === undefined
      ? []
      : [`Viewer renderer process PID: ${metadata.rendererProcessId}`]),
    `Viewer PwrAgent log path: ${available(metadata.logFilePath)}`,
  ];
}

function hasRemoteThreadContext(
  context: LocalThreadDiagnosticsContext,
): boolean {
  const target = context.federation?.ref.target;
  return Boolean(
    context.federationWindowTarget
    || (target && isRemoteFederationTarget(target)),
  );
}

function buildRemoteAppIdentityLines(
  host: FederationHostInfo | undefined,
  prefix: string,
): string[] {
  if (!host) return [];
  const version = sanitizeFederationAppVersion(host.appVersion);
  const build = sanitizeFederationBuildInfo(host.build);
  return [
    ...(version ? [`${prefix}PwrAgent version: ${version}`] : []),
    ...(build
      ? [
          `${prefix}PwrAgent build: ${build.kind === "development" ? "Development" : "Packaged"}`,
          ...(build.kind === "development"
            ? [
                `${prefix}PwrAgent development branch (startup): ${build.detachedHead ? "Detached HEAD" : available(build.branch)}`,
                `${prefix}PwrAgent development commit SHA (startup): ${available(build.commitSha)}`,
              ]
            : []),
        ]
      : []),
  ];
}

function federationLines(
  context: LocalThreadDiagnosticsContext,
): string[] {
  const federation = context.federation;
  const target = federation?.ref.target;
  const remoteTarget = target && isRemoteFederationTarget(target)
    ? target
    : undefined;
  const remoteViewerTarget = context.federationWindowTarget;
  const remoteViewer = remoteViewerTarget
    ? context.federationHealth?.peers.find(
        (peer) => peer.id === remoteViewerTarget.instanceId,
      )
    : undefined;
  const owner = remoteTarget
    ? context.federationHealth?.peers.find(
        (peer) => peer.id === remoteTarget.instanceId,
      )
    : remoteViewer;
  if (!remoteTarget && !remoteViewerTarget) {
    return [];
  }
  const classification = remoteViewerTarget
    ? remoteTarget && remoteTarget.instanceId !== remoteViewerTarget.instanceId
      ? "Remote² Thread in Remote Viewer"
      : "Remote Thread in Remote Viewer"
    : remoteTarget
      ? "Remote Thread Mounted in Local Viewer"
      : "Local Thread in Local Viewer";
  const ownerInstanceId = remoteTarget?.instanceId
    ?? remoteViewerTarget?.instanceId;

  const optionalLine = (
    label: string,
    value: string | undefined,
  ): string[] => value?.trim() ? [`${label}: ${value}`] : [];

  return [
    `Thread/view classification: ${classification}`,
    "Owner-local diagnostics: Not available from this viewer; request them from the thread-owning machine if needed",
    ...(remoteTarget
      ? [`Federation mount provenance: ${
          federation?.derivedFromMountedParent
            ? "Derived from mounted parent"
            : "Direct"
        }`]
      : []),
    ...(remoteViewerTarget
      ? [`Remote viewer target instance ID: ${remoteViewerTarget.instanceId}`]
      : []),
    ...optionalLine(
      "Remote viewer target label",
      context.federationWindowLabel ?? remoteViewer?.label,
    ),
    ...(remoteViewer && remoteViewer.id !== owner?.id
      ? buildRemoteAppIdentityLines(remoteViewer.host, "Remote viewer target ")
      : []),
    `Thread owner federation instance ID: ${available(ownerInstanceId)}`,
    ...optionalLine(
      "Thread owner label",
      federation?.instanceLabel ?? owner?.label,
    ),
    ...buildRemoteAppIdentityLines(owner?.host, "Thread owner "),
    ...optionalLine("Thread owner hostname", owner?.host?.hostname),
    ...optionalLine("Thread owner profile", owner?.profileName),
    ...optionalLine(
      "Thread owner status",
      federation?.peerStatus ?? owner?.status,
    ),
    `Federation routing target: remote:${available(ownerInstanceId)}`,
    `Federation source backend: ${available(federation?.ref.backend ?? context.backend)}`,
    `Federation source thread ID: ${available(federation?.ref.threadId ?? context.threadId)}`,
  ];
}

export function buildTroubleshootingDiagnosticsInfo(
  metadata: AppMetadata,
): string {
  return [
    `Collected at (UTC): ${new Date().toISOString()}`,
    ...buildAppIdentityDiagnosticsLines(metadata),
    `PwrAgent profile: ${metadata.activeProfileName}`,
    ...processIdLines(metadata),
    `PwrAgent log path: ${available(metadata.logFilePath)}`,
  ].join("\n");
}

export function buildStarMapDiagnosticsInfo(
  context: StarMapDiagnosticsContext,
  metadata: AppMetadata,
): string {
  const intakeTarget = context.intakeTarget;
  const routingTarget = intakeTarget?.federationTarget?.scope === "remote"
    ? `remote:${intakeTarget.federationTarget.instanceId}`
    : intakeTarget
      ? `local:${intakeTarget.instanceId}`
      : undefined;
  return [
    `Collected at (UTC): ${new Date().toISOString()}`,
    "Surface: Federation Star Map",
    ...buildAppIdentityDiagnosticsLines(metadata),
    ...(intakeTarget
      ? [
          "Thread creation state: Intake open; no thread created yet",
          `Target instance ID: ${intakeTarget.instanceId}`,
          `Target instance label: ${intakeTarget.label}`,
          `Federation routing target: ${routingTarget}`,
        ]
      : ["Thread creation state: No intake open"]),
    `PwrAgent profile: ${metadata.activeProfileName}`,
    ...processIdLines(metadata),
    `PwrAgent log path: ${available(metadata.logFilePath)}`,
    `Codex profile path: ${available(metadata.codexProfilePath)}`,
  ].join("\n");
}

export function buildLocalThreadDiagnosticsInfo(
  context: LocalThreadDiagnosticsContext,
  metadata: AppMetadata,
): string {
  const remoteThreadContext = hasRemoteThreadContext(context);
  return [
    `Collected at (UTC): ${new Date().toISOString()}`,
    `Thread ID: ${available(context.threadId)}`,
    `Project directory/worktree path: ${available(context.projectPath)}`,
    `Provider/backend: ${available(context.backend)}`,
    `Thread title: ${available(context.title)}`,
    ...(context.startup ? [
      "Thread creation state: Pending startup (thread ID may not exist yet)",
      `Startup operation ID: ${context.startup.operationId}`,
      `Startup target instance ID: ${available(context.startup.targetInstanceId)}`,
      `Startup directory key: ${available(context.startup.directoryKey)}`,
      `Startup worktree path: ${available(context.startup.cwd)}`,
      `Startup phase: ${context.startup.phase ?? "awaiting owner"}`,
      `Submitted at (UTC): ${context.startup.submittedAt === undefined ? "Unavailable" : new Date(context.startup.submittedAt).toISOString()}`,
      `Owner started at (UTC): ${context.startup.startedAt === undefined ? "Unavailable" : new Date(context.startup.startedAt).toISOString()}`,
      `Setup started at (UTC): ${context.startup.setupProgress?.startedAt === undefined ? "Unavailable" : new Date(context.startup.setupProgress.startedAt).toISOString()}`,
      `Startup elapsed (ms): ${context.startup.submittedAt === undefined ? "Unavailable" : Math.max(0, (context.startup.finishedAt ?? Date.now()) - context.startup.submittedAt)}`,
    ] : []),
    ...federationLines(context),
    ...(remoteThreadContext
      ? viewerSupportLines(metadata)
      : [
          ...buildAppIdentityDiagnosticsLines(metadata),
          `PwrAgent profile: ${metadata.activeProfileName}`,
          ...processIdLines(metadata),
          `PwrAgent log path: ${available(metadata.logFilePath)}`,
          `Codex profile path: ${available(metadata.codexProfilePath)}`,
        ]),
  ].join("\n");
}
