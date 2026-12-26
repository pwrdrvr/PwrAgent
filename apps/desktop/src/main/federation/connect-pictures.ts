import { createHash } from "node:crypto";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  connectImagePiece, connectPictureTypes, validatePwf3Request, type PictureCall,
} from "@pwragent/shared/contracts/pwf3-registry";
import { ImageRefusal } from "./connect-images";
import { boundedText } from "./connect-inventory";

export type PictureThread = { backend: string; threadId: string };
/** `reduced` says that a smaller copy was made, so the original shows more. */
export type PictureFile = { bytes: Buffer; mediaType: string; reduced?: boolean };

/** This computer's transcript images, under the rules its own window follows. */
export interface ConnectPicturesPort {
  /** These messages with an address and a size for each picture that can be read. */
  describe(thread: PictureThread, messages: AppServerThreadMessage[]): Promise<AppServerThreadMessage[]>;
  /** The bytes behind one such address, or a failure when this thread may not show it. */
  read(thread: PictureThread, url: string, preview: boolean): Promise<PictureFile>;
}

type Prepared = { file: Promise<PictureFile & { digest: Buffer }>; bytes: number; usedAt: number };

/** Addresses are short. This covers far more messages than phones have open. */
const MAX_ADDRESSES = 4096, MAX_ADDRESS_LENGTH = 4096;
/** Pictures that phones are part way through, kept so that every piece is of the same bytes. */
const MAX_PREPARED_BYTES = 64 * 1024 * 1024;
const IDLE_MS = 60_000;

const pictureRef = (thread: PictureThread, message: string, url: string) =>
  createHash("sha256").update(JSON.stringify([thread.backend, thread.threadId, message, url])).digest().subarray(0, 16);

/**
 * Pictures in the messages a phone reads (CONNECT v11). A history page names
 * each one with a hash, and only a hash this owner made from its own
 * transcript finds a file. A phone never sends a path or an address.
 */
export class ConnectPictures {
  private readonly addresses = new Map<string, string>();
  private readonly prepared = new Map<string, Prepared>();
  private bytes = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly port: ConnectPicturesPort, private readonly now = Date.now) {}

  /** The pictures of each message on one page, by message ID, as the wire carries them. */
  async list(thread: PictureThread, messages: AppServerThreadMessage[]): Promise<Map<string, Map<number, DetCbor>[]>> {
    const rows = new Map<string, Map<number, DetCbor>[]>();
    // The words matter more than their pictures. Never lose a page over one.
    const described = await this.port.describe(thread, messages).catch(() => messages);
    for (const { id, parts = [] } of described) {
      const pictures = [];
      for (const part of parts) {
        if (part.type !== "image" || pictures.length === 255) continue;
        const ref = pictureRef(thread, id, part.url), name = ref.toString("hex");
        this.addresses.delete(name);
        if (part.url.length <= MAX_ADDRESS_LENGTH) this.addresses.set(name, part.url);
        const measured = [part.width, part.height].every(side => Number.isInteger(side) && side! > 0 && side! <= 0xffffffff);
        pictures.push(tuple(ref, measured ? part.width : undefined, measured ? part.height : undefined,
          part.sourceUrl && Buffer.byteLength(part.sourceUrl) <= MAX_ADDRESS_LENGTH ? part.sourceUrl : undefined,
          boundedText(part.alt ?? "", 160) || undefined));
      }
      if (pictures.length) rows.set(id, pictures);
    }
    for (const name of this.addresses.keys()) {
      if (this.addresses.size <= MAX_ADDRESSES) break;
      this.addresses.delete(name);
    }
    return rows;
  }

  /**
   * Read one piece. `authorize` checks that this caller may read this thread
   * now, and `newest` is the page to look on when this owner has restarted
   * since it named the picture.
   */
  async call(params: DetCbor, authorize: (thread: PictureThread) => Promise<PictureThread>,
    newest: (thread: PictureThread) => Promise<AppServerThreadMessage[]>): Promise<Map<number, DetCbor>> {
    // The session validated this against the registered variant.
    const { thread: asked, message, ref, size, offset } = validatePwf3Request("connect.image", params) as PictureCall;
    const thread = await authorize(asked);
    const missing = () => new ImageRefusal(E.ERR_RESOURCE_NOT_FOUND, "This image is no longer on that computer.");
    const name = Buffer.from(ref).toString("hex");
    if (!this.addresses.has(name)) await this.list(thread, await newest(thread));
    const url = this.addresses.get(name);
    // The hash covers the thread. A name from another thread finds nothing here.
    if (!url || !pictureRef(thread, message, url).equals(ref)) throw missing();
    const file = await this.prepare(name + "/" + size, () => this.port.read(thread, url, size === "preview"))
      .catch(() => { throw missing(); });
    // Access can end while the file is read or scaled.
    await authorize(asked);
    if (offset >= file.bytes.length) throw new ImageRefusal(E.ERR_INVALID_REQUEST, "This image changed. Try again.");
    return tuple(file.digest, file.mediaType, file.bytes.length,
      file.bytes.subarray(offset, offset + connectImagePiece), file.reduced || undefined);
  }

  private prepare(name: string, read: () => Promise<PictureFile>) {
    const held = this.prepared.get(name);
    if (held) {
      held.usedAt = this.now();
      this.prepared.delete(name);
      this.prepared.set(name, held);
      return held.file;
    }
    const entry: Prepared = { bytes: 0, usedAt: this.now(), file: read().then(file => {
      if (!connectPictureTypes.has(file.mediaType) || !file.bytes.length) throw new Error("Unsupported picture");
      if (this.prepared.get(name) === entry) {
        entry.bytes = file.bytes.length;
        this.bytes += entry.bytes;
        this.makeRoom(name);
      }
      return { ...file, digest: createHash("sha256").update(file.bytes).digest() };
    }) };
    this.prepared.set(name, entry);
    // A file that could not be read may be readable on the next attempt.
    entry.file.catch(() => { if (this.prepared.get(name) === entry) this.drop(name); });
    this.timer ??= setInterval(() => this.reap(), IDLE_MS).unref();
    return entry.file;
  }

  // Oldest first, but never the one being read now, whatever its size.
  private makeRoom(current: string) {
    for (const [name, { bytes }] of this.prepared) {
      if (this.bytes <= MAX_PREPARED_BYTES) return;
      if (bytes && name !== current) this.drop(name);
    }
  }

  private drop(name: string) {
    const entry = this.prepared.get(name);
    if (!entry) return;
    this.prepared.delete(name);
    this.bytes -= entry.bytes;
    if (this.prepared.size) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private reap() {
    for (const [name, { usedAt }] of this.prepared) if (this.now() - usedAt > IDLE_MS) this.drop(name);
  }

  dispose() {
    for (const name of this.prepared.keys()) this.drop(name);
    this.addresses.clear();
  }
}
