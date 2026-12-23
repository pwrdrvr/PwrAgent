import { randomUUID } from "node:crypto";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import type { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, subscriptionReset, type SubscriptionOpen } from "@pwragent/federation/pwf3-transport/subscriptions";
import { WireErrorCode as E, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import { validatePwf3Request } from "@pwragent/shared/contracts/pwf3-registry";
import type { ConnectDashboard } from "./connect-dashboard";
import { DashboardHistory } from "./connect-dashboard-history";

type View = {
  device: string;
  phone?: Session;
  request: CollectionRead;
  binding: NonNullable<ReturnType<ConnectDashboard["binding"]>>;
  history: DashboardHistory;
  dirty: boolean;
  updating?: boolean;
  expires?: number;
  expiry?: NodeJS.Timeout;
  subscription?: { signal: AbortSignal; remove: ReturnType<NativeSubscriptionServer["register"]> };
  opening?: AbortSignal;
};

// One epoch per authenticated device and initial head read. The subscription
// belongs to a Session, but closing that Session releases all of its authority.
export class DashboardStreams {
  private readonly views = new Map<string, View>();
  private readonly consumer = "connect-dashboard:" + randomUUID();
  private interested = new Set<string>();
  private scheduled?: NodeJS.Timeout;
  private draining = false;

  constructor(private readonly aggregate: ConnectDashboard) {}

  // The runtime merges this consumer with desktop interest. Only owners
  // that authorized a page may contribute, and only while a feed is live.
  private syncInterest() {
    const { gateway } = this.aggregate;
    if (!gateway.setEventSubscriptions) return;
    const next = new Set<string>();
    for (const view of this.views.values()) {
      if (!view.subscription || view.subscription.signal.aborted) continue;
      for (const id of view.binding.owners.keys()) {
        if (view.history.includedOwner(id)) next.add(id);
      }
    }
    const added = [...next].filter(id => !this.interested.has(id));
    if (!added.length && next.size === this.interested.size) return;
    this.interested = next;
    gateway.setEventSubscriptions(this.consumer, [...next].map(sourceInstanceId => ({
      sourceInstanceId, eventClasses: ["navigation"], threadSelection: { kind: "all" },
    })));
    // A change may have raced the snapshot and the start of demand.
    // Reconcile once through the same coalesced, authorized read path.
    for (const id of added) this.invalidate(id);
  }

  private drop(view: View, denied = false) {
    if (this.views.get(view.device) !== view) return;
    this.views.delete(view.device);
    clearTimeout(view.expiry);
    view.history.dispose();
    this.aggregate.close(view.history);
    view.subscription?.remove(denied ? E.ERR_SCOPE_DENIED : E.ERR_CURSOR_EXPIRED);
    this.syncInterest();
  }

  dispose() {
    clearTimeout(this.scheduled);
    for (const view of this.views.values()) this.drop(view, true);
  }

  closed(phone: Session) {
    const view = this.views.get(phone.peer!);
    if (!view || view.phone !== phone) return;
    if (phone.closeCode === E.ERR_PEER_REVOKED || phone.closeCode === E.ERR_AUTH_FAILED
      || phone.closeCode === E.ERR_SCOPE_DENIED || !view.history.revision) return this.drop(view, true);
    view.phone = undefined;
    if (view.updating) view.dirty = true;
    view.opening = undefined;
    view.subscription?.remove();
    view.subscription = undefined;
    this.syncInterest();
    view.expires = performance.now() + 90000;
    const timer = view.expiry = setTimeout(() => {
      if (view.expiry === timer) this.drop(view);
    }, 90000).unref();
  }

  refresh() {
    for (const view of this.views.values()) {
      const { gateway } = this.aggregate;
      const valid = view.phone ? this.aggregate.matches(view.phone, view.binding)
        : gateway.local() === view.binding.local
          && gateway.retained?.(view.device, view.binding.grants, view.binding.owners);
      if (!valid) this.drop(view, true);
    }
  }

  async read(phone: Session, request: CollectionRead, signal: AbortSignal, capture: (bytes: Uint8Array) => void) {
    const device = phone.peer;
    const binding = this.aggregate.binding(phone);
    if (!device || !binding) return failure(E.ERR_SCOPE_DENIED);
    const prior = this.views.get(device);
    if (request.cursor) {
      if (!prior || prior.phone !== phone || !this.aggregate.matches(phone, prior.binding)) return failure(E.ERR_CURSOR_EXPIRED);
      const result = await this.aggregate.read(phone, request, signal, capture, prior.history);
      if (!result.ok && result.error.code === E.ERR_SCOPE_DENIED) this.drop(prior, true);
      return result;
    }
    if (this.aggregate.busy) return failure(E.ERR_OVERLOADED_BUSY);
    if (prior) this.drop(prior);
    if (this.views.size >= 8) {
      // Evict only detached views. Resetting a live subscriber here would
      // make it rebuild immediately and displace the next subscriber.
      const oldest = [...this.views.values()].reduce((a, b) =>
        (b.expires ?? Infinity) < (a.expires ?? Infinity) ? b : a);
      if (oldest.expires === undefined) return failure(E.ERR_OVERLOADED_BUSY);
      this.drop(oldest);
    }
    const view: View = { device, phone, request, binding, dirty: false, history: new DashboardHistory() };
    this.views.set(device, view);
    try {
      const result = await this.aggregate.read(phone, request, signal, capture, view.history);
      if (result.ok ? this.views.get(device) === view : result.error.code !== E.ERR_SCOPE_DENIED) return result;
      // The binding changed during this read, so its rows must not leave. It
      // is a refusal only if the phone has no authority now. A computer that
      // came or went leaves the page stale, and the phone may read again.
      return failure(this.aggregate.binding(phone) ? E.ERR_CURSOR_EXPIRED : E.ERR_SCOPE_DENIED);
    } finally {
      if (!view.history.revision) this.drop(view);
    }
  }

  async open(frame: Pwf3Frame, signal: AbortSignal, phone: Session, server: NativeSubscriptionServer) {
    const { subId, resume, topic, scope } = validatePwf3Request("events.subscribe", eventFields(frame)) as SubscriptionOpen;
    const reset = (code: E) => {
      if (!signal.aborted) phone.send(subscriptionReset(subId, code));
    };
    const view = this.views.get(phone.peer!);
    if (!view || !view.history.revision || view.expires !== undefined && view.expires <= performance.now()) {
      return reset(E.ERR_CURSOR_EXPIRED);
    }
    if (view.phone && view.phone !== phone || view.opening || view.subscription) return reset(E.ERR_OVERLOADED_BUSY);
    if (!this.aggregate.matches(phone, view.binding)) {
      this.drop(view, true);
      return reset(E.ERR_SCOPE_DENIED);
    }
    const history = view.history;
    if (!history.affordable(resume)) return reset(E.ERR_CURSOR_EXPIRED);
    view.opening = signal;
    try {
      if (view.dirty || !view.phone && view.binding.owners.size) {
        const code = await this.update(view, phone, signal);
        if (code !== undefined) return reset(code);
      }
      if (signal.aborted || phone.signal.aborted) return;
      if (this.views.get(view.device) !== view || view.expires !== undefined && view.expires <= performance.now()
        || !history.affordable(resume)) return reset(E.ERR_CURSOR_EXPIRED);
      if (!this.aggregate.matches(phone, view.binding)) return reset(E.ERR_SCOPE_DENIED);
      clearTimeout(view.expiry);
      view.expiry = undefined;
      view.expires = undefined;
      view.phone = phone;
      const remove = server.register(view.device, { owner: phone.localId, topic, scope }, {
        get current() { return history.log.current; },
        follow: history.log.follow.bind(history.log),
        authorized: () => view.phone === phone && this.aggregate.matches(phone, view.binding),
      });
      view.subscription = { signal, remove };
      const detach = () => {
        if (view.subscription?.remove !== remove) return;
        view.subscription = undefined;
        // A phone may close only the subscription. No standing owner
        // authorization survives that boundary, even on the same socket.
        if (view.updating || view.binding.owners.size) view.dirty = true;
        remove();
        this.syncInterest();
      };
      // Let the native publisher stop first. Removing its source before
      // its abort listener runs would echo a reset to a closed stream.
      const handling = server.handle(frame, signal, phone);
      if (signal.aborted) detach();
      else signal.addEventListener("abort", detach, { once: true });
      await handling;
      this.syncInterest();
    } finally {
      if (view.opening === signal) view.opening = undefined;
      if (view.dirty && view.subscription) this.schedule();
    }
  }

  invalidate(owner?: string) {
    for (const view of this.views.values()) {
      if (owner && !view.binding.owners.has(owner)) continue;
      view.dirty = true;
      if (view.subscription) this.schedule();
    }
  }

  private schedule() {
    if (this.draining || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      void this.drain();
    }, 100).unref();
  }

  private async drain() {
    this.draining = true;
    try {
      // Wait once per competing read. Re-resolve the attachment after
      // waiting, since it can close or be replaced while the gate is held.
      for (const device of [...this.views.keys()]) {
        while (this.aggregate.pendingRead) await this.aggregate.pendingRead;
        const view = this.views.get(device);
        if (!view?.dirty || !view.phone || !view.subscription || view.opening) continue;
        await this.update(view, view.phone, view.subscription.signal);
      }
    } finally {
      this.draining = false;
      if ([...this.views.values()].some(v => v.dirty && v.subscription)) this.schedule();
    }
  }

  private async update(view: View, phone: Session, signal: AbortSignal) {
    if (view.updating) return E.ERR_OVERLOADED_BUSY;
    // The grant or owner link can change while a refresh waits in the
    // coalescer. Never send a prior view's revision to a replacement.
    if (!this.aggregate.matches(phone, view.binding)) {
      this.drop(view, true);
      return E.ERR_SCOPE_DENIED;
    }
    view.updating = true;
    view.dirty = false;
    try {
      const result = await this.aggregate.read(phone, view.request, signal, () => {}, view.history);
      if (result.ok) {
        if (view.subscription && result.value.kind === "Page") this.syncInterest();
        return;
      }
      if (result.error.code === E.ERR_OVERLOADED_BUSY) view.dirty = true;
      else this.drop(view, result.error.code === E.ERR_SCOPE_DENIED);
      return result.error.code;
    } catch {
      if (signal.aborted) view.dirty = true;
      else this.drop(view);
      return E.ERR_CURSOR_EXPIRED;
    } finally {
      view.updating = false;
    }
  }
}
