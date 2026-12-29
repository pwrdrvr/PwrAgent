import type { MergeLookup } from "../../packages/federation/src/pwf3-client/git";

export type MergeVault = (action: "readMerges" | "writeMerges" | "confirmMerge", data?: string) => Promise<string>;

// Serialize the Keychain read/modify/write across screens. Only an original
// receipt key and hash survive the page, never a dispatch or its typed input.
const queues = new Map<string, Promise<void>>();
export function mergeReceipts(slot: string, vault: MergeVault, owner: string, url: string) {
  const update = (change?: { reserve: MergeLookup } | { clear: string }) => {
    const result = (queues.get(slot) ?? Promise.resolve()).then(async () => {
      const raw = await vault("readMerges");
      const rows = JSON.parse(raw || "[]");
      if (!Array.isArray(rows) || rows.length > 16) throw Error("Invalid receipt list");
      const entries: MergeLookup[] = rows.map(({ tag, owner, requestId, target, payloadHash }) => {
        if (tag !== "git.merge" || !owner || !requestId || !target.url || !target.gitThread.backend || !target.gitThread.threadId
          || !Array.isArray(payloadHash) || payloadHash.length !== 32
          || !payloadHash.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) throw Error("Invalid receipt");
        return { tag, owner, requestId, target, payloadHash: Uint8Array.from(payloadHash) };
      });
      const index = entries.findIndex(entry => entry.owner === owner && entry.target.url === url);
      if (!change) return entries[index];
      if ("reserve" in change) {
        if (index !== -1 || entries.length === 16) throw Error("Check existing receipts");
        entries.push(change.reserve);
      } else {
        if (entries[index]?.requestId !== change.clear) return;
        entries.splice(index, 1);
      }
      await vault("writeMerges", JSON.stringify(entries.map(entry => ({ ...entry, payloadHash: [...entry.payloadHash] }))));
    });
    const done = result.then(() => {}, () => {});
    queues.set(slot, done);
    void done.then(() => { if (queues.get(slot) === done) queues.delete(slot); });
    return result;
  };
  return {
    pending: () => update(),
    reserve: (request: MergeLookup) => update({ reserve: request }),
    clear: (request: MergeLookup) => update({ clear: request.requestId }),
  };
}
