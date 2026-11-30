import { DurableObject } from "cloudflare:workers";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  FEDERATION_INVITE_VERSION, FEDERATION_PROTOCOL_VERSION,
  isFederationInstanceId, type FederationCapability, type FederationPeerSummary, type FederationThreadSelection,
  type FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";
import {
  buildFederationGatewayAcceptedMessage, buildFederationGatewayChallengeMessage,
  buildFederationProofMessage, encodeFederationInvite,
} from "../src/federation-enrollment";
import { signFederationMessage, verifyFederationMessageSignature } from "../src/federation-identity";
import { federationFailure, type FederationAuthFailureCode } from "../src/federation-redaction";
import { FEDERATION_MEMBER_ROLE_DECLARE_METHOD } from "../src/federation-backend-methods";
import {
  canBrowse, envelopeFrom, matchesNavigationEvent, MAX_FRAME, MAX_PEERS, MAX_PENDING, MAX_REQUEST_MS,
  readParams, record, RELAY_CAPABILITIES, requestCapability, shortString, threadSelection, type Scope,
} from "./policy";
import { digest, RelayStorage, type RelayIdentity } from "./storage";
import { authorizeOAuth } from "./oauth";
import { forwardNativeFederation } from "./native-forward";

type Env = {
  FEDERATIONS: DurableObjectNamespace;
  RELAY_ORIGIN: string;
  RELAY_NATIVE_ORIGINS?: string;
  RELAY_ADMINS?: string;
  RELAY_TENANTS?: string;
  RELAY_OAUTH?: Fetcher;
};

const AUTH_MS = 10_000;
const MAX_AUTH_FRAME = 8 * 1024;
const INVITE_MS = 10 * 60_000;
const MAX_SESSION_BYTES = 8 * 1024 * 1024;
const MAX_SESSION_MESSAGES = 2000;
const MAX_RECIPIENT_BUFFER = 1024 * 1024;
const MEMBER_LIMIT_CODE = 1013;
const SUBSCRIBE = "federation.eventSubscription";
const DIRECTORY = "federation.peerDirectoryPage";
const BACKEND_EVENT = "backend.event";

type Pending = { id: string; ownerSession: string; until: number };
type Subscription = { owner: string; selection: FederationThreadSelection };
type Session = {
  id: string;
  peer: string;
  label: string;
  scope: Scope;
  contained: boolean;
  roleDeclared: boolean;
  navigationQueryProtocol?: 2;
  capabilities: FederationCapability[];
  pending: Pending[];
  subscriptions: Subscription[];
  sentBytes: number;
  receivedBytes: number;
  receivedMessages: number;
};

type Channel = { socket: WebSocket; state: Session };
type Handshake = { timer: ReturnType<typeof setTimeout>; until: number; nonce: string };

function result(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function relayEndpoint(url: URL, env: Env): { tenant: string; admin?: string } | undefined {
  const tenant = /^\/federation\/([a-z0-9][a-z0-9-]{0,47})$/.exec(url.pathname)?.[1];
  if (!tenant || url.origin !== env.RELAY_ORIGIN || url.protocol !== "https:") return;
  const admins = record(JSON.parse(env.RELAY_ADMINS ?? "{}"));
  const admin = admins && Object.hasOwn(admins, tenant) ? admins[tenant] : undefined;
  if (typeof admin === "string" && /^[0-9a-f]{64}$/.test(admin)) return { tenant, admin };
  if (env.RELAY_OAUTH && env.RELAY_TENANTS?.split(",").includes(tenant)) return { tenant };
}

function adminAuthorized(request: Request, expected: string): boolean {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  return !!bearer && timingSafeEqual(Buffer.from(digest(bearer), "hex"), Buffer.from(expected, "hex"));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/native/")) return forwardNativeFederation(request, url, env);
    const endpoint = relayEndpoint(url, env);
    if (!endpoint) return result({ error: "not_found" }, 404);
    if (request.method === "GET" && request.headers.get("Upgrade")?.toLowerCase() === "websocket"
      && !url.search) {
      return env.FEDERATIONS.get(env.FEDERATIONS.idFromName(endpoint.tenant)).fetch(request);
    }
    if (request.method !== "POST") return result({ error: "not_found" }, 404);
    const { tenant, admin } = endpoint;
    const scope = url.searchParams.get("scope") ?? "read";
    if (scope !== "read" && scope !== "browse" && scope !== "owner") return result({ error: "invalid_scope" }, 400);
    if (!(admin && adminAuthorized(request, admin))) {
      const resource = url.origin + url.pathname;
      if (!env.RELAY_OAUTH || !await authorizeOAuth(env.RELAY_OAUTH, request, tenant, resource,
        url.searchParams.get("action"), scope)) return result({ error: "forbidden" }, 403);
    }
    // The object namespace is private. Forward no bearer, cookies, or request body.
    return env.FEDERATIONS.get(env.FEDERATIONS.idFromName(tenant))
      .fetch(new Request(url, { method: "POST" }));
  },
};

export class FederationRelay extends DurableObject<Env> {
  private readonly storage: RelayStorage;
  private identity?: RelayIdentity;
  private readonly channels = new Map<string, Channel>();
  private readonly sessions = new Map<WebSocket, Channel>();
  private readonly handshakes = new Map<WebSocket, Handshake>();
  private readonly boot = randomUUID();
  private frames = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.storage = new RelayStorage(ctx.storage);
    this.identity = this.storage.identity();
    for (const socket of ctx.getWebSockets()) {
      const state = socket.deserializeAttachment() as Session | null;
      if (!state || socket.readyState !== WebSocket.OPEN) {
        socket.close(1001, "Reconnect required");
        continue;
      }
      this.install({ socket, state });
    }
  }

  fetch(request: Request): Response {
    if (request.method === "POST") return this.admin(new URL(request.url));
    if (!this.identity) return result({ error: "not_provisioned" }, 404);
    if (this.handshakes.size >= MAX_PEERS) return result({ error: "busy" }, 503);
    const [client, socket] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(socket);
    const timer = setTimeout(() => this.closeSocket(socket, 1008, "Authentication deadline"), AUTH_MS);
    const nonce = `challenge:${randomUUID()}`;
    this.handshakes.set(socket, { timer, until: Date.now() + AUTH_MS, nonce });
    const proof = { gatewayInstanceId: this.identity.id, gatewayPublicKeyPem: this.identity.publicKeyPem,
      nonce, protocolVersion: FEDERATION_PROTOCOL_VERSION };
    socket.send(JSON.stringify({
      kind: "auth.challenge", ...proof,
      signatureBase64: signFederationMessage({
        privateKeyPem: this.identity.privateKeyPem, message: buildFederationGatewayChallengeMessage(proof),
      }),
    }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private admin(url: URL): Response {
    switch (url.searchParams.get("action")) {
      case "invite": {
        const scope = url.searchParams.get("scope") ?? "read";
        if (scope !== "read" && scope !== "browse" && scope !== "owner") {
          return result({ error: "invalid_scope" }, 400);
        }
        const identity = this.identity ??= this.storage.provisionIdentity();
        const token = randomBytes(32).toString("base64url");
        const now = Date.now();
        const expiresAt = now + INVITE_MS;
        if (!this.storage.issue(token, scope, expiresAt, now)) return result({ error: "invite_limit" }, 429);
        url.search = "";
        url.protocol = "wss:";
        return result({ invite: encodeFederationInvite({
          version: FEDERATION_INVITE_VERSION, token, expiresAt, gatewayUrl: url.href,
          gatewayInstanceId: identity.id, gatewayNoisePublicKey: "", transport: "hosted-wss",
          gatewayPublicKeyPem: identity.publicKeyPem,
        }) });
      }
      case "revoke": {
        const peer = url.searchParams.get("peer");
        if (!isFederationInstanceId(peer)) return result({ error: "invalid_peer" }, 400);
        if (!this.storage.revoke(peer)) return result({ error: "unknown_or_revoked_peer" }, 404);
        const channel = this.channels.get(peer);
        if (channel) this.closeSocket(channel.socket, 4002, "revoked");
        for (const viewer of this.channels.values()) {
          const retained = viewer.state.subscriptions.filter(subscription => subscription.owner !== peer);
          if (retained.length === viewer.state.subscriptions.length) continue;
          viewer.state.subscriptions = retained;
          this.save(viewer);
        }
        return result({ revoked: peer });
      }
      case "status":
        return result({ boot: this.boot, frames: this.frames, online: this.channels.size, storage: this.storage.counts() });
      case "members":
        return result({ members: this.storage.memberships().map(member => ({
          id: member.id, scope: member.scope, revoked: member.revoked === 1,
          contained: member.contained === 1, online: this.channels.has(member.id),
        })) });
      default:
        return result({ error: "unknown_action" }, 400);
    }
  }

  webSocketMessage(socket: WebSocket, message: ArrayBuffer | string): void {
    this.frames++;
    const channel = this.sessions.get(socket);
    const handshake = this.handshakes.get(socket);
    if (!channel && !handshake) return;
    const bytes = typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
    if (bytes > (channel ? MAX_FRAME : MAX_AUTH_FRAME)) {
      this.closeSocket(socket, 1009, "Frame limit");
      return;
    }
    if (channel) {
      channel.state.receivedBytes += bytes;
      channel.state.receivedMessages++;
      if (channel.state.receivedBytes > MAX_SESSION_BYTES || channel.state.receivedMessages > MAX_SESSION_MESSAGES) {
        this.closeSocket(socket, MEMBER_LIMIT_CODE, "Receive budget exceeded");
        return;
      }
    }
    try {
      const payload = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
      if (handshake) {
        this.authenticate(socket, handshake, payload);
      } else if (channel) {
        const frame = record(JSON.parse(payload));
        const envelope = frame?.kind === "envelope" ? envelopeFrom(frame.envelope) : undefined;
        if (!envelope || envelope.sourceInstanceId !== channel.state.peer) {
          this.closeSocket(socket, 1008, "Invalid Federation envelope");
          return;
        }
        this.route(channel, envelope);
        if (this.sessions.has(socket)) this.save(channel);
      }
    } catch {
      this.closeSocket(socket, 1008, "Invalid Federation frame");
    }
  }

  webSocketClose(socket: WebSocket): void {
    this.remove(socket);
  }

  webSocketError(socket: WebSocket): void {
    this.closeSocket(socket, 1011, "Transport error");
  }

  private authenticate(socket: WebSocket, handshake: Handshake, payload: string): void {
    const identity = this.identity!;
    if (Date.now() >= handshake.until) {
      this.closeSocket(socket, 1008, "Authentication deadline");
      return;
    }
    const { nonce } = handshake;
    const auth = record(JSON.parse(payload));
    const reject = (code: FederationAuthFailureCode) => {
      socket.send(JSON.stringify({ kind: "auth.rejected", failure: federationFailure(code) }));
      this.closeSocket(socket, code === "revoked_peer" ? 4002 : 1008, code);
    };
    if (auth?.kind !== "auth" || (auth.mode !== "enroll" && auth.mode !== "reconnect")
      || auth.gatewayInstanceId !== identity.id || auth.nonce !== nonce
      || auth.protocolVersion !== FEDERATION_PROTOCOL_VERSION
      || auth.peerDirectoryPaging !== true
      || !isFederationInstanceId(auth.peerInstanceId) || auth.peerInstanceId === identity.id
      || !shortString(auth.signatureBase64, 100)
      || !Array.isArray(auth.capabilities) || auth.capabilities.length > 128
      || !auth.capabilities.every((value: unknown) => shortString(value, 80))) {
      reject("policy_denied");
      return;
    }
    const peer = auth.peerInstanceId;
    let member = this.storage.member(peer);
    if (member?.revoked) { reject("revoked_peer"); return; }
    if (member && auth.mode === "enroll" && auth.publicKeyPem !== member.key) { reject("bad_signature"); return; }
    const key = auth.mode === "enroll" ? auth.publicKeyPem : member?.key;
    if (!shortString(key, 128)) { reject("unknown_peer"); return; }
    const requested = auth.capabilities as FederationCapability[];
    if (!verifyFederationMessageSignature({
      publicKeyPem: key, signatureBase64: auth.signatureBase64,
      message: buildFederationProofMessage({
        purpose: auth.mode, gatewayInstanceId: identity.id, peerInstanceId: peer, publicKeyPem: key,
        nonce, protocolVersion: FEDERATION_PROTOCOL_VERSION, capabilities: requested,
      }),
    })) { reject("bad_signature"); return; }
    const previous = this.channels.get(peer);
    if (!previous && this.channels.size >= MAX_PEERS) {
      this.closeSocket(socket, MEMBER_LIMIT_CODE, "Peer limit");
      return;
    }
    // If the acceptance was lost, a fresh signed proof with the pinned
    // key can finish reconnecting even if the client still says "enroll".
    // Only creating a membership consumes an invite or assigns a scope.
    if (!member && auth.mode === "enroll") {
      if (!shortString(auth.inviteToken, 43)) { reject("missing_invite"); return; }
      member = this.storage.enroll(auth.inviteToken, Date.now(), { id: peer, key });
    }
    if (!member) { reject("missing_invite"); return; }

    const capabilities = RELAY_CAPABILITIES.filter(capability => requested.includes(capability));
    const state: Session = {
      id: `federation-session:${randomUUID()}`, peer,
      label: typeof auth.label === "string" ? auth.label.slice(0, 80) || peer : peer,
      scope: member.scope, contained: member.contained === 1, capabilities,
      roleDeclared: !capabilities.includes("member_role_declaration_v1"),
      navigationQueryProtocol: auth.navigationQueryProtocol === 2 ? 2 : undefined,
      pending: [], subscriptions: [], sentBytes: 0, receivedBytes: 0, receivedMessages: 0,
    };
    const proof = { gatewayInstanceId: identity.id, peerInstanceId: peer,
      sessionId: state.id, nonce, protocolVersion: FEDERATION_PROTOCOL_VERSION, capabilities };
    const channel = { socket, state };
    this.clearHandshake(socket);
    if (previous) this.detach(previous, 4001, "replaced_by_new_session");
    this.install(channel);
    this.write(channel, {
      kind: "auth.accepted", ...proof, peerDirectoryPaging: true,
      navigationQueryProtocol: state.navigationQueryProtocol,
      signatureBase64: signFederationMessage({
        privateKeyPem: identity.privateKeyPem, message: buildFederationGatewayAcceptedMessage(proof),
      }),
    });
    this.publishPresence();
    this.replaySubscriptions(channel);
  }

  private install(channel: Channel): void {
    this.channels.set(channel.state.peer, channel);
    this.sessions.set(channel.socket, channel);
  }

  private save({ socket, state }: Channel): void {
    socket.serializeAttachment(state);
  }

  private send(channel: Channel, envelope: FederationProtocolEnvelope): boolean {
    return this.write(channel, { kind: "envelope", envelope });
  }

  private write(channel: Channel, message: unknown): boolean {
    if (channel.socket.readyState !== WebSocket.OPEN || !this.sessions.has(channel.socket)) return false;
    try {
      const payload = JSON.stringify(message);
      const bytes = Buffer.byteLength(payload);
      const socket = channel.socket as WebSocket & { bufferedAmount?: number };
      if (bytes > MAX_FRAME || (socket.bufferedAmount ?? 0) + bytes > MAX_RECIPIENT_BUFFER
        || channel.state.sentBytes + bytes > MAX_SESSION_BYTES) {
        this.closeSocket(socket, MEMBER_LIMIT_CODE, "Send budget exceeded");
        return false;
      }
      channel.state.sentBytes += bytes;
      this.save(channel);
      socket.send(payload);
      return true;
    } catch {
      this.closeSocket(channel.socket, 1011, "Send failed");
      return false;
    }
  }

  private clearHandshake(socket: WebSocket): void {
    const handshake = this.handshakes.get(socket);
    if (handshake) clearTimeout(handshake.timer);
    this.handshakes.delete(socket);
  }

  private closeSocket(socket: WebSocket, code: number, reason: string): void {
    try { socket.close(code, reason); } finally { this.remove(socket); }
  }

  private remove(socket: WebSocket): void {
    this.clearHandshake(socket);
    const channel = this.sessions.get(socket);
    if (!channel) return;
    this.detach(channel);
    this.publishPresence();
  }

  private detach(channel: Channel, code?: number, reason?: string): void {
    this.channels.delete(channel.state.peer);
    this.sessions.delete(channel.socket);
    channel.socket.serializeAttachment(null);
    if (code) channel.socket.close(code, reason);
    this.clearSubscriptions(channel);
    for (const viewer of this.channels.values()) {
      const pending = viewer.state.pending.filter(call => call.ownerSession === channel.state.id);
      if (!pending.length) continue;
      viewer.state.pending = viewer.state.pending.filter(call => call.ownerSession !== channel.state.id);
      for (const call of pending) this.reply(viewer, call.id, "target_unavailable");
    }
  }

  private publishPresence(): void {
    const entries: FederationPeerSummary[] = [...this.channels.values()].map(({ state }) => ({
      id: state.peer, label: state.label, role: "client", status: "connected",
      protocolVersion: FEDERATION_PROTOCOL_VERSION, navigationQueryProtocol: state.navigationQueryProtocol,
      permissionRole: state.contained ? "contained" : "full", capabilities: state.capabilities,
    }));
    const generation = randomUUID();
    for (const channel of [...this.channels.values()]) {
      this.send(channel, this.control(channel, DIRECTORY, { generation, index: 0, total: 1, entries }));
      // A failed send publishes a newer replacement from remove(). Do not
      // overwrite that newer directory with the now-stale roster.
      if (!this.sessions.has(channel.socket)) return;
    }
  }

  private control(channel: Channel, method: string, params: unknown): FederationProtocolEnvelope {
    return { kind: "notification", method, params, id: randomUUID(),
      sourceInstanceId: this.identity!.id, targetInstanceId: channel.state.peer,
      protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: Date.now() };
  }

  private reply(channel: Channel, requestId: string, error?: string): void {
    const base = { id: randomUUID(), requestId, protocolVersion: FEDERATION_PROTOCOL_VERSION,
      sourceInstanceId: this.identity!.id, targetInstanceId: channel.state.peer, createdAt: Date.now() };
    if (error) {
      this.send(channel, { ...base, kind: "error", error: { code: error, message: error } });
    } else {
      this.send(channel, { ...base, kind: "response", result: { role: channel.state.contained ? "contained" : "full" } });
    }
  }

  private route(sender: Channel, envelope: FederationProtocolEnvelope): void {
    const now = Date.now();
    if (envelope.deadlineAt !== undefined && envelope.deadlineAt <= now) {
      if (envelope.kind === "request") this.reply(sender, envelope.id, "deadline_exceeded");
      return;
    }
    if (envelope.kind === "request" && envelope.targetInstanceId === this.identity!.id
      && envelope.method === FEDERATION_MEMBER_ROLE_DECLARE_METHOD) {
      const role = record(envelope.params)?.role;
      if (!sender.state.capabilities.includes("member_role_declaration_v1")
        || (role !== "full" && role !== "contained")) {
        this.reply(sender, envelope.id, "capability_denied");
        return;
      }
      sender.state.roleDeclared = true;
      if (role === "contained" && !sender.state.contained) {
        this.storage.contain(sender.state.peer);
        sender.state.contained = true;
        sender.state.pending = [];
        this.clearSubscriptions(sender);
        this.publishPresence();
      }
      this.reply(sender, envelope.id);
      return;
    }
    const target = this.channels.get(envelope.targetInstanceId!);
    if (target === sender) return;
    if (envelope.kind === "request") {
      const capability = requestCapability(envelope.method);
      if (!capability || !this.canRequest(sender, capability)) {
        this.reply(sender, envelope.id, "capability_denied");
        return;
      }
      if (!target) { this.reply(sender, envelope.id, "target_unavailable"); return; }
      if (!target.state.capabilities.includes(capability)) {
        this.reply(sender, envelope.id, "capability_denied");
        return;
      }
      const params = readParams(envelope.method, envelope.params);
      if (!params) { this.reply(sender, envelope.id, "invalid_request"); return; }
      sender.state.pending = sender.state.pending.filter(call => call.until > now);
      if (sender.state.pending.some(call => call.id === envelope.id)) return;
      if (sender.state.pending.length >= MAX_PENDING) {
        this.reply(sender, envelope.id, "relay_busy");
        return;
      }
      const until = Math.min(envelope.deadlineAt ?? Infinity, now + MAX_REQUEST_MS);
      if (this.send(target, { ...envelope, params, hopCount: 1, deadlineAt: until })) {
        sender.state.pending.push({ id: envelope.id, ownerSession: target.state.id, until });
      } else {
        this.reply(sender, envelope.id, "target_unavailable");
      }
      return;
    }
    if (envelope.kind === "response" || envelope.kind === "error") {
      if (!target) return;
      const index = target.state.pending.findIndex(call =>
        call.id === envelope.requestId && call.ownerSession === sender.state.id && call.until > now);
      if (index === -1) return;
      target.state.pending.splice(index, 1);
      this.send(target, { ...envelope, hopCount: 1 });
      return;
    }
    if (envelope.kind !== "notification") return;
    if (envelope.method === SUBSCRIBE) {
      this.subscribe(sender, envelope.targetInstanceId!, target, envelope.params);
    } else if (envelope.method === BACKEND_EVENT && target
      && sender.state.capabilities.includes("event_subscriptions")) {
      const subscription = target.state.subscriptions.find(item => item.owner === sender.state.peer);
      if (subscription && matchesNavigationEvent(subscription.selection, envelope.params)) {
        this.send(target, { ...envelope, hopCount: 1 });
      }
    }
  }

  private canRequest(sender: Channel, capability: FederationCapability): boolean {
    const { scope, contained, capabilities, roleDeclared } = sender.state;
    return roleDeclared && canBrowse(scope, contained) && capabilities.includes("gateway_relay")
      && capabilities.includes(capability) && (capability !== "thread_detail" || scope === "read");
  }

  private subscribe(sender: Channel, owner: string, target: Channel | undefined, value: unknown): void {
    if (owner === this.identity?.id || !this.canRequest(sender, "thread_navigation")
      || !sender.state.capabilities.includes("event_subscriptions")
      || !this.storageMemberKnown(owner, target)) return;
    const params = record(value);
    if (!params || !Array.isArray(params.eventClasses)) return;
    sender.state.subscriptions = sender.state.subscriptions.filter(subscription => subscription.owner !== owner);
    const selection = params.eventClasses.includes("navigation") ? threadSelection(params) : undefined;
    const accepted = selection && Buffer.byteLength(JSON.stringify(selection)) <= 512
      && sender.state.subscriptions.length < MAX_PEERS ? selection : undefined;
    if (accepted) sender.state.subscriptions.push({ owner, selection: accepted });
    if (target) this.sendSubscription(sender, target, accepted);
  }

  private storageMemberKnown(owner: string, target: Channel | undefined): boolean {
    if (target) return true;
    const member = this.storage.member(owner);
    return !!member && !member.revoked;
  }

  private sendSubscription(sender: Channel, owner: Channel, selection?: FederationThreadSelection): void {
    if (!owner.state.capabilities.includes("event_subscriptions")) return;
    const params = selection ? { eventClasses: ["navigation"], threadSelection: selection } : { eventClasses: [] };
    this.send(owner, { ...this.control(owner, SUBSCRIBE, params),
      sourceInstanceId: sender.state.peer, hopCount: 1 });
  }

  private replaySubscriptions(owner: Channel): void {
    for (const sender of this.channels.values()) {
      const subscription = sender.state.subscriptions.find(item => item.owner === owner.state.peer);
      if (subscription) this.sendSubscription(sender, owner, subscription.selection);
    }
  }

  private clearSubscriptions(sender: Channel): void {
    const subscriptions = sender.state.subscriptions;
    sender.state.subscriptions = [];
    for (const subscription of subscriptions) {
      const owner = this.channels.get(subscription.owner);
      if (owner) this.sendSubscription(sender, owner);
    }
  }
}
