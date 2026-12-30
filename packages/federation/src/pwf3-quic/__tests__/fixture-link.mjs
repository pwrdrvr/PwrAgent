// Stand-in for the pwr-link process: contract version 1 over loopback TCP.
// It has no encryption or NAT traversal. FIXTURE selects a fault.
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const has = flag => args.includes(flag);
const recordStart = args.find(arg => arg.startsWith("--record-start="))?.slice("--record-start=".length);
const say = message => process.stdout.write(JSON.stringify(message) + "\n");
const b64 = data => Buffer.from(data).toString("base64url");
const finish = (reason, code = reason === "local" || reason === "peer" ? 0 : 1) => {
  say({ type: "closed", reason });
  process.exit(code);
};

const features = ["streams", "exporter", "stats", ...(has("no-vpn-preference") ? [] : ["vpn-preference"])];
if (has("silent")) setInterval(() => {}, 1000);
else if (has("crash")) process.exit(3);
else if (has("garbage")) process.stdout.write("not json\n");
else say({ v: has("version") ? 2 : 1, type: "hello", version: "0.0.0", features });

let start;
let remote;
const token = randomBytes(32);
const locals = [];

function online(exporter, open) {
  // Each local connection is spliced to one peer connection.
  const local = createServer(socket => {
    let head = Buffer.alloc(0);
    const read = chunk => {
      head = Buffer.concat([head, chunk]);
      if (head.length < 33) return;
      socket.off("data", read);
      socket.pause();
      if (!head.subarray(0, 32).equals(token)) return socket.destroy();
      open(head[32], peer => {
        if (head.length > 33) peer.write(head.subarray(33));
        socket.pipe(peer).pipe(socket);
        const drop = () => finish("peer");
        for (const end of [peer, socket]) end.on("error", drop);
        peer.on("close", drop);
      });
    };
    socket.on("data", read);
    locals.push(socket);
  });
  local.listen(0, "127.0.0.1", () => {
    say({ type: "connected", path: { kind: "direct-lan", rttMs: 0.1, mtu: 1400, changes: 0 }, exporter: b64(exporter),
      socket: { tcp: "127.0.0.1:" + local.address().port }, token: b64(token) });
    say({ type: "path", path: {
      kind: "direct-lan", ...(has("vpn") && { vpn: true }), rttMs: 0.2, mtu: 1400, changes: 1,
    } });
    if (has("linger")) setTimeout(() => say({ type: "closed", reason: "path-lost" }), 100);
  });
}

function begin() {
  const own = createHash("sha256").update(createPublicKey(createPrivateKey({
    key: Buffer.from(start.certPkcs8, "base64url"), format: "der", type: "pkcs8",
  })).export({ type: "spki", format: "der" })).digest("base64url");
  const pins = start.role === "dial" ? [own, start.peerPin] : [start.peerPin, own];
  const exporter = nonce => createHmac("sha256", nonce).update(start.exporterLabel + pins.join()).digest();
  if (has("no-path")) return setTimeout(() => finish("no-path"), 20);
  if (start.role === "listen") {
    const nonce = randomBytes(32);
    const waiting = new Map();
    const arrived = new Map();
    let up = false;
    setTimeout(() => { if (!up) finish("no-path"); }, 2000);
    const server = createServer(socket => socket.once("readable", () => {
      const index = socket.read(1)[0];
      // As in the real program, this side is up only once the dialer is.
      if (!up) {
        up = true;
        online(exporter(nonce), (index, take) => {
          const socket = arrived.get(index);
          if (socket) take(socket);
          else waiting.set(index, take);
        });
      }
      const take = waiting.get(index);
      if (take) take(socket);
      else arrived.set(index, socket);
    }));
    server.listen(0, "127.0.0.1", () => {
      say({ type: "signal", payload: b64(JSON.stringify({ port: server.address().port, nonce: b64(nonce) })) });
    });
  } else {
    remote = ({ port, nonce }) => online(exporter(Buffer.from(nonce, "base64url")), (index, take) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(Buffer.from([index]));
        take(socket);
      });
    });
  }
}

createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.type === "start") {
    if (recordStart) writeFileSync(recordStart, JSON.stringify(message));
    if (has("no-vpn-preference") && Object.hasOwn(message, "vpnPreference")) return finish("protocol");
    if (message.streamPriorities.length !== message.streams) return finish("protocol");
    start = message;
    begin();
  } else if (message.type === "signal") remote?.(JSON.parse(Buffer.from(message.payload, "base64url")));
  else if (message.type === "stats") say({ type: "stats", id: message.id, udpTxBytes: 7, rttMs: 0.2 });
  else if (message.type === "close" && !has("stuck")) finish("local");
}).on("close", () => { if (!has("stuck")) finish("local"); });
if (has("stuck")) setInterval(() => {}, 1000);
