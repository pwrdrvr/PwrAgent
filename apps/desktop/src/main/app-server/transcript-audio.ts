import { open, realpath } from "node:fs/promises";
import path from "node:path";
import {
  checkHostFilePathSafety,
  resolveCanonicalPwragentRoots,
  SAFE_READ_OPEN_FLAGS,
} from "../host-path-safety";
import { isThreadAssetPath, threadAssetRoot } from "./thread-assets";

// The base64 reply must fit in a single 16 MiB Federation frame.
export const MAX_PLAYBACK_BYTES = 8 * 1024 * 1024;

function audioMime(header: Buffer): string | undefined {
  const tag = header.toString("latin1", 0, 4);
  const form = header.toString("latin1", 8, 12);
  if (tag === "RIFF" && form === "WAVE") return "audio/wav";
  if (tag === "FORM" && (form === "AIFF" || form === "AIFC")) return "audio/aiff";
  if (header.readUInt32BE(0) === 0x1a45dfa3 && header.includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))) return "audio/webm";
  if (tag === "fLaC") return "audio/flac";
  if (tag === "OggS") return "audio/ogg";
  if (header[0] === 0xff && (header[1] & 0xf6) === 0xf0) return "audio/aac";
  if (tag.startsWith("ID3") || (header[0] === 0xff && (header[1] & 0xe0) === 0xe0
    && (header[1] & 0x06) !== 0)) return "audio/mpeg";
  return undefined;
}

// Follow ISO BMFF box boundaries to moov/trak/mdia/hdlr. Skip media payloads,
// and bound both nesting depth and the work spent on malformed metadata.
function hasOnlyAudioTracks(bytes: Buffer): boolean {
  const containers = ["moov", "trak", "mdia"];
  let boxesRemaining = 4096;
  let audio = false;
  function scan(start: number, end: number, depth: number): boolean {
    for (let offset = start; offset < end;) {
      if (--boxesRemaining < 0 || end - offset < 8) return false;
      let size = bytes.readUInt32BE(offset);
      const type = bytes.toString("latin1", offset + 4, offset + 8);
      let header = 8;
      if (size === 1) {
        if (end - offset < 16) return false;
        size = Number(bytes.readBigUInt64BE(offset + 8));
        header = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < header || size > end - offset) return false;
      const body = offset + header;
      if (depth < containers.length && type === containers[depth]) {
        if (!scan(body, offset + size, depth + 1)) return false;
      } else if (depth === containers.length && type === "hdlr") {
        if (offset + size - body < 12) return false;
        const handler = bytes.toString("latin1", body + 8, body + 12);
        if (handler === "vide") return false;
        if (handler === "soun") audio = true;
      }
      offset += size;
    }
    return true;
  }
  return scan(0, bytes.length, 0) && audio;
}

export async function readRetainedTranscriptAudio(request: { path: string }): Promise<string> {
  if (typeof request?.path !== "string" || !path.isAbsolute(request.path)) throw new Error("Audio has no retained copy.");
  if (!checkHostFilePathSafety(request.path, { allowProfileAssetSubdirectories: true }).ok) {
    throw new Error("Audio was not retained with this thread.");
  }
  const candidate = path.resolve(request.path);
  if (!isThreadAssetPath(candidate)) throw new Error("Audio was not retained with this thread.");
  const [root, resolved, canonicalPwragentRoots] = await Promise.all([
    realpath(threadAssetRoot()),
    realpath(candidate),
    resolveCanonicalPwragentRoots(),
  ]);
  if (!checkHostFilePathSafety(resolved, { allowProfileAssetSubdirectories: true, canonicalPwragentRoots }).ok) {
    throw new Error("Audio was not retained with this thread.");
  }
  // Only immutable <backend>/<thread>/<digest>/<name> attachments in the active profile.
  const relative = path.relative(root, resolved);
  const segments = relative.split(path.sep);
  if (path.isAbsolute(relative) || segments.length !== 4 || segments[0] === ".." || !/^[a-f0-9]{64}$/u.test(segments[2])) {
    throw new Error("Audio was not retained with this thread.");
  }
  const file = await open(resolved, SAFE_READ_OPEN_FLAGS);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 12 || info.size > MAX_PLAYBACK_BYTES) {
      throw new Error("Audio playback requires a retained clip of at most 8 MiB.");
    }
    const header = Buffer.alloc(Math.min(info.size, 128));
    const first = await file.read(header, 0, header.length, 0);
    const mime = first.bytesRead === header.length ? audioMime(header) : undefined;
    const isMp4 = header.toString("latin1", 4, 8) === "ftyp";
    if (!mime && !isMp4) throw new Error("Unsupported audio format.");
    const bytes = Buffer.allocUnsafe(info.size);
    header.copy(bytes);
    let offset = header.length;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Audio changed during playback preparation.");
      offset += bytesRead;
    }
    if (isMp4 && !hasOnlyAudioTracks(bytes)) throw new Error("Unsupported audio format.");
    return `data:${mime ?? "audio/mp4"};base64,${bytes.toString("base64")}`;
  } finally {
    await file.close();
  }
}
