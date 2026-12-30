import { expect, it, onTestFinished, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { validatePwf3Request } from "@pwragent/shared/contracts/pwf3-registry";
import { commandIdentity, prepareCommand } from "@pwragent/federation/pwf3-client/commands";
import { admission } from "@pwragent/federation/pwf3-client/operations";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { phoneTerminal } from "@pwragent/shared/contracts/pwf3-phone";
import type { TerminalHandle } from "@pwragent/federation/pwf3-client/terminal-streams";
import { checkPhoneAddress, connectPhone, pairingHost } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";
import { ownerPty } from "./helpers/phone-terminal";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../app-server/navigation-query-source", () => ({
  loadLocalNavigationQueryIndex: async () => ({ directories: [], threads: [{
    id: "same", source: "codex", title: "Messages", linkedDirectories: [], inbox: { inInbox: false },
  }] }),
}));

const target = { threadId: thread.id, backend: thread.backend };
const size = { columns: 80, rows: 24 };
function sink() {
  const text: string[] = [];
  const stopped = Promise.withResolvers<string>();
  return {
    text, stopped,
    async write(bytes: Uint8Array) { text.push(Buffer.from(bytes).toString()); },
    ended: vi.fn(({ state }: { state: string }) => stopped.resolve(state)),
  };
}

async function graph(scopes = phoneTerminal, version = 17) {
  const t = await topology(gatewayId, [ownerIds[0]], undefined, undefined, undefined, true);
  const { gateway, owners: [owner], reads } = t;
  const local = ownerPty(gateway), distant = ownerPty(owner!);
  gateway.grants.set(owner!.id, 7);
  owner!.grants.set(gateway.id, 7);
  const hop = await link(gateway, owner!, version);
  const paired = pairingHost(gateway);
  const phone = await connectPhone(paired, reads, scopes);
  onTestFinished(() => { phone.close(); hop.close(); });
  return { ...t, owner: owner!, local, distant, hop, phone, paired };
}

it.each([false, true])("binds terminal commands and reconnect receipts to the same phone and owner (routed %s)", async routed => {
  const { gateway, owner, local, distant, phone, paired, reads } = await graph();
  const remote = routed ? owner.id : undefined;
  const wire = remote ?? paired.id;
  const client = phone.viewer.operations(remote);
  const machine = routed ? owner : gateway;
  const open = await prepareCommand({
    ...admission(client), tag: "pty.open", target: { owner: wire }, typedInput: { thread: target, ...size, streamId: 0x40000001 },
  });
  await checkPhoneAddress(phone.viewer, remote, open, routed ? paired.id : gateway.id);
  expect(machine.db!.raw.prepare("SELECT count(*) AS n FROM pwf3_command_events").get()).toMatchObject({ n: 0 });
  const sent = vi.spyOn(phone.viewer, "read");
  const terminals = phone.viewer.terminals(remote);
  const signal = new AbortController().signal;
  const first = await terminals.attach(target, size, sink(), signal);
  const { sessionId } = first.session;
  await first.detach();
  const next = await terminals.attach(target, { ...size, sessionId }, sink(), signal);
  await next.close();
  const commands = sent.mock.calls.flatMap(([method, params]) =>
    method === "command.dispatch" ? [validatePwf3Request(method, params)] : []);
  expect(commands.map(input => input.tag)).toEqual(["pty.open", "pty.detach", "pty.reattach", "pty.close"]);
  phone.close();
  const replacement = await connectPhone(paired, reads, phoneTerminal, phone.user);
  const other = await connectPhone(paired, reads, phoneTerminal);
  onTestFinished(() => { replacement.close(); other.close(); });
  const resumed = replacement.viewer.operations(remote);
  for (const command of commands) {
    const key = commandIdentity(command);
    expect(command.owner).toBe(wire);
    expect(command.target).toEqual(command.tag === "pty.open" ? { owner: wire } : { sessionId });
    const receipt = await resumed.receipt(key);
    expect(receipt).toMatchObject({ ...key, payloadHash: command.payloadHash, state: "completed", outcome: "completed" });
    expect(await resumed.command(command)).toEqual(receipt);
    await expect(other.viewer.operations(remote).receipt(key)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  }
  expect((routed ? distant : local).processes).toHaveLength(1);
  expect((routed ? local : distant).processes).toHaveLength(0);
});

it.each([false, true])("uses the shipping viewer and desktop PTY with one bound stream (routed %s)", async routed => {
  const { phone, owner, local, distant } = await graph();
  const selected = routed ? distant : local;
  const terminals = phone.viewer.terminals(routed ? owner.id : undefined);
  const screen = sink();
  const abort = new AbortController();
  const handle = await terminals.attach(target, size, screen, abort.signal);
  const { sessionId } = handle.session;
  expect(handle.session.status).toBe("running");
  expect(selected.processes).toHaveLength(1);
  expect((routed ? local : distant).processes).toHaveLength(0);
  const process = selected.processes[0]!;
  expect(await terminals.list(target)).toMatchObject([{ sessionId, thread: target }]);
  await handle.resize({ columns: 109, rows: 38 });
  await handle.input(Buffer.from("pwd\r"));
  expect(process.pty.write.mock.calls).toEqual([["pwd\r"]]);
  expect(process.pty.resize).toHaveBeenCalledWith(109, 38);
  process.output("visible");
  await vi.waitFor(() => expect(screen.text.at(-1)).toBe("visible"));
  expect(selected.ack.mock.calls.map(([, request]) => request.bytes)).toEqual([7]);
  await handle.detach();
  process.output("detached");
  const next = sink();
  const reopened = await terminals.attach(target, { ...size, sessionId }, next, abort.signal);
  expect(reopened.session.lease).not.toBe(handle.session.lease);
  expect(next.text.join("")).toContain("detached");
  expect(screen.text.join("")).not.toContain("detached");
  await expect(handle.input(Buffer.from("stale"))).rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
  process.exit(7);
  expect(await next.stopped.promise).toBe("exit");
  expect(next.ended).toHaveBeenCalledWith({ sessionId, state: "exit", exitCode: 7 });
  expect(selected.notifications).not.toHaveBeenCalled();
  expect(phone.session.signal.aborted).toBe(false);
  expect(selected.processes).toHaveLength(1);
  await setImmediate();
});

it.each([false, true])("withholds credit from a stalled screen without delaying other shells (routed %s)", async routed => {
  const { phone, owner, local, distant } = await graph();
  const host = routed ? distant : local;
  const terminals = phone.viewer.terminals(routed ? owner.id : undefined);
  const slow = sink(), fast = sink();
  const stall = Promise.withResolvers<void>(), blocked = Promise.withResolvers<void>();
  const abort = new AbortController();
  await terminals.attach(target, size, {
    ...slow,
    async write(bytes, snapshot) {
      if (!snapshot) { blocked.resolve(); await stall.promise; }
      await slow.write(bytes);
    },
  }, abort.signal);
  const active = await terminals.attach(target, size, fast, abort.signal);
  const first = host.processes[0]!, second = host.processes[1]!;
  const chunk = "R".repeat(16384);
  for (let i = 0; i < 64; i++) first.output(chunk);
  await blocked.promise;
  expect(first.pty.pause).toHaveBeenCalledTimes(1);
  expect(host.ack).not.toHaveBeenCalled();
  second.output("sibling");
  const input = "l".repeat(16383) + "💡\r";
  await active.input(Buffer.from(input));
  expect(second.pty.write.mock.calls.map(([text]) => text).join("")).toBe(input);
  expect(first.pty.write).not.toHaveBeenCalled();
  expect(fast.text.join("")).toContain("sibling");
  await vi.waitFor(() => expect(host.ack.mock.calls.map(([, request]) => request.bytes)).toEqual([7]));
  expect(first.pty.resume).not.toHaveBeenCalled();
  stall.resolve();
  await vi.waitFor(() => expect(host.ack.mock.calls).toHaveLength(65));
  expect(first.pty.resume).toHaveBeenCalledTimes(1);
  expect(slow.text.join("")).toBe(chunk.repeat(64));
  await active.close();
  expect(phone.session.signal.aborted).toBe(false);
  first.output("still running");
  await vi.waitFor(() => expect(slow.text.at(-1)).toBe("still running"));
  abort.abort();
});

it.each([false, true])("retire the writer on a narrow grant and reject late keyboard input (routed %s)", async routed => {
  const { phone, owner, local, distant } = await graph();
  const host = routed ? distant : local;
  const screen = sink();
  const remote = routed ? owner.id : undefined;
  const commands = phone.viewer.terminals(remote);
  const live = await commands.attach(target, size, screen, new AbortController().signal);
  phone.pin.scopes = 7n;
  phone.session.refresh();
  expect(await screen.stopped.promise).toBe("interrupted");
  host.processes[0]!.output("after");
  await expect(live.input(Buffer.from("old"))).rejects.toThrow();
  await expect(commands.list(target)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(host.processes[0]!.pty.write).not.toHaveBeenCalled();
  expect(phone.closed).not.toHaveBeenCalled();
  expect(phone.viewer.scopes).toBe(7);
  expect(screen.text.join("")).not.toContain("after");
});

it("refuses ordinary senders, older routes, unlisted threads and another device's live terminal", async () => {
  const { paired, reads, owner, phone, distant, local } = await graph(phoneTerminal, 16);
  const send = await connectPhone(paired, reads, 15n);
  onTestFinished(send.close);
  expect(() => send.viewer.terminals()).toThrow();
  const older = await connectPhone(paired, reads, phoneTerminal, undefined, true, 16);
  onTestFinished(older.close);
  expect(() => older.viewer.terminals()).toThrow();
  const abort = new AbortController();
  await expect(phone.viewer.terminals(owner.id).attach(target, size, sink(), abort.signal)).rejects.toThrow();
  const localView = phone.viewer.terminals();
  await expect(localView.attach({ ...target, threadId: "foreign" }, size, sink(), abort.signal)).rejects.toThrow();
  expect(distant.processes).toHaveLength(0);
  expect(local.processes).toHaveLength(0);
  const { session } = await localView.attach(target, size, sink(), abort.signal);
  const other = await connectPhone(paired, reads, phoneTerminal);
  onTestFinished(other.close);
  const stranger = other.viewer.terminals();
  expect(await stranger.list(target)).toEqual([]);
  await expect(stranger.attach(target, { ...size, sessionId: session.sessionId }, sink(), abort.signal)).rejects.toThrow();
  expect(local.processes).toHaveLength(1);
  expect(other.closed).not.toHaveBeenCalled();
  abort.abort();
});

it("closes old routes without retiring the replacement input or stream", async () => {
  const { gateway, owner, phone, hop, distant } = await graph();
  const view = phone.viewer.terminals(owner.id);
  const before = sink();
  const first = await view.attach(target, size, before, new AbortController().signal);
  const second = await link(gateway, owner, 17);
  onTestFinished(second.close);
  hop.close();
  expect(await before.stopped.promise).toBe("interrupted");
  const after = sink();
  const next = await view.attach(target, { ...size, sessionId: first.session.sessionId }, after, new AbortController().signal);
  await expect(first.input(Buffer.from("old"))).rejects.toThrow();
  await next.input(Buffer.from("new"));
  distant.processes[0]!.output("new text");
  await vi.waitFor(() => expect(after.text.at(-1)).toBe("new text"));
  expect(before.text).not.toContain("new text");
  expect(distant.processes[0]!.pty.write.mock.calls).toEqual([["new"]]);
  await next.close();
});

it("cancelled attachment releases the snapshot even if the abandoned emulator never responds", async () => {
  const { phone, distant, owner } = await graph();
  const paused = Promise.withResolvers<void>();
  const controller = new AbortController();
  const view = phone.viewer.terminals(owner.id);
  const reading = view.attach(target, size, {
    ...sink(), write() { paused.resolve(); return new Promise<void>(() => {}); },
  }, controller.signal);
  await paused.promise;
  controller.abort();
  await expect(reading).rejects.toMatchObject({ code: E.ERR_CANCELLED });
  const [terminal] = await view.list(target);
  const current = await view.attach(target, { ...size, sessionId: terminal!.sessionId }, sink(), new AbortController().signal);
  await current.input(Buffer.from("current"));
  expect(distant.processes).toHaveLength(1);
  expect(phone.session.signal.aborted).toBe(false);
  await current.detach();
});

it("charges receipts for lifecycle commands, never for streamed keys, output or resizes", async () => {
  const { owner, distant, phone } = await graph();
  const viewer = phone.viewer.terminals(owner.id);
  const signal = new AbortController().signal;
  const lifecycle = await measureSqliteWrites(async () => {
    const handle = await viewer.attach(target, size, sink(), signal);
    const { sessionId } = handle.session;
    await handle.detach();
    const resumed = await viewer.attach(target, { ...size, sessionId }, sink(), signal);
    await resumed.close();
  });
  const stream = await viewer.attach(target, size, sink(), signal);
  const traffic = await measureSqliteWrites(async () => {
    for (let i = 1; i <= 4; i++) {
      await stream.resize({ columns: 80 + i, rows: 24 });
      await stream.input(Buffer.from("a"));
      distant.processes.at(-1)!.output("x");
    }
    await vi.waitFor(() => expect(distant.ack).toHaveBeenCalledTimes(4));
  });
  expect(traffic.writes.commits).toBe(0);
  expectSqliteWriteBudget({
    scenario: "connect-pty-lifecycle", note: "One routed phone terminal open, detach, reattach and close", writes: lifecycle.writes,
  });
  await stream.detach();
});

it.each([[1, 1], [2, 1], [4, 1], [1, 2], [1, 4], [2, 2], [4, 4]])(
  "routes only active shells and releases reservations (%i terminals, %i turns)", async (count, turns) => {
    const { owner, phone, distant, hop, gateway } = await graph();
    const terminals = phone.viewer.terminals(owner.id);
    const rpc = vi.spyOn(phone.viewer, "read");
    const lookups = vi.spyOn(gateway.connectBridge, "ownerThreads");
    const handles: TerminalHandle[] = [];
    const screens: ReturnType<typeof sink>[] = [];
    const alive = new AbortController();
    for (let n = 0; n < count; n++) {
      const screen = sink();
      screens.push(screen);
      handles.push(await terminals.attach(target, size, screen, alive.signal));
    }
    expect(rpc.mock.calls).toHaveLength(4 * count);
    expect(distant.processes.map(child => child.listeners())).toEqual(Array(count).fill(2));
    const slots = () => [phone.session, hop.client, hop.server].map(peer => peer["relayLifetimes"].size);
    expect(slots()).toEqual([count, count, count]);
    lookups.mockClear();
    for (let n = 0; n < turns; n++) {
      for (const [i, child] of distant.processes.entries()) child.output(String(i));
      await Promise.all(handles.map((handle, i) => handle.input(Buffer.from(String(i)))));
    }
    await vi.waitFor(() => expect(distant.ack).toHaveBeenCalledTimes(count * turns));
    for (const [i, child] of distant.processes.entries()) {
      expect(screens[i]!.text.join("")).toBe(String(i).repeat(turns));
      expect(child.pty.write.mock.calls).toEqual(Array(turns).fill([String(i)]));
    }
    expect(lookups).not.toHaveBeenCalled();
    expect(rpc.mock.calls).toHaveLength(4 * count);
    for (const handle of handles) await handle.detach();
    expect(rpc.mock.calls).toHaveLength(5 * count);
    await vi.waitFor(() => expect(slots()).toEqual([0, 0, 0]));
    for (const child of distant.processes) child.exit(0);
    await vi.waitFor(() => expect(distant.processes.map(child => child.listeners())).toEqual(Array(count).fill(0)));
    expect(distant.notifications).not.toHaveBeenCalled();
    expect(phone.closed).not.toHaveBeenCalled();
  },
);

it("keeps the phone online across a burst of single-byte frames and slow rendering", async () => {
  const { owner, phone, distant } = await graph();
  const terminals = phone.viewer.terminals(owner.id);
  const gate = Promise.withResolvers<void>();
  const screen = sink();
  const live = await terminals.attach(target, size, { ...screen, async write(bytes, snapshot) {
    if (!snapshot) await gate.promise;
    await screen.write(bytes);
  } }, new AbortController().signal);
  for (let n = 0; n < 96; n++) distant.processes[0]!.output("x");
  await live.input(Buffer.from("barrier"));
  await terminals.list(target);
  expect(distant.ack).not.toHaveBeenCalled();
  gate.resolve();
  await vi.waitFor(() => expect(distant.ack).toHaveBeenCalledTimes(96));
  expect(screen.text.join("")).toBe("x".repeat(96));
  expect(phone.closed).not.toHaveBeenCalled();
  await live.detach();
});

it("can resume a finished screen without persisting terminal output in owner history or receipts", async () => {
  const { owner, phone, distant } = await graph();
  const commands = phone.viewer.terminals(owner.id);
  const screen = sink(), signal = new AbortController().signal;
  const { session: { sessionId } } = await commands.attach(target, size, screen, signal);
  distant.processes[0]!.output("transient output");
  distant.processes[0]!.exit(0);
  expect(await screen.stopped.promise).toBe("exit");
  const restored = sink();
  await commands.attach(target, { ...size, sessionId }, restored, signal);
  expect(restored.text.join("")).toContain("transient output");
  expect(await restored.stopped.promise).toBe("exit");
  const rows = owner.db!.raw.prepare(`
    SELECT json_type(receipt_json, '$.result') AS saved FROM pwf3_command_events
    WHERE json_extract(receipt_json, '$.tag') = 'pty.reattach'
  `).all() as { saved: string | null }[];
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every(row => row.saved === null)).toBe(true);
  expect(distant.history.save).not.toHaveBeenCalled();
  expect(distant.history.remove).not.toHaveBeenCalled();
});
