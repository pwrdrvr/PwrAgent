import { randomUUID } from "node:crypto";
import { onTestFinished, vi } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { Pwf3ConnectVersion, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { decodeVoiceReply, encodeVoiceCall, type VoiceAsk, type VoiceCall, type VoiceEvent, type VoiceReply } from "@pwragent/shared/contracts/pwf3-registry";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { NativeVoiceSessionManager, type DirectorVoiceBackend } from "../../codex-app-server/native-voice-session";
import type { NativeVoiceNotification } from "../../codex-app-server/native-voice-protocol";
import type { ConnectInboxPort } from "../../federation/connect-inbox";
import type { ConnectVoicePort } from "../../federation/connect-voice";
import { launchOperation } from "../../federation/connect-start-admission";
import type { PhoneDirector } from "../../native-voice/phone-director";
import { connectPhone, phoneIdentity } from "./connect-phone";
import { gatewayId, link, ownerIds, topology } from "./connect-topology";

export const offer = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n";

/** The voice service and its worker. The session manager in front of it is the real one. */
export function fakeVoice() {
  let listener: ((event: NativeVoiceNotification) => void) | undefined;
  // The service ends a session once, by a stop or by itself.
  const over = () => { state.live = 0; };
  const state = { live: 0, started: 0, stopped: 0, retired: 0, failStart: undefined as string | undefined, failStops: 0,
    /** A tool of the last call that has not finished. */
    working: undefined as Promise<void> | undefined,
    director: undefined as PhoneDirector | undefined, emit: undefined as Parameters<ConnectVoicePort["acquire"]>[0] | undefined, sdp: undefined as string | undefined };
  const speak = vi.fn(async (_text: string) => {}), text = vi.fn(async () => {});
  const sessions = new NativeVoiceSessionManager(async () => { throw new Error("Not a phone’s."); });
  const port: ConnectVoicePort = {
    sessions, busy: () => sessions.active, capability: async () => ({ available: true }),
    acquire: async (emit, director) => {
      state.director = director;
      state.emit = emit;
      const backend: DirectorVoiceBackend = {
        threadId: "worker", speak, text,
        start: async params => {
          if (state.failStart) throw new Error(state.failStart);
          state.started++;
          state.live++;
          state.sdp = params.transport?.type === "webrtc" ? params.transport.sdp : undefined;
          notify("sdp", { sdp: "v=0 answer" });
          notify("started", { version: "v3" });
        },
        stop: async () => {
          if (state.failStops-- > 0) throw new Error("No answer.");
          over();
          state.stopped++;
        },
        onEvent: next => { listener = next; return () => { listener = undefined; }; },
        onDisconnect: () => () => {},
        retire: async () => { await state.working; state.retired++; }, respond() {}, abandonRequests() {}, release() {},
      };
      return backend;
    },
  };
  const notify = (method: string, params: Record<string, unknown>) => {
    if (method === "closed") over();
    listener?.({ method: "thread/realtime/" + method, params: { threadId: "worker", ...params } } as unknown as NativeVoiceNotification);
  };
  return {
    state, port, sessions, speak, text, notify,
    said: (role: "user" | "assistant", words: string) => notify("transcript/done", { role, text: words }),
    /** The worker calls one of its tools. */
    async tool(name: string, args: Record<string, unknown> = {}, forward: Parameters<PhoneDirector["call"]>[1] = async () => { throw new Error("Not forwarded."); }, callId = "call") {
      const own = state.director!.spec.tools.some(tool => tool.name === name);
      const result = await state.director!.call({ own, tool: name, arguments: args,
        ...(!own && name === "create_instance_thread" && {
          operation: launchOperation({ backend: "codex", threadId: "worker", turnId: "turn", callId }),
        }) }, forward) as { success: boolean; contentItems: { text: string }[] };
      return { ok: result.success, value: JSON.parse(result.contentItems[0]!.text) };
    },
  };
}

type Pending = ReturnType<ConnectInboxPort["requests"]>["serverRequests"][number];
export const approval = (requestId: string, command = "npm test", params: Record<string, unknown> = {}): Pending => ({
  backend: "codex", createdAt: 100, notification: {
    method: "item/commandExecution/requestApproval", params: { threadId: "same", turnId: "turn", requestId, command, cwd: "/work/app", ...params },
  } as AppServerPendingRequestNotification,
});
export function desk() {
  const state = { serverRequests: [] as Pending[], questions: [] as ReturnType<ConnectInboxPort["requests"]>["questions"], todos: [] as ThreadTodo[] };
  const respond = vi.fn<ConnectInboxPort["respond"]>(async ({ requestId }) => {
    if (!state.serverRequests.some(({ notification }) => notification.params.requestId === requestId)) throw new Error("No pending server request matched");
    state.serverRequests = state.serverRequests.filter(({ notification }) => notification.params.requestId !== requestId);
  });
  const answer = vi.fn<ConnectInboxPort["reply"]>(async () => "reply");
  const inbox: ConnectInboxPort = {
    requests: () => ({ serverRequests: state.serverRequests, questions: state.questions }), dependencies: () => [], replied: new Map(),
    todos: () => state.todos, todo: async todo => todo, entries: async () => [], respond, reply: answer, dismiss: vi.fn(), replying: () => true, queued: () => [],
  };
  return { state, inbox, respond, answer };
}

export async function voiceGateway(grant: 0 | 3 | 7 = 7, native: boolean | number = false, names = ["Studio 1", "Studio 2"], launch = false) {
  const voice = fakeVoice();
  const desks = new Map([gatewayId, ...ownerIds].map(id => [id, desk()]));
  const t = await topology(gatewayId, ownerIds, id => ({ inbox: desks.get(id)!.inbox }), { voice: voice.port, ownerName: () => "Laptop" }, names, launch ? "launch" : true);
  const [owner] = t.owners;
  t.gateway.grants.set(owner!.id, grant || 7);
  owner!.grants.set(t.gateway.id, grant);
  t.gateway.state.launch = owner!.state.launch = launch;
  const peer = await link(t.gateway, owner!, typeof native === "number" ? native : native ? 17 : 14);
  const dial = (scopes = 15n, user = phoneIdentity(), version?: number, host = t.gateway.id) =>
    connectPhone({ ...t.gateway, id: host, identity: { ...t.gateway.identity, id: host } }, t.reads, scopes, user, true, version);
  return { ...t, voice, desks, dial, peer, remote: owner!.id };
}
export type VoiceGateway = Awaited<ReturnType<typeof voiceGateway>>;
type Phone = Awaited<ReturnType<VoiceGateway["dial"]>>;

export async function send<K extends VoiceCall["tag"]>(phone: Phone, call: Extract<VoiceCall, { tag: K }>): Promise<VoiceReply<K>> {
  return decodeVoiceReply(call.tag as K, await phone.viewer.read("connect.voice", encodeVoiceCall(call) as Map<number, DetCbor>));
}

/** The phone's side of one call: it fetches every event, in order, once. */
export async function talk(phone: Phone, call: string = randomUUID(), start = true, after = 0, approvals = true, full = false) {
  const events: VoiceEvent[] = [];
  const line = { phone, call, events, after, on: true, dials: 1,
    say: (push: Omit<Extract<VoiceCall, { tag: "push" }>, "tag" | "call" | "line">) => send(line.phone, { tag: "push", call, line: line.dials, ...push }),
    answerLaunch: true, launch: undefined as string | undefined,
    decide: (request: string, allow: boolean) => send(line.phone, { tag: "decideLaunch", call, line: line.dials, request, allow }),
    end: () => send(line.phone, { tag: "end", call }),
    asks: () => events.flatMap(event => event.kind === "ask" ? [event.ask] : []),
    state: (): VoiceAsk["state"] | undefined => line.asks().at(-1)?.state,
    async listen() {
      while (line.on) {
        const reply = await send(line.phone, { tag: full ? "listenLaunch" : line.phone.viewer.connect >= Pwf3ConnectVersion.voiceEnding ? "listen" : "pull", call, line: line.dials, after: line.after });
        if ("launch" in reply && reply.launch) {
          line.launch = reply.launch.request;
          if (line.answerLaunch) await line.decide(line.launch, true);
        }
        for (const { seq, event } of reply.events) {
          if (seq <= line.after) throw new Error("An event came twice.");
          line.after = seq;
          events.push(event);
          if (event.kind === "ended") return;
        }
      }
    },
  };
  if (start) await send(phone, { tag: full ? "startLaunch" : phone.viewer.connect >= Pwf3ConnectVersion.voiceEnding ? "startPlayback" : "start", call, sdp: offer, ...(approvals ? { approvals: true } : {}) });
  const heard = line.listen().catch(() => {});
  onTestFinished(async () => {
    line.on = false;
    phone.close();
    await heard;
  });
  return line;
}
