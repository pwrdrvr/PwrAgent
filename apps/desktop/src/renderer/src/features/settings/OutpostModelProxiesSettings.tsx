import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
  OUTPOST_MODEL_PROXY_LIMIT,
  diagnoseOutpostModelProxySetup,
  isValidOutpostModelProxyId,
  outpostProxyPeers,
  parseLegacyOutpostModelProxyInput,
  suggestOutpostModelProxyId,
  validateOutpostModelProxyListenHost,
  validateOutpostModelProxyListenPort,
  validateOutpostModelProxyPlaceholder,
  validateOutpostModelProxyUpstreamUrl,
  type DesktopOutpostModelProxySnapshotEntry,
  type OutpostModelProxyConfig,
  type OutpostModelProxyProvisioningReason,
  type OutpostModelProxyRuntimeSnapshot,
  type OutpostModelProxyStatusEntry,
  type OutpostSetupDiagnostic,
} from "@pwragent/shared/outpost-model-proxy";
import {
  formatFederationPeerDisplayLabel,
  isFederationInstanceId,
  type FederationPeerRole,
  type FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import type {
  DesktopSettingsConfigPatch,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { isValidCodexModelProviderId } from "@pwragent/shared/codex-model-providers";
import { selectableOutposts } from "./codex-outpost-sharing";
import { Select } from "../../components/Select";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { ApiKeyPicker } from "./ApiKeyPicker";
import { OutpostSetupDiagnostics } from "./OutpostSetupDiagnostics";
import { SegmentedControl, SettingsField, SettingsSection, type SettingsChipTone } from "./SettingsLayout";
import { SettingsPathRow, type SettingsPathRowChip } from "./SettingsPathRow";
import { scrollUnderPinnedHeader } from "./settings-reveal";
import { SettingsSwitch } from "./SettingsSwitch";
import { useUnsavedSettingsChanges } from "./UnsavedSettingsChanges";

type ProvisioningState = NonNullable<OutpostModelProxyStatusEntry["provisioning"]>;

/** One word or two for the chip; the line beside it says the rest once. */
const provisioningChips: Record<ProvisioningState, { label: string; tone?: SettingsChipTone }> = {
  offline: { label: "Waiting" },
  manual: { label: "Manual setup", tone: "warn" },
  pending: { label: "Syncing" },
  synced: { label: "Synced", tone: "ok" },
  failed: { label: "Sync failed", tone: "err" },
  conflict: { label: "ID conflict", tone: "err" },
};

const provisioningDetails: Partial<Record<ProvisioningState, string>> = {
  offline: "Syncs when it reconnects",
  manual: "Automatic sync is unavailable",
  pending: "Configuring the Outpost…",
  conflict: "A manual provider entry on the Outpost uses this ID",
};

const manualReasonLabels: Record<OutpostModelProxyProvisioningReason, string> = {
  outpost_outdated: "The Outpost predates automatic sync",
  legacy_outpost_identity: "The Outpost predates automatic sync",
  not_enrolled_gateway: "It syncs from the gateway it enrolled on",
  gateway_outdated: "The gateway predates automatic sync",
  contained_host: "A contained host can't sync Outposts",
};

type ProxyDraft = {
  existingId?: string;
  name: string;
  id: string;
  idEdited: boolean;
  enabled: boolean;
  peerIds: string[];
  allOutposts?: boolean;
  codexProviderId?: string;
  upstreamUrl: string;
  listenHost: string;
  listenPort: string;
  apiKeyId?: string;
  /** Write-only placeholder input (cleared after save; never persisted in config.toml). */
  placeholderInput: string;
  placeholderMode: "keep" | "set" | "generate";
  hasStoredPlaceholder: boolean;
  storedPlaceholderFingerprint?: string;
  migrationInput: string;
  migrationWarnings: string[];
  migrationOpen: boolean;
};

type GeneratedSnippet = {
  peerId: string;
  proxyId: string;
  proxyName: string;
  listenPort: number;
  placeholder: string;
  copied: boolean;
};

function emptyDraft(peers: readonly FederationPeerSummary[], openMigration = false): ProxyDraft {
  const defaultOutpost = peers[0];
  return {
    name: "",
    id: "",
    idEdited: false,
    enabled: true,
    peerIds: defaultOutpost ? [defaultOutpost.id] : [],
    upstreamUrl: "",
    listenHost: DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
    listenPort: String(DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT),
    placeholderInput: "",
    placeholderMode: openMigration ? "set" : "keep",
    hasStoredPlaceholder: false,
    migrationInput: "",
    migrationWarnings: [],
    migrationOpen: openMigration,
  };
}

function draftFromEntry(entry: DesktopOutpostModelProxySnapshotEntry): ProxyDraft {
  return {
    existingId: entry.id,
    name: entry.name,
    id: entry.id,
    idEdited: true,
    enabled: entry.enabled !== false,
    peerIds: outpostProxyPeers(entry),
    allOutposts: entry.allOutposts,
    codexProviderId: entry.codexProviderId,
    upstreamUrl: entry.upstreamUrl,
    listenHost: entry.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
    listenPort: String(entry.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT),
    apiKeyId: entry.apiKeyId,
    placeholderInput: "",
    placeholderMode: "keep",
    hasStoredPlaceholder: entry.hasPlaceholder,
    storedPlaceholderFingerprint: entry.placeholderFingerprint,
    migrationInput: "",
    migrationWarnings: [],
    migrationOpen: false,
  };
}

function proxyChips(
  entry: DesktopOutpostModelProxySnapshotEntry,
  status: OutpostModelProxyStatusEntry | undefined,
): SettingsPathRowChip[] {
  const chips: SettingsPathRowChip[] = [];
  if (status?.state === "listening") {
    chips.push({ label: `Listening :${status.boundPort ?? status.listenPort}`, tone: "ok" });
  } else if (status?.state === "degraded") {
    chips.push({ label: "Action needed", tone: "err" });
  } else if (entry.enabled === false) {
    chips.push({ label: "Disabled" });
  } else if (status?.code === "standby") {
    chips.push({ label: "Standby" });
  } else if (entry.allOutposts) {
    chips.push({ label: "Action needed", tone: "err" });
  } else {
    chips.push({ label: "Stopped" });
  }
  if (status?.authorizedPeerRole === "contained") {
    chips.push({ label: "Contained" });
  }
  if (!entry.hasApiKey) {
    chips.push({ label: "No key", tone: "err" });
  }
  if (!entry.hasPlaceholder && !entry.allOutposts) {
    chips.push({ label: "No placeholder", tone: "err" });
  }
  return chips;
}

function buildOutpostSnippet(snippet: GeneratedSnippet): string {
  const safeId = snippet.proxyId;
  return [
    `[[models.codex.providers]]`,
    `id = "${safeId}"`,
    `name = ${JSON.stringify(snippet.proxyName.slice(0, 60))}`,
    `base_url = "http://pwragent-outpost-egress:${snippet.listenPort}/${snippet.placeholder}/v1"`,
  ].join("\n");
}

export function OutpostModelProxiesSettings(props: {
  desktopApi?: DesktopApi;
  snapshot: DesktopSettingsSnapshot;
  peers: readonly FederationPeerSummary[];
  gatewayId?: string;
  memberRole?: FederationPeerRole;
  onEditSharing?: (id: string) => void;
  initialRuntime?: OutpostModelProxyRuntimeSnapshot;
  saving: boolean;
  onWriteConfig: (patch: DesktopSettingsConfigPatch) => Promise<boolean>;
  onSettingsChanged: () => Promise<void>;
}) {
  const proxies = useMemo(
    () => props.snapshot.federation.outpostModelProxies ?? [],
    [props.snapshot.federation.outpostModelProxies],
  );
  const [runtime, setRuntime] = useState<OutpostModelProxyRuntimeSnapshot | undefined>(
    props.initialRuntime,
  );
  const [localAppVersion, setLocalAppVersion] = useState<string | undefined>();
  const [updatingPeerIds, setUpdatingPeerIds] = useState<ReadonlySet<string>>(() => new Set());
  const [updateFeedback, setUpdateFeedback] = useState<Record<string, { ok: boolean; message: string }>>({});
  const [switchingToDual, setSwitchingToDual] = useState(false);
  const [dualError, setDualError] = useState<string>();
  const [draft, setDraft] = useState<ProxyDraft>();
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string>();
  const [generatedSnippet, setGeneratedSnippet] = useState<GeneratedSnippet>();
  // What takes the screen once the form closes. The form runs well past one
  // screen, so closing it collapses the pane under the pointer; without this
  // the pane settles wherever the shorter content leaves it (often the
  // Activity card below) and focus drops to <body> with the Save button.
  const [revealAfterClose, setRevealAfterClose] = useState<{ proxyId?: string }>();
  const listRef = useRef<HTMLDivElement>(null);
  // Set when a diagnostic opens the Migrate form from the top of the list:
  // the form opens at the bottom, so take the operator to its paste field.
  const revealMigrationInput = useRef(false);
  const formId = useId();

  useEffect(() => {
    if (!revealAfterClose) return;
    setRevealAfterClose(undefined);
    const list = listRef.current;
    if (!list) return;
    // Matched by value, not an attribute selector: an id from a hand-edited
    // config.toml can hold characters a selector would choke on.
    const entry = revealAfterClose.proxyId
      ? [...list.querySelectorAll<HTMLElement>("[data-outpost-proxy-id]")]
        .find((element) => element.dataset.outpostProxyId === revealAfterClose.proxyId)
      : undefined;
    const target = entry ?? list.querySelector<HTMLElement>("[data-outpost-proxy-actions]");
    if (!target) return;
    // When diagnostics sit above the revealed proxy and both fit below the pinned
    // section header, scroll to the top of the list so diagnostic controls are not
    // left partially occluded behind the sticky header.
    const firstChild = list.firstElementChild instanceof HTMLElement ? list.firstElementChild : undefined;
    let scrollTarget = target;
    if (firstChild && firstChild !== target) {
      const scrollContainer = list.closest<HTMLElement>(".settings-main")
        ?? list.closest<HTMLElement>(".settings-content");
      const header = list.closest(".settings-panel")
        ?.querySelector<HTMLElement>(":scope > .settings-section__header-button");
      const containerHeight = scrollContainer?.getBoundingClientRect().height ?? window.innerHeight;
      const headerHeight = (header?.getBoundingClientRect().height ?? 0) + 12;
      const combinedHeight = target.getBoundingClientRect().bottom - firstChild.getBoundingClientRect().top;
      if (combinedHeight > 0 && combinedHeight <= containerHeight - headerHeight) {
        scrollTarget = firstChild;
      }
    }
    scrollUnderPinnedHeader(scrollTarget);
    // The snippet's Copy button when a save made one, else the entry's Edit,
    // else the first action that can take focus (Add is disabled at the limit).
    const focusTarget = target.querySelector<HTMLElement>("[data-outpost-proxy-focus]:enabled")
      ?? target.querySelector<HTMLElement>("button.settings-pathrow__action:enabled")
      ?? target.querySelector<HTMLElement>("button:enabled");
    focusTarget?.focus({ preventScroll: true });
  }, [revealAfterClose]);

  useEffect(() => {
    if (!revealMigrationInput.current || !draft?.migrationOpen) return;
    revealMigrationInput.current = false;
    const input = listRef.current?.querySelector<HTMLTextAreaElement>("textarea[data-outpost-migration-input]");
    if (!input) return;
    scrollUnderPinnedHeader(input.closest<HTMLElement>(".codex-provider-card") ?? input);
    input.focus({ preventScroll: true });
  }, [draft]);

  function closeDraft(revealProxyId: string | undefined): void {
    setDraft(undefined);
    setError(undefined);
    setRevealAfterClose({ proxyId: revealProxyId });
  }

  useEffect(() => {
    if (props.initialRuntime) {
      setRuntime(props.initialRuntime);
    }
  }, [props.initialRuntime]);

  const readRuntime = props.desktopApi?.readOutpostModelProxies;
  useEffect(() => {
    if (!readRuntime) return;
    let active = true;
    void readRuntime()
      .then((next) => {
        if (active) setRuntime(next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [readRuntime, proxies]);

  const readAppMetadata = props.desktopApi?.readAppMetadata;
  useEffect(() => {
    if (!readAppMetadata) return;
    let active = true;
    void readAppMetadata()
      .then((meta) => {
        if (active && meta?.applicationVersion) setLocalAppVersion(meta.applicationVersion);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [readAppMetadata]);

  useUnsavedSettingsChanges(
    draft
      ? {
          label: "Outpost Model Proxy",
          save: async () => await saveDraft(),
          discard: () => {
            setDraft(undefined);
            setError(undefined);
          },
        }
      : undefined,
  );

  const providers = (props.snapshot.models?.codex?.providers ?? []).filter((provider) => !provider.managedByGateway);
  const sharedListener = proxies.find((entry) => entry.codexProviderId);
  const match = !draft?.codexProviderId && draft?.apiKeyId
    ? providers.find((provider) => provider.baseUrl === draft.upstreamUrl && provider.apiKeyId === draft.apiKeyId)
    : undefined;
  const peers = selectableOutposts(props.peers, props.gatewayId);
  const peerIds = [...new Set([...peers.map((peer) => peer.id), ...draft?.peerIds ?? []])];

  const disabled = busy || props.saving;
  const atLimit = proxies.length >= OUTPOST_MODEL_PROXY_LIMIT;

  async function saveDraft(): Promise<boolean> {
    if (!draft) return true;
    setError(undefined);
    const taken = new Set(
      proxies.filter((entry) => entry.id !== draft.existingId).map((entry) => entry.id),
    );
    const id = draft.existingId
      ?? (draft.idEdited ? draft.id.trim() : suggestOutpostModelProxyId(draft.name, taken));
    if (!isValidOutpostModelProxyId(id)) {
      setError("Proxy ID must start with a lowercase letter and use only lowercase letters, digits, _ or -.");
      return false;
    }
    if (!draft.existingId && !isValidCodexModelProviderId(id)) {
      setError("This ID is reserved by Codex. Choose another proxy ID.");
      return false;
    }
    if (taken.has(id)) {
      setError(`Proxy ID "${id}" is already used.`);
      return false;
    }
    if (draft.codexProviderId && !providers.some((provider) => provider.id === draft.codexProviderId)) {
      setError("Choose an available Codex provider.");
      return false;
    }
    const peerId = draft.allOutposts ? "" : draft.peerIds[0] ?? "";
    if (!draft.allOutposts && !isFederationInstanceId(peerId)) {
      setError("Select at least one enrolled Outpost.");
      return false;
    }
    let upstreamUrl: string;
    let listenHost: string;
    let listenPort: number;
    try {
      upstreamUrl = draft.codexProviderId ? "" : validateOutpostModelProxyUpstreamUrl(draft.upstreamUrl);
      const shared = draft.codexProviderId && sharedListener?.id !== id ? sharedListener : undefined;
      listenHost = validateOutpostModelProxyListenHost(shared?.listenHost ?? draft.listenHost);
      listenPort = validateOutpostModelProxyListenPort(shared?.listenPort ?? Number(draft.listenPort.trim()));
    } catch (validationError) {
      setError(validationError instanceof Error ? validationError.message : String(validationError));
      return false;
    }

    let placeholderToSave: string | undefined;
    if (draft.placeholderMode === "set") {
      try {
        placeholderToSave = validateOutpostModelProxyPlaceholder(draft.placeholderInput);
      } catch (validationError) {
        setError(validationError instanceof Error ? validationError.message : String(validationError));
        return false;
      }
    }

    const nextEntry: OutpostModelProxyConfig = {
      id,
      name: draft.name.trim() || id,
      enabled: draft.enabled,
      authorizedPeerId: peerId,
      ...(draft.allOutposts ? { allOutposts: true } : {}),
      ...(!draft.allOutposts && draft.peerIds.length > 1 ? { additionalPeerIds: draft.peerIds.slice(1) } : {}),
      ...(draft.codexProviderId ? { codexProviderId: draft.codexProviderId } : {}),
      upstreamUrl,
      listenHost,
      listenPort,
      ...(!draft.codexProviderId && draft.apiKeyId ? { apiKeyId: draft.apiKeyId } : {}),
      ...(draft.placeholderMode === "keep" && draft.storedPlaceholderFingerprint
        ? { placeholderFingerprint: draft.storedPlaceholderFingerprint }
        : {}),
    };

    const nextList = proxies.map((entry) => {
      if (entry.id === draft.existingId) return nextEntry;
      const config = toConfig(entry);
      return draft.codexProviderId && config.codexProviderId ? { ...config, listenHost, listenPort } : config;
    });
    if (!draft.existingId) nextList.push(nextEntry);

    setBusy(true);
    try {
      const ok = await props.onWriteConfig({
        federation: { outpostModelProxies: nextList },
      });
      if (!ok) {
        setError("Could not save Outpost model proxy configuration.");
        return false;
      }

      // The proxy is now saved under `id`. Switch the open draft into edit mode
      // before saving the placeholder so a failed Secure Storage call does not
      // leave a duplicate "new" card or trigger a duplicate-ID error on retry.
      if (!draft.existingId) {
        setDraft((current) =>
          current ? { ...current, existingId: id, id, idEdited: true } : current,
        );
      }

      // Only the same grant can keep a generated token across edits.
      setGeneratedSnippet((current) => current?.proxyId === id && draft.placeholderMode === "keep"
        && !draft.allOutposts && draft.peerIds.includes(current.peerId) ? current : undefined);
      if (draft.placeholderMode === "set" && placeholderToSave && props.desktopApi?.setOutpostModelProxyPlaceholder) {
        const res = await props.desktopApi.setOutpostModelProxyPlaceholder({
          proxyId: id,
          mode: "set",
          placeholder: placeholderToSave,
        });
        setRuntime(res.runtime);
        await props.onSettingsChanged();
      } else if (draft.placeholderMode === "generate" && props.desktopApi?.setOutpostModelProxyPlaceholder) {
        const res = await props.desktopApi.setOutpostModelProxyPlaceholder({
          proxyId: id,
          mode: "generate",
        });
        setRuntime(res.runtime);
        if (res.generatedPlaceholder) {
          setGeneratedSnippet({
            proxyId: id,
            peerId,
            proxyName: nextEntry.name,
            listenPort,
            placeholder: res.generatedPlaceholder,
            copied: false,
          });
        }
        await props.onSettingsChanged();
      } else if (props.desktopApi?.reconcileOutpostModelProxies) {
        setRuntime(await props.desktopApi.reconcileOutpostModelProxies());
      }

      closeDraft(id);
      return true;
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function removeProxy(proxyId: string): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      const nextList = proxies
        .filter((entry) => entry.id !== proxyId)
        .map(toConfig);
      const ok = await props.onWriteConfig({
        federation: { outpostModelProxies: nextList },
      });
      if (!ok) {
        setError("Could not remove Outpost model proxy.");
        return;
      }
      if (generatedSnippet?.proxyId === proxyId) {
        setGeneratedSnippet(undefined);
      }
      if (props.desktopApi?.reconcileOutpostModelProxies) {
        setRuntime(await props.desktopApi.reconcileOutpostModelProxies());
      }
      closeDraft(undefined);
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : String(removeError));
    } finally {
      setBusy(false);
    }
  }

  async function manualSetup(entry: DesktopOutpostModelProxySnapshotEntry, peerId: string) {
    if (!props.desktopApi?.setOutpostModelProxyPlaceholder) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await props.desktopApi.setOutpostModelProxyPlaceholder({ proxyId: entry.id, peerId, mode: "generate" });
      setRuntime(res.runtime);
      if (res.generatedPlaceholder) {
        setRevealAfterClose({ proxyId: entry.id });
        setGeneratedSnippet({ proxyId: entry.id, peerId, proxyName: entry.name,
          listenPort: entry.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
          placeholder: res.generatedPlaceholder, copied: false });
      }
      await props.onSettingsChanged();
    } catch {
      setError("Could not generate a manual setup token. Check Secure Storage and retry.");
    } finally {
      setBusy(false);
    }
  }

  async function retryProxies(): Promise<void> {
    if (!props.desktopApi?.reconcileOutpostModelProxies) return;
    setRetrying(true);
    setError(undefined);
    try {
      const next = await props.desktopApi.reconcileOutpostModelProxies({ retry: true });
      setRuntime(next);
    } catch (retryError) {
      setError(retryError instanceof Error ? retryError.message : String(retryError));
    } finally {
      setRetrying(false);
    }
  }

  function applyMigrationParse(): void {
    if (!draft) return;
    const parsed = parseLegacyOutpostModelProxyInput(draft.migrationInput);
    const taken = new Set(
      proxies.filter((entry) => entry.id !== draft.existingId).map((entry) => entry.id),
    );
    const nextName = parsed.name ?? draft.name;
    const nextId = draft.existingId
      ?? (parsed.id ?? (nextName ? suggestOutpostModelProxyId(nextName, taken) : draft.id));
    setDraft({
      ...draft,
      name: nextName,
      id: nextId,
      idEdited: Boolean(parsed.id) || draft.idEdited,
      upstreamUrl: parsed.upstreamUrl ?? draft.upstreamUrl,
      listenHost: parsed.listenHost ?? draft.listenHost,
      listenPort: parsed.listenPort !== undefined ? String(parsed.listenPort) : draft.listenPort,
      placeholderInput: parsed.placeholder ?? draft.placeholderInput,
      placeholderMode: parsed.placeholder ? "set" : draft.placeholderMode,
      migrationWarnings: parsed.warnings,
    });
  }

  async function switchToDualMode(): Promise<boolean> {
    setSwitchingToDual(true);
    setDualError(undefined);
    try {
      const ok = await props.onWriteConfig({ federation: { mode: "dual" } });
      if (!ok) {
        setDualError("Could not switch Federation to Dual mode. Try again, or change the mode under Configuration.");
        return false;
      }
      await props.onSettingsChanged();
      if (props.desktopApi?.reconcileOutpostModelProxies) {
        setRuntime(await props.desktopApi.reconcileOutpostModelProxies({ retry: true }));
      }
      return true;
    } catch (switchError) {
      setDualError(switchError instanceof Error ? switchError.message : String(switchError));
      return false;
    } finally {
      setSwitchingToDual(false);
    }
  }

  async function triggerOutpostSelfUpdate(diagnostic: OutpostSetupDiagnostic): Promise<void> {
    const peerId = diagnostic.peerId;
    if (!peerId || !props.desktopApi?.triggerOutpostUpdate) return;
    setUpdatingPeerIds((prev) => new Set([...prev, peerId]));
    setUpdateFeedback((prev) => {
      const next = { ...prev };
      delete next[diagnostic.id];
      return next;
    });
    try {
      const res = await props.desktopApi.triggerOutpostUpdate({
        peerId,
        ...(diagnostic.targetVersion ? { targetVersion: diagnostic.targetVersion } : {}),
      });
      setUpdateFeedback((prev) => ({
        ...prev,
        [diagnostic.id]: { ok: res.status === "updated" || res.status === "up_to_date", message: res.message },
      }));
    } catch (updateError) {
      setUpdateFeedback((prev) => ({
        ...prev,
        [diagnostic.id]: {
          ok: false,
          message: updateError instanceof Error ? updateError.message : "Could not trigger Outpost update.",
        },
      }));
    } finally {
      setUpdatingPeerIds((prev) => {
        const next = new Set(prev);
        next.delete(peerId);
        return next;
      });
    }
  }

  const federationMode = props.snapshot.federation.mode?.value ?? "disabled";
  const setupDiagnostics = useMemo(
    () =>
      diagnoseOutpostModelProxySetup({
        federationMode,
        localAppVersion,
        localMemberRole: props.memberRole,
        gatewayId: props.gatewayId,
        peers: props.peers,
        proxies,
        runtime,
      }),
    [federationMode, localAppVersion, props.memberRole, props.gatewayId, props.peers, proxies, runtime],
  );
  const runtimeDegradedCount = (runtime?.proxies ?? []).filter((entry) => entry.state === "degraded"
    || entry.provisioning === "failed" || entry.provisioning === "conflict").length;
  const hasRuntimeNoEnrolled = (runtime?.proxies ?? []).some((entry) => entry.code === "no_enrolled_outposts");
  const hasRuntimeConflict = (runtime?.proxies ?? []).some((entry) => entry.provisioning === "conflict");
  const extraDiagnosticErrors = setupDiagnostics.filter((item) =>
    item.severity === "error"
    && !(item.code === "all_outposts_no_enrolled_peers" && hasRuntimeNoEnrolled)
    && !(item.code === "client_mode_topology" && hasRuntimeNoEnrolled)
    && !(item.code === "provider_id_conflict" && hasRuntimeConflict),
  ).length;

  const degradedCount = runtimeDegradedCount + extraDiagnosticErrors;
  const warningCount = setupDiagnostics.filter((item) => item.severity === "warning").length;
  const listeningCount = new Set(runtime?.proxies.filter((entry) => entry.state === "listening")
    .map((entry) => entry.id)).size;
  const sectionChip: { label: string; tone?: SettingsChipTone } = degradedCount > 0
    ? { label: `${degradedCount} need${degradedCount === 1 ? "s" : ""} action`, tone: "err" }
    : warningCount > 0
      ? { label: `${warningCount} to review`, tone: "warn" }
      : listeningCount > 0
        ? { label: `${listeningCount} listening`, tone: "ok" }
        : { label: `${proxies.length}` };
  const gatewayLabel = props.peers.find((peer) =>
    (props.gatewayId && peer.id === props.gatewayId) || peer.role === "gateway")?.label;
  const federationListen = props.snapshot.federation.listenHost?.value && props.snapshot.federation.listenPort?.value
    ? `${props.snapshot.federation.listenHost.value}:${props.snapshot.federation.listenPort.value}`
    : undefined;

  const editor = draft ? (
    <div className="settings-fields codex-provider-editor" aria-labelledby={`${formId}-heading`}>
      <p className="settings-field__help" id={`${formId}-heading`}>
        Save to configure connected Outposts. Each gets a separate proxy URL on the same port.
        Offline Outposts sync when they reconnect.
      </p>

      {draft.migrationOpen ? (
        <SettingsField
          layout="stacked"
          label="Migrate existing proxy"
          help="Paste legacy .env lines (MODEL_PROXY_UPSTREAM, MODEL_PROXY_PLACEHOLDER, MODEL_PROXY_LISTEN) or the Outpost's existing [[models.codex.providers]] base_url. Plaintext API keys in pasted text are ignored."
          control={(
            <>
              <textarea
                className="settings-input"
                rows={4}
                aria-label="Legacy proxy configuration"
                data-outpost-migration-input=""
                placeholder={"MODEL_PROXY_UPSTREAM=https://api.example.com/v1\nMODEL_PROXY_PLACEHOLDER=ph_...\nMODEL_PROXY_LISTEN=127.0.0.1:8787"}
                value={draft.migrationInput}
                onChange={(event) => setDraft({ ...draft, migrationInput: event.target.value })}
              />
              <div className="settings-inline-actions">
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={!draft.migrationInput.trim()}
                  onClick={applyMigrationParse}
                >
                  Parse legacy config
                </button>
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => setDraft({ ...draft, migrationOpen: false })}
                >
                  Hide import
                </button>
              </div>
              {draft.migrationWarnings.map((warning) => (
                <p key={warning} className="settings-error" role="status">{warning}</p>
              ))}
            </>
          )}
        />
      ) : (
        <div className="settings-inline-actions outpost-proxy-editor__import">
          <button
            className="button button--ghost"
            type="button"
            onClick={() => setDraft({ ...draft, migrationOpen: true })}
          >
            Import existing .env or Outpost base_url
          </button>
        </div>
      )}

      {match ? (
        <button className="button button--secondary" type="button"
          onClick={() => setDraft({ ...draft, codexProviderId: match.id })}>
          Link to provider · {match.name}
        </button>
      ) : null}
      {providers.length || draft.codexProviderId ? (
        <SettingsField
          layout="trailing"
          label="Codex provider"
          help="Use the host URL and key from AI Providers → Codex. Named keys must allow Outpost model proxies."
          control={(
            <Select
              aria-label="Codex provider"
              value={draft.codexProviderId ?? ""}
              options={[
                { value: "", label: "Custom endpoint" },
                ...providers.map((provider) => ({ value: provider.id, label: provider.name, description: provider.id })),
              ]}
              onChange={(id) => {
                const provider = providers.find((entry) => entry.id === id);
                const name = provider?.name ?? draft.name;
                setDraft({
                  ...draft, name, codexProviderId: provider?.id, allOutposts: provider && draft.allOutposts,
                  id: draft.idEdited ? draft.id : suggestOutpostModelProxyId(name, new Set(proxies.map((p) => p.id))),
                });
              }}
            />
          )}
        />
      ) : null}

      <SettingsField
        layout="trailing"
        label="Display name"
        control={(
          <input
            className="settings-input"
            type="text"
            placeholder="Refuseless"
            value={draft.name}
            onChange={(event) => {
              const name = event.target.value;
              const taken = new Set(
                proxies.filter((entry) => entry.id !== draft.existingId).map((entry) => entry.id),
              );
              setDraft({
                ...draft,
                name,
                id: draft.existingId || draft.idEdited
                  ? draft.id
                  : suggestOutpostModelProxyId(name, taken),
              });
            }}
          />
        )}
      />

      {!draft.existingId ? (
        <SettingsField
          layout="trailing"
          label="Proxy ID"
          help="Lowercase letters, digits, _ or -. Matches the provider id used on the Outpost."
          control={(
            <input
              className="settings-input"
              type="text"
              placeholder="refuseless"
              value={draft.id}
              onChange={(event) => setDraft({ ...draft, id: event.target.value, idEdited: true })}
            />
          )}
        />
      ) : null}

      <p className="settings-field__help">
        {peerIds.length
          ? "Authorized Outposts"
          : federationMode === "client"
            ? "This machine is in Client mode, so Outposts are enrolled on your gateway. Switch to Dual mode to enroll local Outposts here."
            : "Enroll an Outpost in Federation to grant access."}
      </p>
      {draft.codexProviderId ? (
        <SettingsField label="All enrolled Outposts" layout="trailing"
          help="Includes future Outposts."
          control={<SettingsSwitch label="All enrolled Outposts" checked={Boolean(draft.allOutposts)}
            onChange={(allOutposts) => setDraft({ ...draft, allOutposts, placeholderMode: "keep", placeholderInput: "" })} />}
        />
      ) : null}
      {!draft.allOutposts && peerIds.map((id) => {
        const peer = peers.find((entry) => entry.id === id);
        const label = peer ? formatFederationPeerDisplayLabel(peer) : id;
        return (
          <SettingsField key={id} layout="trailing" label={label}
            help={peer ? (peer.status === "connected" ? "Connected" : "Offline") : "Unavailable · remove this grant"}
            control={(
              <SettingsSwitch label={label} checked={draft.peerIds.includes(id)}
                onChange={(checked) => setDraft({
                  ...draft,
                  peerIds: checked ? [...draft.peerIds, id] : draft.peerIds.filter((value) => value !== id),
                  storedPlaceholderFingerprint: undefined,
                  hasStoredPlaceholder: false,
                  placeholderMode: "keep", placeholderInput: "",
                })}
              />
            )}
          />
        );
      })}

      {!draft.codexProviderId ? (
        <SettingsField
          layout="stacked"
          label="Upstream base URL"
          help="OpenAI Responses-compatible endpoint (e.g. https://api.example.com/v1). Never include credentials in the URL."
          control={(
            <input
              className="settings-input"
              type="url"
              placeholder="https://api.example.com/v1"
              value={draft.upstreamUrl}
              onChange={(event) => setDraft({ ...draft, upstreamUrl: event.target.value })}
            />
          )}
        />
      ) : null}

      {!draft.codexProviderId || !sharedListener || sharedListener.id === draft.existingId ? (
        <SettingsField
          layout="trailing"
          label={draft.codexProviderId ? "Shared listen address" : "Host listen address"}
          help="Loopback (127.0.0.1 for Docker Desktop via host.docker.internal) or an explicit Docker bridge IP on Linux. Wildcards (0.0.0.0, ::) are refused."
          control={(
            <div className="settings-control-row outpost-proxy-listen">
              <input
                className="settings-input"
                type="text"
                aria-label="Host listen IP"
                placeholder="127.0.0.1"
                value={draft.listenHost}
                onChange={(event) => setDraft({ ...draft, listenHost: event.target.value })}
              />
              <input
                className="settings-input"
                type="number"
                min={1}
                max={65535}
                aria-label="Host listen port"
                placeholder="8787"
                value={draft.listenPort}
                onChange={(event) => setDraft({ ...draft, listenPort: event.target.value })}
              />
            </div>
          )}
        />
      ) : null}

      {!draft.codexProviderId ? (
        <ApiKeyPicker
          label="Upstream API key"
          help="Stored in host Secure Storage and injected only on upstream requests. The Outpost never sees this key."
          feature="outpost_model_proxy"
          snapshot={props.snapshot}
          desktopApi={props.desktopApi}
          selectedKeyId={draft.apiKeyId}
          endpointUrl={draft.upstreamUrl || undefined}
          preferredProvider="custom"
          deferBind
          onSelectKeyId={(apiKeyId) => setDraft({ ...draft, apiKeyId })}
          onApplySnapshot={() => void props.onSettingsChanged()}
        />
      ) : null}

      {!draft.allOutposts && draft.peerIds.length === 1 ? (
        <SettingsField
          layout="trailing"
          label="Outpost placeholder token"
          help={draft.hasStoredPlaceholder
            ? `Stored in Secure Storage (${draft.storedPlaceholderFingerprint ?? "present"}). Keep it for zero-change Outpost recovery, enter an existing placeholder to migrate, or generate a new one.`
            : "Created automatically. Import an existing token only for a manual setup."}
          control={(
            <SegmentedControl
              label="Outpost placeholder token"
              options={[
                { label: draft.hasStoredPlaceholder ? "Keep stored" : "Automatic", value: "keep" as const },
                { label: "Generate new", value: "generate" as const },
                { label: "Enter existing", value: "set" as const },
              ]}
              value={draft.placeholderMode}
              onChange={(placeholderMode) => setDraft({
                ...draft,
                placeholderMode,
                placeholderInput: placeholderMode === "set" ? draft.placeholderInput : "",
              })}
            />
          )}
        />
      ) : null}

      {draft.placeholderMode === "set" ? (
        <SettingsField
          layout="trailing"
          label="Existing placeholder"
          help="The ph_ token already in the Outpost's config.toml. Stored only in host Secure Storage."
          control={(
            <input
              className="settings-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="ph_..."
              aria-label="Existing placeholder token"
              value={draft.placeholderInput}
              onChange={(event) => setDraft({ ...draft, placeholderInput: event.target.value })}
            />
          )}
        />
      ) : null}

      <SettingsField
        layout="trailing"
        label="Enabled"
        control={(
          <SettingsSwitch
            checked={draft.enabled}
            label="Serve this proxy while host Federation is active"
            onChange={(checked) => setDraft({ ...draft, enabled: checked })}
          />
        )}
      />

      {/* Sticky to the pane's bottom edge while the card is on screen, as the
          Codex provider form's bar is, so Save stays in reach. */}
      <div className="codex-provider-editor__footer">
        {error ? <p className="settings-error" role="alert">{error}</p> : null}
        <div className="settings-inline-actions">
          <button
            className="button button--primary"
            type="button"
            disabled={disabled}
            onClick={() => void saveDraft()}
          >
            {busy ? "Saving…" : "Save proxy"}
          </button>
          <button
            className="button button--secondary"
            type="button"
            disabled={disabled}
            onClick={() => closeDraft(draft.existingId)}
          >
            Cancel
          </button>
          {draft.existingId ? (
            <button
              className="button button--ghost"
              type="button"
              disabled={disabled}
              onClick={() => void removeProxy(draft.existingId!)}
            >
              Remove
            </button>
          ) : null}
        </div>
      </div>
    </div>
  ) : null;

  const editingListed = Boolean(draft?.existingId && proxies.some((entry) => entry.id === draft.existingId));

  return (
    <SettingsSection
      sectionId="outpost-proxies"
      eyebrow="Contained Outposts"
      title="Outpost model access"
      chip={sectionChip.label}
      chipKind={sectionChip.tone}
      description={sharedListener
        ? `Shared listener · ${sharedListener.listenHost ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST}:${sharedListener.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT}. The upstream API key stays on this host.`
        : "Share a host provider with selected Outposts. The upstream API key stays in host Secure Storage."}
    >
      <div className="settings-paths" aria-label="Outpost model proxies" role="group" ref={listRef}>
        <OutpostSetupDiagnostics
          diagnostics={setupDiagnostics}
          disabled={disabled}
          dualListenAddress={federationListen}
          gatewayLabel={gatewayLabel}
          switchingToDual={switchingToDual}
          dualError={dualError}
          onSwitchToDual={switchToDualMode}
          onUpdateOutpost={props.desktopApi?.triggerOutpostUpdate
            ? (item) => void triggerOutpostSelfUpdate(item)
            : undefined}
          updatingPeerIds={updatingPeerIds}
          updateFeedback={updateFeedback}
          onSyncNow={props.desktopApi?.reconcileOutpostModelProxies ? () => void retryProxies() : undefined}
          syncing={retrying}
          onImportToken={() => {
            revealMigrationInput.current = true;
            setDraft(emptyDraft(peers, true));
            setError(undefined);
          }}
          importDisabled={Boolean(draft) || atLimit}
        />

        {!draft && error ? <p className="settings-error" role="alert">{error}</p> : null}

        {proxies.length === 0 && !draft ? (
          <p className="settings-empty">
            No host-owned Outpost model proxies configured. Add one or migrate an existing proxy
            so contained Outposts keep model access across restarts.
          </p>
        ) : null}

        {proxies.map((entry) => {
          const statuses = runtime?.proxies.filter((item) => item.id === entry.id) ?? [];
          const status = statuses.find((item) => item.state === "degraded") ?? statuses[0];
          const listenAddress = `${entry.listenHost || DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST}:${status?.boundPort ?? entry.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT}`;
          const editing = draft?.existingId === entry.id;
          // The token comes from the save that generated it; the name and port
          // come from the proxy as it is now, so a later rename or port change
          // under Keep stored doesn't leave the Outpost a stale entry.
          const result = generatedSnippet?.proxyId === entry.id
            ? {
                ...generatedSnippet,
                proxyName: entry.name,
                listenPort: entry.listenPort ?? DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
              }
            : undefined;
          const row = (
            <SettingsPathRow
              title={entry.name}
              meta={entry.codexProviderId ? entry.id : `${entry.id} · ${listenAddress}`}
              path={entry.codexProviderId ? `Model provider · ${entry.codexProviderId}` : entry.upstreamUrl}
              extraAction={entry.codexProviderId && props.onEditSharing ? (
                <button type="button" className="button button--secondary" disabled={disabled || Boolean(draft)}
                  onClick={() => props.onEditSharing?.(entry.codexProviderId!)}>Edit sharing</button>
              ) : undefined}
              chips={proxyChips(entry, status)}
              selected={false}
              useLabel="Edit"
              disabled={disabled || Boolean(draft)}
              onUse={editing ? undefined : () => {
                setDraft(draftFromEntry(entry));
                setError(undefined);
              }}
            />
          );
          const statusLine = statuses.map((grant) => {
            const state = grant.state === "listening" ? grant.provisioning : undefined;
            const degraded = grant.state === "degraded";
            const manual = grant.state === "listening"
              && (grant.provisioning === "offline" || grant.provisioning === "manual" || grant.provisioning === "failed");
            const label = grant.authorizedPeerLabel ?? (grant.authorizedPeerId || entry.name);
            const chip = state ? provisioningChips[state] : undefined;
            const detail = state === "synced"
              ? grant.provisionedAt ? `at ${new Date(grant.provisionedAt).toLocaleTimeString()}` : undefined
              : state === "manual" && grant.provisioningReason
                ? manualReasonLabels[grant.provisioningReason]
                : grant.provisioningError ?? (state ? provisioningDetails[state] : undefined);
            // The diagnostic above explains Client mode and an empty "All
            // enrolled"; the row only needs to say the port is closed.
            const message = grant.code === "no_enrolled_outposts"
              ? `Not listening on :${grant.listenPort}. No Outposts are enrolled on this machine.`
              : grant.actionableMessage;
            const traffic = [
              grant.requestCount > 0 ? `${grant.requestCount} forwarded` : "",
              grant.rejectedCount > 0 ? `${grant.rejectedCount} rejected` : "",
            ].filter(Boolean).join(" · ");
            return (
              <div key={grant.authorizedPeerId || grant.id}
                className={degraded ? "outpost-proxy-entry__status settings-error" : "outpost-proxy-entry__status"}
                role={degraded ? "alert" : undefined}
              >
                {chip ? (
                  <>
                    <span className="outpost-proxy-entry__peer">{label}</span>
                    <span className={chip.tone ? `settings-pathrow__chip settings-pathrow__chip--${chip.tone}` : "settings-pathrow__chip"}>
                      {chip.label}
                    </span>
                    {detail ? <span className="outpost-proxy-entry__detail">{detail}</span> : null}
                  </>
                ) : <span>{message}</span>}
                {traffic ? <span className="outpost-proxy-entry__detail">{traffic}</span> : null}
                {manual ? (
                  <button type="button" className="button button--ghost outpost-proxy-entry__action" disabled={disabled}
                    onClick={() => void manualSetup(entry, grant.authorizedPeerId)}>
                    Rotate token for manual setup
                  </button>
                ) : null}
              </div>
            );
          });
          // The accent-bordered card is the editing drawer, as on Codex model
          // providers. At rest a proxy is one plain entry: its row, its status,
          // and the one-time Outpost snippet right after a save made one.
          if (editing) {
            return (
              <div key={entry.id} className="codex-provider-card" data-outpost-proxy-id={entry.id}>
                {row}
                {statusLine}
                {editor}
              </div>
            );
          }
          return (
            <div key={entry.id} className="outpost-proxy-entry" data-outpost-proxy-id={entry.id}>
              {row}
              {statusLine}
              {result ? (
                <div className="outpost-proxy-entry__result" role="status">
                  <p>
                    Manual setup for <strong>{result.proxyName}</strong> on {result.peerId}. Only copy this entry into
                    the Outpost’s <code>config.toml</code> if automatic sync is unavailable. Keep the URL private.
                  </p>
                  <pre className="outpost-proxy-snippet" aria-label="Outpost provider entry">
                    {buildOutpostSnippet(result)}
                  </pre>
                  <div className="settings-inline-actions">
                    <button
                      className="button button--secondary"
                      data-outpost-proxy-focus=""
                      type="button"
                      onClick={() => {
                        void copyText(buildOutpostSnippet(result)).then(() => {
                          setGeneratedSnippet((current) => (current ? { ...current, copied: true } : undefined));
                        });
                      }}
                    >
                      {result.copied ? "Copied" : "Copy Outpost config"}
                    </button>
                    <button
                      className="button button--ghost"
                      type="button"
                      onClick={() => {
                        setGeneratedSnippet(undefined);
                        setRevealAfterClose({ proxyId: entry.id });
                      }}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}

        {draft && !editingListed ? (
          <div className="codex-provider-card">
            <SettingsPathRow
              title={draft.name.trim() || (draft.migrationOpen ? "Migrate Outpost model proxy" : "New Outpost model proxy")}
              selected={false}
            />
            {editor}
          </div>
        ) : null}

        {!draft ? (
          <div className="settings-inline-actions" data-outpost-proxy-actions="">
            <button
              className="button button--secondary"
              data-outpost-proxy-focus=""
              disabled={disabled || atLimit}
              type="button"
              onClick={() => {
                setDraft(emptyDraft(peers, false));
                setError(undefined);
              }}
            >
              Add Outpost proxy
            </button>
            <button
              className="button button--secondary"
              disabled={disabled || atLimit}
              type="button"
              onClick={() => {
                setDraft(emptyDraft(peers, true));
                setError(undefined);
              }}
            >
              Migrate existing proxy
            </button>
            {proxies.length > 0 && props.desktopApi?.reconcileOutpostModelProxies ? (
              <button
                className="button button--ghost"
                disabled={disabled || retrying}
                type="button"
                onClick={() => void retryProxies()}
              >
                {retrying ? "Syncing…" : degradedCount ? "Retry listeners" : "Sync now"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}

function toConfig(entry: DesktopOutpostModelProxySnapshotEntry): OutpostModelProxyConfig {
  return {
    id: entry.id,
    name: entry.name,
    enabled: entry.enabled !== false,
    authorizedPeerId: entry.authorizedPeerId,
    additionalPeerIds: entry.additionalPeerIds,
    allOutposts: entry.allOutposts,
    codexProviderId: entry.codexProviderId,
    upstreamUrl: entry.upstreamUrl,
    listenHost: entry.listenHost,
    listenPort: entry.listenPort,
    ...(entry.apiKeyId ? { apiKeyId: entry.apiKeyId } : {}),
    ...(entry.placeholderFingerprint ? { placeholderFingerprint: entry.placeholderFingerprint } : {}),
  };
}
