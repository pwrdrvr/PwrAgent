import fc from "fast-check";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { Pwf3ProfileId, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { getPwf3Operation, validatePwf3Request } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import {
  readHistory, ReadError, transcriptItems, turnDispatch, tuple,
} from "../../../../../packages/federation/relay/viewer";
import { thread } from "./helpers/connect-topology";
import { gatewaySession, type GatewayWindow } from "../../../../../apps/ios/gateway";
import type { Computer } from "../../../../../apps/ios/dashboard";
import { phoneGraph, requestId } from "./helpers/phone-graph";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
// The desktop collection adapter reads its provider inventory independently
// of the Connect thread port. Keep that backend effect isolated as well.
vi.mock("../app-server/navigation-query-source", () => ({
  loadLocalNavigationQueryIndex: async () => ({ directories: [], threads: [{
    id: "same", source: "codex", title: "Controlled owner", linkedDirectories: [], inbox: { inInbox: false },
  }] }),
}));

describe("shipping phone graph (separate from full graph contract client)", () => {
  it("separates route refusals, missing grants and UI inventory from the preview gateway handoff", async () => {
    const g = await phoneGraph(fc.schedulerFor(Array.from({ length: 1000 }, (_, n) => n + 1)));
    const owner = g.owners[0]!.id;
    const command = (tag: string, target: unknown, typedInput: unknown) => ({
      tag, owner, requestId: requestId(10), createdAtMs: 1n, payloadHash: new Uint8Array(32), target, typedInput,
    });
    // UI is a separate inventory: this fixture exercises protocol decisions,
    // not Swift screens. Add a successful operation here when its route lands;
    // do not change the phone role or broaden its pairing mask of 7.
    const matrix = [
      { name: "files", method: "resource.prepare", input: {
        direction: "download", purpose: "filePull", target: { kind: "owner", owner }, selector: { path: "/work/file" },
      }, ui: "no generic file browser", route: "unsupported" },
      { name: "Git read", method: "domain.read", input: { tag: "git.status", selector: { dirId: "/work" } },
        ui: "no Git status screen", route: "unsupported" },
      { name: "Git merge", method: "command.dispatch", input: command("git.squashMerge",
        { repository: "repo", pr: 1 }, { expectedHead: "head", expectedBase: "base", strategy: "squash" }),
      ui: "to-do action is a separate operation", route: "unsupported" },
      { name: "PTY", method: "command.dispatch", input: command("pty.open", { owner }, { columns: 80, rows: 24 }),
        ui: "explicit terminal access required", route: "scope 7 cannot open" },
      { name: "generic TCP", method: "command.dispatch", input: command("tcp.open", { serviceId: "service" },
        { lease: "lease", streamId: 1, port: 8080, expiresAtMs: 1000n }),
      ui: "no arbitrary TCP UI", route: "unsupported" },
    ];
    for (const row of matrix) {
      const params = encodeValue(getPwf3Operation(row.method)!.requestSchema, row.input) as ReturnType<typeof tuple>;
      // Valid requests ensure a malformed test input cannot masquerade as an
      // unsupported phone route. Refusal comes from the production viewer.
      validatePwf3Request(row.method, params);
      const before = g.phone.wire.bytes.up;
      const error = await g.settle(g.phone.viewer.read(row.method, params, owner).catch(error => error));
      expect(error, row.name + ": " + row.ui).toBeInstanceOf(Error);
      expect(error, row.name).not.toBeInstanceOf(ReadError);
      expect(g.phone.wire.bytes.up, row.name + ": " + row.route).toBe(before);
    }
    // Localhost preview has a UI and a real gateway handler. This observes
    // decoding, grant enforcement and handoff only: openedLinks is a controlled
    // port, not proof of owner forwarding permission or a usable preview.
    const preview = tuple("open", tuple(thread.id, thread.backend), "http", "localhost", 8080, owner);
    expect(g.phone.viewer.links).toBe(true);
    const opened = await g.settle(g.phone.viewer.read("connect.link", preview));
    expect(g.openedLinks).toEqual([g.phone.user.id]);
    expect(g.openedRequests).toEqual([{ tag: "open", thread: { threadId: thread.id, backend: thread.backend },
      protocol: "http", host: "localhost", port: 8080, owner }]);
    await g.settle(g.phone.viewer.read("connect.link", tuple("close", opened.get(1))));
    expect(g.closedLinks).toEqual(g.openedLinks);
    g.phone.close();
    const readOnly = await g.dial(3n);
    await g.settle(readHistory(readOnly.viewer, { ...thread, remote: owner }));
    await expect(g.settle(readOnly.viewer.read("connect.link", preview))).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    await expect(g.settle(readOnly.viewer.read("command.dispatch",
      await turnDispatch(owner, tuple(thread.id, thread.backend), requestId(11), 1, "denied"), owner)))
      .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(g.owners[0]!.submitted).toEqual([]);
    expect(g.openedLinks).toHaveLength(1);
    readOnly.close();
    const unverified = await g.dial(7n, false);
    const before = unverified.wire.bytes.up;
    const unverifiedError = await g.settle(readHistory(unverified.viewer, { ...thread, remote: owner }).catch(error => error));
    expect(unverifiedError).toBeInstanceOf(Error);
    expect(unverifiedError).not.toBeInstanceOf(ReadError);
    expect(unverified.wire.bytes.up).toBe(before);
  });

  it.each([
    [18, 12], [18, 14], [19, 12], [19, 14], [20, 12], [20, 14], [21, 12], [21, 14],
    [25, 12], [25, 14], [26, 12], [26, 14], [27, 12], [27, 14], [28, 12], [28, 14], [29, 12], [29, 14], [30, 12], [30, 14],
  ])("recovers a withheld delegated reply with CONNECT %i to owner %i and ignores the old answer", async (phoneVersion, ownerVersion) => {
    // Only this named dashboard debounce example uses fake timers. Generated
    // ordering cases do not advance time with frozen production deadlines.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    // Cap older phones explicitly. The current phone must use the shipping offer.
    const g = await phoneGraph(fc.schedulerFor(Array.from({ length: 1000 }, (_, n) => n + 1)), 2, false,
      ownerVersion, phoneVersion === 30 ? undefined : phoneVersion);
    const [owner, unrelated] = g.owners;
    const active = g.phone;
    const versions = (phone: typeof active) => {
      expect(phone.session.profiles?.get(Pwf3ProfileId.CONNECT)).toBe(phoneVersion);
      expect(g.links[0]!.client.profiles?.get(Pwf3ProfileId.CONNECT)).toBe(ownerVersion);
      expect(g.links[0]!.server.profiles?.get(Pwf3ProfileId.CONNECT)).toBe(ownerVersion);
      expect(phone.pin.scopes).toBe(7n);
      expect(g.links[0]!.client.receiveScopes).toBe(7n);
    };
    versions(active);
    let shown: GatewayWindow | undefined;
    const dashboard = gatewaySession({ id: g.gateway.id } as Computer, active.viewer, {
      active: () => !active.session.signal.aborted, retained: () => shown,
      publish: value => { shown = value; }, invalidate: () => { shown = undefined; }, fail: error => { throw error; },
    });
    await g.settle(Promise.resolve(dashboard.start()));
    await g.settle(vi.advanceTimersByTimeAsync(200));
    await g.until(() => shown?.items.size === 3);
    expect(shown!.owners.size).toBe(2);
    active.viewer.closeDashboard();
    vi.useRealTimers();
    const page = await g.settle(readHistory(active.viewer, { ...thread, remote: owner!.id }));
    expect(transcriptItems(page.get(1)).map(row => row.get(3))).toEqual([owner!.state.text]);
    await g.subscribed(active, owner!.id);
    const params = await turnDispatch(owner!.id, tuple(thread.id, thread.backend), requestId(1), 1, "one effect");
    active.wire.hold = true;
    const pending = active.viewer.read("command.dispatch", params, owner!.id).catch(error => error);
    await g.until(() => owner!.submitted.length === 1 && active.wire.records.some(record => record.held
      && record.frame.lane === 2 && record.frame.frameType === 2));
    const dispatch = active.wire.received.find(frame => frame.lane === 2 && frame.frameType === 1
      && body(frame.payload).get(1) === "command.dispatch")!;
    expect(encodeCbor(body(dispatch.payload).get(3)!)).toEqual(encodeCbor(params));
    const withheld = active.wire.records.filter(record => record.held);
    expect(withheld).toHaveLength(1);
    expect(withheld[0]!.frame.streamId).toBe(dispatch.streamId);
    expect(withheld[0]!.delivered).toBe(false);
    // The unrelated owner is active, but this phone requested no content from it.
    for (let n = 0; n < 8; n++) {
      unrelated!.state.text = "private unrelated output " + n;
      unrelated!.state.changed();
    }
    active.close();
    expect(await g.settle(pending)).toBeInstanceOf(Error);
    await g.switchOwner();
    g.clock.advance(50);
    g.clock.jump(-1000);
    const replacement = await g.dial();
    versions(replacement);
    const receipt = await g.settle(replacement.viewer.read("command.receipt",
      tuple("turn.start", owner!.id, requestId(1), tuple(thread.id, thread.backend)), owner!.id));
    const replay = await g.settle(replacement.viewer.read("command.dispatch", params, owner!.id));
    expect(replay).toEqual(receipt);
    expect(withheld[0]!.frame.payload).toEqual(encodeCbor(tuple(receipt)));
    owner!.state.text = "current owner view";
    const current = await g.settle(readHistory(replacement.viewer, { ...thread, remote: owner!.id }));
    // Deliver and replay ciphertext from the retired stream after replacement.
    while (active.wire.held.size) {
      const stale = active.wire.held.peek(active.wire.held.size - 1)!;
      active.wire.held.drop(active.wire.held.size - 1);
      stale();
      stale();
    }
    expect(transcriptItems(current.get(1)).map(row => row.get(3))).toEqual(["current owner view"]);
    expect(owner!.submitted).toEqual(["one effect"]);
    expect(g.reads.get(unrelated!.id) ?? 0).toBe(0);
    expect(g.frames.filter(item => item.source === "phone").some(item =>
      Buffer.from(item.frame.payload).includes(Buffer.from("private unrelated output")))).toBe(false);
    expect(g.laneBytes("phone").every(bytes => bytes < 32768)).toBe(true);
    expect(replacement.closed).not.toHaveBeenCalled();
    replacement.pin.scopes = 3n;
    replacement.session.refresh();
    const refused = replacement.viewer.read("command.dispatch",
      await turnDispatch(owner!.id, tuple(thread.id, thread.backend), requestId(2), 1, "must not act"), owner!.id);
    await expect(g.settle(refused)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(owner!.submitted).toEqual(["one effect"]);
  });

  it("detaches every socket listener when the shipping viewer closes", async () => {
    const g = await phoneGraph(fc.schedulerFor(Array.from({ length: 1000 }, (_, n) => n + 1)));
    const owner = g.owners[0]!;
    await g.settle(readHistory(g.phone.viewer, { ...thread, remote: owner.id }));
    await g.subscribed(g.phone, owner.id);
    expect(g.bindings().relays).toBe(1);
    const gate = Promise.withResolvers<void>();
    onTestFinished(() => gate.resolve());
    const original = vi.mocked(owner.owner.read).getMockImplementation()!;
    let entered = false;
    vi.spyOn(owner.owner, "read").mockImplementation(async (...args) => {
      entered = true;
      await gate.promise;
      return original(...args);
    });
    const pending = readHistory(g.phone.viewer, { ...thread, remote: owner.id }).catch(error => error);
    await g.until(() => entered);
    expect(g.bindings()).toMatchObject({ relays: 1, pending: 1 });
    g.phone.close();
    expect(g.listeners(g.phone)).toEqual([0, 0, 0, 0]);
    expect(await g.settle(pending)).toBeInstanceOf(Error);
    await g.drained();
    expect(g.bindings()).toEqual({ feeds: 0, relays: 0, pending: 0 });
    gate.resolve();
    await g.until(() => g.links.every(hop => hop.client.idle && hop.server.idle));
  });

  it("rejects a delegated read when the owner loses eligibility while its provider read waits", async () => {
    const g = await phoneGraph(fc.schedulerFor(Array.from({ length: 1000 }, (_, n) => n + 1)));
    const owner = g.owners[0]!;
    const gate = Promise.withResolvers<void>();
    const original = vi.mocked(owner.owner.read).getMockImplementation()!;
    let entered = false;
    vi.spyOn(owner.owner, "read").mockImplementation(async (...args) => {
      entered = true;
      await gate.promise;
      return original(...args);
    });
    const pending = readHistory(g.phone.viewer, { ...thread, remote: owner.id }).catch(error => error);
    await g.until(() => entered);
    owner.grants.set(g.gateway.id, 0);
    g.refresh();
    gate.resolve();
    const answer = await g.settle(pending);
    expect(answer).toBeInstanceOf(ReadError);
    expect(answer.code).toBe(E.ERR_SCOPE_DENIED);
    expect(g.reads.get(g.owners[1]!.id) ?? 0).toBe(0);
  });
});
