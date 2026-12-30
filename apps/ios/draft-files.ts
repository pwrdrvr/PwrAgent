import { phoneScope } from "../../packages/shared/src/contracts/pwf3-phone";
import type { openViewer } from "../../packages/federation/relay/viewer";
import { stageTurnFiles } from "../../packages/federation/src/pwf3-client/turn-attachments";
import type { Asset } from "../../packages/federation/src/pwf3-client/resources";
import { imageBytes, type DraftImages } from "./images";
import type { Computer, Thread } from "./dashboard";
import type { RemoteOwner } from "./gateway";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
export function canAttach(session: Viewer | undefined, remote: string | undefined, owner: RemoteOwner | undefined) {
  return !!session && (session.scopes & 7) === 7 && !!(session.services & Number(phoneScope.attachments))
    && (!remote || !!((owner?.services ?? 0) & Number(phoneScope.attachments)));
}

type Reservation = { device: string; gateway: string; asset: Asset };
const drafts = new WeakMap<DraftImages, Map<string, Reservation>>();
const staged = new WeakMap<object, Asset[]>();

/** The phone persists source bytes in the draft vault, never authority to
 * redeem a stage. Keep a pending transfer only across a live retry. */
export function draftFiles(draft: DraftImages, host: Computer, thread: Thread) {
  const { device, id: gateway } = host;
  const { remote, id: threadId, backend } = thread;
  const target = { threadId, backend };
  const owner = remote ?? gateway;
  let reservations = drafts.get(draft);
  if (!reservations) drafts.set(draft, reservations = new Map());
  const records = reservations;
  const get = (id: string) => {
    const entry = records.get(id);
    if (!entry) return;
    const { asset } = entry;
    if (device !== entry.device || gateway !== entry.gateway || owner !== asset.ref.owner
      || threadId !== asset.target.threadId || backend !== asset.target.backend) throw Error("Draft destination changed");
    return asset;
  };
  return {
    remove(session: Viewer | undefined, id: string) {
      const entry = records.get(id);
      if (!entry) return;
      records.delete(id);
      if (session && host.device === device && entry.device === device && entry.gateway === gateway && entry.asset.ref.owner === owner) {
        void session.attachments(remote).release(entry.asset).catch(() => {});
      }
    },
    async stage(session: Viewer, signal: AbortSignal, active: () => boolean) {
      const writer = session.attachments(remote);
      const shots = draft.list.slice();
      const current = () => active() && !signal.aborted && host.device === device
        && shots.length === draft.count && shots.every((shot, i) => shot === draft.list[i]);
      const sent = shots.map(() => 0);
      const files = shots.map(({ id, bytes, stored }, i) => {
        if (!stored || !bytes || stored.size !== bytes.length) throw Error("Incomplete attachment");
        const previous = get(id);
        const name = stored.name ?? (stored.type === "image/png" ? "photo.png" : "photo.jpg");
        return { name, bytes, expectedDigest: imageBytes(stored.digest), mediaType: stored.type, signal, previous,
          progress(consumed: number) {
            if (!current()) return;
            sent[i] = consumed / stored.size;
            draft.progress(sent);
          },
          pending(asset: Asset) { if (current()) records.set(id, { device, gateway, asset }); },
        };
      });
      try {
        return await stageTurnFiles(writer, owner, target, files, current);
      } catch (error) {
        if (signal.aborted) for (const { id } of shots) this.remove(session, id);
        throw error;
      }
    },
    /** Transfer ownership before clearing a held draft. A second viewer may
     * need to rebind committed resources when its screen has just closed. */
    held(item: object, assets: Asset[]) {
      staged.set(item, assets);
      records.clear();
    },
  };
}

export async function confirmFiles(item: { thread: Thread }, session: Viewer) {
  const assets = staged.get(item);
  if (!assets) return;
  const { id: threadId, backend, remote } = item.thread;
  const port = session.attachments(remote);
  const signal = AbortSignal.timeout(15000);
  for (const asset of assets) await port.confirm({ backend, threadId }, asset, signal);
}
