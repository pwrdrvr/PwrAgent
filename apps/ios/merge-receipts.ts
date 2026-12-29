import type { MergeLookup } from "../../packages/federation/src/pwf3-client/git";

export type MergeVault = (action: "readMerges" | "writeMerges" | "confirmMerge", data?: string) => Promise<string>;

// Serialize the Keychain read/modify/write across screens. Only an original
// receipt key and hash survive the page, never a dispatch or its typed input.
const queues = new Map<string, Promise<void>>();
export function mergeReceipts(slot: string, vault: MergeVault) {
  const update = (change?: { reserve: MergeLookup } | { clear: MergeLookup }) => {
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
      if (!change) return entries;
      const key = "reserve" in change ? change.reserve : change.clear;
      const index = entries.findIndex(entry => entry.owner === key.owner && entry.target.url === key.target.url);
      if ("reserve" in change) {
        if (index !== -1 || entries.length === 16) throw Error("Check existing receipts");
        entries.push(change.reserve);
      } else {
        const held = entries[index];
        if (!held || held.requestId !== key.requestId || held.target.gitThread.backend !== key.target.gitThread.backend
          || held.target.gitThread.threadId !== key.target.gitThread.threadId
          || !held.payloadHash.every((byte, i) => byte === key.payloadHash[i])) return entries;
        entries.splice(index, 1);
      }
      await vault("writeMerges", JSON.stringify(entries.map(entry => ({ ...entry, payloadHash: [...entry.payloadHash] }))));
      return entries;
    });
    const done = result.then(() => {}, () => {});
    queues.set(slot, done);
    void done.then(() => { if (queues.get(slot) === done) queues.delete(slot); });
    return result;
  };
  return {
    list: () => update(),
    pending: async (owner: string, url: string) => (await update()).find(entry => entry.owner === owner && entry.target.url === url),
    reserve: (request: MergeLookup) => update({ reserve: request }),
    clear: (request: MergeLookup) => update({ clear: request }),
  };
}
