import type {
  AppServerThreadMessage,
  AppServerThreadMessagePart,
} from "@pwragent/shared/contracts/normalized-app-server";

function hasThreadMessageImages(
  message: Pick<AppServerThreadMessage, "parts">
): boolean {
  return threadMessageImageUrls(message).length > 0;
}

function threadMessageImageUrls(
  message: Pick<AppServerThreadMessage, "parts">
): string[] {
  return (
    message.parts
      ?.filter((part): part is Extract<AppServerThreadMessagePart, { type: "image" }> =>
        part.type === "image"
      )
      .map((part) => part.url) ?? []
  );
}

function imageUrlsMatch(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((url, index) => url === right[index]);
}

function imageUrlsAreRawEventMirror(left: string[], right: string[]): boolean {
  if (left.length === 0 || left.length !== right.length) {
    return false;
  }

  const leftDataUrls = left.every((url) => url.startsWith("data:image/"));
  const rightDataUrls = right.every((url) => url.startsWith("data:image/"));
  const leftFileUrls = left.every((url) => url.startsWith("file://"));
  const rightFileUrls = right.every((url) => url.startsWith("file://"));

  return (leftDataUrls && rightFileUrls) || (leftFileUrls && rightDataUrls);
}

function messageTimestampsAreWithin(
  left: AppServerThreadMessage,
  right: AppServerThreadMessage,
  windowMs: number
): boolean {
  if (typeof left.createdAt !== "number" || typeof right.createdAt !== "number") {
    return false;
  }

  return Math.abs(left.createdAt - right.createdAt) <= windowMs;
}

function messagesAreNearDuplicateImagePrompts(
  left: AppServerThreadMessage,
  right: AppServerThreadMessage
): boolean {
  if (left.role !== right.role || left.text !== right.text) {
    return false;
  }

  const leftImageUrls = threadMessageImageUrls(left);
  const rightImageUrls = threadMessageImageUrls(right);
  const leftHasImages = leftImageUrls.length > 0;
  const rightHasImages = rightImageUrls.length > 0;

  if (!leftHasImages && !rightHasImages) {
    if (left.role !== "assistant") {
      return false;
    }

    if (typeof left.createdAt !== "number" || typeof right.createdAt !== "number") {
      return true;
    }

    return messageTimestampsAreWithin(left, right, 1_000);
  }

  if (leftHasImages && rightHasImages) {
    if (imageUrlsMatch(leftImageUrls, rightImageUrls)) {
      return (
        typeof left.createdAt !== "number" ||
        typeof right.createdAt !== "number" ||
        messageTimestampsAreWithin(left, right, 1_000)
      );
    }

    return (
      imageUrlsAreRawEventMirror(leftImageUrls, rightImageUrls) &&
      messageTimestampsAreWithin(left, right, 100)
    );
  }

  if (typeof left.createdAt !== "number" || typeof right.createdAt !== "number") {
    return true;
  }

  return messageTimestampsAreWithin(left, right, 1_000);
}

/** Text and timestamp matching is only for mirrors in old event envelopes. */
export class ReplayConversationMessages {
  readonly messages: AppServerThreadMessage[] = [];
  private readonly byText = new Map<string, { indices: number[]; legacy: Set<number> }>();

  append(message: AppServerThreadMessage, protocolItem: boolean): void {
    const key = `${message.role}:${message.text}`;
    let bucket = this.byText.get(key);
    if (!bucket) {
      bucket = { indices: [], legacy: new Set() };
      this.byText.set(key, bucket);
    }
    for (const index of protocolItem ? bucket.legacy : bucket.indices) {
      const previous = this.messages[index]!;
      if (!messagesAreNearDuplicateImagePrompts(previous, message)) continue;
      if (protocolItem) {
        // Promote the legacy echo to the provider identity, retaining an image
        // that appeared only on the echo.
        this.messages[index] = !hasThreadMessageImages(message) && hasThreadMessageImages(previous)
          ? { ...message, parts: previous.parts } : message;
        bucket.legacy.delete(index);
      } else if (!hasThreadMessageImages(previous) && hasThreadMessageImages(message)) {
        this.messages[index] = bucket.legacy.has(index) ? message : { ...previous, parts: message.parts };
      }
      return;
    }
    const index = this.messages.length;
    this.messages.push(message);
    bucket.indices.push(index);
    if (!protocolItem) bucket.legacy.add(index);
  }
}
