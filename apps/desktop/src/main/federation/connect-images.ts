import { createHash } from "node:crypto";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { AppServerLocalImageInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  connectImagePiece, maxConnectImageBytes, maxConnectImages, validatePwf3Request, type ConnectImageType, type ImageCall,
} from "@pwragent/shared/contracts/pwf3-registry";
import { readImageDimensions } from "../image-dimensions";

export type ConnectImageDestination = { backend: string; threadId?: string; model?: string };

/** This computer's models and its storage for a turn's attachments. */
export interface ConnectImagesPort {
  /** Why this destination cannot take images, as a sentence. Nothing when it can. */
  refusal(destination: ConnectImageDestination): Promise<string | undefined>;
  /** Decode one image, fit it to the provider's budget and store it for a turn. */
  stage(bytes: Buffer, type: ConnectImageType): Promise<AppServerLocalImageInputItem>;
}

/** A refusal whose reason the person should read. The turn was not accepted. */
export class ImageRefusal extends Error {
  constructor(readonly code: E, message: string) { super(message); }
}

export type TurnImage = { digest: Uint8Array; type: ConnectImageType };
type Upload = { caller: string; data: Buffer; type: ConnectImageType; pieces: Set<number>; complete: boolean; usedAt: number; spent: boolean };

const MAX_CALLER_BYTES = maxConnectImages * maxConnectImageBytes;
/** What every phone together may hold here before their turns arrive. */
const MAX_BYTES = 3 * MAX_CALLER_BYTES;
/** Tiny images reach no byte limit. A few messages' worth is plenty. */
const MAX_CALLER_UPLOADS = 4 * maxConnectImages;
const IDLE_MS = 10 * 60_000;
/** A header can promise far more pixels than its bytes. Decode none of those. */
const MAX_PIXELS = 50_000_000;

/** Apply the same pixel, media and decoding rules after either transfer. */
export async function stagePhoneImage(port: ConnectImagesPort, data: Buffer, type: ConnectImageType, authorize?: () => void) {
  const unreadable = () => new ImageRefusal(E.ERR_INVALID_REQUEST, "An image could not be read on that computer. Remove it and send again.");
  const mark = type === "image/png" ? [0x89, 0x50, 0x4e, 0x47] : [0xff, 0xd8, 0xff];
  if (!mark.every((byte, i) => data[i] === byte)) throw unreadable();
  const dimensions = await readImageDimensions(async (offset, length) => data.subarray(offset, offset + length));
  if (!dimensions || dimensions.width * dimensions.height > MAX_PIXELS) throw unreadable();
  authorize?.();
  try { return await port.stage(data, type); }
  catch { throw unreadable(); }
}

const key = (caller: string, digest: Uint8Array) => caller + "/" + Buffer.from(digest).toString("hex");

/**
 * Images phones sent ahead of their turns (CONNECT v9). They stay in memory
 * under the phone that sent them, and reach the disk only when an authorized
 * turn names them. An image is named by its content, so repeating a piece or
 * a whole upload after a lost answer changes nothing.
 */
export class ConnectImages {
  private readonly uploads = new Map<string, Upload>();
  private bytes = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly port: ConnectImagesPort, private readonly now = Date.now) {}

  /** `destination` resolves a thread this caller may write to, or refuses. */
  async call(params: DetCbor, caller: { receipts: string; allows(mask: bigint): boolean },
    destination: (thread: { backend: string; threadId: string }) => Promise<ConnectImageDestination>): Promise<Map<number, DetCbor>> {
    // The session validated this against the registered variant.
    const request = validatePwf3Request("connect.image", params) as ImageCall;
    const authorize = () => { if (!caller.allows(7n)) throw new ImageRefusal(E.ERR_SCOPE_DENIED, "This iPhone cannot send to that computer."); };
    authorize();
    if (request.tag === "put") return tuple(this.put(caller.receipts, request));
    const refusal = await this.port.refusal(request.thread ? await destination(request.thread) : request.launch!);
    authorize();
    return tuple(refusal);
  }

  private put(caller: string, { digest, mediaType: type, length, offset, data }: ImageCall & { tag: "put" }) {
    const name = key(caller, digest);
    let upload = this.uploads.get(name);
    if (upload && (upload.data.length !== length || upload.type !== type)) {
      // The digest decides. A different claim about it replaces the first.
      this.drop(name);
      upload = undefined;
    }
    if (!upload) {
      this.makeRoom(caller, length);
      upload = { caller, data: Buffer.alloc(length), type, pieces: new Set(), complete: false, usedAt: 0, spent: false };
      this.uploads.set(name, upload);
      this.bytes += length;
      this.timer ??= setInterval(() => this.reap(), 60_000).unref();
    }
    upload.usedAt = this.now();
    upload.spent = false;
    if (upload.complete) return true;
    upload.data.set(data, offset);
    upload.pieces.add(offset);
    if (upload.pieces.size < Math.ceil(length / connectImagePiece)) return false;
    if (!createHash("sha256").update(upload.data).digest().equals(digest)) {
      this.drop(name);
      throw new ImageRefusal(E.ERR_INVALID_REQUEST, "An image was damaged on the way. Try again.");
    }
    return upload.complete = true;
  }

  // What a turn already used goes first, then a phone's own abandoned drafts,
  // oldest first. No phone loses an image it still has to send to another.
  private makeRoom(caller: string, length: number) {
    const own = [...this.uploads].filter(([, upload]) => upload.caller === caller)
      .sort(([, a], [, b]) => Number(b.spent) - Number(a.spent) || a.usedAt - b.usedAt);
    let held = own.reduce((total, [, { data }]) => total + data.length, 0), count = own.length;
    for (const [name, { data }] of own) {
      if (held + length <= MAX_CALLER_BYTES && count < MAX_CALLER_UPLOADS) break;
      held -= data.length;
      count--;
      this.drop(name);
    }
    for (const [name, { spent }] of this.uploads) {
      if (this.bytes + length <= MAX_BYTES) return;
      if (spent) this.drop(name);
    }
    if (this.bytes + length > MAX_BYTES) throw new ImageRefusal(E.ERR_OVERLOADED_BUSY, "That computer is busy with other images. Try again soon.");
  }

  has(caller: string, images: readonly TurnImage[]) {
    return images.every(({ digest }) => this.uploads.get(key(caller, digest))?.complete);
  }

  /** Store a turn's images in its order. All of them, or none is used. */
  async stage(caller: string, images: readonly TurnImage[], destination: ConnectImageDestination): Promise<AppServerLocalImageInputItem[]> {
    const refusal = await this.port.refusal(destination);
    if (refusal) throw new ImageRefusal(E.ERR_PROFILE_UNSUPPORTED, refusal);
    const uploads = images.map(({ digest, type }) => {
      const upload = this.uploads.get(key(caller, digest));
      if (!upload?.complete || upload.type !== type) {
        throw new ImageRefusal(E.ERR_RESOURCE_NOT_FOUND, "The images did not all arrive. Send again.");
      }
      return upload;
    });
    // A refused turn used none of them, whichever one was missing.
    for (const upload of uploads) upload.usedAt = this.now();
    const items = [];
    for (const { data, type } of uploads) {
      items.push(await stagePhoneImage(this.port, data, type));
    }
    return items;
  }

  /**
   * A turn has these now. Do not drop them yet: this phone may have been told
   * that one is already here, for another message whose turn is on its way.
   */
  release(caller: string, images: readonly TurnImage[]) {
    for (const { digest } of images) {
      const upload = this.uploads.get(key(caller, digest));
      if (upload) upload.spent = true;
    }
  }

  private drop(name: string) {
    const upload = this.uploads.get(name);
    if (!upload) return;
    this.uploads.delete(name);
    this.bytes -= upload.data.length;
    if (this.uploads.size) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private reap() {
    for (const [name, { usedAt }] of this.uploads) if (this.now() - usedAt > IDLE_MS) this.drop(name);
  }

  dispose() { for (const name of this.uploads.keys()) this.drop(name); }
}
