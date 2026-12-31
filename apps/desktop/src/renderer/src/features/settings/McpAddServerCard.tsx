import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  McpConnectionStatus,
  ProbeMcpConnectionResponse,
  TestMcpStdioConnectionResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import { formatMcpCommandLine } from "@pwragent/shared/contracts/mcp-connections";
import {
  GITHUB_MCP_PUBLIC_HOST,
  extractGithubMcpStdioHost,
  isGithubMcpServerUrl,
} from "@pwragent/shared/github-mcp";
import type { GithubSetupPrefill } from "./GithubConnectionForm";
import { isMcpIpcUrl, parseMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import {
  parseMcpPaste,
  suggestMcpConnectionNameFromCommand,
  suggestMcpConnectionNameFromUrl,
  usableMcpServerInfoName,
  type McpPasteSourceFormat,
  type ParsedMcpConnectionDraft,
} from "@pwragent/shared/mcp-paste-parser";
import { PendingSpinner } from "../../components/PendingSpinner";
import type { DesktopApi } from "../../lib/desktop-api";
import { SegmentedControl } from "./SettingsLayout";
import {
  LocalCommandFields,
  LocalCommandTestResult,
  emptyLocalCommandDraft,
  eventDiscoveryMessage,
  localCommandDraftFromCommandLine,
  localCommandDraftFromParsedStdio,
  localCommandDraftReady,
  localCommandLaunchInput,
  localCommandTestAllowsAddAnyway,
  type LocalCommandDraft,
} from "./LocalCommandConnectionForm";
import {
  RemoteConnectionFields,
  appendOrFindRemoteHeader,
  emptyRemoteConnectionDraft,
  hasConfiguredOAuthClient,
  hasFlaggedRemoteHeaders,
  hasUnfilledSecretHeaders,
  remoteConnectionDraftFromParsedRemote,
  remoteHeadersInput,
  remoteOAuthClientInput,
  type RemoteConnectionDraft,
} from "./RemoteConnectionFields";
import { FormSecretInput } from "./FormSecretInput";
import { describeFormSecret, secretStoreState } from "./secret-field-state";

/**
 * Adding an MCP server: one inline card at the top of the Installed list.
 *
 * Collapsed, it is the page's front door: one field and one button. Expanded,
 * it holds one smart Server field (URL, unix:// or pipe:// address, command,
 * JSON/TOML config, `claude/codex/gemini mcp add`), probes a URL on its own,
 * and keeps exactly one forward action in a sticky footer. The primary is
 * never disabled for validation: a click with something missing moves focus
 * to it and says what it needs. Several connections may share one address
 * (another account); only the same address under the same name is refused.
 */

type AddKind = "remote" | "local" | "batch";

/** What another surface (import, a row's Add another account, the catalog) hands the card. */
export type McpAddPrefill =
  | {
      kind: "remote";
      serverUrl: string;
      name?: string;
      remoteDraft?: RemoteConnectionDraft;
      ipcBearerToken?: string;
      /** Header row whose value should take focus (an import's missing secret). */
      focusHeaderKey?: string;
      /** Focus Name with its text selected (Add another account). */
      selectName?: boolean;
    }
  | { kind: "local"; localDraft: LocalCommandDraft; name?: string }
  | { kind: "text"; text: string };

export type McpAddRequest = { seq: number; prefill?: McpAddPrefill };

type ProbeState = {
  key: string;
  seq: number;
  result?: ProbeMcpConnectionResponse;
};

type BatchState = {
  sourceText: string;
  drafts: ParsedMcpConnectionDraft[];
  selected: ReadonlySet<number>;
  added: ReadonlySet<number>;
  failed: Readonly<Record<number, string>>;
};

type Pending = "submit" | "test" | "create";

const PROBE_IDLE_MS = 600;
const MAX_CONNECTION_NAME_LENGTH = 80;
const EMPTY_CONNECTIONS: readonly McpConnectionStatus[] = [];

/** Match the registry's name comparison: collapsed internal whitespace, case-insensitive. */
export function normalizeConnectionNameKey(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Electron wraps main-process errors; the operator should read only the cause. */
export function cleanMcpErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^(?:[A-Za-z]*Error:\s*)+/, "")
    .trim() || "Something went wrong.";
}

/** Compare addresses the way the registry stores them, without its validation. */
export function mcpAddressKey(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (isMcpIpcUrl(trimmed)) {
    try {
      return parseMcpIpcUrl(trimmed).url;
    } catch {
      return trimmed;
    }
  }
  try {
    return new URL(trimmed).href;
  } catch {
    return trimmed;
  }
}

/** A URL worth probing: a scheme and a host with a dot, loopback, or a local IPC address. */
export function isProbeableMcpUrl(value: string): boolean {
  const trimmed = value.trim();
  if (/\s/.test(trimmed)) return false;
  if (/^(unix|pipe):\/\/\S+/i.test(trimmed)) return true;
  const match = /^https?:\/\/([^/?#]+)/i.exec(trimmed);
  if (!match) return false;
  const host = match[1]!.replace(/:\d+$/, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || /^[^.]+\.[^.]+/.test(host);
}

function looksLikeUrlText(value: string): boolean {
  return /^(https?|unix|pipe):\/\//i.test(value.trim());
}

/** Index remote connections once by normalized address so batch views avoid O(B * C) URL parsing. */
export function indexRemoteConnectionsByAddress(
  connections: readonly McpConnectionStatus[],
): Map<string, McpConnectionStatus[]> {
  const byAddress = new Map<string, McpConnectionStatus[]>();
  for (const connection of connections) {
    if (connection.kind !== "remote") continue;
    const key = mcpAddressKey(connection.serverUrl);
    if (!key) continue;
    const group = byAddress.get(key);
    if (group) group.push(connection);
    else byAddress.set(key, [connection]);
  }
  return byAddress;
}

/** Remote connections at the same address, ignoring the one being edited. */
export function connectionsAtAddress(
  connections: readonly McpConnectionStatus[],
  serverUrl: string,
): McpConnectionStatus[] {
  const key = mcpAddressKey(serverUrl);
  if (!key) return [];
  return connections.filter((connection) => connection.kind === "remote" && mcpAddressKey(connection.serverUrl) === key);
}

/** The registry counts UTF-16 units. Leave out a character that straddles the limit. */
function connectionNamePrefix(value: string, limit: number): string {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

/**
 * A name for a new connection at an address that may already have some:
 * `base`, or `base 2`, `base 3`… when one of them already uses it.
 */
export function suggestDistinctConnectionName(base: string, sameAddress: readonly McpConnectionStatus[]): string {
  const taken = new Set(sameAddress.map((connection) => normalizeConnectionNameKey(connection.displayName)));
  const clean = connectionNamePrefix(base.trim().replace(/\s+/g, " "), MAX_CONNECTION_NAME_LENGTH);
  if (!clean) return "";
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let n = 2; ; n += 1) {
    const suffix = ` ${n}`;
    const head = connectionNamePrefix(clean, MAX_CONNECTION_NAME_LENGTH - suffix.length);
    const candidate = `${head}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** Use only the indexed connections at the target address when suggesting a name. */
export function deriveRemoteConnectionName(
  sameAddress: readonly McpConnectionStatus[],
  serverUrl: string,
  serverName?: string,
): string {
  const base = usableMcpServerInfoName(serverName) || suggestMcpConnectionNameFromUrl(serverUrl);
  return suggestDistinctConnectionName(base, sameAddress);
}

/** Auto-derived name for a local command when the operator has not typed one. */
export function deriveLocalConnectionName(
  command: string,
  args: readonly string[],
  serverName?: string,
  existingSuggestedName?: string,
): string {
  const usable = usableMcpServerInfoName(serverName);
  if (usable) return usable;
  const existing = existingSuggestedName?.trim();
  if (existing) return existing;
  return suggestMcpConnectionNameFromCommand(command, args);
}

/**
 * Decide whether a parsed stdio draft should switch the Server field into
 * Local command mode. A CLI/JSON/TOML snippet or a command with arguments,
 * env, working folder, or path separator is clearly a command; a single bare
 * word like `datadog` or `mcp.example.com` stays on Server URL so invalid
 * text reports a parse error instead of hijacking the mode.
 */
export function shouldAutoConvertTypedStdio(
  draft: ParsedMcpConnectionDraft,
  format: McpPasteSourceFormat,
): boolean {
  if (draft.kind !== "stdio") return false;
  if (format !== "stdio_command") return true;
  return draft.args.length > 0
    || draft.env.length > 0
    || Boolean(draft.cwd)
    || /[\\/~]/.test(draft.command);
}

export type ProbeWaiterQueue = {
  readonly seq: number;
  readonly inFlightKey: string | undefined;
  /** Begin a new probe generation, cancelling any waiters from earlier generations. */
  begin(key: string): number;
  /** Wait for the current probe generation; resolves with `undefined` if superseded or cancelled. */
  wait(): Promise<ProbeMcpConnectionResponse | undefined>;
  /** Resolve waiters belonging to `seq` if it is still current; returns false when stale. */
  complete(seq: number, result: ProbeMcpConnectionResponse): boolean;
  /** Advance the generation and cancel every in-flight waiter. */
  cancelAll(): number;
};

export function createProbeWaiterQueue(): ProbeWaiterQueue {
  let seq = 0;
  let inFlightKey: string | undefined;
  let waiters: Array<{
    seq: number;
    resolve: (result: ProbeMcpConnectionResponse | undefined) => void;
  }> = [];

  const cancelStale = (keepSeq?: number) => {
    const remaining: typeof waiters = [];
    for (const waiter of waiters) {
      if (keepSeq !== undefined && waiter.seq === keepSeq) {
        remaining.push(waiter);
      } else {
        waiter.resolve(undefined);
      }
    }
    waiters = remaining;
  };

  return {
    get seq() {
      return seq;
    },
    get inFlightKey() {
      return inFlightKey;
    },
    begin(key: string) {
      seq += 1;
      inFlightKey = key;
      cancelStale(seq);
      return seq;
    },
    wait() {
      const expected = seq;
      return new Promise((resolve) => {
        waiters.push({ seq: expected, resolve });
      });
    },
    complete(completedSeq: number, result: ProbeMcpConnectionResponse) {
      if (completedSeq !== seq) {
        cancelStale(seq);
        return false;
      }
      inFlightKey = undefined;
      const current = waiters;
      waiters = [];
      for (const waiter of current) {
        waiter.resolve(waiter.seq === completedSeq ? result : undefined);
      }
      return true;
    },
    cancelAll() {
      seq += 1;
      inFlightKey = undefined;
      cancelStale();
      return seq;
    },
  };
}

/**
 * The headers worth sending: rows with a value, leaving out the empty
 * `Bearer ` the card puts in after a 401 until a key is pasted after it.
 */
export function filledRemoteHeaders(draft: RemoteConnectionDraft) {
  return remoteHeadersInput(draft.headers)
    .filter((entry) => entry.value !== undefined && entry.value.trim() !== "" && !/^bearer$/i.test(entry.value.trim()));
}

function headersFingerprint(draft: RemoteConnectionDraft): string {
  return JSON.stringify(filledRemoteHeaders(draft));
}

function issuerPinHost(probe: ProbeMcpConnectionResponse | undefined, draft: RemoteConnectionDraft): string | undefined {
  if (!probe?.ok || probe.authMode !== "oauth" || !probe.issuer) return undefined;
  const hasSecret = Boolean(draft.oauthClient.clientSecret.trim() || draft.oauthClient.storedSecret);
  if (!hasSecret || draft.oauthClient.issuer.trim()) return undefined;
  try {
    if (new URL(probe.issuer).origin !== new URL(probe.serverUrl).origin) return new URL(probe.issuer).host;
  } catch {
    // A malformed issuer gets no pin offer.
  }
  return undefined;
}

function hostOf(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

function draftSummaryLine(draft: ParsedMcpConnectionDraft): string {
  return draft.kind === "remote"
    ? draft.serverUrl
    : formatMcpCommandLine({ command: draft.command, args: draft.args });
}

function draftTag(draft: ParsedMcpConnectionDraft): string {
  if (draft.kind === "stdio") return "Command";
  if (draft.transport === "ipc") return "Local IPC";
  return draft.headers.length > 0 ? "API key" : "URL";
}

function draftHasPlaceholder(draft: ParsedMcpConnectionDraft): boolean {
  return draft.kind === "remote"
    ? draft.headers.some((entry) => entry.placeholder)
    : draft.env.some((entry) => entry.placeholder);
}

function draftSecretCount(draft: ParsedMcpConnectionDraft): number {
  if (draft.kind === "stdio") return draft.env.filter((entry) => entry.secret && !entry.placeholder).length;
  return draft.headers.filter((entry) => entry.secret && !entry.placeholder).length
    + (draft.oauthClient?.clientSecret ? 1 : 0)
    + (draft.ipcBearerToken ? 1 : 0);
}

function draftBlocked(draft: ParsedMcpConnectionDraft): boolean {
  if (draft.warnings.length > 0) return true;
  if (draft.kind === "remote") {
    return isGithubMcpServerUrl(draft.serverUrl)
      || draft.headers.some((entry) => entry.placeholder || (entry.secret && !entry.value.trim()));
  }
  return extractGithubMcpStdioHost({ command: draft.command, args: draft.args, env: draft.env }) !== undefined
    || draft.env.some((entry) => entry.placeholder || (entry.secret && !entry.value.trim()));
}

type StatusLine = {
  tone: "ok" | "info" | "warn" | "err" | "busy";
  tag?: string;
  text: ReactNode;
  action?: { label: string; run: () => void };
};

export function McpAddServerCard(props: {
  desktopApi?: DesktopApi;
  connections: readonly McpConnectionStatus[];
  /** Another connection change is running on the page. */
  busy: boolean;
  githubAvailable: boolean;
  request: McpAddRequest;
  /** Called after a connection is created. The page reloads, reveals it and starts its sign-in. */
  /** `notice` is what the form learned that closing it would hide. */
  onAdded: (connection: McpConnectionStatus, notice?: string) => Promise<void>;
  /** Called after a batch add created at least one connection. */
  onBatchAdded: (added: McpConnectionStatus[]) => Promise<void>;
  onOpenGithub: (prefill: string | GithubSetupPrefill) => void;
  onShowConnection: (connectionId: string) => void;
}) {
  const id = useId();
  const rootRef = useRef<HTMLElement | null>(null);
  const sourceRef = useRef<HTMLTextAreaElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLDivElement>(null);
  const clientIdRef = useRef<HTMLInputElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);

  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<AddKind>("remote");
  const [source, setSource] = useState("");
  const [draftName, setName] = useState("");
  /** The operator typed the name; nothing derived overwrites it after that. */
  const [nameTouched, setNameTouched] = useState(false);
  /** The pasted config named the server; the server's own name does not replace it, but a new paste does. */
  const [nameFromConfig, setNameFromConfig] = useState(false);
  const nameKept = nameTouched || nameFromConfig;
  const [nameError, setNameError] = useState<string>();
  const [remoteDraft, setRemoteDraft] = useState<RemoteConnectionDraft>(emptyRemoteConnectionDraft);
  const [headersExpanded, setHeadersExpanded] = useState(false);
  const [oauthExpanded, setOAuthExpanded] = useState(false);
  const [oauthRevealed, setOAuthRevealed] = useState(false);
  const [focusHeaderKey, setFocusHeaderKey] = useState<string>();
  const [ipcToken, setIpcToken] = useState("");
  const [probe, setProbe] = useState<ProbeState>();
  const [localDraft, setLocalDraft] = useState<LocalCommandDraft>(emptyLocalCommandDraft);
  const [localTest, setLocalTest] = useState<TestMcpStdioConnectionResponse>();
  /** The pasted text a command was read from, so Use as URL can put it back. */
  const [stdioUndo, setStdioUndo] = useState<string>();
  const [batch, setBatch] = useState<BatchState>();
  const [parseError, setParseError] = useState<string>();
  const [pending, setPending] = useState<Pending>();
  const [error, setError] = useState<string>();
  /**
   * A field to focus once the open card has rendered. Opening is a state
   * change, and a frame can run before React renders it, so focus waits for
   * the commit instead of a requestAnimationFrame.
   */
  const [focusRequest, setFocusRequest] = useState<{ field: "source" | "name"; select: boolean }>();
  const pendingFocusRef = useRef<(() => { focus: () => void } | null | undefined) | undefined>(undefined);
  const [focusTick, setFocusTick] = useState(0);

  const [probeQueue] = useState(createProbeWaiterQueue);
  const probeTimerRef = useRef<number | undefined>(undefined);
  const submitSeqRef = useRef(0);
  /** Probe without the idle wait: a paste, a blur, a pin, a submit. */
  const probeNowRef = useRef(false);
  /** Bumped to re-run the probe effect at once (leaving the Server field). */
  const [probeKick, setProbeKick] = useState(0);

  const disabled = props.busy || pending !== undefined;
  const urlKey = kind === "remote" && isProbeableMcpUrl(source)
    ? `${mcpAddressKey(source)}\u0000${isMcpIpcUrl(source) ? "" : headersFingerprint(remoteDraft)}\u0000${remoteDraft.oauthClient.issuer.trim()}`
    : undefined;
  const hasProbeForCurrentKey = Boolean(urlKey && probe && probe.key === urlKey);
  const probeResult = hasProbeForCurrentKey ? probe?.result : undefined;
  const probing = Boolean(urlKey && (!hasProbeForCurrentKey || !probeResult));
  const ipc = kind === "remote" && isMcpIpcUrl(source);

  const remoteConnectionsByAddress = useMemo(
    () => indexRemoteConnectionsByAddress(props.connections),
    [props.connections],
  );
  const connectionsFor = useCallback(
    (serverUrl: string): readonly McpConnectionStatus[] => {
      const key = mcpAddressKey(serverUrl);
      return key ? (remoteConnectionsByAddress.get(key) ?? EMPTY_CONNECTIONS) : EMPTY_CONNECTIONS;
    },
    [remoteConnectionsByAddress],
  );

  const sameAddress = useMemo(
    () => kind === "remote" && isProbeableMcpUrl(source)
      ? connectionsFor(probeResult?.ok ? probeResult.serverUrl : source)
      : EMPTY_CONNECTIONS,
    [connectionsFor, kind, probeResult, source],
  );
  // A cached probe can outlive a paste or a change to the saved accounts.
  const name = useMemo(
    () => {
      if (nameTouched) return draftName;
      // A config's name still steps aside for an account already using it at this address.
      if (nameFromConfig) return draftName && suggestDistinctConnectionName(draftName, sameAddress);
      return probeResult?.ok
        ? deriveRemoteConnectionName(sameAddress, probeResult.serverUrl, probeResult.serverName)
        : draftName;
    },
    [draftName, nameFromConfig, nameTouched, probeResult, sameAddress],
  );

  const clearProbeTimer = useCallback(() => {
    if (probeTimerRef.current !== undefined) {
      window.clearTimeout(probeTimerRef.current);
      probeTimerRef.current = undefined;
    }
  }, []);

  const reset = useCallback(() => {
    clearProbeTimer();
    probeQueue.cancelAll();
    submitSeqRef.current += 1;
    setPending(undefined);
    setKind("remote");
    setSource("");
    setName("");
    setNameTouched(false);
    setNameFromConfig(false);
    setNameError(undefined);
    setRemoteDraft(emptyRemoteConnectionDraft());
    setHeadersExpanded(false);
    setOAuthExpanded(false);
    setOAuthRevealed(false);
    setFocusHeaderKey(undefined);
    setIpcToken("");
    setProbe(undefined);
    setLocalDraft(emptyLocalCommandDraft());
    setLocalTest(undefined);
    setStdioUndo(undefined);
    setBatch(undefined);
    setParseError(undefined);
    setError(undefined);
    setFocusRequest(undefined);
    pendingFocusRef.current = undefined;
  }, [clearProbeTimer, probeQueue]);

  useEffect(() => () => {
    clearProbeTimer();
    probeQueue.cancelAll();
    submitSeqRef.current += 1;
  }, [clearProbeTimer, probeQueue]);

  // ---- probing ---------------------------------------------------------

  const runProbe = useCallback(async (key: string, url: string, draft: RemoteConnectionDraft) => {
    clearProbeTimer();
    const api = props.desktopApi?.probeMcpConnection;
    const seq = probeQueue.begin(key);
    setProbe({ key, seq });
    let result: ProbeMcpConnectionResponse;
    try {
      if (!api) throw new Error("Checking MCP servers is unavailable in this build.");
      const headers = isMcpIpcUrl(url) ? [] : filledRemoteHeaders(draft);
      result = await api({
        serverUrl: url.trim(),
        ...(headers.length > 0 ? { headers } : {}),
      });
    } catch (caught) {
      result = { ok: false, problem: "not_mcp", message: cleanMcpErrorMessage(caught) };
    }
    if (!probeQueue.complete(seq, result)) return;
    setProbe({ key, seq, result });
  }, [clearProbeTimer, probeQueue, props.desktopApi]);

  useEffect(() => {
    // A canceled generation cannot supply a result if the operator restores its URL.
    if (probe && !probe.result && !hasProbeForCurrentKey) setProbe(undefined);
    if (!open || !urlKey) {
      clearProbeTimer();
      if (probeQueue.inFlightKey !== undefined) {
        probeQueue.cancelAll();
      }
      return;
    }
    if (probeQueue.inFlightKey !== undefined && probeQueue.inFlightKey !== urlKey) {
      probeQueue.cancelAll();
    }
    if (hasProbeForCurrentKey) return;
    const delay = probeNowRef.current ? 0 : PROBE_IDLE_MS;
    probeNowRef.current = false;
    const url = source;
    const draft = remoteDraft;
    clearProbeTimer();
    probeTimerRef.current = window.setTimeout(() => {
      probeTimerRef.current = undefined;
      if (probeQueue.inFlightKey === urlKey) return;
      void runProbe(urlKey, url, draft);
    }, delay);
    return clearProbeTimer;
    // The key already folds in source and the headers that matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, urlKey, hasProbeForCurrentKey, runProbe, probeKick, clearProbeTimer, probeQueue]);

  /** The probe for the current address: the one in flight, a finished one, or a new one. */
  const awaitProbe = (fresh: boolean): Promise<ProbeMcpConnectionResponse | undefined> => {
    const key = urlKey!;
    if (probeResult && !fresh) return Promise.resolve(probeResult);
    if (fresh || probeQueue.inFlightKey !== key) {
      void runProbe(key, source, remoteDraft);
    }
    return probeQueue.wait();
  };

  // Reveal the forms a probe asks for.
  useEffect(() => {
    if (!probeResult?.ok) return;
    if (!nameTouched) setNameError(undefined);
    if (probeResult.requiresCustomOAuthClient && !remoteDraft.oauthClient.clientId.trim()) {
      setOAuthExpanded(true);
      setOAuthRevealed(true);
    }
    if (probeResult.requiresHeaders) {
      setHeadersExpanded(true);
      if (remoteDraft.headers.length === 0) {
        const added = appendOrFindRemoteHeader(remoteDraft, "Authorization", "Bearer ", true);
        setRemoteDraft(added.draft);
        setFocusHeaderKey(added.key);
      }
    }
    // Runs once per probe answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probeResult]);

  useEffect(() => {
    if (!open || !focusRequest) return;
    if (focusRequest.field === "source" && kind === "local") {
      setFocusRequest(undefined);
      return;
    }
    const node = focusRequest.field === "source" ? sourceRef.current : nameRef.current;
    if (!node) return;
    setFocusRequest(undefined);
    rootRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    node.focus();
    if (focusRequest.select) node.select();
    else node.setSelectionRange(node.value.length, node.value.length);
  }, [focusRequest, kind, open]);

  useEffect(() => {
    const get = pendingFocusRef.current;
    const node = get?.();
    if (!node) return;
    pendingFocusRef.current = undefined;
    node.focus();
  }, [focusTick, kind, oauthExpanded, headersExpanded]);

  // ---- opening and prefill ----------------------------------------------

  const handledSeqRef = useRef(0);
  useEffect(() => {
    const request = props.request;
    if (request.seq === 0 || request.seq === handledSeqRef.current) return;
    handledSeqRef.current = request.seq;
    const prefill = request.prefill;
    if (prefill) {
      reset();
      if (prefill.kind === "text") {
        // A search word is a start, not a paste: leave it in Server to finish.
        applySourceText(prefill.text, "type");
      } else if (prefill.kind === "remote") {
        setSource(prefill.serverUrl);
        if (prefill.remoteDraft) {
          setRemoteDraft(prefill.remoteDraft);
          setOAuthExpanded(hasConfiguredOAuthClient(prefill.remoteDraft.oauthClient));
          if (prefill.remoteDraft.headers.length > 0) setHeadersExpanded(true);
        }
        if (prefill.focusHeaderKey) setFocusHeaderKey(prefill.focusHeaderKey);
        setIpcToken(prefill.ipcBearerToken ?? "");
        if (prefill.name) {
          setName(prefill.name);
          setNameTouched(true);
        }
        probeNowRef.current = true;
      } else {
        setKind("local");
        setLocalDraft(prefill.localDraft);
        if (prefill.name) {
          setName(prefill.name);
          setNameTouched(true);
        }
      }
    }
    setOpen(true);
    if (prefill?.kind === "remote" && prefill.selectName) setFocusRequest({ field: "name", select: true });
    else if (!prefill || prefill.kind === "text") setFocusRequest({ field: "source", select: false });
    // Only a new request opens the card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.request.seq]);

  // ---- the Server field --------------------------------------------------

  /** Read text typed or pasted into Server. `mode` controls when commands/configs are parsed. */
  const applySourceText = (text: string, mode: "type" | "blur" | "paste" | "submit"): boolean => {
    setParseError(undefined);
    setError(undefined);
    setNameError(undefined);
    if (!nameTouched && text !== source) {
      setName("");
      setNameFromConfig(false);
    }
    const trimmed = text.trim();
    if (!trimmed) {
      setKind("remote");
      setSource(text);
      setBatch(undefined);
      return true;
    }
    const parse = mode !== "type";
    if (looksLikeUrlText(trimmed) && !/\s/.test(trimmed)) {
      setKind("remote");
      setSource(text);
      setBatch(undefined);
      if (parse) {
        probeNowRef.current = true;
        // A name to start from; the server's own name replaces it when the probe has one.
        if (!nameTouched && isProbeableMcpUrl(trimmed)) {
          setName(deriveRemoteConnectionName(connectionsFor(trimmed), trimmed));
        }
      }
      return true;
    }
    setSource(text);
    if (!parse) return true;
    const parsed = parseMcpPaste(trimmed);
    if (!parsed.ok) {
      setParseError(parsed.error);
      return false;
    }
    if (parsed.drafts.length > 1) {
      const selected = new Set<number>();
      parsed.drafts.forEach((draft, index) => {
        if (draftBlocked(draft)) return;
        const clash = draft.kind === "remote" && connectionsFor(draft.serverUrl)
          .some((connection) => normalizeConnectionNameKey(connection.displayName) === normalizeConnectionNameKey(draft.suggestedName));
        if (!clash) selected.add(index);
      });
      setKind("batch");
      setBatch({ sourceText: text, drafts: parsed.drafts, selected, added: new Set(), failed: {} });
      return true;
    }
    const draft = parsed.drafts[0]!;
    if (draft.kind === "stdio" && !shouldAutoConvertTypedStdio(draft, parsed.format)) {
      if (mode === "paste" || mode === "submit") {
        setParseError(
          "Enter an https://, unix://, or pipe:// URL, a command with arguments, or switch to Local command.",
        );
      }
      return false;
    }
    applyParsedDraft(draft, trimmed, parsed.format === "stdio_command");
    return true;
  };

  const applyParsedDraft = (draft: ParsedMcpConnectionDraft, original: string, commandLine: boolean) => {
    if (!nameTouched) {
      setName(draft.suggestedName);
      // A name the config chose stays put when the test reports the server's own name.
      setNameFromConfig(draft.nameFromConfig === true);
    }
    if (draft.kind === "remote") {
      setKind("remote");
      setSource(draft.serverUrl);
      const nextRemote = remoteConnectionDraftFromParsedRemote(draft);
      setRemoteDraft(nextRemote);
      setHeadersExpanded(nextRemote.headers.length > 0);
      setOAuthExpanded(hasConfiguredOAuthClient(nextRemote.oauthClient));
      setIpcToken(draft.ipcBearerToken ?? "");
      probeNowRef.current = true;
    } else {
      setKind("local");
      // A plain command line stays as the operator wrote it, quotes and all.
      setLocalDraft((commandLine ? localCommandDraftFromCommandLine(original) : undefined)
        ?? localCommandDraftFromParsedStdio(draft));
      setLocalTest(undefined);
      setStdioUndo(original);
    }
  };

  const restoreAsUrl = () => {
    const text = stdioUndo ?? "";
    setStdioUndo(undefined);
    setKind("remote");
    setSource(text);
    setLocalTest(undefined);
    focusSource();
  };

  const convertToLocal = (text: string) => {
    const converted = localCommandDraftFromCommandLine(text);
    if (!converted) return false;
    setKind("local");
    setLocalDraft(converted);
    setLocalTest(undefined);
    setStdioUndo(text);
    return true;
  };

  // ---- submitting ---------------------------------------------------------

  /**
   * Focus a field after the render this change starts: a section opened in
   * the same update (Custom OAuth client, a header row) has no node yet.
   */
  const focusLater = (get: () => { focus: () => void } | null | undefined) => {
    pendingFocusRef.current = get;
    setFocusTick((tick) => tick + 1);
  };

  /** Focus Server, with the caret after what is already there, once the card is open. */
  const focusSource = () => setFocusRequest({ field: "source", select: false });

  const resolvedName = (fallback: string | undefined) => (name.trim() || fallback?.trim() || "");

  const checkNameClash = (displayName: string, serverUrl: string): boolean => {
    const key = normalizeConnectionNameKey(displayName);
    const clash = connectionsFor(serverUrl)
      .find((connection) => normalizeConnectionNameKey(connection.displayName) === key);
    if (!clash) return false;
    setNameError(clash.displayName);
    focusLater(() => nameRef.current);
    return true;
  };

  const finishAdded = async (connection: McpConnectionStatus, notice?: string) => {
    reset();
    setOpen(false);
    await props.onAdded(connection, notice);
  };

  const submitRemote = async () => {
    const api = props.desktopApi?.createMcpConnection;
    if (!api) {
      setError("Adding MCP connections is unavailable in this build.");
      return;
    }
    if (!isProbeableMcpUrl(source)) {
      setError(source.trim()
        ? "That isn't a server address PwrAgent can reach. Use https://, unix:// or pipe://, or paste a command."
        : "Enter a server URL or command.");
      focusLater(() => sourceRef.current);
      return;
    }
    if (!ipc && (hasFlaggedRemoteHeaders(remoteDraft.headers) || hasUnfilledSecretHeaders(remoteDraft.headers))) {
      setHeadersExpanded(true);
      const firstUnfilled = remoteDraft.headers.find((entry) => entry.secret && !entry.value.trim());
      if (firstUnfilled) setFocusHeaderKey(firstUnfilled.key);
      setError("Finish the HTTP headers first.");
      return;
    }
    const submitSeq = ++submitSeqRef.current;
    setPending("submit");
    // Try again: a failed answer is checked once more, then the add goes on.
    const retry = Boolean(probeResult && !probeResult.ok
      && probeResult.problem !== "looks_like_stdio" && probeResult.problem !== "github_server");
    const result = await awaitProbe(retry);
    if (submitSeq !== submitSeqRef.current || !result) {
      if (submitSeq === submitSeqRef.current) setPending(undefined);
      return;
    }
    setPending(undefined);
    if (!result.ok) {
      if (result.problem === "looks_like_stdio") {
        convertToLocal(source);
        return;
      }
      if (result.problem === "github_server" && props.githubAvailable) {
        const carried = name.trim();
        const host = result.githubHost ?? GITHUB_MCP_PUBLIC_HOST;
        reset();
        setOpen(false);
        props.onOpenGithub({
          name: carried,
          host,
          server: "hosted",
          enterprise: host !== GITHUB_MCP_PUBLIC_HOST,
        });
        return;
      }
      // The status line says what failed; Try again checks once more.
      return;
    }
    if (result.needsIpcBearer && !ipcToken.trim()) {
      focusLater(() => tokenRef.current?.querySelector<HTMLElement>("input, textarea"));
      return;
    }
    if (result.requiresHeaders) {
      setHeadersExpanded(true);
      const firstEmpty = remoteDraft.headers.find(
        (entry) => !entry.value.trim() || /^bearer$/i.test(entry.value.trim()),
      );
      if (firstEmpty) setFocusHeaderKey(firstEmpty.key);
      return;
    }
    if (result.requiresCustomOAuthClient && !remoteDraft.oauthClient.clientId.trim()) {
      setOAuthExpanded(true);
      setOAuthRevealed(true);
      focusLater(() => clientIdRef.current);
      return;
    }
    if (issuerPinHost(result, remoteDraft)) return;
    const derivedName = deriveRemoteConnectionName(connectionsFor(result.serverUrl), result.serverUrl, result.serverName);
    const displayName = !nameKept && derivedName ? derivedName : resolvedName(derivedName);
    if (!displayName) {
      setNameError("");
      focusLater(() => nameRef.current);
      return;
    }
    if (checkNameClash(displayName, result.serverUrl)) return;
    setPending("create");
    setError(undefined);
    try {
      const resultIpc = isMcpIpcUrl(result.serverUrl);
      const headers = !resultIpc ? filledRemoteHeaders(remoteDraft) : [];
      const oauthClient = !resultIpc && result.authMode === "oauth"
        ? remoteOAuthClientInput(remoteDraft.oauthClient, false) ?? undefined
        : undefined;
      const response = await api({
        displayName,
        // The probe follows discovery redirects, so store where it landed.
        serverUrl: result.serverUrl,
        ...(!resultIpc && result.authMode === "none" ? { authMode: "none" as const } : {}),
        ...(headers.length > 0 ? { headers } : {}),
        ...(oauthClient ? { oauthClient } : {}),
        ...(resultIpc && ipcToken.trim() ? { ipcBearerToken: ipcToken } : {}),
      });
      if (submitSeq !== submitSeqRef.current) return;
      setPending(undefined);
      await finishAdded(response.connection);
    } catch (caught) {
      if (submitSeq !== submitSeqRef.current) return;
      setPending(undefined);
      setError(`Couldn’t add ${displayName}: ${cleanMcpErrorMessage(caught)}`);
    }
  };

  const testLocal = async (expectedSubmitSeq?: number): Promise<TestMcpStdioConnectionResponse | undefined> => {
    const api = props.desktopApi?.testMcpStdioConnection;
    if (!api) return undefined;
    const submitSeq = expectedSubmitSeq ?? ++submitSeqRef.current;
    setPending("test");
    setError(undefined);
    try {
      const launch = localCommandLaunchInput(localDraft);
      const result = await api({ stdio: launch });
      if (submitSeq !== submitSeqRef.current) return undefined;
      setLocalTest(result);
      if (result.ok && !nameKept) {
        const derived = deriveLocalConnectionName(
          launch.command,
          launch.args,
          result.serverName,
          name,
        );
        if (derived) setName(derived);
      }
      return result;
    } catch (caught) {
      if (submitSeq !== submitSeqRef.current) return undefined;
      setError(cleanMcpErrorMessage(caught));
      return undefined;
    } finally {
      if (submitSeq === submitSeqRef.current) setPending(undefined);
    }
  };

  const createLocal = async (
    fallbackName?: string,
    expectedSubmitSeq?: number,
    tested?: Extract<TestMcpStdioConnectionResponse, { ok: true }>,
  ) => {
    const api = props.desktopApi?.createMcpConnection;
    if (!api) {
      setError("Adding MCP connections is unavailable in this build.");
      return;
    }
    const displayName = !nameKept && fallbackName?.trim()
      ? fallbackName.trim()
      : resolvedName(fallbackName);
    if (!displayName) {
      setNameError("");
      focusLater(() => nameRef.current);
      return;
    }
    const submitSeq = expectedSubmitSeq ?? ++submitSeqRef.current;
    setPending("create");
    setError(undefined);
    try {
      const response = await api({ displayName, stdio: localCommandLaunchInput(localDraft) });
      if (submitSeq !== submitSeqRef.current) return;
      setPending(undefined);
      const events = tested?.eventDiscoveryDelay ?? tested?.eventDiscovery;
      await finishAdded(response.connection, !events ? undefined
        : events === "available"
          ? `${displayName} was added with MCP Events.`
          : `${displayName} was added. ${eventDiscoveryMessage(events)}`);
    } catch (caught) {
      if (submitSeq !== submitSeqRef.current) return;
      setPending(undefined);
      setError(`Couldn’t add ${displayName}: ${cleanMcpErrorMessage(caught)}`);
    }
  };

  const submitLocal = async () => {
    if (!localCommandDraftReady(localDraft)) {
      setError("Enter the command that starts the server.");
      return;
    }
    const submitSeq = ++submitSeqRef.current;
    const tested = localTest?.ok ? localTest : await testLocal(submitSeq);
    if (submitSeq !== submitSeqRef.current || !tested?.ok) return;
    const launch = localCommandLaunchInput(localDraft);
    const derived = deriveLocalConnectionName(
      launch.command,
      launch.args,
      tested.serverName,
      name,
    );
    await createLocal(derived, submitSeq, tested);
  };

  const submitBatch = async () => {
    const api = props.desktopApi?.createMcpConnection;
    if (!batch || !api) return;
    const chosen = batch.drafts
      .map((draft, index) => ({ draft, index }))
      .filter(({ index }) => batch.selected.has(index) && !batch.added.has(index));
    if (chosen.length === 0) {
      setError("Select at least one server to add.");
      return;
    }
    const submitSeq = ++submitSeqRef.current;
    setPending("create");
    setError(undefined);
    const added = new Set(batch.added);
    const failed: Record<number, string> = {};
    const created: McpConnectionStatus[] = [];
    for (const { draft, index } of chosen) {
      if (submitSeq !== submitSeqRef.current) break;
      try {
        const response = draft.kind === "remote"
          ? await api({
              displayName: draft.suggestedName,
              serverUrl: draft.serverUrl,
              ...(!isMcpIpcUrl(draft.serverUrl) && draft.headers.length > 0
                ? { headers: draft.headers.map((entry) => ({ name: entry.name, secret: entry.secret, value: entry.value })) }
                : {}),
              ...(draft.oauthClient ? { oauthClient: draft.oauthClient } : {}),
              ...(draft.ipcBearerToken ? { ipcBearerToken: draft.ipcBearerToken } : {}),
            })
          : await api({
              displayName: draft.suggestedName,
              stdio: {
                command: draft.command,
                args: draft.args,
                ...(draft.cwd ? { cwd: draft.cwd } : {}),
                env: draft.env.map((entry) => ({ name: entry.name, secret: entry.secret, value: entry.value })),
              },
            });
        added.add(index);
        created.push(response.connection);
      } catch (caught) {
        failed[index] = cleanMcpErrorMessage(caught);
      }
    }
    if (submitSeq !== submitSeqRef.current) {
      if (created.length > 0) await props.onBatchAdded(created);
      return;
    }
    setPending(undefined);
    const remaining = batch.drafts.some((_, index) => batch.selected.has(index) && !added.has(index));
    if (created.length > 0 && !remaining && Object.keys(failed).length === 0) {
      reset();
      setOpen(false);
    } else {
      setBatch({
        ...batch,
        added,
        failed,
        selected: new Set([...batch.selected].filter((index) => !added.has(index))),
      });
    }
    if (created.length > 0) await props.onBatchAdded(created);
  };

  const submit = () => {
    if (pending || props.busy) return;
    setError(undefined);
    setNameError(undefined);
    if (kind === "batch") {
      if (batch && batch.sourceText !== source) {
        if (!applySourceText(source, "submit")) {
          focusLater(() => sourceRef.current);
        }
        return;
      }
      void submitBatch();
      return;
    }
    if (kind === "remote" && source.trim() && !looksLikeUrlText(source)) {
      // A command or config typed, not pasted: read it now.
      if (!applySourceText(source, "submit")) {
        focusLater(() => sourceRef.current);
      }
      return;
    }
    if (kind === "local") {
      void submitLocal();
      return;
    }
    void submitRemote();
  };

  // ---- what the card says --------------------------------------------------

  const pinHost = issuerPinHost(probeResult, remoteDraft);
  const status = describeStatus();

  function describeStatus(): StatusLine | undefined {
    if (kind === "batch" && batch) {
      const already = batch.drafts.filter((draft) => draft.kind === "remote"
        && connectionsFor(draft.serverUrl)
          .some((connection) => normalizeConnectionNameKey(connection.displayName) === normalizeConnectionNameKey(draft.suggestedName))).length;
      return {
        tone: "info",
        tag: "Config",
        text: `Found ${batch.drafts.length} servers.${already ? ` ${already} ${already === 1 ? "is" : "are"} already added.` : ""}`,
      };
    }
    if (kind === "local") {
      if (localTest && !localTest.ok) return undefined;
      const launch = props.githubAvailable ? localCommandLaunchInput(localDraft) : undefined;
      const stdioGithub = launch
        ? extractGithubMcpStdioHost({
            command: launch.command,
            args: launch.args,
            env: launch.env,
          })
        : undefined;
      if (stdioGithub) {
        return {
          tone: "info",
          tag: stdioGithub.enterprise ? "GitHub Enterprise" : "GitHub",
          text: stdioGithub.enterprise
            ? "GitHub Enterprise’s server is built in and uses your GitHub sign-in."
            : "GitHub’s server is built in and uses your GitHub sign-in.",
          action: {
            label: stdioGithub.enterprise ? "Set up GitHub Enterprise" : "Set up GitHub",
            run: () => {
              const carried = name.trim();
              reset();
              setOpen(false);
              props.onOpenGithub({
                name: carried,
                ...(stdioGithub.host ? { host: stdioGithub.host } : {}),
                server: "local",
                ...(stdioGithub.command ? { command: stdioGithub.command } : {}),
                enterprise: stdioGithub.enterprise,
              });
            },
          },
        };
      }
      return stdioUndo !== undefined
        ? { tone: "info", tag: "Command", text: "Read from your paste.", action: { label: "Use as URL", run: restoreAsUrl } }
        : undefined;
    }
    if (parseError) return { tone: "err", text: parseError };
    if (!urlKey) return undefined;
    const host = hostOf(source.trim());
    if (probing) return { tone: "busy", text: `Checking ${host}…` };
    const result = probeResult!;
    if (!result.ok) {
      if (result.problem === "looks_like_stdio") {
        return { tone: "info", tag: "Command", text: "That looks like a command.", action: { label: "Use as local command", run: () => convertToLocal(source) } };
      }
      if (result.problem === "github_server") {
        const enterprise = Boolean(result.githubHost && result.githubHost !== GITHUB_MCP_PUBLIC_HOST);
        return {
          tone: "info",
          tag: enterprise ? "GitHub Enterprise" : "GitHub",
          text: enterprise
            ? `GitHub Enterprise’s server for ${result.githubHost} is built in and uses your GitHub sign-in.`
            : "GitHub’s server is built in and uses your GitHub sign-in.",
        };
      }
      return { tone: "err", text: result.message };
    }
    const label = result.serverName ?? host;
    const tools = result.toolCount === undefined ? "" : ` · ${result.toolCount} tools`;
    if (result.needsIpcBearer) {
      return { tone: "warn", tag: "Local IPC", text: "Wants a session token. Approve a session in the server app and paste its token." };
    }
    if (result.requiresHeaders) {
      const hasXApiKey = remoteDraft.headers.some((entry) => entry.name.trim().toLowerCase() === "x-api-key");
      return {
        tone: "warn",
        tag: "API key",
        text: `Answered ${result.httpStatus ?? 401} and offers no OAuth sign-in. Add the header its docs name.`,
        ...(hasXApiKey ? {} : {
          action: {
            label: "Use X-Api-Key",
            run: () => {
              const withoutBlankBearer = {
                ...remoteDraft,
                headers: remoteDraft.headers.filter((entry) => !(entry.name === "Authorization" && entry.value.trim() === "Bearer")),
              };
              const added = appendOrFindRemoteHeader(withoutBlankBearer, "X-Api-Key", "", true);
              setRemoteDraft(added.draft);
              setFocusHeaderKey(added.key);
            },
          },
        }),
      };
    }
    if (result.headersAccepted) return { tone: "ok", tag: "API key", text: `Connected with your headers${tools}` };
    if (pinHost) {
      return {
        tone: "warn",
        tag: "OAuth · pin",
        text: `Signs in at ${pinHost}, a different site.`,
        action: {
          label: `Pin ${pinHost}`,
          run: () => {
            probeNowRef.current = true;
            setOAuthExpanded(true);
            setRemoteDraft({ ...remoteDraft, oauthClient: { ...remoteDraft.oauthClient, issuer: result.issuer! } });
          },
        },
      };
    }
    if (result.requiresCustomOAuthClient) {
      const issuer = result.issuer ? hostOf(result.issuer) : "Its sign-in server";
      return { tone: "warn", tag: "OAuth · client", text: `${issuer} doesn’t let apps register. Enter the client your admin issued.` };
    }
    if (result.authMode === "oauth") return { tone: "ok", tag: "OAuth", text: `${label} · signs in with your browser${tools}` };
    if (isMcpIpcUrl(result.serverUrl)) return { tone: "info", tag: "Local IPC", text: `${label} · approve access in the server app${tools}` };
    return { tone: "info", tag: "Open", text: `No sign-in${tools} · anyone with this address can use it` };
  }

  const primaryLabel = (() => {
    if (pending === "submit") return "Adding…";
    if (pending === "test") return "Starting…";
    if (pending === "create") return "Adding…";
    if (kind === "batch") {
      const count = batch ? [...batch.selected].filter((index) => !batch.added.has(index)).length : 0;
      return count === 1 ? "Add 1 server" : `Add ${count} servers`;
    }
    if (kind === "local") return "Add server";
    if (probeResult && !probeResult.ok) {
      if (probeResult.problem === "github_server" && props.githubAvailable) {
        return probeResult.githubHost && probeResult.githubHost !== GITHUB_MCP_PUBLIC_HOST
          ? "Set up GitHub Enterprise"
          : "Set up GitHub";
      }
      if (probeResult.problem === "looks_like_stdio") return "Add server";
      return "Try again";
    }
    if (probeResult?.ok && (probeResult.authMode === "none" || probeResult.headersAccepted || probeResult.requiresHeaders)) {
      return "Add server";
    }
    return "Add & sign in";
  })();

  const statusId = `${id}-status`;
  const footStatusId = `${id}-foot-status`;

  // ---- rendering -------------------------------------------------------------

  if (!open) {
    return renderCollapsed();
  }
  return renderOpen();

  function renderCollapsed() {
    return (
      <div
        ref={(node) => {
          rootRef.current = node;
        }}
        className="settings-mcp-add settings-mcp-add--collapsed"
      >
        <input
          aria-label="Add an MCP server: URL, command, or config"
          autoCapitalize="off"
          autoComplete="off"
          className="settings-input"
          disabled={props.busy}
          placeholder="Paste a server URL, command, or config"
          spellCheck={false}
          value=""
          onChange={(event) => {
            setOpen(true);
            applySourceText(event.target.value, "type");
            focusSource();
          }}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text/plain");
            if (!pasted) return;
            event.preventDefault();
            setOpen(true);
            applySourceText(pasted, "paste");
            focusSource();
          }}
        />
        <button
          className="button button--secondary"
          disabled={props.busy}
          type="button"
          onClick={() => {
            setOpen(true);
            focusSource();
          }}
        >
          Add server
        </button>
      </div>
    );
  }

  function renderOpen() {
    const multiLine = source.includes("\n") || kind === "batch";
    const nameClash = nameError;
    return (
      <form
        ref={(node) => {
          rootRef.current = node;
        }}
        aria-labelledby={`${id}-title`}
        className="settings-mcp-add"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="settings-mcp-add__head">
          <h3 className="settings-mcp-add__title" id={`${id}-title`}>Add MCP server</h3>
          {kind === "batch" ? null : (
            <SegmentedControl<"remote" | "local">
              disabled={disabled}
              label="Server type"
              options={[
                { label: "Server URL", meta: "HTTP or local IPC", value: "remote" },
                { label: "Local command", meta: "Runs on this computer", value: "local" },
              ]}
              value={kind === "local" ? "local" : "remote"}
              onChange={(next) => {
                setError(undefined);
                setParseError(undefined);
                setNameError(undefined);
                if (next === "local" && kind !== "local") {
                  clearProbeTimer();
                  probeQueue.cancelAll();
                  if (!nameTouched) {
                    setName("");
                    setNameFromConfig(false);
                  }
                  if (source.trim() && !looksLikeUrlText(source)) convertToLocal(source);
                  else setKind("local");
                } else if (next === "remote" && kind !== "remote") {
                  if (!nameTouched) {
                    setName("");
                    setNameFromConfig(false);
                  }
                  setKind("remote");
                }
              }}
            />
          )}
        </div>

        {kind === "batch" && batch ? null : (
          <div className="settings-mcp-add__field">
            <label className="settings-mcp-add__label" htmlFor={`${id}-name`}>Name</label>
            <div className="settings-mcp-add__control">
              <input
                ref={nameRef}
                aria-describedby={nameClash !== undefined ? `${id}-name-error` : undefined}
                aria-invalid={nameClash !== undefined ? true : undefined}
                className="settings-input"
                disabled={disabled}
                id={`${id}-name`}
                placeholder={kind === "local" ? "Project files" : "Atlassian"}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameTouched(true);
                  setNameError(undefined);
                }}
                onFocus={(event) => {
                  if (!nameTouched && sameAddress.length > 0) event.currentTarget.select();
                }}
              />
              {nameClash !== undefined ? (
                <p className="settings-mcp-add__field-error" id={`${id}-name-error`} role="alert">
                  {nameClash
                    ? <>{nameClash} already uses this name for this address.</>
                    : <>Name this connection.</>}
                  {nameClash ? (
                    <button
                      className="settings-mcp-add__status-action"
                      disabled={disabled}
                      type="button"
                      onClick={() => {
                        setName(suggestDistinctConnectionName(name, sameAddress));
                        setNameTouched(true);
                        setNameError(undefined);
                        focusLater(() => primaryRef.current);
                      }}
                    >
                      Use &ldquo;{suggestDistinctConnectionName(name, sameAddress)}&rdquo;
                    </button>
                  ) : null}
                </p>
              ) : null}
            </div>
          </div>
        )}

        {kind === "local" ? (
          <>
            {status ? renderStatus(status) : null}
            <LocalCommandFields
              commit="add the connection"
              desktopApi={props.desktopApi}
              disabled={disabled}
              draft={localDraft}
              resolvedCommand={localTest?.ok ? localTest.command : undefined}
              onChange={(next) => {
                setError(undefined);
                if (!nameKept && next.commandLine !== localDraft.commandLine) {
                  setName("");
                }
                setLocalDraft(next);
                // A test describes one launch, as a probe does one URL.
                setLocalTest(undefined);
              }}
            />
            {localTest ? <LocalCommandTestResult result={localTest} /> : null}
          </>
        ) : (
          <div className="settings-mcp-add__field">
            <label className="settings-mcp-add__label" htmlFor={`${id}-source`}>Server</label>
            <div className="settings-mcp-add__control">
              <textarea
                ref={sourceRef}
                aria-describedby={status ? statusId : `${id}-source-hint`}
                autoCapitalize="off"
                autoComplete="off"
                className={`settings-input settings-mcp-add__source${multiLine ? " settings-mcp-add__source--multi" : ""}`}
                disabled={disabled}
                id={`${id}-source`}
                placeholder="https://mcp.example.com/mcp"
                rows={1}
                spellCheck={false}
                value={source}
                onBlur={() => {
                  if (
                    (kind === "remote" || (kind === "batch" && batch?.sourceText !== source))
                    && source.trim()
                    && !looksLikeUrlText(source)
                  ) {
                    applySourceText(source, "blur");
                  } else if (kind === "remote" && urlKey && !hasProbeForCurrentKey) {
                    probeNowRef.current = true;
                    setProbeKick((value) => value + 1);
                  }
                }}
                onChange={(event) => applySourceText(event.target.value, "type")}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                  if (event.metaKey || event.ctrlKey || !event.currentTarget.value.includes("\n")) {
                    event.preventDefault();
                    submit();
                  }
                }}
                onPaste={(event) => {
                  const pasted = event.clipboardData.getData("text/plain");
                  if (!pasted) return;
                  const target = event.currentTarget;
                  const next = target.value.slice(0, target.selectionStart ?? target.value.length)
                    + pasted
                    + target.value.slice(target.selectionEnd ?? target.value.length);
                  event.preventDefault();
                  applySourceText(next, "paste");
                }}
              />
              {status ? renderStatus(status) : (
                <p className="settings-mcp-add__hint" id={`${id}-source-hint`}>
                  URL, unix:// or pipe:// address, a command such as <code>npx -y @scope/server</code>, or a JSON/TOML config
                </p>
              )}
              {sameAddress.length > 0 && kind === "remote" ? renderSameAddressNote() : null}
            </div>
          </div>
        )}

        {kind === "batch" && batch ? renderBatch(batch) : null}

        {kind === "remote" && ipc ? (
          <div className="settings-mcp-add__field">
            <span className="settings-mcp-add__label">Token</span>
            <div ref={tokenRef} className="settings-mcp-add__control">
              <FormSecretInput
                disabled={disabled}
                label="Session bearer token (optional)"
                value={ipcToken}
                view={describeFormSecret(
                  // A connection being added has nothing stored yet.
                  secretStoreState(false),
                  { dirty: ipcToken.trim().length > 0 },
                  "add the connection",
                )}
                onChange={(next) => {
                  setError(undefined);
                  setIpcToken(next);
                }}
              />
            </div>
          </div>
        ) : null}

        {kind === "remote" && !ipc ? (
          <div className="settings-mcp-add__sections">
            <RemoteConnectionFields
              clientIdInputRef={clientIdRef}
              commit="add the connection"
              desktopApi={props.desktopApi}
              disabled={disabled}
              draft={remoteDraft}
              focusHeaderKey={focusHeaderKey}
              headersDisclosure={{ expanded: headersExpanded, onToggle: () => setHeadersExpanded((value) => !value) }}
              oauthExpanded={oauthExpanded}
              oauthRequired={Boolean(probeResult?.ok && probeResult.requiresCustomOAuthClient)}
              oauthRevealed={oauthRevealed}
              onFocusHeaderHandled={() => setFocusHeaderKey(undefined)}
              onChange={(next) => {
                setError(undefined);
                setRemoteDraft(next);
              }}
              onToggleOAuthExpanded={() => {
                setOAuthExpanded((value) => !value);
                setOAuthRevealed(false);
              }}
            />
          </div>
        ) : null}

        <div className="settings-mcp-add__foot">
          {error ? (
            <p className="settings-mcp-add__foot-status" id={footStatusId} role="alert">{error}</p>
          ) : (
            <p className="settings-mcp-add__foot-note">
              {kind === "local"
                ? "Runs on this computer as you."
                : "Secrets stay in your keychain. Agents reach this server through PwrAgent."}
            </p>
          )}
          <div className="settings-mcp-add__foot-actions">
            <button
              className="button button--ghost"
              disabled={pending === "create"}
              type="button"
              onClick={() => {
                reset();
                setOpen(false);
              }}
            >
              Cancel
            </button>
            {kind === "local" ? (
              localCommandTestAllowsAddAnyway(localTest) ? (
                <button
                  className="button button--ghost"
                  disabled={disabled}
                  type="button"
                  onClick={() => void createLocal()}
                >
                  Add anyway
                </button>
              ) : (
                <button
                  className="button button--ghost"
                  // The command field says why it can't run (an open quote).
                  disabled={disabled || !localCommandDraftReady(localDraft)}
                  type="button"
                  onClick={() => void testLocal()}
                >
                  Test
                </button>
              )
            ) : null}
            <button
              ref={primaryRef}
              aria-busy={pending ? true : undefined}
              aria-describedby={error ? footStatusId : status ? statusId : undefined}
              aria-disabled={pending || props.busy ? true : undefined}
              className="button button--primary settings-mcp-add__primary"
              type="submit"
            >
              {pending ? <PendingSpinner pairing="paired" size="sm" /> : null}
              {primaryLabel}
            </button>
          </div>
        </div>
      </form>
    );
  }

  function renderStatus(line: StatusLine) {
    return (
      <p
        className={`settings-mcp-add__status settings-mcp-add__status--${line.tone}`}
        id={statusId}
        role={line.tone === "err" ? "alert" : "status"}
      >
        {line.tone === "busy" ? <PendingSpinner pairing="paired" size="sm" /> : null}
        {line.tag ? <span className="settings-mcp-add__tag">{line.tag}</span> : null}
        <span className="settings-mcp-add__status-text">{line.text}</span>
        {line.action ? (
          <button
            className="settings-mcp-add__status-action"
            disabled={disabled}
            type="button"
            onClick={line.action.run}
          >
            {line.action.label}
          </button>
        ) : null}
      </p>
    );
  }

  function renderSameAddressNote() {
    const [first, ...rest] = sameAddress;
    const oauth = !probeResult || (probeResult.ok && probeResult.authMode === "oauth");
    return (
      <p className="settings-mcp-add__note" role="status">
        Already connected as <strong>{first!.displayName}</strong>
        {rest.length === 1 ? <> and <strong>{rest[0]!.displayName}</strong></> : null}
        {rest.length > 1 ? <> and {rest.length} more</> : null}
        . Give this one its own name to sign in with another account.{" "}
        <button
          className="settings-mcp-add__status-action"
          type="button"
          onClick={() => props.onShowConnection(first!.id)}
        >
          Show it
        </button>
        {oauth ? (
          <span className="settings-mcp-add__note-sub">
            Your browser may still be signed in to the first account. Switch accounts on the sign-in page.
          </span>
        ) : null}
      </p>
    );
  }

  function renderBatch(state: BatchState) {
    return (
      <div aria-label="Servers in the paste" className="settings-mcp-add__batch" role="group">
        {state.drafts.map((draft, index) => {
          const added = state.added.has(index);
          const blocked = draftBlocked(draft);
          const sameName = draft.kind === "remote"
            ? connectionsFor(draft.serverUrl)
            : EMPTY_CONNECTIONS;
          const draftNameKey = normalizeConnectionNameKey(draft.suggestedName);
          const clash = sameName.find((connection) => normalizeConnectionNameKey(connection.displayName) === draftNameKey);
          const other = !clash ? sameName[0] : undefined;
          return (
            <label key={`${draft.suggestedName}-${index}`} className="settings-mcp-add__batch-row">
              <input
                checked={state.selected.has(index) || added}
                className="settings-mcp-paste__checkbox"
                disabled={disabled || added || blocked || Boolean(clash)}
                type="checkbox"
                onChange={() => {
                  const selected = new Set(state.selected);
                  if (selected.has(index)) selected.delete(index);
                  else selected.add(index);
                  setBatch({ ...state, selected });
                }}
              />
              <span className="settings-mcp-add__batch-main">
                <span className="settings-mcp-add__batch-title">
                  {draft.suggestedName}
                  <span className="settings-mcp-add__tag">{added ? "Added" : draftTag(draft)}</span>
                </span>
                <code className="settings-mcp-add__batch-detail" title={draftSummaryLine(draft)}>
                  {draftSummaryLine(draft)}
                </code>
                {clash ? (
                  <span className="settings-mcp-add__batch-note">
                    Same address and name as <strong>{clash.displayName}</strong>, skipped.
                  </span>
                ) : other ? (
                  <span className="settings-mcp-add__batch-note">
                    Already connected as <strong>{other.displayName}</strong>: added as another account.
                  </span>
                ) : null}
                {draftHasPlaceholder(draft) ? (
                  <span className="settings-mcp-add__batch-note">Placeholder value: replace it before adding.</span>
                ) : null}
                {draftSecretCount(draft) > 0 ? (
                  <span className="settings-mcp-add__batch-note">
                    {draftSecretCount(draft) === 1 ? "1 secret" : `${draftSecretCount(draft)} secrets`} kept in your keychain
                  </span>
                ) : null}
                {draft.warnings.map((warning, warningIndex) => (
                  <span key={warningIndex} className="settings-mcp-add__batch-note">{warning}</span>
                ))}
                {state.failed[index] ? (
                  <span className="settings-mcp-add__batch-note settings-mcp-add__batch-note--err">{state.failed[index]}</span>
                ) : null}
              </span>
            </label>
          );
        })}
      </div>
    );
  }
}
