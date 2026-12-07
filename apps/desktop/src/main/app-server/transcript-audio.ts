import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { threadAssetRoot } from "./thread-assets";

// The base64 reply must fit in a single 16 MiB Federation frame.
const MAX_PLAYBACK_BYTES = 8 * 1024 * 1024;

function audioMime(header: Buffer): string | undefined {
  const tag = header.toString("latin1", 0, 4);
  const form = header.toString("latin1", 8, 12);
  if (tag === "RIFF" && form === "WAVE") return "audio/wav";
  if (tag === "FORM" && (form === "AIFF" || form === "AIFC")) return "audio/aiff";
  if (header.readUInt32BE(0) === 0x1a45dfa3 && header.includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))) return "audio/webm";
  if (tag === "fLaC") return "audio/flac";
  if (tag === "OggS") return "audio/ogg";
  if (header.toString("latin1", 4, 8) === "ftyp" && form.startsWith("M4A")) return "audio/mp4";
  if (header[0] === 0xff && (header[1] & 0xf6) === 0xf0) return "audio/aac";
  if (tag.startsWith("ID3") || (header[0] === 0xff && (header[1] & 0xe0) === 0xe0
    && (header[1] & 0x06) !== 0)) return "audio/mpeg";
  return undefined;
}

export async function readRetainedTranscriptAudio(request: { path: string }): Promise<string> {
  if (typeof request?.path !== "string" || !path.isAbsolute(request.path)) throw new Error("Audio has no retained copy.");
  const [root, resolved] = await Promise.all([realpath(threadAssetRoot()), realpath(request.path)]);
  // Only immutable <backend>/<thread>/<digest>/<name> attachments in the active profile.
  const relative = path.relative(root, resolved);
  const segments = relative.split(path.sep);
  if (path.isAbsolute(relative) || segments.length !== 4 || segments[0] === ".." || !/^[a-f0-9]{64}$/u.test(segments[2])) {
    throw new Error("Audio was not retained with this thread.");
  }
  const file = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 12 || info.size > MAX_PLAYBACK_BYTES) {
      throw new Error("Audio playback requires a retained clip of at most 8 MiB.");
    }
    const header = Buffer.alloc(Math.min(info.size, 128));
    const first = await file.read(header, 0, header.length, 0);
    const mime = first.bytesRead === header.length ? audioMime(header) : undefined;
    if (!mime) throw new Error("Unsupported audio format.");
    const bytes = Buffer.allocUnsafe(info.size);
    header.copy(bytes);
    let offset = header.length;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Audio changed during playback preparation.");
      offset += bytesRead;
    }
    return `data:${mime};base64,${bytes.toString("base64")}`;
  } finally {
    await file.close();
  }
}
