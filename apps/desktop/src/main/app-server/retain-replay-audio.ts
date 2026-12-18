import type { AppServerThreadMessage, AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { storeThreadAsset, type ThreadAssetOwner } from "./thread-assets";
import { MAX_PLAYBACK_BYTES } from "./transcript-audio";

/** Externalize inline clips before applying the transport's page byte budget. */
export async function retainReplayAudio(replay: AppServerThreadReplay, owner: ThreadAssetOwner): Promise<AppServerThreadReplay> {
  const paths = new Map<string, string | undefined>();
  async function retain(url: string): Promise<string | undefined> {
    if (paths.has(url)) return paths.get(url);
    let path: string | undefined;
    const prefix = /^data:audio\/[\w.+-]+;base64,/iu.exec(url);
    if (prefix && url.length - prefix[0].length <= 4 * Math.ceil(MAX_PLAYBACK_BYTES / 3)) {
      const bytes = Buffer.from(url.slice(prefix[0].length), "base64");
      if (bytes.length > 0 && bytes.length <= MAX_PLAYBACK_BYTES) {
        path = await storeThreadAsset(owner, bytes, "audio").catch(() => undefined);
      }
    }
    paths.set(url, path);
    return path;
  }

  async function replaceParts<T extends AppServerThreadMessage>(message: T, first: number): Promise<T> {
    const parts = message.parts!.slice();
    for (let index = first; index < parts.length; index++) {
      const part = parts[index]!;
      if (part.type !== "file" || !part.audio?.url || !/^data:/iu.test(part.audio.url)) continue;
      const path = await retain(part.audio.url);
      parts[index] = { ...part, path, audio: part.audio.fileId ? { fileId: part.audio.fileId } : {} };
    }
    return { ...message, parts };
  }

  // A single clip can occur in both projections. Process them serially so
  // they share one retention operation and only one decoded clip at a time.
  let entries: typeof replay.entries | undefined;
  for (const [index, entry] of replay.entries.entries()) {
    if (entry.type !== "message") continue;
    const first = entry.parts?.findIndex(isInlineAudio) ?? -1;
    if (first === -1) continue;
    entries ??= replay.entries.slice();
    entries[index] = await replaceParts(entry, first);
  }
  let messages: typeof replay.messages | undefined;
  for (const [index, message] of replay.messages.entries()) {
    const first = message.parts?.findIndex(isInlineAudio) ?? -1;
    if (first === -1) continue;
    messages ??= replay.messages.slice();
    messages[index] = await replaceParts(message, first);
  }
  return entries || messages ? { ...replay, entries: entries ?? replay.entries, messages: messages ?? replay.messages } : replay;
}

function isInlineAudio(part: NonNullable<AppServerThreadMessage["parts"]>[number]): boolean {
  return part.type === "file" && Boolean(part.audio?.url && /^data:/iu.test(part.audio.url));
}
