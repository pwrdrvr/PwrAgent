import { PWF3_REKEY_RECORDS } from "@pwragent/shared/contracts/pwf3";
import { createCipheriv, createDecipheriv, createHmac } from "node:crypto";
import { type Bytes, check, fixed, join, lp, u64 } from "./errors";

export function seal(key: Bytes, nonce: Bytes, aad: Bytes, data: Bytes) {
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  return join(cipher.update(data), cipher.final(), cipher.getAuthTag());
}

export function open(key: Bytes, nonce: Bytes, aad: Bytes, data: Bytes) {
  check(data.length >= 16);
  const cipher = createDecipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  cipher.setAuthTag(data.subarray(-16));
  const plaintext = cipher.update(data.subarray(0, -16));
  try {
    cipher.final();
    return plaintext;
  } catch (error) {
    plaintext.fill(0);
    throw error;
  }
}

const ceiling = 2 ** 32;
const mask = (1n << 128n) - 1n;

export function updateDue(count: number, elapsedMs: number) {
  check(Number.isSafeInteger(count) && count >= 0 && count < ceiling, "record ceiling");
  return count >= PWF3_REKEY_RECORDS || elapsedMs >= 3600000;
}

// One instance owns one directional key. Sender supplies the encoded Lane 1
// KEY_UPDATE frame. Receiver rotates only after authenticating that frame.
export class RecordCipher {
  private epoch = 0;
  private count = 0;
  private high = -1;
  private seen = 0n;
  private started: number;
  private closed = false;
  private key: Buffer;

  constructor(key: Bytes, private readonly direction: "send" | "receive",
    private readonly now: () => number = Date.now) {
    this.key = Buffer.from(fixed(key));
    this.started = now();
  }

  zeroize() {
    this.key.fill(0);
    this.closed = true;
  }

  private rotate() {
    check(!this.closed);
    const next = (this.epoch + 1) & 255;
    const key = createHmac("sha256", this.key).update("PWF3-rekey-v3\0")
      .update(Buffer.from([next, 1])).digest();
    this.key.fill(0);
    this.key = key;
    this.epoch = next;
    this.count = 0;
    this.high = -1;
    this.seen = 0n;
    this.started = this.now();
  }

  acceptKeyUpdate() {
    check(this.direction === "receive" && this.high >= 0);
    this.rotate();
  }

  send(data: Bytes, updateFrame?: Bytes) {
    check(!this.closed && this.direction === "send");
    check(data.length > 0 && data.length <= 65535, "record size");
    const records = [];
    if (updateDue(this.count, this.now() - this.started)) {
      check(updateFrame && updateFrame.length > 0 && updateFrame.length <= 65535, "KEY_UPDATE required");
      records.push(this.encrypt(updateFrame));
      this.rotate();
    }
    records.push(this.encrypt(data));
    return records;
  }

  private encrypt(data: Bytes) {
    const counter = u64(BigInt(this.count++));
    const body = seal(this.key, join(Buffer.alloc(4), counter),
      join(Buffer.from([this.epoch]), counter), data);
    return join(counter, body);
  }

  receive(record: Bytes) {
    check(!this.closed && this.direction === "receive");
    check(record.length >= 25 && record.length <= 65559, "record size");
    const counter = record.subarray(0, 8);
    const n = Number(Buffer.from(counter).readBigUInt64BE());
    check(n < ceiling, "record ceiling");
    const delta = n - this.high;
    check(delta > -128 && (delta > 0 || !(this.seen & (1n << BigInt(-delta)))), "replay");
    const result = open(this.key, join(Buffer.alloc(4), counter),
      join(Buffer.from([this.epoch]), counter), record.subarray(8));
    if (delta > 0) {
      this.seen = ((this.seen << BigInt(Math.min(delta, 128))) & mask) | 1n;
      this.high = n;
    } else {
      this.seen |= 1n << BigInt(-delta);
    }
    return result;
  }

  receiveSized(counter: bigint, frame: Bytes) {
    check(frame.length >= 19 && frame.length <= 65553);
    check(Buffer.from(frame.subarray(0, 2)).readUInt16BE() === frame.length - 18);
    return this.receive(join(u64(counter), frame.subarray(2)));
  }
}

// For transports carrying the authenticated counter separately.
export function sizedRecord(record: Bytes) {
  check(record.length >= 25 && record.length <= 65559);
  return { counter: Buffer.from(record.subarray(0, 8)).readBigUInt64BE(),
    frame: join(lp(record.subarray(8, -16)), record.subarray(-16)) };
}
