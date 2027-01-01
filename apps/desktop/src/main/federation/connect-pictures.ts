import { createHash } from "node:crypto";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  connectImagePiece, connectPictureTypes, validatePwf3Request, type FileCall, type PictureCall,
} from "@pwragent/shared/contracts/pwf3-registry";
import { firstPartId, type HistoryPicture } from "./connect-history";
import { ImageRefusal } from "./connect-images";
import { boundedText } from "./connect-inventory";
import { repliesLink, UNREADABLE } from "./connect-reply-files";

export type PictureThread = { backend: string; threadId: string };
/** `reduced` says that a smaller copy was made, so the original shows more. */
export type PictureFile = { bytes: Buffer; mediaType: string; reduced?: boolean };

/** This computer's transcript images, under the rules its own window follows. */
export interface ConnectPicturesPort {
  /** These messages with an address and a size for each picture that can be read. */
  describe(thread: PictureThread, messages: AppServerThreadMessage[]): Promise<AppServerThreadMessage[]>;
  /** The bytes behind one such address, or a failure when this thread may not show it. */
  read(thread: PictureThread, url: string, preview: boolean): Promise<PictureFile>;
  /** The file that a reply in this thread links. An `ImageRefusal` says why not. */
  file?: (thread: PictureThread, path: string) => Promise<Buffer>;
}

/** The replies of a thread, newest first, read only as far as someone looks. */
export type Replies = (thread: PictureThread) => AsyncIterable<Pick<AppServerThreadMessage, "role" | "text" | "parts">[]>;

type Prepared = { file: Promise<PictureFile & { digest: Buffer }>; bytes: number; usedAt: number };

/** Addresses are short. This covers far more messages than phones have open. */
const MAX_ADDRESSES = 4096, MAX_ADDRESS_LENGTH = 4096;
/** Links already found in a reply, so that only the first piece of a file looks for one. */
const MAX_LINKED = 256;
/** Pictures that phones are part way through, kept so that every piece is of the same bytes. */
const MAX_PREPARED_BYTES = 64 * 1024 * 1024;
const IDLE_MS = 60_000;
/** The pictures of one message, beside the longest text that a page puts in the same frame. */
const MAX_ROW_BYTES = 12 * 1024;
/** What a picture takes without its address and description. All 255 of a message fit. */
const ROW_BYTES = 40;

const pictureRef = (thread: PictureThread, message: string, url: string) =>
  createHash("sha256").update(JSON.stringify([thread.backend, thread.threadId, message, url])).digest().subarray(0, 16);

/**
 * Pictures in the messages a phone reads (CONNECT v13). A history page names
 * each one with a hash, and only a hash this owner made from its own
 * transcript finds a file. A phone never sends a path or an address.
 */
export class ConnectPictures {
  private readonly addresses = new Map<string, { url: string; source?: string }>();
  private readonly linked = new Set<string>();
  private readonly prepared = new Map<string, Prepared>();
  private bytes = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly port: ConnectPicturesPort, private readonly now = Date.now) {}

  /** The pictures of each message, by message ID. A page can keep these: they hold no address. */
  async list(thread: PictureThread, messages: AppServerThreadMessage[]): Promise<Map<string, HistoryPicture[]>> {
    const rows = new Map<string, HistoryPicture[]>();
    // The words matter more than their pictures. Never lose a page over one.
    const described = await this.port.describe(thread, messages).catch(() => messages);
    for (const { id, parts = [] } of described) {
      const pictures: HistoryPicture[] = [];
      for (const part of parts) {
        if (part.type !== "image" || pictures.length === 255) continue;
        const ref = pictureRef(thread, firstPartId(id), part.url), name = ref.toString("hex");
        this.addresses.delete(name);
        if (part.url.length <= MAX_ADDRESS_LENGTH) {
          this.addresses.set(name, { url: part.url,
            source: part.sourceUrl && Buffer.byteLength(part.sourceUrl) <= MAX_ADDRESS_LENGTH ? part.sourceUrl : undefined });
        }
        const measured = [part.width, part.height].every(side => Number.isInteger(side) && side! > 0 && side! <= 0xffffffff);
        pictures.push({ ref, ...(measured && { width: part.width, height: part.height }),
          alt: boundedText(part.alt ?? "", 160) || undefined });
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
   * These pictures as the wire carries them. Every picture is there. One whose
   * address or description does not fit goes without it.
   */
  rows(pictures: HistoryPicture[]) {
    let bytes = pictures.length * ROW_BYTES;
    const fits = (text: string | undefined) => {
      const size = text ? Buffer.byteLength(text) + 4 : 0;
      if (!size || bytes + size > MAX_ROW_BYTES) return undefined;
      bytes += size;
      return text;
    };
    const rows = pictures.map(({ ref, width, height, alt }) => tuple(ref, width, height,
      fits(this.addresses.get(Buffer.from(ref).toString("hex"))?.source), fits(alt)));
    return { rows, bytes };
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
    const url = this.addresses.get(name)?.url;
    // The hash covers the thread. A name from another thread finds nothing here.
    if (!url || !pictureRef(thread, message, url).equals(ref)) throw missing();
    const file = await this.prepare(name + "/" + size, async () => {
      const picture = await this.port.read(thread, url, size === "preview");
      if (!connectPictureTypes.has(picture.mediaType)) throw new Error("Unsupported picture");
      return picture;
    })
      .catch(() => { throw missing(); });
    // Access can end while the file is read or scaled.
    await authorize(asked);
    if (offset >= file.bytes.length) throw new ImageRefusal(E.ERR_INVALID_REQUEST, "This image changed. Try again.");
    return tuple(file.digest, file.mediaType, file.bytes.length,
      file.bytes.subarray(offset, offset + connectImagePiece), file.reduced || undefined);
  }

  /**
   * Read one piece of a file that a reply links (CONNECT v28). The phone sends
   * the link. It opens nothing until this owner finds the same link in an
   * assistant's reply in this thread.
   */
  async callFile(params: DetCbor, authorize: (thread: PictureThread) => Promise<PictureThread>,
    replies: Replies): Promise<Map<number, DetCbor>> {
    const { thread: asked, path, offset } = validatePwf3Request("connect.image", params) as FileCall;
    const thread = await authorize(asked), { file: open } = this.port;
    const name = "file/" + JSON.stringify([thread.backend, thread.threadId, path]);
    if (!open || !(this.linked.has(name) || await this.findLink(name, replies(thread), path))) {
      throw new ImageRefusal(E.ERR_RESOURCE_NOT_FOUND, "Its link wasn’t found in this thread. Open it on the computer.");
    }
    const { bytes, digest } = await this.prepare(name, async () => ({ bytes: await open(thread, path), mediaType: "" }))
      .catch((error: unknown) => {
        // Any other reason would name a path on this computer.
        throw error instanceof ImageRefusal ? error
          : new ImageRefusal(E.ERR_RESOURCE_NOT_FOUND, UNREADABLE);
      });
    // Access can end while the replies or the file are read.
    await authorize(asked);
    if (offset >= bytes.length) throw new ImageRefusal(E.ERR_INVALID_REQUEST, "This file changed. Try again.");
    return tuple(digest, bytes.length, bytes.subarray(offset, offset + connectImagePiece));
  }

  private async findLink(name: string, replies: ReturnType<Replies>, path: string) {
    for await (const messages of replies) {
      if (!repliesLink(messages, path)) continue;
      this.linked.add(name);
      for (const oldest of this.linked) {
        if (this.linked.size <= MAX_LINKED) break;
        this.linked.delete(oldest);
      }
      return true;
    }
    return false;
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
      if (!file.bytes.length) throw new Error("Empty file");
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
    this.linked.clear();
  }
}
