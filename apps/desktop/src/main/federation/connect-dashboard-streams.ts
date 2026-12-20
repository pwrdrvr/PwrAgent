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
  remove?: ReturnType<NativeSubscriptionServer["register"]>;
  opening?: AbortSignal;
};

// One epoch per authenticated device and initial head read. The subscription
// belongs to a Session, but closing that Session releases all of its authority.
export class DashboardStreams {
  private readonly views = new Map<string, View>();
  private scheduled?: NodeJS.Timeout;
  private draining = false;

  constructor(private readonly aggregate: ConnectDashboard) {}

  private drop(view: View, denied = false) {
    if (this.views.get(view.device) !== view) return;
    this.views.delete(view.device);
    clearTimeout(view.expiry);
    view.history.dispose();
    this.aggregate.close(view.history);
    view.remove?.(denied ? E.ERR_SCOPE_DENIED : E.ERR_CURSOR_EXPIRED);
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
    view.remove?.();
    view.remove = undefined;
    view.expires = performance.now() + 90000;
    const timer = view.expiry = setTimeout(() => {
      if (view.expiry === timer) this.drop(view);
    }, 90000).unref();
  }

  refresh() {
    for (const view of this.views.values()) {
      if (!view.phone || !this.aggregate.matches(view.phone, view.binding)) this.drop(view, true);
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
      const oldest = [...this.views.values()].find(v => !v.phone) ?? this.views.values().next().value!;
      this.drop(oldest);
    }
    const view: View = { device, phone, request, binding, dirty: false, history: new DashboardHistory() };
    this.views.set(device, view);
    try {
      const result = await this.aggregate.read(phone, request, signal, capture, view.history);
      if (result.ok && this.views.get(device) !== view) return failure(E.ERR_SCOPE_DENIED);
      return result;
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
    if (view.phone && view.phone !== phone || view.opening || view.remove) return reset(E.ERR_OVERLOADED_BUSY);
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
      const remove = view.remove = server.register(view.device, { owner: phone.localId, topic, scope }, {
        get current() { return history.log.current; },
        follow: history.log.follow.bind(history.log),
        authorized: () => view.phone === phone && this.aggregate.matches(phone, view.binding),
      });
      signal.addEventListener("abort", () => {
        if (view.remove === remove) view.remove = undefined;
        remove();
      }, { once: true });
      await server.handle(frame, signal, phone);
    } finally {
      if (view.opening === signal) view.opening = undefined;
      if (view.dirty && view.remove) this.schedule();
    }
  }

  invalidate(owner?: string) {
    for (const view of this.views.values()) {
      if (owner && !view.binding.owners.has(owner)) continue;
      view.dirty = true;
      if (view.remove) this.schedule();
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
      for (const view of [...this.views.values()]) {
        if (!view.dirty || !view.phone || !view.remove || view.opening || this.views.get(view.device) !== view) continue;
        await this.update(view, view.phone, view.phone.signal);
      }
    } finally {
      this.draining = false;
      if ([...this.views.values()].some(v => v.dirty && v.remove)) this.schedule();
    }
  }

  private async update(view: View, phone: Session, signal: AbortSignal) {
    if (view.updating) return E.ERR_OVERLOADED_BUSY;
    view.updating = true;
    view.dirty = false;
    try {
      const result = await this.aggregate.read(phone, view.request, signal, () => {}, view.history);
      if (result.ok) return;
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
