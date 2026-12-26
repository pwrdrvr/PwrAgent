import { createHash, type Hash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, realpath, rm, statfs, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import type { BulkSource } from "./pwf3-blob-bridge";

export const checkpoint = 1024 * 1024;
export const filePushQuota = 64 * 1024 * checkpoint;
export const filePushLifetime = 24 * 60 * 60 * 1000;

async function readInto(handle: FileHandle, target: Buffer, offset: number) {
  for (let pos = 0; pos < target.length;) {
    const { bytesRead } = await handle.read(target, pos, target.length - pos, offset + pos);
    if (!bytesRead) throw new Error("File changed during transfer.");
    pos += bytesRead;
  }
}

// Bound the number of native hash contexts, even for very large files.
// Exact checkpoints require no I/O. Arbitrary rewinds read at most one
// interval from the same open file, with a single reusable scratch buffer.
export class PrefixDigest {
  private readonly checkpoints: Hash[] = [];
  private readonly interval: number;
  private current = createHash("sha256");
  private proof?: { offset: number; state: Hash };
  private length = 0;

  constructor(size: number) {
    this.interval = Math.max(1, Math.ceil(size / (1024 * checkpoint))) * checkpoint;
  }

  append(bytes: Uint8Array) {
    for (let pos = 0; pos < bytes.length;) {
      const size = Math.min(this.interval - this.length % this.interval, bytes.length - pos);
      this.current.update(bytes.subarray(pos, pos + size));
      pos += size;
      this.length += size;
      if (this.length % this.interval === 0) this.checkpoints.push(this.current.copy());
    }
  }

  async at(source: BulkSource | Buffer, offset: number) {
    if (offset === this.length) return this.current.copy();
    if (offset < 0 || offset > this.length) throw new Error("Invalid resume offset.");
    const index = Math.floor(offset / this.interval);
    let pos = index * this.interval;
    // Repeated reconnects within a sparse interval extend the last proof.
    const prior = this.proof;
    let state: Hash;
    if (prior && prior.offset >= pos && prior.offset <= offset) {
      state = prior.state.copy();
      pos = prior.offset;
    } else {
      state = index ? this.checkpoints[index - 1].copy() : createHash("sha256");
    }
    if (source instanceof Uint8Array) return state.update(source.subarray(pos, offset));
    const scratch = Buffer.allocUnsafe(Math.min(checkpoint, offset - pos));
    while (pos < offset) {
      const bytes = scratch.subarray(0, offset - pos);
      await source.read(bytes, pos);
      state.update(bytes);
      pos += bytes.length;
    }
    this.proof = { offset, state: state.copy() };
    return state;
  }

  rewind(offset: number, state: Hash) {
    this.checkpoints.length = Math.floor(offset / this.interval);
    this.proof = { offset, state: state.copy() };
    this.current = state;
    this.length = offset;
  }

  digest() { return this.current.copy().digest(); }
}

export interface FileSource extends BulkSource {
  digest: Buffer;
  prefix(offset: number): Promise<Buffer>;
}

// resource.prepare authenticates the digest before opening Lane 5.
export async function fileSource(handle: FileHandle, stats: Stats, signal?: AbortSignal): Promise<FileSource> {
  const length = stats.size;
  if (!Number.isSafeInteger(length) || length > filePushQuota) throw new Error("File exceeds transfer quota.");
  const state = new PrefixDigest(length);
  const read = async (target: Buffer, offset: number) => {
    signal?.throwIfAborted();
    await readInto(handle, target, offset);
    if (offset + target.length === length) {
      const after = await handle.stat();
      if (after.size !== length || after.mtimeMs !== stats.mtimeMs || after.ctimeMs !== stats.ctimeMs) {
        throw new Error("File changed during transfer.");
      }
    }
  };
  const scratch = Buffer.allocUnsafe(Math.min(checkpoint, length));
  for (let pos = 0; pos < length; pos += scratch.length) {
    const bytes = scratch.subarray(0, length - pos);
    await read(bytes, pos);
    state.append(bytes);
  }
  return {
    length, read, digest: state.digest(),
    async prefix(offset) { return (await state.at({ length, read }, offset)).digest(); },
  };
}

export type UploadSource = Uint8Array | FileSource;
export function sourceDigest(source: UploadSource) {
  return source instanceof Uint8Array ? createHash("sha256").update(source).digest() : source.digest;
}

// A private directory on the destination volume keeps publication local.
// Reserve unfilled bytes synchronously across concurrent statfs calls.
export class FileStagingPool {
  private reserved = 0;
  private remaining = 0;

  async create(directory: string, length: number) {
    if (!path.isAbsolute(directory) || this.reserved + length > filePushQuota) throw new Error("File push quota exceeded.");
    this.reserved += length;
    this.remaining += length;
    let folder: string | undefined;
    try {
      await mkdir(directory, { recursive: true });
      const root = await realpath(directory);
      const { bavail, bsize } = await statfs(root, { bigint: true });
      if (bavail * bsize < BigInt(this.remaining + 256 * checkpoint)) throw new Error("Insufficient disk space.");
      folder = await mkdtemp(path.join(root, ".pwragent-transfer-"));
      const source = path.join(folder, "data");
      const handle = await open(source, "wx+", 0o600);
      return new FileStage(root, source, length, handle, delta => { this.remaining -= delta; }, () => {
        this.reserved -= length;
      });
    } catch (error) {
      this.reserved -= length;
      this.remaining -= length;
      if (folder) await rm(folder, { recursive: true, force: true });
      throw error;
    }
  }
}

export class FileStage implements BulkSource {
  private written = 0;
  private sealed?: Stats;
  private pending = Promise.resolve();
  private closing?: Promise<void>;

  constructor(readonly root: string, readonly path: string, readonly length: number, private readonly handle: FileHandle,
    private readonly filled: (delta: number) => void, private readonly release: () => void) {}

  read(target: Buffer, offset: number) {
    return readInto(this.handle, target, offset);
  }

  // A disconnect may end a binding during a positional write. A replacement
  // binding must never race that write, even if it rewinds the same range.
  write(bytes: Uint8Array, offset: number) {
    this.pending = this.pending.then(async () => {
      this.sealed = undefined;
      for (let pos = 0; pos < bytes.length;) {
        const { bytesWritten } = await this.handle.write(bytes, pos, bytes.length - pos, offset + pos);
        if (!bytesWritten) throw new Error("Short file push write.");
        pos += bytesWritten;
      }
      const end = offset + bytes.length;
      if (end > this.written) {
        this.filled(end - this.written);
        this.written = end;
      }
    });
    return this.pending;
  }

  async seal() {
    await this.pending;
    const stats = await this.handle.stat();
    if (stats.size !== this.length) throw new Error("Incomplete file push.");
    this.sealed = stats;
  }

  private close() {
    return this.closing ??= this.pending.catch(() => {}).then(() => this.handle.close());
  }

  async verify() {
    // Close before checking the final metadata and publishing. In particular,
    // a writable handle can prevent the no-hard-link rename on Windows.
    await this.close();
    const before = this.sealed;
    const after = await lstat(this.path);
    if (!before || !after.isFile() || before.dev !== after.dev || before.ino !== after.ino
      || before.size !== after.size || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs) {
      throw new Error("File push stage changed.");
    }
  }

  async dispose() {
    try {
      await this.close();
    } finally {
      this.filled(this.length - this.written);
      this.release();
      await rm(path.dirname(this.path), { recursive: true, force: true });
    }
  }
}
