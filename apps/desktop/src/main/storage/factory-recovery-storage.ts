import { getAppStateDb } from "../state/app-state";

// The aliases are written in the publication-intent transaction, never after
// sending the push. A new process observing the result head follows the same
// immutable claim even if it won the Auto-fix election on another thread.
export function createFactoryRecoveryStorage(db = getAppStateDb()) {
  const key = (id: string) => "factory_recovery_v1:" + id;
  return {
    read(id: string) {
      const raw = db.getMeta(key(id));
      if (!raw?.startsWith("@")) return raw;
      const source = db.getMeta(key(raw.slice(1)));
      if (!source) throw new Error("Missing Factory recovery receipt.");
      return source;
    },
    replace(id: string, prior: string | undefined, next: string, alias?: string) {
      return db.raw.transaction(() => {
        if (db.getMeta(key(id)) !== prior || (alias && db.getMeta(key(alias)) !== undefined)) return false;
        db.setMeta(key(id), next);
        if (alias) db.setMeta(key(alias), "@" + id);
        return true;
      }).immediate();
    },
  };
}
