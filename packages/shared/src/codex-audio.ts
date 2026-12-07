import type { AppServerThreadFilePart } from "./contracts/normalized-app-server";

/** Known audio attachments without a declared MIME type (e.g. picker paths). */
export function isAudioAttachment(name: string, mimeType?: string): boolean {
  return mimeType && mimeType !== "application/octet-stream"
    ? mimeType.toLowerCase().startsWith("audio/")
    : /\.(?:aac|aif|aiff|flac|m4a|mp3|oga|ogg|opus|wav)$/iu.test(name);
}

export function codexAudioAttachmentLabel(name: string, mimeType: string | undefined, supportsAudio: boolean | undefined): string {
  if (!isAudioAttachment(name, mimeType)) return "";
  return supportsAudio ? " · Audio input" : " · File reference (audio input unavailable)";
}

/** Keep native inputs recognizable even when only the provider can resolve their bytes. */
export function codexAudioFilePart(record: Record<string, unknown>): AppServerThreadFilePart | undefined {
  if (record.type !== "audio" && record.type !== "localAudio" && record.type !== "input_audio") return undefined;
  const path = record.type === "localAudio" && typeof record.path === "string" ? record.path : undefined;
  const url = record.url ?? record.audio_url;
  const fileId = record.fileId ?? record.file_id;
  const name = typeof record.name === "string" && record.name.trim()
    ? record.name : path?.split(/[\\/]/u).pop() || "Audio attachment";
  return {
    type: "file", name, ...(path ? { path } : {}),
    audio: {
      ...(typeof fileId === "string" && fileId ? { fileId } : {}),
      ...(typeof url === "string" && url ? { url } : {}),
    },
  };
}
