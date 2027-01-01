import type { ThreadSettingsSnapshot as Snapshot } from "../../packages/shared/src/contracts/pwf3-thread-settings";

export type SettingsGroup = "model" | "access";
export type ModelEdit = { model: string; effort?: string };
type Edit<T> = { value: T; revision: string; conflict: boolean };

/** One selected thread. Reads cannot erase edits or change a request's target. */
export class ThreadSettingsDraft {
  snapshot?: Snapshot;
  model?: Edit<ModelEdit>;
  access?: Edit<string>;
  readonly pending = new Map<SettingsGroup, string>();
  private sequence = 0;

  constructor(readonly owner: string, readonly backend: string, readonly threadId: string) {}

  apply(snapshot: Snapshot, sequence: number): boolean {
    if (snapshot.owner !== this.owner || snapshot.thread.backend !== this.backend || snapshot.thread.threadId !== this.threadId) {
      throw new Error("The computer returned settings for a different thread.");
    }
    if (sequence < this.sequence) return false;
    this.sequence = sequence;
    this.snapshot = snapshot;
    if (!snapshot.writable) { this.model = this.access = undefined; return true; }
    if (this.model && this.model.revision !== snapshot.model.revision) this.model.conflict = true;
    if (this.access && this.access.revision !== snapshot.access?.revision) this.access.conflict = true;
    return true;
  }

  stageModel(value: ModelEdit) {
    if (!this.snapshot?.writable || this.pending.has("model")) return;
    this.model = { value, revision: this.snapshot.model.revision, conflict: this.model?.conflict ?? false };
  }

  stageAccess(value: string) {
    if (!this.snapshot?.writable || !this.snapshot.access?.editable || this.pending.has("access")) return;
    this.access = { value, revision: this.snapshot.access.revision, conflict: this.access?.conflict ?? false };
  }

  resolve(group: SettingsGroup, keep: boolean) {
    const edit = this[group];
    if (!keep) { if (group === "model") this.model = undefined; else this.access = undefined; return; }
    const revision = group === "model" ? this.snapshot?.model.revision : this.snapshot?.access?.revision;
    if (edit && revision) { edit.revision = revision; edit.conflict = false; }
  }

  begin(group: SettingsGroup, requestId: string): boolean {
    const edit = this[group];
    if (!this.snapshot?.writable || !edit || edit.conflict || this.pending.has(group)) return false;
    this.pending.set(group, requestId);
    return true;
  }

  settle(group: SettingsGroup, requestId: string, accepted: boolean): boolean {
    if (this.pending.get(group) !== requestId) return false;
    this.pending.delete(group);
    if (accepted) this.resolve(group, false);
    return true;
  }

  discard() { this.model = this.access = undefined; }
}
