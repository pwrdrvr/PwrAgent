import { array, bool, integer, literal as lit, enumeration as one, optional as opt, struct as row, text, type Infer } from "./pwf3-schema";

const id = text(512, 1);
const model = row({ model: opt(id), effort: opt(id) });
export const phoneSettingsMarker = row({ expectedRevision: id, confirmFullAccess: opt(lit(true)), option: opt(id) });
export const threadSettingsRequest = row({ owner: id, thread: row({ threadId: id, backend: id }) });
export const threadSettingsSnapshot = row({
  owner: id,
  thread: row({ threadId: id, backend: id }),
  backendLabel: text(100, 1),
  writable: bool,
  reason: opt(text(400, 1)),
  turnId: opt(id),
  queuedMessages: bool,
  model: row({
    revision: id,
    saved: model,
    effective: opt(model),
    next: model,
    unavailable: bool,
    speed: one("standard", "fast", "ultrafast"),
    models: array(row({ id, label: opt(text(100, 1)), group: opt(text(100, 1)),
      effort: opt(id), efforts: array(id, 16), speeds: array(one("standard", "fast", "ultrafast"), 3) }), 100),
    more: integer(0, 0xffffffff),
    pending: bool,
  }),
  access: opt(row({
    revision: id,
    applied: id,
    queued: opt(id),
    editable: bool,
    options: array(row({ value: id, label: text(100, 1), fullAccess: bool,
      timing: one("now", "boundary"), available: bool, mode: one("default", "auto", "full-access") }), 32),
  })),
});
export type ThreadSettingsRequest = Infer<typeof threadSettingsRequest>;
export type ThreadSettingsSnapshot = Infer<typeof threadSettingsSnapshot>;
