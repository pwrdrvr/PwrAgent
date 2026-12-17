import { PWF3_MAGIC, PWF3_PRE_AUTH_BYTES, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { check, decodeCbor, encodeBytes } from "../src/pwf3/cbor-values";
import { connectKey, hostId } from "../src/connect";

export interface Machine {
  id: string;
  label: string;
  key: string;
  hostname: string;
  protocol: number;
  provisioned: boolean;
}

const encoder = new TextEncoder();
type Fields = Map<number, DetCbor>;

export function tuple(...values: (DetCbor | undefined)[]) {
  const map: Fields = new Map();
  values.forEach((value, i) => { if (value !== undefined) map.set(i + 1, value); });
  return map;
}

export function fields(value: DetCbor | undefined): Fields {
  check(value instanceof Map);
  return value;
}

function unpack(data: Uint8Array) {
  const result = decodeCbor(data);
  check(result.ok);
  return fields(result.value);
}

function join(...parts: (string | Uint8Array)[]) {
  const bytes = parts.map(part => typeof part === "string" ? encoder.encode(part) : part);
  const result = new Uint8Array(bytes.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of bytes) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}

function binary(value: DetCbor | undefined, length?: number) {
  check(value instanceof Uint8Array && (length === undefined || value.length === length));
  return new Uint8Array(value);
}

function u64(n: number) {
  const data = new Uint8Array(8);
  new DataView(data.buffer).setBigUint64(0, BigInt(n));
  return data;
}

function lp(text: string) {
  const bytes = encoder.encode(text);
  check(bytes.length < 256);
  return join(Uint8Array.of(0, bytes.length), bytes);
}

function base64url(key: Uint8Array) {
  return btoa(String.fromCharCode(...key)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function raw(key: CryptoKey) {
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

export async function deviceId(pair: CryptoKeyPair) {
  return base64url(await raw(pair.publicKey));
}

async function digest(data: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

// WebCrypto implementation of the fixed Connect profile of PWF3 §3.2.4.
// Never sign a client identity until the encrypted server proof matches the pin.
export interface ViewerSocket extends EventTarget {
  readonly protocol: string;
  readonly bufferedAmount: number;
  close(): void;
  send(data: Uint8Array<ArrayBuffer>): void;
}

export interface PhoneIdentity {
  socket: ViewerSocket;
  key: Uint8Array;
  sign(data: Uint8Array): Promise<Uint8Array>;
  pairingNonce?: string;
}

async function initiate(host: Machine, identity: CryptoKeyPair | PhoneIdentity) {
  const subtle = crypto.subtle;
  const scopes = "sign" in identity ? 7 : 3;
  const ephemeral = await subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
  const pub = await raw(ephemeral.publicKey);
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const profiles = Uint8Array.of(0, 2, 0, 1, 0, 1, 0, 2, 0, 1);
  return {
    init: encodeBytes(tuple(3, pub, nonce, 32, tuple(1, 1), scopes)),
    async accept(bytes: Uint8Array) {
      check(bytes.length <= PWF3_PRE_AUTH_BYTES);
      const msg = unpack(bytes);
      check(msg.size === 5 && msg.get(1) === 3 && msg.get(4) === 32);
      const remote = binary(msg.get(2), 32);
      const serverNonce = binary(msg.get(3), 32);
      const sealed = binary(msg.get(5));
      const th = await digest(join("PWF3-transcript-v3\0", Uint8Array.of(3), pub, nonce, u64(32),
        profiles, u64(scopes), remote, serverNonce, u64(32)));
      const server = await subtle.importKey("raw", remote, "X25519", false, []);
      const secret = await subtle.deriveBits({ name: "X25519", public: server }, ephemeral.privateKey, 256);
      const ikm = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
      new Uint8Array(secret).fill(0);
      const derive = (label: string, usage: KeyUsage) => subtle.deriveKey({
        name: "HKDF", hash: "SHA-256", salt: th, info: join("PWF3-", label, "\0", th),
      }, ikm, { name: "AES-GCM", length: 256 }, false, [usage]);
      const algorithm = { name: "AES-GCM", iv: new Uint8Array(12), additionalData: th };
      const auth = unpack(new Uint8Array(await subtle.decrypt(algorithm, await derive("hs-s2c", "decrypt"), sealed)));
      const key = binary(auth.get(2), 32);
      const selected = fields(auth.get(3));
      check(auth.size === 5 && auth.get(1) === host.id && base64url(key) === host.key && auth.get(4) === scopes
        && selected.size === 2 && selected.get(1) === 1 && selected.get(2) === 1);
      const pin = await subtle.importKey("raw", key, "Ed25519", false, ["verify"]);
      check(await subtle.verify("Ed25519", pin, binary(auth.get(5), 64),
        join("PWF3-handshake-server-v3\0", th, lp(host.id), key, profiles, u64(scopes))));
      const full = await digest(join(th, sealed));
      const device = "sign" in identity ? identity.key : await raw(identity.publicKey);
      const id = "sign" in identity && identity.pairingNonce
        ? "pair-" + identity.pairingNonce : "device-" + base64url(device);
      const input = join("PWF3-handshake-client-v3\0", full, lp(id), device);
      const signature = "sign" in identity ? await identity.sign(input)
        : await subtle.sign("Ed25519", identity.privateKey, input);
      const finish = await subtle.encrypt({ ...algorithm, additionalData: full }, await derive("hs-c2s", "encrypt"),
        encodeBytes(tuple(id, device, new Uint8Array(signature))));
      return {
        finish: encodeBytes(tuple(new Uint8Array(finish))),
        tx: await derive("app-c2s", "encrypt"), rx: await derive("app-s2c", "decrypt"),
      };
    },
  };
}

function cipher(counter: Uint8Array) {
  return { name: "AES-GCM", iv: join(new Uint8Array(4), counter), additionalData: join(Uint8Array.of(0), counter) };
}

export class ReadError extends Error {
  constructor(readonly code: number) { super("PWF3 read refused"); }
}

function browserSocket(hostname: string) {
  const socket = new WebSocket("wss://" + hostname + "/v3/fed/ws", "pwragent-fed.v3");
  socket.binaryType = "arraybuffer";
  return socket;
}

// The viewer subscribes to one invalidation feed and has at most eight
// bounded reads in flight. Serialize WebCrypto so counters cannot race.
export async function openViewer(host: Machine, pair: CryptoKeyPair | PhoneIdentity, signal: AbortSignal,
  changed: () => void, disconnected: () => void) {
  check(host.protocol === 3 && host.provisioned && hostId.test(host.id) && connectKey.test(host.key)
    && ("sign" in pair || host.hostname.startsWith("pwa-" + host.id + "."))
    && /^[a-z0-9.-]+$/.test(host.hostname));
  const handshake = await initiate(host, pair);
  signal.throwIfAborted();
  const ws: ViewerSocket = "sign" in pair ? pair.socket : browserSocket(host.hostname);
  let established = false;
  let stopped = false;
  let keys: Awaited<ReturnType<typeof handshake.accept>> | undefined;
  let tx = 0, rx = 0, stream = 0, waiting = 0, outbound = 0;
  let sending = Promise.resolve(), receiving = Promise.resolve();
  let partial = new Uint8Array();
  const pending = new Map<number, (reply?: Fields, error?: Error) => void>();
  const ready = Promise.withResolvers<void>();
  let timer = setTimeout(close, 15000);
  function close() {
    if (stopped) return;
    stopped = true;
    signal.removeEventListener("abort", close);
    clearTimeout(timer);
    ws.close();
    for (const finish of pending.values()) finish();
    if (!established) ready.reject(new Error("Could not authenticate computer"));
    else if (!signal.aborted) disconnected();
  }

  function send(lane: number, type: number, id: number, body: Fields) {
    const payload = encodeBytes(body);
    check(keys && !stopped && payload.length <= 65535 - 16 && ++outbound <= 32);
    const header = new Uint8Array(16);
    const view = new DataView(header.buffer);
    view.setUint32(0, PWF3_MAGIC);
    header.set([3, lane, 0, type], 4);
    view.setUint32(8, id);
    view.setUint32(12, payload.length);
    sending = sending.then(async () => {
      check(!stopped && tx < 2 ** 24);
      const counter = u64(tx++);
      const data = await crypto.subtle.encrypt(cipher(counter), keys!.tx, join(header, payload));
      check(!stopped && ws.bufferedAmount < 262144);
      ws.send(join(counter, new Uint8Array(data)));
      outbound--;
    }).catch(close);
  }

  async function receive(bytes: Uint8Array<ArrayBuffer>) {
    if (!keys) {
      keys = await handshake.accept(bytes);
      check(!stopped);
      ws.send(keys.finish);
      send(3, 2, 0, tuple(1, 1, null));
      return;
    }
    check(rx < 2 ** 24 && new DataView(bytes.buffer).getBigUint64(0) === BigInt(rx++));
    const plain = await crypto.subtle.decrypt(cipher(bytes.subarray(0, 8)), keys.rx, bytes.subarray(8));
    const frame = join(partial, new Uint8Array(plain));
    const header = new DataView(frame.buffer);
    check(!stopped && header.getUint32(0) === PWF3_MAGIC && frame[4] === 3 && frame[6] === 0);
    const length = header.getUint32(12) + 16;
    check(length <= 262144 + 16 && frame.length <= length);
    if (frame.length < length) {
      check(plain.byteLength === 65535);
      partial = frame;
      return;
    }
    partial = new Uint8Array();
    const lane = frame[5], type = frame[7], id = header.getUint32(8);
    const body = unpack(frame.subarray(16));
    if (lane === 1) {
      check(id === 0 && (type === 3 || type === 6 || (type === 10 && "sign" in pair && body.get(1) === 3)));
      if (type === 3) send(1, 4, 0, body);
      return;
    }
    if (lane === 3) {
      check(id === 0 && body.get(1) === 1);
      if (!established) {
        check(type === 3);
        established = true;
        clearTimeout(timer);
        timer = setTimeout(close, 50 * 60000);
        ready.resolve();
      } else {
        check(type === 1);
        changed();
      }
    } else {
      const finish = pending.get(id);
      check(lane === 2 && finish && (type === 2 || type === 3));
      if (type === 2) finish(fields(body.get(1)));
      else finish(undefined, new ReadError(Number(body.get(1))));
    }
    send(1, 6, 0, tuple(lane, id, length));
  }

  signal.addEventListener("abort", close, { once: true });
  ws.addEventListener("close", close);
  ws.addEventListener("error", close);
  const open = () => {
    if (ws.protocol !== "pwragent-fed.v3") return close();
    ws.send(handshake.init);
  };
  ws.addEventListener("message", event => {
    const data = (event as MessageEvent).data;
    if (!(data instanceof ArrayBuffer) || data.byteLength > 65559 || ++waiting > 32) return close();
    receiving = receiving.then(() => receive(new Uint8Array(data))).then(() => { waiting--; }).catch(close);
  });
  if ("sign" in pair) open();
  else ws.addEventListener("open", open);
  await ready.promise;
  return {
    close,
    read(method: string, params: Fields) {
      return new Promise<Fields>((resolve, reject) => {
        check(!stopped && pending.size < 8);
        const id = ++stream;
        const timeout = setTimeout(close, 10000);
        pending.set(id, (reply, error) => {
          clearTimeout(timeout);
          pending.delete(id);
          if (reply) resolve(reply);
          else reject(error ?? new Error("Disconnected"));
        });
        try { send(2, 1, id, tuple(method, 10000, params)); } catch { close(); }
      });
    },
  };
}
