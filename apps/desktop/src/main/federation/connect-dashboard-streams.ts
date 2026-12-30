import { randomUUID } from "node:crypto";
import { failure } from "@pwragent/federation/pwf3/cbor";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import type { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, subscriptionReset, type SubscriptionOpen } from "@pwragent/federation/pwf3-transport/subscriptions";
import { WireErrorCode as E, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import { validatePwf3Request, type DashboardChange } from "@pwragent/shared/contracts/pwf3-registry";
import { removable, sameAccess, sameAuthority, type Binding, type ConnectDashboard } from "./connect-dashboard";
import { DashboardHistory } from "./connect-dashboard-history";

type View = {
  device: string;
  phone?: Session;
  request: CollectionRead;
  binding: Binding;
  history: DashboardHistory;
  dirty: boolean;
  // Computers to read on their own, because only they changed.
  changed: Set<string>;
  // The head no longer matches the binding, and no read is needed to fix it.
  stale?: boolean;
  // When to ask again for computers that did not answer, and how long to wait.
  retry?: NodeJS.Timeout;
  delay?: number;
  // The view ended without anything to withdraw from the phone.
  expired?: boolean;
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
      // A card changes no thread row, so its feed has to say so itself.
      sourceInstanceId, eventClasses: ["navigation", "todo_feed"], threadSelection: { kind: "all" },
    })));
    // A change may have raced the snapshot and the start of demand.
    // Check each new source once through the coalesced, authorized read path.
    for (const view of this.views.values()) {
      for (const id of added) if (view.history.includedOwner(id)) view.changed.add(id);
      this.schedule(view);
    }
  }

  private drop(view: View, denied = false) {
    if (this.views.get(view.device) !== view) return;
    this.views.delete(view.device);
    view.expired = !denied;
    clearTimeout(view.expiry);
    clearTimeout(view.retry);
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
    for (const view of this.views.values()) this.settle(view);
  }

  // Names change without any owner changing, so nothing has to be read.
  relabel() {
    for (const view of this.views.values()) this.amend(view);
  }

  // Bring one view up to date with the computers this phone may list now.
  // Only the phone's own authority ends the view. Another computer that left
  // loses its rows here, before anything else is sent, and one that arrived
  // waits for a read. A computer the phone never saw changes nothing it can see.
  private settle(view: View, phone = view.phone) {
    const prior = view.binding;
    const now = phone ? this.aggregate.binding(phone) : this.aggregate.retained(view.device, prior);
    if (!now || !sameAuthority(now, prior)) {
      this.drop(view, true);
      return false;
    }
    view.binding = now;
    const departed = [...prior.owners].filter(([id, link]) => now.owners.get(id) !== link).map(([id]) => id);
    for (const id of departed) view.changed.delete(id);
    for (const [id, link] of now.owners) if (prior.owners.get(id) !== link) view.changed.add(id);
    const amended = prior.partial !== now.partial || !sameAccess(prior.access, now.access);
    if (departed.length ? !this.evict(view, departed) : amended && !this.amend(view)) return false;
    this.schedule(view);
    return true;
  }

  private evict(view: View, departed: readonly string[]) {
    const lost = departed.filter(id => view.history.includedOwner(id));
    if (lost.length) {
      if (!removable(view.binding) || view.history.exposes(lost)) {
        this.drop(view, true);
        return false;
      }
      view.history.forget(lost);
      this.aggregate.close(view.history);
    }
    if (!this.amend(view)) return false;
    this.syncInterest();
    return true;
  }

  // Several changes that arrive during one event write leave in the next.
  private amend(view: View) {
    view.stale = true;
    return !view.subscription || view.history.writing || this.publish(view, view.phone!);
  }

  // Publish the installed head as the binding now allows it, without a read.
  private publish(view: View, phone: Session) {
    view.stale = false;
    const code = this.aggregate.edit(phone, view.binding, view.history);
    view.history.refused.clear();
    if (code !== undefined) {
      this.drop(view, code === E.ERR_SCOPE_DENIED);
      return false;
    }
    if (view.history.short) view.dirty = true;
    this.schedule(view);
    return true;
  }

  async read(phone: Session, request: CollectionRead, signal: AbortSignal, capture: (bytes: Uint8Array) => void) {
    // A phone reads its next page as soon as an event arrives. Let it follow
    // the gateway's own short refresh, since a refusal would end its session.
    while (this.draining && this.aggregate.pendingRead) await this.aggregate.pendingRead;
    if (signal.aborted) return failure(E.ERR_CANCELLED);
    const device = phone.peer;
    const binding = this.aggregate.binding(phone);
    if (!device || !binding) return failure(E.ERR_SCOPE_DENIED);
    const prior = this.views.get(device);
    if (request.cursor) {
      if (!prior || prior.phone !== phone || !this.settle(prior)) return failure(E.ERR_CURSOR_EXPIRED);
      const result = await this.aggregate.read(phone, request, signal, capture, prior.history);
      // A view that merely expired during this read withdraws nothing, so the
      // phone keeps its rows and reads again.
      if (prior.expired) return failure(this.aggregate.binding(phone) ? E.ERR_CURSOR_EXPIRED : E.ERR_SCOPE_DENIED);
      if (!result.ok && result.error.code === E.ERR_SCOPE_DENIED) this.drop(prior, true);
      // An owner refused this page, so its rows on the head go too.
      else if (prior.history.refused.size && this.views.get(device) === prior) this.evict(prior, [...prior.history.refused]);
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
    const view: View = { device, phone, request, binding, dirty: false, changed: new Set(), history: new DashboardHistory() };
    this.views.set(device, view);
    try {
      const result = await this.aggregate.read(phone, request, signal, capture, view.history);
      if (result.ok ? this.views.get(device) === view : result.error.code !== E.ERR_SCOPE_DENIED) return result;
      // This view ended during the read, so its rows must not leave. It is
      // a refusal only if the phone has no authority now.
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
    if (!this.settle(view, phone)) return reset(E.ERR_SCOPE_DENIED);
    const history = view.history;
    if (!history.affordable(resume)) return reset(E.ERR_CURSOR_EXPIRED);
    view.opening = signal;
    try {
      if (view.dirty || !view.phone && view.binding.owners.size) {
        const code = await this.update(view, phone, signal, true);
        if (code !== undefined) return reset(code);
      }
      if (signal.aborted || phone.signal.aborted) return;
      if (this.views.get(view.device) !== view || view.expires !== undefined && view.expires <= performance.now()) {
        return reset(E.ERR_CURSOR_EXPIRED);
      }
      if (!this.settle(view, phone)) return reset(E.ERR_SCOPE_DENIED);
      if (view.stale && !this.publish(view, phone) || !history.affordable(resume)) return reset(E.ERR_CURSOR_EXPIRED);
      clearTimeout(view.expiry);
      view.expiry = undefined;
      view.expires = undefined;
      view.phone = phone;
      const remove = server.register<DashboardChange>(view.device, { owner: phone.localId, topic, scope }, {
        get current() { return history.log.current; },
        follow: (after, active, ack, deliver, expired) => history.follow(after, active, ack, deliver, expired, () => {
          if (this.views.get(view.device) !== view || !view.subscription) return;
          if (view.stale) this.publish(view, phone);
          this.schedule(view);
        }),
        authorized: event => view.phone === phone && this.aggregate.permits(phone, view.binding, event),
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
      this.schedule(view);
      this.remind(view);
    }
  }

  invalidate(owner?: string) {
    for (const view of this.views.values()) {
      if (owner && !view.binding.owners.has(owner)) continue;
      view.dirty = true;
      this.schedule(view);
    }
  }

  // An event still being written holds the next read, so that later
  // changes join it instead of forming a queue.
  private waiting(view: View) {
    return !!view.subscription && !view.history.writing && (view.dirty || view.changed.size > 0);
  }

  private schedule(view: View) {
    if (this.draining || this.scheduled || !this.waiting(view)) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      void this.drain();
    }, 100).unref();
  }

  // A computer that did not answer is not listed, so no event of its own
  // would bring it back. Ask it again, ever less often, while a phone watches.
  private remind(view: View) {
    if (view.retry && view.subscription) return;
    clearTimeout(view.retry);
    view.retry = undefined;
    if (!view.history.head?.silent.size) view.delay = undefined;
    else if (view.subscription && this.views.get(view.device) === view) {
      view.delay = Math.min(60000, 2 * (view.delay ?? 2500));
      view.retry = setTimeout(() => {
        view.retry = undefined;
        for (const id of view.history.head!.silent) if (view.binding.owners.has(id)) view.changed.add(id);
        this.schedule(view);
      }, view.delay).unref();
    }
  }

  private async drain() {
    this.draining = true;
    try {
      // Wait once per competing read. Re-resolve the attachment after
      // waiting, since it can close or be replaced while the gate is held.
      for (const device of [...this.views.keys()]) {
        while (this.aggregate.pendingRead) await this.aggregate.pendingRead;
        const view = this.views.get(device);
        if (!view || !this.waiting(view) || !view.phone || view.opening) continue;
        await this.update(view, view.phone, view.subscription!.signal);
      }
    } finally {
      this.draining = false;
      for (const view of this.views.values()) this.schedule(view);
    }
  }

  private async update(view: View, phone: Session, signal: AbortSignal, all = view.dirty) {
    if (view.updating) return E.ERR_OVERLOADED_BUSY;
    // The grant or owner link can change while a refresh waits in the
    // coalescer. Never send a prior view's revision to a replacement.
    if (!this.settle(view, phone)) return E.ERR_SCOPE_DENIED;
    all ||= view.dirty;
    const only = all ? undefined : new Set(view.changed);
    view.updating = true;
    if (all) view.dirty = false;
    view.changed.clear();
    try {
      const result = await this.aggregate.read(phone, view.request, signal, () => {}, view.history, only);
      if (result.ok) {
        if (view.history.short) view.dirty = true;
        if (view.subscription) this.syncInterest();
        return;
      }
      if (result.error.code === E.ERR_OVERLOADED_BUSY) {
        if (all) view.dirty = true;
        for (const id of only ?? []) view.changed.add(id);
      } else this.drop(view, result.error.code === E.ERR_SCOPE_DENIED);
      return result.error.code;
    } catch {
      if (signal.aborted) view.dirty = true;
      else this.drop(view);
      return E.ERR_CURSOR_EXPIRED;
    } finally {
      view.updating = false;
      this.remind(view);
    }
  }
}
