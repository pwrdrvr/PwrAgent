// Fetch bodies expose decoded bytes. Content-Length can only reject early,
// never establish that the decoded payload fits.
export async function readAttachmentResponse(
  response: Response,
  maxBytes: number,
  errors: { http: string; limit: string },
): Promise<Uint8Array> {
  if (
    !response.ok
    || !Number.isSafeInteger(maxBytes)
    || maxBytes < 0
    || Number(response.headers.get("content-length")) > maxBytes
  ) {
    // Cancellation closes the stream synchronously. Transport cleanup may stall.
    void response.body?.cancel().catch(() => {});
    throw new Error(response.ok ? errors.limit : errors.http);
  }
  if (!response.body) return new Uint8Array();

  // Grow geometrically so tiny chunks cannot accumulate unbounded object
  // overhead or retain large backing buffers through small views.
  let data = new Uint8Array();
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const next = size + value.byteLength;
      if (next > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error(errors.limit);
      }
      if (next > data.byteLength) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(next, data.byteLength * 2)));
        grown.set(data);
        data = grown;
      }
      data.set(value, size);
      size = next;
    }
  } finally {
    reader.releaseLock();
  }
  return size === data.byteLength ? data : data.slice(0, size);
}
