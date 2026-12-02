import fs from "node:fs";

const WAL_HEADER_BYTES = 32;
const FRAME_HEADER_BYTES = 24;
const WAL_FORMAT_VERSION = 3007000;

export type SqliteWalWrites = {
  walBytes: number;
  walCommits: number;
  walFrames: number;
};

const EMPTY: SqliteWalWrites = { walBytes: 0, walCommits: 0, walFrames: 0 };

/**
 * The caller gets SQLite's committed end mark via wal_checkpoint(NOOP).
 * A file's physical length can include stale frames from a previous WAL
 * generation and cache-spill frames beyond that mark.
 *
 * https://sqlite.org/fileformat2.html#walformat
 */
export class SqliteWalSampler {
  private generation: string | undefined;
  private frames = 0;
  private readonly header = Buffer.alloc(WAL_HEADER_BYTES);
  private readonly frame = Buffer.alloc(FRAME_HEADER_BYTES);

  constructor(private readonly walPath: string) {}

  observe(endMark: number, mode: "baseline" | "single" | "multiple"): SqliteWalWrites {
    if (endMark <= 0) {
      this.generation = undefined;
      this.frames = 0;
      return EMPTY;
    }

    // Only open the WAL. Opening and closing SQLite's -shm or main file
    // from this process can drop SQLite's POSIX advisory locks.
    const fd = fs.openSync(this.walPath, "r");
    try {
      if (fs.readSync(fd, this.header, 0, this.header.length, 0) !== this.header.length) {
        throw new Error("Short SQLite WAL header");
      }
      const magic = this.header.readUInt32BE(0);
      const pageSize = this.header.readUInt32BE(8);
      if ((magic !== 0x377f0682 && magic !== 0x377f0683)
        || this.header.readUInt32BE(4) !== WAL_FORMAT_VERSION
        || pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
        throw new Error("Invalid SQLite WAL header");
      }
      const generation = this.header.toString("hex", 12, 24);
      const reused = generation !== this.generation;
      const start = reused ? 0 : this.frames;
      if (endMark === start) return EMPTY;
      if (endMark < start) throw new Error("SQLite WAL end mark moved back without a reset");

      const frameSize = pageSize + FRAME_HEADER_BYTES;
      let commits = 0;
      // A single statement or transaction has at most one commit. An exec
      // batch can contain several, so inspect each new frame's commit marker.
      const first = mode === "multiple" ? start + 1 : endMark;
      for (let index = first; index <= endMark; index++) {
        const offset = WAL_HEADER_BYTES + (index - 1) * frameSize;
        if (fs.readSync(fd, this.frame, 0, this.frame.length, offset) !== this.frame.length
          || this.frame.readUInt32BE(0) === 0
          || this.frame.readUInt32BE(8) !== this.header.readUInt32BE(16)
          || this.frame.readUInt32BE(12) !== this.header.readUInt32BE(20)) {
          throw new Error("Invalid SQLite WAL frame at the committed end mark");
        }
        if (this.frame.readUInt32BE(4) !== 0) {
          commits++;
        } else if (index === endMark) {
          throw new Error("Missing SQLite WAL commit marker");
        }
      }

      this.generation = generation;
      this.frames = endMark;
      if (mode === "baseline") return EMPTY;
      return {
        walBytes: (reused ? WAL_HEADER_BYTES : 0) + (endMark - start) * frameSize,
        walCommits: commits,
        walFrames: endMark - start,
      };
    } finally {
      fs.closeSync(fd);
    }
  }
}
