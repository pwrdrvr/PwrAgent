import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import type { AcpJsonRpcTransport } from "./acp-client";
import { readAcpClientInfo } from "./acp-client-info";
import { AcpSessionReplayNormalizer, acpSessionReplayNormalizerOptions } from "./acp-session-normalizer";
import { ACP_CHILD_CONVERSATION_ID, readAcpInvokeSubAgentDetails } from "./acp-subagents";

export type ConfirmAntigravityLink = (conversationId: string, role: string, parentTitle: string) => Promise<boolean>;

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

// A link in an assistant message is a suggestion for the local operator,
// never authority to read a session. Require one launch with the exact role
// and one consistently named link after it. Ignore user text and tool output.
export class AntigravityLaunchLinks {
  private readonly launches = new Set<string>();
  private readonly links = new Set<string>();
  private message = "";
  private messageId?: unknown;

  constructor(private readonly launch: string, private readonly role: string) {}

  observe(update: Update): void {
    if (update.sessionUpdate !== "agent_message_chunk" || this.messageId !== update.messageId) this.flush();
    if (update.sessionUpdate === "tool_call" && typeof update.toolCallId === "string"
      && readAcpInvokeSubAgentDetails(update)?.role === this.role) {
      this.launches.add(update.toolCallId);
    }
    if (update.sessionUpdate === "agent_message_chunk" && this.launches.has(this.launch)) {
      const content = update.content;
      if (content && typeof content === "object" && "text" in content && typeof content.text === "string") {
        this.messageId = update.messageId;
        this.message += content.text;
      }
    }
  }

  private flush(): void {
    for (const match of this.message.matchAll(/\[([^[\]\n]{1,360})\]\(conversation:\/\/([a-fA-F0-9-]{36})\)/gu)) {
      if (match[1] === this.role && ACP_CHILD_CONVERSATION_ID.test(match[2]!)) this.links.add(match[2]!);
    }
    this.message = "";
  }

  candidate(): string | undefined {
    this.flush();
    return this.launches.size === 1 && this.links.size === 1 ? this.links.values().next().value : undefined;
  }
}

// Use a disposable transport. AcpAgentClient.loadSession would register a new
// top-level session, restore modes and advertise the parent's tools.
export async function loadAntigravitySnapshot(
  transport: AcpJsonRpcTransport,
  cwd: string,
  sessionId: string,
  observe: (update: Update) => void,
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
    await transport.request("session/load", { sessionId, cwd, mcpServers: [] }, 30_000);
  } finally {
    unsubscribe();
    reject?.();
  }
}

export async function readAntigravityWorker(params: {
  launch: string;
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
    const links = new AntigravityLaunchLinks(params.launch, role);
    await load(parent, update => links.observe(update));
    id = links.candidate();
  }
  if (!id || !ACP_CHILD_CONVERSATION_ID.test(id) || id === parent || params.registered(id)) {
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
  if (!replay.entries.length) throw new Error("Antigravity returned no transcript for this sub-agent.");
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
