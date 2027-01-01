import { createHash } from "node:crypto";

export type PhoneTextState = "pending" | "accepted" | "uncertain" | "missing";

/** Call-local receipts never expire or evict. A check never dispatches text. */
export class PhoneTextReceipts {
  private readonly entries = new Map<string, { hash: string; state: PhoneTextState }>();
  private pending = false;

  constructor(private readonly limit = 128) {}

  check(id: string): PhoneTextState { return this.entries.get(id)?.state ?? "missing"; }

  submit(id: string, text: string, context: string, send: () => Promise<void>): PhoneTextState {
    const hash = createHash("sha256").update(JSON.stringify([text, context])).digest("hex");
    const previous = this.entries.get(id);
    if (previous) {
      if (previous.hash !== hash) throw new Error("That message ID belongs to different text or a different thread view.");
      return previous.state;
    }
    if (this.pending) throw new Error("Wait for the previous GPT Live message before sending another.");
    if (this.entries.size >= this.limit) throw new Error("This call has reached its text message limit. Keep talking or end the call.");
    const receipt = { hash, state: "pending" as PhoneTextState };
    this.entries.set(id, receipt);
    this.pending = true;
    // The caller receives pending immediately. Parts stay ordered, and even a
    // partial failure is terminal: repeating the ID can never append again.
    void Promise.resolve().then(send).then(() => { receipt.state = "accepted"; }, () => { receipt.state = "uncertain"; })
      .finally(() => { this.pending = false; });
    return receipt.state;
  }
}
