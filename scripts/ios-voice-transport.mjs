// Run from the repository root. Real ICE, DTLS, RTP and data channels on
// loopback only. No microphone, speakers, gateway, credentials or service.
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { build } from "esbuild";

const { chromium } = createRequire(new URL("../apps/desktop/package.json", import.meta.url))("@playwright/test");
const host = "127.0.0.1";

// Chromium answers with UDP. Give its peer an optional passive ICE-TCP
// candidate via RFC 4571 framing. The proxy never terminates DTLS or SRTP.
async function network(mode) {
  const sockets = new Set(), streams = new Set();
  let target, dropped = 0;
  function udp() {
    const socket = createSocket("udp4");
    sockets.add(socket);
    socket.bind(0, host);
    return socket;
  }
  const sink = udp();
  sink.on("message", () => dropped++);
  await once(sink, "listening");
  const tcp = createServer(stream => {
    if (!target) return stream.destroy();
    streams.add(stream);
    const back = udp();
    stream.on("error", () => stream.destroy());
    stream.on("close", () => {
      streams.delete(stream);
      if (sockets.delete(back)) back.close();
    });
    back.on("message", (packet, sender) => {
      if (sender.port !== target || sender.address !== host) return;
      const length = Buffer.alloc(2);
      length.writeUInt16BE(packet.length);
      stream.write(Buffer.concat([length, packet]));
    });
    let bytes = Buffer.alloc(0);
    stream.on("data", chunk => {
      bytes = Buffer.concat([bytes, chunk]);
      while (bytes.length >= 2) {
        const end = bytes.readUInt16BE() + 2;
        if (bytes.length < end) break;
        if (end > 2) back.send(bytes.subarray(2, end), target, host);
        bytes = bytes.subarray(end);
      }
    });
  });
  if (mode === "tcp") {
    try {
      tcp.listen(0, host);
      await once(tcp, "listening");
    } catch (error) {
      sink.close();
      throw error;
    }
  }
  return {
    candidates(port) {
      assert.ok(!target && Number.isInteger(port) && port > 0 && port <= 65535);
      target = port;
      const via = mode === "udp" ? port : sink.address().port;
      const candidates = [`a=candidate:1 1 udp 2130706431 ${host} ${via} typ host`];
      if (mode === "tcp") candidates.push(`a=candidate:2 1 tcp 1671430143 ${host} ${tcp.address().port} typ host tcptype passive`);
      return candidates.join("\r\n");
    },
    dropped: () => dropped,
    close() {
      if (tcp.listening) tcp.close();
      for (const stream of streams) stream.destroy();
      for (const socket of sockets) socket.close();
      sockets.clear();
    },
  };
}

async function measure() {
  const context = new AudioContext();
  function tone() {
    const output = context.createMediaStreamDestination();
    const source = context.createOscillator();
    source.connect(output);
    source.start();
    return output.stream;
  }

  const phone = new RTCPeerConnection(), service = new RTCPeerConnection();
  const channel = new Promise(resolve => {
    service.ondatachannel = event => {
      if (event.channel.readyState === "open") resolve();
      else event.channel.onopen = () => resolve();
    };
  });
  const strip = sdp => sdp.replace(/^a=(?:candidate:.*|end-of-candidates)\r\n/gmu, "");
  async function answer(sdp) {
    // No route back to the phone until its own connectivity checks arrive.
    await service.setRemoteDescription({ type: "offer", sdp: strip(sdp) });
    service.addTrack(tone().getAudioTracks()[0]);
    const gathered = new Promise(resolve => {
      service.onicegatheringstatechange = () => { if (service.iceGatheringState === "complete") resolve(); };
    });
    await service.setLocalDescription(await service.createAnswer());
    await gathered;
    const local = service.localDescription.sdp;
    const port = local.match(/^a=candidate:\S+ 1 udp \d+ 127\.0\.0\.1 (\d+) typ host/imu)?.[1];
    if (!port) throw new Error("No loopback candidate. Refusing other interfaces.");
    const routes = await window.candidates(Number(port));
    return strip(local).replace(/^a=mid:0\r\n/mu, line => line + routes + "\r\n");
  }

  let ready, mic = 0, starts = 0;
  const terminal = Promise.withResolvers();
  const line = {
    voice: true, close() {},
    async call(request) {
      if (request.tag === "status") return { state: "ready" };
      if (request.tag === "start") {
        starts++;
        ready = { events: [{ seq: 1, event: { kind: "answer", sdp: await answer(request.sdp) } }, { seq: 2, event: { kind: "live" } }] };
      }
      if (request.tag === "pull") {
        if (request.after) return new Promise(() => {});
        return ready;
      }
      return {};
    },
  };
  const call = new Voice.PhoneCall({
    peer: () => phone, microphone: async () => { mic++; return tone(); },
    audio: () => Object.assign(new Audio(), { muted: true }), meter: () => undefined,
    hidden: () => false, approvals: () => false, now: () => performance.now(),
    native: async () => "granted", dial: async () => line,
  }, view => {
    if (view.state === "ended" || view.state === "listening") terminal.resolve(view.state);
  }, () => {});
  const started = performance.now();
  await call.start();
  const state = await terminal.promise;
  const elapsedMs = Math.round(performance.now() - started);
  try {
    if (state === "ended") return { state, starts, mic, elapsedMs, reason: call.view.reason };
    await channel;
    async function sample() {
      const stats = await phone.getStats();
      const other = [...(await service.getStats()).values()].find(row => row.type === "inbound-rtp");
      const find = type => [...stats.values()].find(row => row.type === type);
      const pair = stats.get(find("transport")?.selectedCandidatePairId);
      const incoming = find("inbound-rtp");
      return {
        local: stats.get(pair?.localCandidateId)?.protocol,
        remote: stats.get(pair?.remoteCandidateId)?.protocol,
        upstream: other?.packetsReceived ?? 0,
        received: incoming?.packetsReceived ?? 0, lost: incoming?.packetsLost,
        jitter: incoming?.jitter, rtt: pair?.currentRoundTripTime,
      };
    }
    const first = await sample();
    await new Promise(resolve => setTimeout(resolve, 2_000));
    const last = await sample();
    return { state, starts, mic, elapsedMs, ...last,
      progress: last.received - first.received, upstreamProgress: last.upstream - first.upstream };
  } finally {
    call.end();
    service.close();
    await context.close();
  }
}

const source = await build({ entryPoints: ["apps/ios/voice-call.ts"], bundle: true, globalName: "Voice", write: false });
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH, chromiumSandbox: true,
  args: ["--allow-loopback-in-peer-connection", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--mute-audio"],
});
try {
  console.log("Chromium", browser.version());
  for (const mode of ["udp", "tcp", "blocked"]) {
    // Gathering loopback candidates requires permission in this disposable
    // context. Chromium has only fake inputs and neither peer calls getUserMedia.
    const page = await browser.newPage({ permissions: ["microphone"] });
    const route = await network(mode);
    try {
      await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
      await page.goto("http://127.0.0.1/");
      await page.exposeFunction("candidates", route.candidates);
      await page.addScriptTag({ content: source.outputFiles[0].text });
      const result = await Promise.race([
        page.evaluate(measure),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Fixture stalled")), 35_000).unref()),
      ]);
      console.log(mode, { ...result, dropped: route.dropped() });
      assert.equal(result.starts, 1);
      if (mode !== "udp") assert.ok(route.dropped() > 0);
      if (mode === "blocked") {
        assert.equal(result.state, "ended");
        assert.equal(result.mic, 0);
        assert.match(result.reason, /sound connection was lost|Voice didn’t connect/u);
      } else {
        assert.equal(result.state, "listening");
        assert.equal(result.mic, 1);
        assert.equal(result.local, mode);
        assert.equal(result.remote, mode);
        assert.ok(result.progress > 0 && result.upstreamProgress > 0);
      }
    } finally {
      route.close();
      await page.close();
    }
  }
} finally {
  await browser.close();
}
