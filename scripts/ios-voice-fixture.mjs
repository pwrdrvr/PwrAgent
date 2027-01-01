// A paired computer that holds voice calls, and a phone's sound hardware, for
// the iPhone voice tests and screenshots. Every word on the line goes through
// the registered codec. Nothing here opens a microphone or a real service.
import { ReadError } from "../packages/federation/relay/viewer";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { encodeVoiceReply, validatePwf3Request } from "../packages/shared/src/contracts/pwf3-registry";
import { inboxFleet } from "./ios-inbox-fixture.mjs";

/** `voice` is false for a computer before CONNECT v15. */
export function voiceFleet(machines, { voice = true, status = { state: "ready", acts: true }, ...options } = {}) {
  const fleet = inboxFleet(machines, { version: 15, ...options });
  /** What the computer knows of the call. `pushes` keeps the order in which they arrived. */
  const line = { status, call: undefined, sdp: undefined, approvals: undefined, pushes: [], tags: [], seq: 0, log: [], all: [], waiting: undefined, opened: 0, open: 0, ended: false };
  line.resumed = [];
  line.decisions = [];
  line.messages = [];
  line.maxCalls = 0;
  const wake = () => { line.waiting?.(); };
  /** The computer has something for the phone. */
  line.tell = (...events) => {
    for (const event of events) line.log.push({ seq: ++line.seq, event });
    line.all.push(...line.log.slice(-events.length));
    wake();
  };
  async function answer(params, closed) {
    const call = validatePwf3Request("connect.voice", params);
    line.tags.push(call.tag);
    // Keep delayed requests inside the viewer's count of live RPCs.
    const delay = line.hold?.(call);
    if (delay) await Promise.race([closed, delay]);
    if (call.tag === "status") return encodeVoiceReply("status", line.status);
    if (call.tag === "start" || call.tag === "startPlayback" || call.tag === "startLaunch") {
      if (call.tag === "startPlayback" && options.noPlayback) throw new ReadError(WireErrorCode.ERR_INVALID_REQUEST, "Unsupported voice request.");
      Object.assign(line, { call: call.call, sdp: call.sdp, approvals: call.approvals === true, seq: 0, log: [], all: [], ended: false });
      return encodeVoiceReply(call.tag, {});
    }
    if (call.call !== line.call) throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND, "This call ended.");
    // The line breaks before the computer hears of the person's tap.
    if (call.tag === "push" && call.dismiss !== undefined && line.drops) {
      line.drops--;
      line.cut();
      return closed;
    }
    if (call.tag === "resume") {
      if (line.dropResume) {
        line.dropResume = false;
        line.cut();
        return closed;
      }
      line.resumed.push(call.request);
    }
    if (call.tag === "end") line.ended = true;
    if (call.tag === "decideLaunch") {
      line.decisions.push(call);
      return encodeVoiceReply(call.tag, { accepted: call.request === line.launch?.request });
    }
    if (call.tag === "openStatus") {
      const tool = line.all.findLast(({ event }) => event.kind === "tool" && event.use === call.use)?.event;
      return encodeVoiceReply(call.tag, { current: tool?.state === "running" && !line.expireOpen });
    }
    if (call.tag === "text" || call.tag === "textStatus") {
      if (call.tag === "text" && line.refuseText) throw new ReadError(WireErrorCode.ERR_CONFLICT, "Synthetic pre-admission refusal");
      let message = line.messages.find(message => message.id === call.message);
      if (call.tag === "text" && !message) {
        message = { id: call.message, text: call.text, viewing: call.viewing };
        line.messages.push(message);
      }
      if (call.tag === "text" && line.dropTextReply) {
        line.dropTextReply = false;
        line.cut();
        return closed;
      }
      return encodeVoiceReply(call.tag, { state: message ? line.pendingText ? "pending" : "accepted" : "missing" });
    }
    if (call.tag !== "pull" && call.tag !== "listen" && call.tag !== "listenLaunch") {
      if (call.tag === "push") line.pushes.push(Object.fromEntries(Object.entries(call).filter(([name, value]) => name !== "tag" && name !== "call" && name !== "line" && value !== undefined)));
      return encodeVoiceReply(call.tag, {});
    }
    // `repeats` is a computer whose last reply was lost on the way.
    line.log = (line.repeats ? line.all : line.log).filter(({ seq }) => seq > call.after - (line.repeats ?? 0));
    line.repeats = 0;
    if (!line.log.length) await Promise.race([closed, new Promise(resolve => { line.waiting = resolve; })]);
    const events = line.log.slice(0, 64);
    const launch = call.tag === "listenLaunch" && events.some(({ event }) => event.kind === "tool" && event.use === line.launch?.use) ? line.launch : undefined;
    return encodeVoiceReply(call.tag, { events, ...(launch && { launch }) });
  }
  const { openViewer } = fleet;
  return Object.assign(fleet, {
    line,
    async openViewer(host, identity, signal, changed, offline) {
      if (line.refuse) throw line.refuse;
      const viewer = await openViewer(host, identity, signal, changed, offline);
      const closed = Promise.withResolvers();
      let used = false, shut = false, active = 0;
      closed.promise.catch(() => {});
      identity.socket.addEventListener("close", () => {
        if (used && !shut) line.open--;
        shut = true;
        closed.reject(new Error("Disconnected"));
      });
      return { ...viewer, connect: options.version ?? 15, voice, routing: true, async read(method, params, remote) {
        if (method !== "connect.voice") return viewer.read(method, params, remote);
        if (shut) throw new Error("Disconnected");
        if (!used) {
          used = true;
          line.open++;
          line.opened++;
          /** The line of the call breaks, and no other. */
          line.cut = () => identity.socket.close();
        }
        line.maxCalls = Math.max(line.maxCalls, ++active);
        try { return await answer(params, closed.promise); }
        finally { active--; }
      } };
    },
  });
}

/** The sound of an iPhone. `loud` sets what each side is heard at. */
export function phoneSound({ allow = "granted" } = {}) {
  const sound = { allow, live: 0, opened: 0, native: [], mic: 0, voice: 0, track: undefined, peers: [], fails: false };
  class Track extends EventTarget {
    kind = "audio"; enabled = true; readyState = "live"; muted = sound.silenced === true;
    stop() { if (this.readyState === "live") { this.readyState = "ended"; sound.live--; } }
  }
  const stream = tracks => ({ getTracks: () => tracks, getAudioTracks: () => tracks });
  class Peer extends EventTarget {
    connectionState = "new"; iceGatheringState = "complete"; localDescription = undefined;
    constructor() { super(); sound.peers.push(this); }
    createDataChannel() { return this.channel = {}; }
    addTransceiver() { return { sender: { replaceTrack: async track => {
      if (sound.replacing) await sound.replacing;
      this.sent = track;
    } } }; }
    async createOffer() { return { type: "offer", sdp: "v=0\r\n" }; }
    async setLocalDescription(value) { this.localDescription = value; }
    async setRemoteDescription() {
      if (this.connectionState === "closed") throw new Error("Closed");
      this.ontrack?.({ streams: [stream([])], track: {} });
      this.become("connected");
    }
    become(state) { if (this.connectionState !== "closed") { this.connectionState = state; this.onconnectionstatechange?.(); } }
    close() { this.connectionState = "closed"; }
  }
  return Object.assign(sound, {
    platform: {
      native: async action => { sound.native.push(action); return action === "begin" ? sound.allow : ""; },
      peer: () => new Peer(),
      async microphone() {
        await sound.wait;
        if (sound.fails) throw new Error("In use");
        sound.live++;
        sound.opened++;
        return stream([sound.track = new Track()]);
      },
      audio: () => ({ play: async () => {}, pause() {}, srcObject: null }),
      meter: from => ({ read: () => from.getTracks().length ? sound.mic : sound.voice, close() {} }),
    },
  });
}
