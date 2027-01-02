import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import type { AcpJsonRpcTransport } from "./acp-client";
import { readAcpClientInfo } from "./acp-client-info";
import { AcpSessionReplayNormalizer, acpSessionReplayNormalizerOptions } from "./acp-session-normalizer";
import { ACP_CHILD_CONVERSATION_ID } from "./acp-subagents";

export type ConfirmAntigravityLink = (conversationId: string, role: string, parentTitle: string) => Promise<boolean>;

/**
 * Raised when the disposable ACP `session/load` path cannot serve a worker
 * transcript (for example, while the parent or worker is active, when ACP
 * omitted a conversation link, or when the snapshot reader limit is reached).
 * Operator refusals and separate-thread guards use plain `Error` instead.
 */
export class AntigravityTranscriptFallbackError extends Error {}

// Hold one snapshot only as long as its local window. Paging must not
// respawn Antigravity or splice pages from different points in time.
export class AntigravityTranscriptView {
  private snapshot?: AppServerThreadReplay;
  private pending?: Promise<AppServerThreadReplay>;

  confirmedId?: string;

  constructor(readonly confirmLink: ConfirmAntigravityLink) {}

  read(older: boolean, load: () => Promise<AppServerThreadReplay>): Promise<AppServerThreadReplay> {
    if (older && this.snapshot) return Promise.resolve(this.snapshot);
    if (!this.pending) {
      this.pending = load().then(snapshot => {
        this.snapshot = snapshot;
        return snapshot;
      }).finally(() => { this.pending = undefined; });
    }
    return this.pending;
  }
}

// A peer has no local BrowserWindow. Keep only recent, owner-verified
// snapshots for older pages. No link confirmations are available here.
export class AntigravityPeerSnapshots {
  private readonly views = new Map<string, { view: AntigravityTranscriptView; timer: NodeJS.Timeout }>();

  read(address: string, older: boolean, load: () => Promise<AppServerThreadReplay>) {
    const current = this.views.get(address);
    if (current) {
      current.timer.refresh();
      return current.view.read(older, load);
    }
    const view = new AntigravityTranscriptView(async () => false);
    if (this.views.size >= 4) {
      const [oldest, entry] = this.views.entries().next().value!;
      clearTimeout(entry.timer);
      this.views.delete(oldest);
    }
    const timer = setTimeout(() => { this.views.delete(address); }, 60_000);
    timer.unref();
    this.views.set(address, { view, timer });
    return view.read(older, load);
  }
}

type Update = Record<string, unknown>;

// Use a disposable transport. AcpAgentClient.loadSession would register a new
// top-level session, restore modes and advertise the parent's tools.
export async function loadAntigravitySnapshot(
  transport: AcpJsonRpcTransport,
  cwd: string,
  sessionId: string,
  observe: (update: Update) => void,
  assertIdle: () => Promise<void>,
): Promise<void> {
  transport.disableReconnect?.();
  const unsubscribe = transport.onNotification((method, params) => {
    if (method === "session/update" && params.sessionId === sessionId
      && params.update && typeof params.update === "object") {
      observe(params.update as Update);
    }
  });
  const reject = transport.onRequest?.(() => { throw new Error("Transcript reads cannot run tools."); });
  try {
    await transport.request("initialize", {
      protocolVersion: 1,
      clientInfo: readAcpClientInfo(),
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, 15_000);
    await assertIdle();
    await transport.request("session/load", { sessionId, cwd, mcpServers: [] }, 30_000);
  } finally {
    unsubscribe();
    reject?.();
  }
}

export async function readAntigravityWorker(params: {
  ownerLink: (role: string) => Promise<string | undefined>;
  role?: string;
  cwd: string;
  parent: string;
  parentTitle?: string;
  conversationId?: string;
  confirmLink?: ConfirmAntigravityLink;
  registered: (id: string) => boolean;
  load: (id: string, observe: (update: Update) => void) => Promise<void>;
}): Promise<AppServerThreadReplay> {
  const { confirmLink, parent, role, load } = params;
  let id = params.conversationId;
  if (!id && confirmLink && role) {
    id = await params.ownerLink(role);
  }
  id = id?.toLowerCase();
  if (!id || !ACP_CHILD_CONVERSATION_ID.test(id)) {
    throw new AntigravityTranscriptFallbackError("Antigravity didn’t identify a unique conversation for this sub-agent.");
  }
  if (id === parent.toLowerCase() || params.registered(id)) {
    throw new Error("Antigravity didn’t identify a unique conversation for this sub-agent.");
  }
  if (!params.conversationId) {
    if (!role || !await confirmLink?.(id, role, params.parentTitle ?? parent)) throw new Error("The linked conversation wasn’t opened.");
    if (params.registered(id)) throw new Error("This conversation is now a separate thread.");
  }
  const sessionId = id;
  const normalizer = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", params.cwd));
  // Antigravity 1.6.5 omits most historical timestamps. Never present
  // the time of a refresh as the time of the worker's actions.
  await load(sessionId, update => normalizer.apply({ sessionId, update, receivedAt: 0 }));
  const replay = normalizer.replay();
  if (!replay.entries.length) {
    throw new AntigravityTranscriptFallbackError("Antigravity returned no transcript for this sub-agent.");
  }
  for (const entry of replay.entries) {
    if (entry.type === "reasoning") {
      if (entry.createdAt === 0 || entry.completedAt === 0) delete entry.durationMs;
      if (entry.completedAt === 0) delete entry.completedAt;
    }
    if (entry.createdAt === 0) delete entry.createdAt;
  }
  for (const message of replay.messages) {
    if (message.createdAt === 0) delete message.createdAt;
  }
  return { ...replay, threadStatus: "idle" };
}
