import type { OwnerRuntimePolicy } from "./owner-runtime-policy";
import type { ManagedRuntimeProgress } from "../shared/managed-runtime-progress";
import type { StorageMaintenanceHost } from "./storage-maintenance-host";
import type { BootstrapAppearance } from "./settings/appearance-bootstrap";
import type { SettingsSecretEncryption } from "@pwragent/owner-core/settings-secret-storage";
import type { MessagingApprovalDecision, MessagingApprovalIntent } from "@pwragent/messaging-interface";
import type { AgentEvent, CodexEnvironmentSetupProgressEvent } from "@pwragent/shared/contracts/agent";
import type { InboundPreviewMessage } from "@pwragent/shared/contracts/messaging";
import type {
  OpenThreadToolArgs,
  PwrAgentStarMapResponse,
  OperatorFocusSnapshot,
  StarMapCommandInput,
  StarMapCommandResponse,
  StarMapViewSnapshot,
} from "@pwragent/shared/contracts/star-map-tools";
import type {
  FactoryUiCommandInput,
  FocusFactoryItemToolData,
  PwrAgentFactoryResponse,
} from "@pwragent/shared/contracts/factory-tools";
import type { WindowShowThreadRequest } from "../shared/window-show-thread";
import type { AppBuildMetadata, AppUpdateCancelResult, AppUpdateCheckResult, AppUpdateInstallResult, AppUpdateNotice, AppUpdateStatus } from "../shared/app-metadata";
import type { ClaudeSessionReaderChild } from "./claude/claude-session-reader-contracts";
import type { TerminalOutputSource } from "./terminal/terminal-output-reader";
import type { OwnerReplayClients } from "./testing/replay-clients";
import type { CodexClientHost } from "@pwragent/owner-core/codex-app-server/host";

/** Host capabilities used by owners. None of these contracts requires a window. */
export interface RendererEventTarget {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

export interface RendererEventSink {
  /** Preserve subscriber order and synchronous delivery, including thrown errors. */
  subscribers(channel: string): RendererEventTarget[];
  agentEvent(event: AgentEvent, ownerFlushed?: boolean): void;
  onLocalAgentMembershipChange?: (flush: () => void) => () => void;
  environmentSetupProgress(event: CodexEnvironmentSetupProgressEvent): void;
  inboundPreview(message: InboundPreviewMessage): void;
  managedRuntimeProgress(event: ManagedRuntimeProgress): void;
}

export interface HostImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number; quality?: "best" | "good" | "better" }): HostImage;
  toPNG(): Buffer;
  toJPEG(quality: number): Buffer;
  /** Raw pixels, four bytes each with alpha last; color order is the host's. */
  toBitmap(): Buffer;
  toDataURL(): string;
}

export interface ThreadPresenter {
  showThread(request: WindowShowThreadRequest): void;
  openMaintenance(request?: { projectKey?: string }): boolean;
  openThread(args: OpenThreadToolArgs): Promise<PwrAgentStarMapResponse<"open_thread">>;
}

type NotificationText = { enabled: boolean; title: string; body: string; onShow?: () => void };
export type TerminalNotification = NotificationText & {
  key?: string;
  turnId?: string;
  status: "completed" | "failed" | "cancelled";
};

export interface OwnerNotifications {
  notifyAttention(params: NotificationText & { key: string }): void;
  notifyTerminal(params: TerminalNotification): void;
  notifyApproval(params: { enabled: boolean; key: string; intent: MessagingApprovalIntent; onDecision?: (decision: MessagingApprovalDecision) => void; onShow?: () => void }): void;
  clearAttentionKey(key: string): void;
}

export interface FilePickerOptions {
  title: string;
  buttonLabel?: string;
  defaultPath?: string;
  properties: Array<"openDirectory" | "createDirectory" | "openFile" | "multiSelections">;
}

export interface OwnerHostServices {
  confirmFederationPairing?(code: string, words: string[]): Promise<boolean>;
  runtimePolicy?: OwnerRuntimePolicy;
  /** Development desktop hosts can share an operator's provider inventory. */
  disableAutomaticCheckoutHibernation?: boolean;
  /** Native desktop integration; headless and replay hosts omit this service. */
  createComputerUseRuntime?: (env: () => NodeJS.ProcessEnv) => {
    prepare: NonNullable<CodexClientHost["prepareThreadRequest"]>;
  };
  /** Read-only adapter for local desktop integrated terminals; headless hosts omit it. */
  localTerminalOutputSource?: (ownerInstanceId: () => string) => TerminalOutputSource | undefined;
  /** Whether the machine runs on battery. Headless hosts have no portable source and omit it. */
  isOnBattery?: () => boolean;
  application: {
    getVersion(): string;
    isPackaged: boolean;
    getBuildMetadata?(): Promise<AppBuildMetadata>;
    getPath(name: "downloads"): string;
    relaunch(): void;
    quit(): void;
  };
  secrets: SettingsSecretEncryption<Buffer>;
  links: { openExternal(url: string): Promise<void>; openPath(path: string): Promise<string>; showItemInFolder(path: string): void; trashItem(path: string): Promise<void> };
  images: {
    createFromBuffer(buffer: Buffer): Promise<HostImage>;
    /** Windows-only Shell icon lookup (e.g. MSIX App Execution Aliases); never implemented on macOS. */
    readWindowsFileIcon?(filePath: string): Promise<HostImage | undefined>;
  };
  renderer: RendererEventSink;
  appearance: { broadcast(value: BootstrapAppearance): void; syncDock(value: Pick<BootstrapAppearance, "theme" | "darkTheme" | "lightTheme"> & { themedDockIcon: boolean }): void };
  threads: ThreadPresenter;
  notifications: OwnerNotifications;
  ui: {
    isWindowVisible(): boolean;
    pickFiles(options: FilePickerOptions, parent?: unknown): Promise<{ canceled: boolean; filePaths: string[] }>;
    explainLocalNetwork(hostname: string): Promise<void>;
  };
  starMap: {
    sendCommand(command: StarMapCommandInput): Promise<StarMapCommandResponse | undefined>;
    readView(): StarMapViewSnapshot | undefined;
    readFocus(): { focus: OperatorFocusSnapshot; receivedAt: number } | undefined;
  };
  factory?: {
    sendCommand(command: FactoryUiCommandInput): Promise<PwrAgentFactoryResponse<FocusFactoryItemToolData> | undefined>;
    readFocus(): { focus: OperatorFocusSnapshot; receivedAt: number } | undefined;
  };
  updates: {
    check(source: "manual"): Promise<AppUpdateCheckResult>;
    download?(options: { expectedVersion: string }): Promise<AppUpdateStatus>;
    cancelDownload?(expectedVersion: string): AppUpdateCancelResult;
    read(): AppUpdateStatus;
    messagingInstallTarget?: () => { version: string; selection: string } | undefined;
    messagingInstallBlockerCount?: () => number;
    subscribeToNotices?: (listener: (notice: AppUpdateNotice) => void) => () => void;
    stateToken?(): string;
    reserveQuit?(): () => void;
    install(options: { expectedVersion?: string; requestQuit: (performQuit: () => void, beforeQuit?: () => boolean | Promise<boolean>) => Promise<boolean> }): Promise<AppUpdateInstallResult>;
    requestQuit(options: { performQuit: () => void; source: "agent-tool" | "update-install"; quietRestart?: boolean; beforeQuit?: () => boolean | Promise<boolean>; authorizeAgent?: () => Promise<boolean>; holdIdleUpdateAdmission?: () => (() => void) | undefined }): Promise<boolean>;
  };
  workers: { forkClaudeSessionReader(path: string, env: NodeJS.ProcessEnv): Promise<ClaudeSessionReaderChild> };
  storageMaintenance: StorageMaintenanceHost;
  replayClients(): OwnerReplayClients | undefined;
}

let host: OwnerHostServices | undefined;

export function installOwnerHostServices(services: OwnerHostServices): void {
  host = services;
}

export function getOwnerHostServices(): OwnerHostServices {
  if (!host) throw new Error("Owner host services are unavailable before startOwnerServices().");
  return host;
}

export function getOptionalOwnerHostServices(): OwnerHostServices | undefined {
  return host;
}

/** Standalone protocol tools can run before an owner supplies application metadata. */
export function getOwnerApplication(): OwnerHostServices["application"] | undefined {
  return host?.application;
}

export const applicationHost: OwnerHostServices["application"] = {
  getVersion: () => getOwnerHostServices().application.getVersion(),
  get isPackaged() { return getOwnerHostServices().application.isPackaged; },
  getPath: (name) => getOwnerHostServices().application.getPath(name),
  relaunch: () => getOwnerHostServices().application.relaunch(),
  quit: () => getOwnerHostServices().application.quit(),
};

export const secretEncryption: SettingsSecretEncryption<Buffer> = {
  isEncryptionAvailable: () => getOwnerHostServices().secrets.isEncryptionAvailable(),
  encryptString: (value) => getOwnerHostServices().secrets.encryptString(value),
  decryptString: (value) => getOwnerHostServices().secrets.decryptString(value),
  getSelectedStorageBackend: () => getOwnerHostServices().secrets.getSelectedStorageBackend?.() ?? "unavailable",
  getCiphertextAccessError: (value) => getOwnerHostServices().secrets.getCiphertextAccessError?.(value),
};

export const externalLinks: OwnerHostServices["links"] = {
  openExternal: (url) => getOwnerHostServices().links.openExternal(url),
  openPath: (path) => getOwnerHostServices().links.openPath(path),
  showItemInFolder: (path) => getOwnerHostServices().links.showItemInFolder(path),
  trashItem: (path) => getOwnerHostServices().links.trashItem(path),
};

export const imageCodec: OwnerHostServices["images"] = {
  createFromBuffer: (buffer) => getOwnerHostServices().images.createFromBuffer(buffer),
  readWindowsFileIcon: async (filePath) =>
    await getOwnerHostServices().images.readWindowsFileIcon?.(filePath),
};

export const rendererSubscribers = (channel: string): RendererEventTarget[] => getOwnerHostServices().renderer.subscribers(channel);
export const requestShowThread = (request: WindowShowThreadRequest): void => getOwnerHostServices().threads.showThread(request);
export const ownerNotifications = (): OwnerNotifications => getOwnerHostServices().notifications;
