// Both transports use bounded newline-delimited JSON. No shell is involved.
export function readMessages(stream, limit, onMessage, onError) {
  let parts = [];
  let size = 0;
  let failed = false;
  stream.on("data", (chunk) => {
    if (failed) return;
    try {
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        size += end - start;
        if (size > limit) throw new Error("Protocol message exceeds size limit");
        if (end > start) parts.push(chunk.subarray(start, end));
        if (newline < 0) return;
        start = newline + 1;
        if (!size) continue;
        const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
        parts = [];
        size = 0;
        const message = JSON.parse(line.toString("utf8"));
        if (!message || typeof message !== "object" || Array.isArray(message)) {
          throw new Error("Expected a protocol object");
        }
        onMessage(message);
      }
    } catch (error) {
      parts = [];
      failed = true;
      onError(error);
    }
  });
  stream.on("end", () => {
    parts = [];
    if (!failed && size) onError(new Error("Truncated protocol message"));
  });
}

export const MAX_REQUEST_BYTES = 512 * 1024;
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
