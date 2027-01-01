import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { VoiceThread } from "@pwragent/shared/contracts/pwf3-registry";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { startsFor } from "../federation/connect-start-admission";
import { gatewayId, link } from "./helpers/connect-topology";
import { phoneIdentity } from "./helpers/connect-phone";
import { approval, offer, send, talk, voiceGateway, type VoiceGateway } from "./helpers/phone-voice";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
// The owner answers the phone's sharing probe from its own navigation index.
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [], directories: [] }) }));

// Only the clock that measures speech is a fake. Encryption runs on the real one.
beforeEach(() => { vi.useFakeTimers({ toFake: ["performance"] }); });
afterEach(() => { vi.useRealTimers(); });
const pass = (ms: number) => vi.advanceTimersByTime(ms);

type Line = Awaited<ReturnType<typeof talk>>;

it("accepts typed text in the same realtime session and checks without appending again", async () => {
  const gateway = await voiceGateway();
  const line = await talk(await gateway.dial(15n, phoneIdentity(), 29));
  const request = { tag: "text" as const, call: line.call, line: line.dials, message: randomUUID(), text: "Use https://example.invalid/typed", viewing: {} };
  expect(await send(line.phone, request)).toEqual({ state: "pending" });
  await vi.waitFor(() => expect(gateway.voice.text).toHaveBeenCalledOnce());
  await vi.waitFor(async () => expect(await send(line.phone, { tag: "textStatus", call: line.call, line: line.dials, message: request.message })).toEqual({ state: "accepted" }));
  expect(await send(line.phone, request)).toEqual({ state: "accepted" });
  expect(gateway.voice.text).toHaveBeenCalledOnce();
  expect(gateway.voice.text.mock.calls[0]).toEqual(["worker", "[Typed message] Use https://example.invalid/typed"]);
  expect(gateway.voice.state.started).toBe(1);
  expect(await send(line.phone, { tag: "textStatus", call: line.call, line: line.dials, message: randomUUID() })).toEqual({ state: "missing" });
  await expect(send(line.phone, { ...request, text: "changed" })).rejects.toThrow();
  expect(gateway.voice.text).toHaveBeenCalledOnce();
});

it("keeps a partial typed append uncertain and never retries provider work from its receipt", async () => {
  const gateway = await voiceGateway();
  const line = await talk(await gateway.dial(15n, phoneIdentity(), 29));
  gateway.voice.text.mockRejectedValueOnce(new Error("Synthetic append failure"));
  const request = { tag: "text" as const, call: line.call, line: line.dials, message: randomUUID(), text: "yes", viewing: {} };
  await send(line.phone, request);
  await vi.waitFor(async () => expect(await send(line.phone, { tag: "textStatus", call: line.call, line: line.dials, message: request.message })).toEqual({ state: "uncertain" }));
  expect(await send(line.phone, request)).toEqual({ state: "uncertain" });
  expect(gateway.voice.text).toHaveBeenCalledOnce();
  expect(gateway.voice.state.started).toBe(1);
});
const at = (gateway: VoiceGateway, owner: string) => owner === gatewayId ? {} : { instanceId: gateway.remote };

/** The voice reads the app's question, and the speaker falls quiet. */
async function readOut(gateway: VoiceGateway, line: Line, words: string) {
  await line.say({ speaking: true });
  gateway.voice.said("assistant", words);
  pass(9_000);
  await line.say({ speaking: false });
}
async function person(gateway: VoiceGateway, line: Line, words: string) {
  await line.say({ hearing: true });
  pass(400);
  await line.say({ hearing: false });
  gateway.voice.said("user", words);
}
async function waitingKey(gateway: VoiceGateway, kind: string) {
  const { value } = await gateway.voice.tool("list_waiting");
  return (value.items as { kind: string; key: string }[]).find(item => item.kind === kind)!.key;
}

it("offers voice on the paired gateway without forwarding it to the desktop owner", async () => {
  const gateway = await voiceGateway();
  const phone = await gateway.dial(3n);
  expect(phone.viewer.voice).toBe(true);
  expect(phone.session.profiles?.get(13)).toBe(30);
  expect(gateway.peer.client.profiles?.get(13)).toBe(14);
  await expect(phone.viewer.read("connect.voice", new Map([[1, "status"]]), gateway.remote)).rejects.toThrow("Invalid PWF3 value");
  expect(await send(phone, { tag: "status" })).toMatchObject({ state: "ready" });
  expect(gateway.voice.state.started).toBe(0);
});

it.each([[26, 15n], [27, 3n], [27, 7n]] as const)("refuses Full Access on CONNECT %i with scopes %s", async (version, scopes) => {
  const gateway = await voiceGateway();
  const phone = await gateway.dial(scopes, undefined, version);
  await expect(send(phone, { tag: "startLaunch", call: randomUUID(), sdp: offer })).rejects.toThrow();
  expect(gateway.voice.state.started).toBe(0);
});

it("requires a live visible phone before a Full Access launch and after reconnect", async () => {
  const gateway = await voiceGateway(7, 22, undefined, true);
  const line = await talk(await gateway.dial(), undefined, true, 0, true, true);
  const args = { instanceId: gatewayId, projectKey: "p", input: "go", executionMode: "full-access" };
  const forward = vi.fn(async () => ({ success: true, contentItems: [{ type: "inputText", text: "{}" }] }));
  const launch = () => gateway.voice.tool("create_instance_thread", args, forward);
  expect((await launch()).ok).toBe(false);
  await line.say({ visible: true });
  expect((await launch()).ok).toBe(true);
  line.dials++;
  await line.say({ speaking: false });
  expect((await launch()).ok).toBe(false);
  expect(forward).toHaveBeenCalledOnce();
});

it("does not admit Full Access on the model request alone, or after a lock and delayed tap", async () => {
  const gateway = await voiceGateway(7, 22, undefined, true);
  const line = await talk(await gateway.dial(), undefined, true, 0, true, true);
  line.answerLaunch = false;
  await line.say({ visible: true });
  const forward = vi.fn(async () => ({ success: true, contentItems: [{ type: "inputText", text: "{}" }] }));
  const launch = () => gateway.voice.tool("create_instance_thread", { instanceId: gatewayId, projectKey: "p", input: "go", executionMode: "full-access" }, forward);
  const first = launch();
  await vi.waitFor(() => expect(line.events.some(e => e.kind === "tool")).toBe(true));
  expect(forward).not.toHaveBeenCalled();
  const request = line.launch!;
  await line.say({ visible: false });
  await line.say({ visible: true });
  expect((await first).ok).toBe(false);
  const second = launch();
  await vi.waitFor(() => expect(line.launch).not.toBe(request));
  expect(await line.decide(request, true)).toEqual({ accepted: false });
  expect(await line.decide(line.launch!, false)).toEqual({ accepted: true });
  expect((await second).ok).toBe(false);
  expect(forward).not.toHaveBeenCalled();
});

it("cannot replay a normal call ID with a new launch permission", async () => {
  const gateway = await voiceGateway();
  const phone = await gateway.dial();
  const line = await talk(phone);
  await expect(send(phone, { tag: "startLaunch", call: line.call, sdp: offer })).rejects.toThrow();
  expect(gateway.voice.state.director?.fullLaunch).toBe(false);
  await line.end();
});

it("carries the offer, the answer, the words and the end of one call", async () => {
  const gateway = await voiceGateway();
  const phone = await gateway.dial();
  expect(await send(phone, { tag: "status" })).toEqual({ state: "ready", acts: true });
  const line = await talk(phone);
  await vi.waitFor(() => expect(line.events.map(({ kind }) => kind)).toEqual(["answer", "live"]));
  expect(gateway.voice.state.sdp).toBe(offer);
  gateway.voice.notify("transcript/delta", { role: "assistant", delta: "Hel" });
  gateway.voice.notify("transcript/delta", { role: "assistant", delta: "lo" });
  gateway.voice.said("assistant", "Hello.");
  await vi.waitFor(() => expect(line.events.at(-1)).toEqual({ kind: "said", role: "assistant", text: "Hello.", done: true }));
  await line.end();
  await vi.waitFor(() => expect(line.events.at(-1)).toEqual({ kind: "ended", reason: "ended" }));
  await vi.waitFor(() => expect(gateway.voice.state).toMatchObject({ live: 0, started: 1, stopped: 1, retired: 1 }));
  await vi.waitFor(async () => expect((await send(phone, { tag: "status" })).state).toBe("ready"));
});

// The gateway's own request, and one that waits on another computer.
describe.each([["its own computer", gatewayId], ["another computer", "remote"]] as const)("an approval on %s", (_name, place) => {
  const setup = async (command?: string, scopes?: bigint, native = false) => {
    const gateway = await voiceGateway(7, native);
    const id = place === gatewayId ? gatewayId : gateway.remote;
    const target = gateway.desks.get(id)!;
    target.state.serverRequests.push(approval("one", command));
    const phone = await gateway.dial(scopes);
    const line = await talk(phone);
    const key = await waitingKey(gateway, "approval");
    return { gateway, target, line, phone, key, where: at(gateway, id) };
  };

  it("requires the explicit request buttons after typed yes, leaving the approval open", async () => {
    const { gateway, target, line, key, where } = await setup(undefined, 15n, true);
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    await readOut(gateway, line, value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    gateway.voice.speak.mockClear();
    const message = randomUUID();
    await send(line.phone, { tag: "text", call: line.call, line: line.dials, message, text: "yes", viewing: {} });
    await vi.waitFor(() => expect(line.state()).toBe("tap"));
    expect(gateway.voice.speak).not.toHaveBeenCalled();
    await person(gateway, line, "Yes.");
    expect(target.respond).not.toHaveBeenCalled();
    expect(await waitingKey(gateway, "approval")).toBe(key);
  });

  it("leaves an unsubmitted approval open in Inbox when a yes from the old line arrives after reconnection", async () => {
    const { gateway, target, line, key, where } = await setup(undefined, 15n, true);
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    await readOut(gateway, line, value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    await line.say({ hearing: true });
    pass(400);
    await line.say({ hearing: false });
    // The audio service completes a transcript after the control line rolls.
    line.dials++;
    await line.say({ visible: true });
    gateway.voice.said("user", "Yes.");
    await vi.waitFor(() => expect(["allowed", "closed"]).toContain(line.state()));
    expect(target.respond).not.toHaveBeenCalled();
    expect(line.state()).toBe("closed");
    expect(await waitingKey(gateway, "approval")).toBe(key);
  });

  it("records one native decision on the selected owner for a spoken approval", async () => {
    const { gateway, target, line, key, where } = await setup(undefined, 15n, true);
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    await readOut(gateway, line, value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    await person(gateway, line, "Yes.");
    await vi.waitFor(() => expect(line.state()).toBe("allowed"));
    expect(target.respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "one", response: { decision: "accept" } }));
    for (const host of [gateway.gateway, gateway.owners[0]!]) {
      const rows = host.db!.raw.prepare(`
        SELECT receipt_json FROM pwf3_command_events WHERE json_extract(receipt_json, '$.tag') = 'operator.respond'
          AND json_extract(receipt_json, '$.state') = 'completed'
      `).all();
      expect(rows).toHaveLength((host.id === gatewayId) === (place === gatewayId) ? 1 : 0);
    }
  });

  it("is allowed by a yes that follows the whole question, once, for exactly that request", async () => {
    const { gateway, target, line, key, where } = await setup();
    const asked = await gateway.voice.tool("ask_for_approval", { key, ...where });
    expect(asked.value.say).toMatch(/^On (Laptop|Studio 1), the thread .* wants to run npm test in the folder app\. Should I approve it, yes or no\?$/u);
    // A second request with the same words waits too. It is not the one that was read.
    target.state.serverRequests.push(approval("two"));
    await readOut(gateway, line, asked.value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    expect(target.respond).not.toHaveBeenCalled();
    await person(gateway, line, "Yes.");
    await vi.waitFor(() => expect(line.state()).toBe("allowed"));
    expect(target.respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "one", threadId: "same", response: { decision: "accept" } }));
    expect(gateway.voice.speak).toHaveBeenLastCalledWith("Approved.");
    await person(gateway, line, "Yes.");
    await person(gateway, line, "Yes, approve it.");
    expect(target.respond).toHaveBeenCalledOnce();
  });

  it("reports the answer it is sending, whatever else is asked meanwhile", async () => {
    const { gateway, target, line, key, where } = await setup();
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    target.state.serverRequests.push(approval("two", "npm run lint"));
    const slow = Promise.withResolvers<void>();
    target.respond.mockImplementationOnce(async () => {
      await slow.promise;
      target.state.serverRequests.shift();
    });
    await readOut(gateway, line, value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    await person(gateway, line, "Yes.");
    await vi.waitFor(() => expect(target.respond).toHaveBeenCalledOnce());
    // A reconnect cannot cancel the decision already accepted by the owner.
    line.dials++;
    await line.say({ visible: true });
    await line.say({ approvals: true });
    await line.say({ muted: false });
    const { items } = (await gateway.voice.tool("list_waiting")).value as { items: { key: string }[] };
    const next = items.find(item => item.key !== key)!;
    expect(await gateway.voice.tool("ask_for_approval", { key: next.key, ...where })).toMatchObject({ ok: false, value: { message: expect.stringContaining("still sending") } });
    await line.say({ dismiss: line.asks().at(-1)!.ask });
    expect(line.state()).toBe("deciding");
    slow.resolve();
    await vi.waitFor(() => expect(line.state()).toBe("allowed"));
    expect(target.respond).toHaveBeenCalledOnce();
    expect(gateway.voice.speak).toHaveBeenLastCalledWith("Approved.");
    expect((await gateway.voice.tool("ask_for_approval", { key: next.key, ...where })).ok).toBe(true);
  });

  it("is refused by “decline it”, and left alone by “no”", async () => {
    const { gateway, target, line, key, where } = await setup();
    for (const [words, state] of [["No, not now.", "closed"], ["Decline it.", "declined"]] as const) {
      const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
      await readOut(gateway, line, value.say);
      await vi.waitFor(() => expect(line.state()).toBe("listening"));
      await person(gateway, line, words);
      await vi.waitFor(() => expect(line.state()).toBe(state));
    }
    expect(target.respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "one", response: { decision: "decline" } }));
  });

  it("is not allowed by typed words, by the voice, by a tool, or before the question ended", async () => {
    const { gateway, target, line, key, where } = await setup();
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    await line.say({ speaking: true });
    gateway.voice.said("user", "Yes.");
    await vi.waitFor(() => expect(gateway.voice.speak).toHaveBeenCalledWith(value.say));
    await readOut(gateway, line, value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    await line.say({ text: "Yes, approve it." });
    gateway.voice.said("assistant", "Yes.");
    // No tool approves, by any name.
    for (const tool of ["decide", "approve", "submit_server_request", "answer_question"]) {
      expect((await gateway.voice.tool(tool, { key, ...where, choice: "accept", answers: [{ id: "0", values: ["yes"] }] })).ok).toBe(false);
    }
    expect(target.respond).not.toHaveBeenCalled();
    expect(gateway.voice.state.director!.spec.tools.map(({ name }) => name)).toEqual(["list_waiting", "read_waiting", "factory_status", "end_call", "set_computer_use", "ask_for_approval", "answer_question", "mark_todo_done"]);
  });

  it("asks again when the request changed under the same name", async () => {
    const { gateway, target, line, key, where } = await setup();
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    await readOut(gateway, line, value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    target.state.serverRequests = [approval("one", "npm run other")];
    await person(gateway, line, "Yes.");
    await vi.waitFor(() => expect(line.state()).toBe("closed"));
    expect(target.respond).not.toHaveBeenCalled();
    // Closing the request reaches the phone before the independent speech RPC.
    await vi.waitFor(() => expect(gateway.voice.speak).toHaveBeenLastCalledWith(expect.stringContaining("This request changed")));
  });

  it("stops asking when the request changes while the person thinks", async () => {
    const { gateway, target, line, key, where } = await setup();
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    await readOut(gateway, line, value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    target.state.serverRequests = [approval("one", "npm run other")];
    pass(4_001);
    await vi.waitFor(() => expect(line.asks().at(-1)).toMatchObject({ state: "closed", note: expect.stringContaining("changed") }));
    await person(gateway, line, "Yes.");
    expect(target.respond).not.toHaveBeenCalled();
  });

  it("needs a tap when the person turned spoken approvals off", async () => {
    const gateway = await voiceGateway();
    const target = gateway.desks.get(place === gatewayId ? gatewayId : gateway.remote)!;
    target.state.serverRequests.push(approval("one"));
    const line = await talk(await gateway.dial(), undefined, true, 0, false);
    const key = await waitingKey(gateway, "approval");
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...at(gateway, place === gatewayId ? gatewayId : gateway.remote) });
    expect(value).toMatchObject({ needsTap: true, say: expect.stringContaining("Approving by voice is off") });
    await readOut(gateway, line, value.say);
    await person(gateway, line, "Yes.");
    expect(target.respond).not.toHaveBeenCalled();
  });

  it("stops listening for a yes when the person turns spoken approvals off during the call", async () => {
    const { gateway, target, line, key, where } = await setup();
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    await readOut(gateway, line, value.say);
    await vi.waitFor(() => expect(line.state()).toBe("listening"));
    await line.say({ approvals: false });
    await person(gateway, line, "Yes.");
    await vi.waitFor(() => expect(line.state()).toBe("closed"));
    expect((await gateway.voice.tool("ask_for_approval", { key, ...where })).value).toMatchObject({ needsTap: true });
    expect(target.respond).not.toHaveBeenCalled();
    await line.say({ approvals: true });
    expect((await gateway.voice.tool("ask_for_approval", { key, ...where })).value.needsTap).toBeUndefined();
  });

  it("needs a tap for what cannot be undone, and when the phone is locked", async () => {
    const { gateway, target, line, key, where } = await setup("git push --force");
    const { value } = await gateway.voice.tool("ask_for_approval", { key, ...where });
    expect(value).toMatchObject({ needsTap: true, say: expect.stringContaining("parked") });
    expect(value.say).not.toMatch(/tap|unlock|screen|button/iu);
    await vi.waitFor(() => expect(line.state()).toBe("tap"));
    await readOut(gateway, line, value.say);
    await person(gateway, line, "Yes.");
    target.state.serverRequests = [approval("one")];
    await line.say({ visible: false });
    expect((await gateway.voice.tool("ask_for_approval", { key, ...where })).value).toMatchObject({ needsTap: true, say: expect.stringContaining("parked") });
    await person(gateway, line, "Yes.");
    expect(target.respond).not.toHaveBeenCalled();
    expect(await waitingKey(gateway, "approval")).toBe(key);
    await line.say({ visible: true });
    const again = await gateway.voice.tool("ask_for_approval", { key, ...where });
    await readOut(gateway, line, again.value.say);
    await line.say({ visible: false });
    expect(gateway.voice.speak).toHaveBeenCalledWith(expect.stringContaining("parked"));
    expect(target.respond).not.toHaveBeenCalled();
  });

  it("does nothing for a phone that may only read", async () => {
    const { gateway, target, line, key, where } = await setup(undefined, 3n);
    expect(gateway.voice.state.director!.tools).not.toContain("send_message_to_thread");
    expect(gateway.voice.state.director!.spec.tools.map(({ name }) => name)).toEqual(["list_waiting", "read_waiting", "factory_status", "end_call"]);
    // A worker can still name a tool it was never given.
    for (const tool of ["ask_for_approval", "answer_question", "mark_todo_done"]) {
      expect((await gateway.voice.state.director!.call({ own: true, tool, arguments: { key, ...where, answers: [{ id: "0" }] } }, async () => ({ success: true })) as { success: boolean }).success).toBe(false);
    }
    const forward = vi.fn(async () => ({ success: true, contentItems: [] }));
    expect((await gateway.voice.tool("send_message_to_thread", { backend: "codex", threadId: "same", prompt: "hi", ...where }, forward)).ok).toBe(false);
    expect(forward).not.toHaveBeenCalled();
    expect(line.asks()).toEqual([]);
    expect(target.respond).not.toHaveBeenCalled();
  });
});

it.each(["owner", "pinned"] as const)("applies exclusions set while the person is answering a start card (%s)", async route => {
  const gateway = await voiceGateway(7, 22);
  const destination = route === "pinned" ? gateway.remote : gatewayId;
  gateway.desks.get(gatewayId)!.state.todos = [{
    id: "card", backend: "codex", threadId: "same", title: "Audit", kind: "handoff", status: "open", createdAt: 1, updatedAt: 1,
    action: { type: "start_thread", prompt: "Audit it.", executionMode: "default",
      ...(route === "pinned" ? { directorDestination: { instanceId: destination, instanceLabel: "Studio 1", isLocal: false } } : {}) },
  } as ThreadTodo];
  const run = vi.spyOn(gateway.gateway.owner.todos!, "runAction");
  const line = await talk(await gateway.dial());
  const key = await waitingKey(gateway, "todo");
  await gateway.voice.tool("read_waiting", { key });
  const { value } = await gateway.voice.tool("ask_for_approval", { key });
  await readOut(gateway, line, value.say);
  await vi.waitFor(() => expect(line.state()).toBe("listening"));
  expect((await gateway.voice.tool("set_computer_use", { instanceId: destination, use: "exclude" })).ok).toBe(true);
  await person(gateway, line, "Go ahead and approve it.");
  await vi.waitFor(() => expect(["allowed", "closed"]).toContain(line.state()));
  expect(run).not.toHaveBeenCalled();
  expect(line.asks().at(-1)?.note).toContain("excluded");
});

it("does not guess a remote card's pinned destination from its display label", async () => {
  const gateway = await voiceGateway();
  gateway.desks.get(gateway.remote)!.state.todos = [{
    id: "card", backend: "codex", threadId: "same", title: "Audit", kind: "handoff", status: "open", createdAt: 1, updatedAt: 1,
    action: { type: "start_thread", prompt: "Audit it.", executionMode: "default",
      directorDestination: { instanceId: gatewayId, instanceLabel: "Laptop", isLocal: false } },
  } as ThreadTodo];
  await talk(await gateway.dial());
  const args = { key: await waitingKey(gateway, "todo"), instanceId: gateway.remote };
  await gateway.voice.tool("read_waiting", args);
  expect((await gateway.voice.tool("ask_for_approval", args)).value).toMatchObject({ needsTap: true });
});

it("reads a card before its action can be asked for, and runs exactly that action", async () => {
  const gateway = await voiceGateway();
  const { state } = gateway.desks.get(gatewayId)!;
  const card = (executionMode: string) => ({ id: "card", backend: "codex", threadId: "same", title: "Audit the importer", kind: "handoff", status: "open", createdAt: 1, updatedAt: 1,
    action: { type: "start_thread", prompt: "Audit it.", executionMode } }) as ThreadTodo;
  state.todos = [card("default")];
  const runAction = vi.spyOn(gateway.gateway.owner.todos!, "runAction");
  const line = await talk(await gateway.dial());
  const key = await waitingKey(gateway, "todo");
  expect((await gateway.voice.tool("ask_for_approval", { key })).value.message).toContain("Read this card");
  expect((await gateway.voice.tool("read_waiting", { key })).value.prompt).toBe("Audit it.");
  const { value } = await gateway.voice.tool("ask_for_approval", { key });
  await readOut(gateway, line, value.say);
  await vi.waitFor(() => expect(line.state()).toBe("listening"));
  await person(gateway, line, "Go ahead and approve it.");
  await vi.waitFor(() => expect(line.state()).toBe("allowed"));
  expect(runAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "card", actionId: "start_thread", start: expect.objectContaining({ executionMode: "default" }) }));
  const listing = await gateway.voice.tool("list_federation_instances", {}, async () => ({
    success: true, contentItems: [{ type: "inputText", text: JSON.stringify({
      instances: [{ instanceId: gatewayId, isLocal: true, status: "connected", capabilities: [] }],
    }) }],
  }));
  expect(listing.value.instances[0].placement.startsThisCall).toBe(1);
  state.todos = [card("full-access")];
  await gateway.voice.tool("read_waiting", { key });
  expect((await gateway.voice.tool("ask_for_approval", { key })).value).toMatchObject({ needsTap: true });
});

it.each([false, true])("keeps a spoken answer local to the connection that read the request, owner changed %s", async replaced => {
  const rig = await voiceGateway(7, 26);
  const { state, answer } = rig.desks.get(rig.remote)!;
  state.questions.push({ backend: "codex", threadId: "same", messageId: "ask", createdAt: 1,
    questions: [{ title: "Which release?", options: ["Beta", "Stable"] }] });
  const laptop = rig.owners[1]!;
  rig.gateway.grants.set(laptop.id, 7);
  laptop.grants.set(gatewayId, 7);
  const other = await link(rig.gateway, laptop, 26);
  await talk(await rig.dial());
  const key = await waitingKey(rig, "question");
  const args = { key, instanceId: rig.remote, answers: [{ id: "0", values: ["Beta"] }] };
  expect((await rig.voice.tool("read_waiting", args)).ok).toBe(true);
  other.close();
  if (replaced) {
    rig.peer.close();
    await link(rig.gateway, rig.owners[0]!, 26);
    const stale = await rig.voice.tool("answer_question", args);
    expect(stale.ok).toBe(false);
    expect(stale.value.message).toContain("read_waiting");
    expect(answer).not.toHaveBeenCalled();
    expect((await rig.voice.tool("read_waiting", args)).ok).toBe(true);
  }
  expect((await rig.voice.tool("answer_question", args)).value).toMatchObject({ outcome: "replied" });
  expect(answer).toHaveBeenCalledOnce();
});

it("sends the person’s own answer to an agent’s question", async () => {
  const gateway = await voiceGateway();
  const { state, answer } = gateway.desks.get(gateway.remote)!;
  state.questions.push({ backend: "codex", threadId: "same", messageId: "ask", createdAt: 1, questions: [{ title: "Which release?", options: ["Beta", "Stable"] }] });
  await talk(await gateway.dial());
  const key = await waitingKey(gateway, "question");
  const args = { key, instanceId: gateway.remote, answers: [{ id: "0", values: ["Beta"] }] };
  expect((await gateway.voice.tool("answer_question", args)).value.message).toContain("Read this item");
  await gateway.voice.tool("read_waiting", args);
  expect((await gateway.voice.tool("answer_question", args)).value).toMatchObject({ outcome: "replied" });
  expect(answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: "same", text: expect.stringContaining("Beta") }));
});

describe("ordinary tools", () => {
  const row = (instanceId: string, title: string) => ({ instanceId, instanceLabel: "x", isLocal: instanceId === gatewayId, backend: "codex", threadId: "same", title, running: false, unread: true, needsInput: false });
  const result = (value: unknown) => ({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify(value) }] });

  it("shows the threads the answer names, and none on a computer this phone may not read", async () => {
    const gateway = await voiceGateway(0);
    const line = await talk(await gateway.dial());
    const { value } = await gateway.voice.tool("list_attention_threads", {}, async () => result({ threads: [row(gatewayId, "Login page"), row(gateway.remote, "Secret plan")], instances: [] }));
    expect(value.threads.map(({ title }: VoiceThread) => title)).toEqual(["Login page"]);
    await vi.waitFor(() => expect(line.events.find(({ kind }) => kind === "threads")).toMatchObject({ threads: [{ title: "Login page", computer: "Laptop", unread: true }] }));
    expect(JSON.stringify(line.events)).not.toContain("Secret plan");
  });

  it("reads no thread on a computer that keeps its threads from phones, though this computer could", async () => {
    const gateway = await voiceGateway(0);
    await talk(await gateway.dial());
    const forward = vi.fn(async () => result({ title: "Secret plan" }));
    const { ok, value } = await gateway.voice.tool("read_thread", { backend: "codex", threadId: "same", instanceId: gateway.remote }, forward);
    expect(ok).toBe(false);
    expect(value.message).toContain("Studio 1 doesn’t share its threads with this phone");
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([[0, 22], [3, 22], [7, 20], [7, 22]] as const)("lists only owner-shared profiles and recommends manageable destinations (grant %i, version %i)", async (grant, version) => {
    const gateway = await voiceGateway(grant, version);
    await talk(await gateway.dial());
    const instances = [gatewayId, gateway.remote].map(instanceId => ({
      instanceId, isLocal: instanceId === gatewayId, status: "connected", capabilities: ["thread_navigation", "turn_control", "launchpad_metadata"],
    }));
    const { ok, value } = await gateway.voice.tool("list_federation_instances", { includeLoad: true },
      async () => result({ instances, totalCount: instances.length }));
    expect(ok).toBe(true);
    expect(value.instances.map((item: { instanceId: string }) => item.instanceId)).toEqual(grant ? [gatewayId, gateway.remote] : [gatewayId]);
    // An operating owner link supplies manage only when the phone itself has it.
    expect(new Set(value.suggestedInstanceIds)).toEqual(new Set(grant === 7 && version === 22 ? [gatewayId, gateway.remote] : [gatewayId]));
  });

  it("acts only where this phone may act, on the thread that was named, and passes on no file or access", async () => {
    const gateway = await voiceGateway(3);
    await talk(await gateway.dial());
    const forward = vi.fn(async (_args: unknown) => result({ disposition: "queued" }));
    const message = { backend: "codex", threadId: "same", prompt: "Go on" };
    expect((await gateway.voice.tool("send_message_to_thread", { ...message, instanceId: gateway.remote }, forward)).value.message).toContain("may only read on Studio 1");
    expect((await gateway.voice.tool("send_message_to_thread", { ...message, attachments: [{ sourcePath: "/etc/hosts" }] }, forward)).ok).toBe(false);
    const denied = await gateway.voice.tool("create_instance_thread", {
      instanceId: gatewayId, projectKey: "p", input: "x", executionMode: "full-access",
    }, forward);
    expect(denied.value.message).toBe("More access needs a tap, so it can wait until you’re parked.");
    expect(forward).not.toHaveBeenCalled();
    // Without an owner the tool must not go and look for the thread elsewhere.
    expect((await gateway.voice.tool("send_message_to_thread", { ...message, sandbox: "danger-full-access" }, forward)).ok).toBe(true);
    expect(forward).toHaveBeenLastCalledWith({ ...message, includeRemote: false });
  });

  it.each(["local", "remote"])("settles only an identified idle thread on its exact %s owner", async where => {
    const gateway = await voiceGateway(7, 22, undefined, true);
    const line = await talk(await gateway.dial());
    const local = where === "local";
    const instanceId = local ? gatewayId : gateway.remote;
    const target = { backend: "codex", threadId: "same" };
    const args = { ...target, instanceId, settled: true };
    const forward = vi.fn(async (_args: unknown) => result({ changed: true }));
    const settle = (extra = {}) => gateway.voice.tool("mutate_thread", { ...args, ...extra }, forward);
    expect((await settle()).ok).toBe(false);
    await gateway.voice.tool("search_threads", { query: "Login" }, async () => result({ threads: [row(instanceId, "Login")] }));
    expect((await settle()).ok).toBe(false);
    await line.say({ visible: true });
    for (const extra of [{ archive: true }, { executionMode: "default" }, { title: "X" }, { pinned: true },
      { threadId: "other" }, { instanceId: undefined }, { settled: "true" }]) {
      expect((await settle(extra)).ok).toBe(false);
    }
    expect(forward).not.toHaveBeenCalled();
    expect((await settle()).ok).toBe(true);
    expect(forward).toHaveBeenCalledExactlyOnceWith({ ...target, settled: true, ...(local ? { includeRemote: false } : { instanceId }) });
    expect((await settle({ settled: false })).ok).toBe(true);
    await line.say({ visible: false });
    expect((await settle()).ok).toBe(false);
    await line.say({ visible: true });
    if (local) line.phone.pin.scopes = 3n;
    else gateway.owners[0]!.grants.set(gatewayId, 3);
    expect((await settle()).ok).toBe(false);
    expect(forward).toHaveBeenCalledTimes(2);
  });

  it("requires phone confirmation before an open can identify a thread for settlement", async () => {
    const gateway = await voiceGateway(7, 22, undefined, true);
    const line = await talk(await gateway.dial());
    await line.say({ visible: true });
    const target = { backend: "codex", threadId: "same", instanceId: gatewayId };
    const forward = vi.fn(async () => result({ changed: true }));
    const settle = () => gateway.voice.tool("mutate_thread", { ...target, settled: true }, forward);
    // Expire only the open deadline. The encrypted connection keeps its own clock.
    const { setTimeout: wait } = globalThis;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
      wait(run, ms === 6_000 ? 0 : ms)) as typeof setTimeout);
    const failed = await gateway.voice.tool("open_thread", target);
    timer.mockRestore();
    expect(failed.value.message).toContain("did not open");
    expect((await settle()).ok).toBe(false);
    const pending = gateway.voice.tool("open_thread", target);
    await vi.waitFor(() => expect(line.events.filter(event => event.kind === "open")).toHaveLength(2));
    expect((await settle()).ok).toBe(false);
    expect(forward).not.toHaveBeenCalled();
    await line.say({ viewing: { thread: { backend: target.backend, threadId: target.threadId } } });
    expect((await pending).ok).toBe(true);
    expect((await settle()).ok).toBe(true);
    expect(forward).toHaveBeenCalledOnce();
  });

  it("opens a thread on the phone and says so only when the phone shows it", async () => {
    const gateway = await voiceGateway();
    const line = await talk(await gateway.dial());
    const opened = gateway.voice.tool("open_thread", { backend: "codex", threadId: "same", instanceId: gateway.remote });
    await vi.waitFor(() => expect(line.events.at(-1)).toMatchObject({ kind: "open", thread: { owner: gateway.remote, threadId: "same" } }));
    await line.say({ viewing: { owner: gateway.remote, thread: { backend: "codex", threadId: "same" } } });
    expect((await opened).value).toMatchObject({ opened: true });
    expect((await gateway.voice.tool("read_operator_focus")).value).toMatchObject({ view: "thread", thread: { instanceId: gateway.remote } });
    // The phone still shows the first thread when the call ends.
    const other = gateway.voice.tool("open_thread", { backend: "codex", threadId: "another" });
    await vi.waitFor(() => expect(line.events.at(-1)).toMatchObject({ kind: "open", thread: { threadId: "another" } }));
    await line.end();
    expect((await other).value.message).toContain("did not open");
  });

  it("opens nothing on a locked phone", async () => {
    const gateway = await voiceGateway();
    const line = await talk(await gateway.dial());
    await line.say({ visible: false });
    expect((await gateway.voice.tool("open_thread", { backend: "codex", threadId: "other" })).value.message).toContain("locked");
  });
});

describe("the phone’s connection", () => {
  it("can break and come back without losing a word", async () => {
    const gateway = await voiceGateway();
    const user = phoneIdentity();
    const line = await talk(await gateway.dial(15n, user));
    await vi.waitFor(() => expect(line.events).toHaveLength(2));
    line.phone.close();
    gateway.voice.said("assistant", "Two threads wait on you.");
    const again = await talk(await gateway.dial(15n, user), line.call, false, line.after);
    await vi.waitFor(() => expect(again.events.map(({ kind }) => kind)).toEqual(["said"]));
    expect(gateway.voice.state).toMatchObject({ live: 1, started: 1 });
  });

  it("keeps a fresh launch prompt behind the empty replay boundary after a multi-batch reconnect", async () => {
    const gateway = await voiceGateway(7, 22, undefined, true);
    const phone = await gateway.dial(), call = randomUUID();
    await send(phone, { tag: "startLaunch", call, sdp: offer });
    const initial = await send(phone, { tag: "listenLaunch", call, line: 1, after: 0 });
    for (let i = 0; i < 70; i++) gateway.voice.said("assistant", "Backlog " + i);
    await send(phone, { tag: "push", call, line: 2, visible: true });
    const listen = (after: number) => send(phone, { tag: "listenLaunch", call, line: 2, after });
    const first = await listen(initial.events.at(-1)!.seq);
    expect(first.events).toHaveLength(64);
    const forward = vi.fn(async () => ({ success: true, contentItems: [{ type: "inputText", text: "{}" }] }));
    const pending = gateway.voice.tool("create_instance_thread", {
      instanceId: gatewayId, projectKey: "p", input: "go", executionMode: "full-access",
    }, forward);
    const last = await listen(first.events.at(-1)!.seq);
    expect(last.events).toHaveLength(6);
    expect(last.launch).toBeUndefined();
    const after = last.events.at(-1)!.seq;
    expect(await listen(after)).toEqual({ events: [] });
    const fresh = await listen(after);
    expect(fresh.launch).toMatchObject({ project: "p" });
    expect(fresh.events[0]?.event).toMatchObject({ kind: "tool", state: "running", use: fresh.launch!.use });
    expect(forward).not.toHaveBeenCalled();
    await send(phone, { tag: "decideLaunch", call, line: 2, request: fresh.launch!.request, allow: true });
    expect((await pending).ok).toBe(true);
    expect(forward).toHaveBeenCalledOnce();
    await send(phone, { tag: "end", call });
  });

  it("ends replay even if a finished sentence replaced its last pending fragment", async () => {
    const gateway = await voiceGateway();
    const phone = await gateway.dial(), call = randomUUID();
    await send(phone, { tag: "start", call, sdp: offer });
    const first = await send(phone, { tag: "pull", call, line: 1, after: 0 });
    gateway.voice.notify("transcript/delta", { role: "assistant", delta: "The" });
    await send(phone, { tag: "push", call, line: 2, visible: true });
    gateway.voice.said("assistant", "The end.");
    const next = () => send(phone, { tag: "pull", call, line: 2, after: first.events.at(-1)!.seq });
    expect((await next()).events).toEqual([]);
    expect((await next()).events).toMatchObject([{ event: { kind: "said", text: "The end." } }]);
    await send(phone, { tag: "end", call });
  });

  it("gives each piece of a sentence once, and nothing after the end", async () => {
    const gateway = await voiceGateway();
    const phone = await gateway.dial();
    const call = randomUUID();
    const pull = async (after: number) => (await send(phone, { tag: "pull", call, line: 1, after })).events.map(({ event }) => event.kind === "said" ? event.text : event.kind);
    const piece = (delta: string) => gateway.voice.notify("transcript/delta", { role: "assistant", delta });
    await send(phone, { tag: "start", call, sdp: offer });
    expect(await pull(0)).toEqual(["answer", "live"]);
    piece("Two ");
    piece("threads");
    expect(await pull(2)).toEqual(["Two threads"]);
    // The reply above may still be on its way, so its words can no longer grow.
    piece(" wait");
    expect(await pull(2)).toEqual(["Two threads", " wait"]);
    piece(" on");
    gateway.voice.said("assistant", "Two threads wait on you.");
    expect(await pull(4)).toEqual(["Two threads wait on you."]);
    await send(phone, { tag: "end", call });
    await gateway.voice.tool("list_waiting");
    expect(await pull(6)).toEqual(["ended"]);
  });

  it("holds the phone’s rights only while it is there", async () => {
    const gateway = await voiceGateway();
    const target = gateway.desks.get(gatewayId)!;
    target.state.serverRequests.push(approval("one"));
    const line = await talk(await gateway.dial());
    const key = await waitingKey(gateway, "approval");
    const { value } = await gateway.voice.tool("ask_for_approval", { key });
    await readOut(gateway, line, value.say);
    await line.say({ hearing: true });
    line.phone.close();
    gateway.voice.said("user", "Yes.");
    await vi.waitFor(() => expect(gateway.voice.speak).toHaveBeenCalledWith(expect.stringContaining("did not go through")));
    expect(target.respond).not.toHaveBeenCalled();
    expect((await gateway.voice.tool("read_waiting", { key })).ok).toBe(false);
  });

  it("belongs to one phone. Another is told that voice is in use, and cannot reach the call", async () => {
    const gateway = await voiceGateway();
    const line = await talk(await gateway.dial());
    const other = await gateway.dial();
    expect(await send(other, { tag: "status" })).toMatchObject({ state: "busy" });
    await expect(send(other, { tag: "start", call: randomUUID(), sdp: offer })).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
    for (const call of [{ tag: "pull", line: 1, after: 0 }, { tag: "push", line: 1, hearing: true }] as const) {
      await expect(send(other, { ...call, call: line.call })).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    }
    await send(other, { tag: "end", call: line.call });
    expect(gateway.voice.state.live).toBe(1);
  });

  it("replaces its own earlier call, and repeats a start without a second one", async () => {
    const gateway = await voiceGateway();
    const phone = await gateway.dial();
    const first = await talk(phone);
    await send(phone, { tag: "start", call: first.call, sdp: offer });
    expect(gateway.voice.state.started).toBe(1);
    first.on = false;
    const second = await talk(phone);
    await vi.waitFor(() => expect(second.events).toHaveLength(2));
    expect(gateway.voice.state).toMatchObject({ live: 1, started: 2, stopped: 1 });
    // What the first one still sends does not reach the second.
    await expect(send(phone, { tag: "push", call: first.call, line: 1, text: "Go on" })).rejects.toThrow();
    await send(phone, { tag: "end", call: first.call });
    expect(gateway.voice.text).not.toHaveBeenCalled();
    expect(gateway.voice.state.live).toBe(1);
  });
});

it("says that the last call still finishes its work, and does not wait for it without end", async () => {
  const gateway = await voiceGateway();
  const phone = await gateway.dial(), other = await gateway.dial();
  const first = await talk(phone);
  await vi.waitFor(() => expect(first.events).toHaveLength(2));
  const work = Promise.withResolvers<void>();
  gateway.voice.state.working = work.promise;
  const { setTimeout: wait } = globalThis;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => wait(run, ms === 15_000 ? 20 : ms)) as typeof setTimeout);
  onTestFinished(() => { vi.restoreAllMocks(); });
  await expect(send(phone, { tag: "start", call: randomUUID(), sdp: offer })).rejects.toThrow(/still finishing/u);
  expect(await send(phone, { tag: "status" })).toMatchObject({ state: "busy", detail: expect.stringContaining("still finishing") });
  expect(await send(other, { tag: "status" })).toMatchObject({ state: "busy", detail: expect.stringContaining("another phone") });
  work.resolve();
  await vi.waitFor(async () => expect((await send(phone, { tag: "status" })).state).toBe("ready"));
  const next = await talk(phone);
  await vi.waitFor(() => expect(next.events).toHaveLength(2));
});

it("says why voice cannot start", async () => {
  const gateway = await voiceGateway();
  const phone = await gateway.dial();
  gateway.voice.port.capability = async () => ({ available: false, reason: "Live voice requires Codex 0.159 or newer." });
  expect(await send(phone, { tag: "status" })).toMatchObject({ state: "old-codex", detail: expect.stringContaining("0.159") });
  gateway.voice.port.capability = async () => { throw new Error("no account"); };
  expect(await send(phone, { tag: "status" })).toMatchObject({ state: "signed-out" });
  gateway.voice.state.failStart = "The service is full.";
  const line = await talk(phone);
  await vi.waitFor(() => expect(line.events.at(-1)).toEqual({ kind: "ended", reason: "service", detail: "The service is full." }));
  // An older gateway never offered it.
  const old = await gateway.dial(15n, phoneIdentity(), 14);
  expect(old.viewer.voice).toBe(false);
});

it.each([
  "After this, let's end the call.", "Okay, hang up.", "Yes, end the call.",
])("leaves an unanswered approval in Inbox without repeating it for %s", async words => {
  const gateway = await voiceGateway();
  const desk = gateway.desks.get(gatewayId)!;
  desk.state.serverRequests.push(approval("wait"));
  const phone = await gateway.dial();
  const line = await talk(phone);
  const key = await waitingKey(gateway, "approval");
  const question = await gateway.voice.tool("ask_for_approval", { key });
  await readOut(gateway, line, question.value.say);
  await vi.waitFor(() => expect(line.state()).toBe("listening"));
  await person(gateway, line, words);
  const { ok, value } = await gateway.voice.tool("end_call", { summary: "Your build is running." });
  expect(ok).toBe(true);
  expect(value.say).toMatch(/Your build is running.*approval.*inbox/iu);
  await vi.waitFor(() => expect(line.events).toContainEqual(expect.objectContaining({ kind: "closing", summary: value.say })));
  expect(line.state()).toBe("closed");
  expect(gateway.voice.speak).not.toHaveBeenCalled();
  expect(gateway.voice.state.live).toBe(1);
  await line.end();
  expect(desk.state.serverRequests).toHaveLength(1);
  expect(desk.respond).not.toHaveBeenCalled();
});

it("reminds the person about an open spoken card decision without answering or repeating it", async () => {
  const gateway = await voiceGateway();
  const { state } = gateway.desks.get(gatewayId)!;
  state.todos = [{ id: "card", backend: "codex", threadId: "same", title: "Audit the importer", kind: "handoff", status: "open",
    createdAt: 1, updatedAt: 1, action: { type: "start_thread", prompt: "Audit it.", executionMode: "default" } } as ThreadTodo];
  const run = vi.spyOn(gateway.gateway.owner.todos!, "runAction");
  const line = await talk(await gateway.dial());
  const key = await waitingKey(gateway, "todo");
  await gateway.voice.tool("read_waiting", { key });
  const question = await gateway.voice.tool("ask_for_approval", { key });
  await readOut(gateway, line, question.value.say);
  await vi.waitFor(() => expect(line.state()).toBe("listening"));
  await person(gateway, line, "End the call.");
  const { value } = await gateway.voice.tool("end_call", { summary: "The task is running." });
  expect(value.say).toBe("The task is running. Check your inbox for the decision we left open.");
  expect(gateway.voice.speak).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  await line.end();
});

it("keeps CONNECT 18 on manual hang-up", async () => {
  const gateway = await voiceGateway();
  const phone = await gateway.dial(15n, phoneIdentity(), 18);
  const line = await talk(phone);
  await person(gateway, line, "Hang up.");
  expect(gateway.voice.state.director!.spec.tools.map(tool => tool.name)).not.toContain("end_call");
  expect(gateway.voice.state.director!.instructions).toContain("parked");
  await line.end();
});

it("requires a playback offer even if another development build advertises the same version", async () => {
  const gateway = await voiceGateway();
  const phone = await gateway.dial();
  const call = randomUUID();
  await send(phone, { tag: "start", call, sdp: offer });
  await vi.waitFor(() => expect(gateway.voice.state.director).toBeDefined());
  expect(gateway.voice.state.director!.spec.tools.map(tool => tool.name)).not.toContain("end_call");
  await send(phone, { tag: "end", call });
});

// #5992. The owner of the proposal and the owner of the work need not match.
it.each([
  "admit", "revoke", "exclude", "change", "lost", "duplicate", "unknown", "sibling", "earlier", "reader", "denied",
  "claimed", "end", "receipt", "receiptConflict", "receiptInvalid", "receiptMissing", "receiptDenied",
] as const)(
  "uses the authenticated pin despite a stale duplicate label (%s)", async change => {
  const gateway = await voiceGateway(7, 22, change === "duplicate" ? ["Studio", "Studio"] : undefined);
  const target = gateway.owners[1]!;
  gateway.gateway.grants.set(target.id, 7);
  target.grants.set(gatewayId, 7);
  await link(gateway.gateway, target, change === "earlier" ? 20 : 22);
  if (change === "reader") gateway.owners[0]!.grants.set(gatewayId, 3);
  if (change === "denied") target.grants.set(gatewayId, 3);
  gateway.desks.get(gateway.remote)!.state.todos = [{
    id: "card", backend: "codex", threadId: "same", title: "Audit", kind: "handoff", status: "open", createdAt: 1, updatedAt: 1,
    action: { type: "start_thread", prompt: "Audit it.", executionMode: "default",
      directorDestination: { instanceId: target.id, instanceLabel: "Studio 1", isLocal: false } },
  } as ThreadTodo];
  const line = await talk(await gateway.dial(15n, undefined, undefined, "00000000-0000-4000-8000-000000000300"));
  const args = { key: await waitingKey(gateway, "todo"), instanceId: gateway.remote };
  if (change === "sibling" || change === "unknown") {
    if (change === "sibling") {
      const instances = [gatewayId, target.id].map(instanceId => ({
        instanceId, isLocal: instanceId === gatewayId, status: "connected", capabilities: [], host: { machineId: "one" },
      }));
      const list = await gateway.voice.tool("list_federation_instances", {}, async () => ({
        success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ instances }) }],
      }));
      expect(list.value.instances).toHaveLength(2);
    }
    expect((await gateway.voice.tool("set_computer_use", { instanceId: gatewayId, use: "exclude" })).ok).toBe(true);
  }
  const read = await gateway.voice.tool("read_waiting", args);
  expect(read.ok).toBe(true);
  expect(JSON.stringify(read.value)).not.toContain(target.id);
  if (change === "end") {
    const bridge = gateway.gateway.connectBridge;
    const resolve = bridge.ownerThreads.bind(bridge);
    const pending = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(bridge, "ownerThreads").mockImplementation((phone, id) => {
      const route = resolve(phone, id);
      if (id !== target.id || typeof route === "string") return route;
      return { ...route, call: async (...args) => {
        const reply = await route.call(...args);
        if (args[0] === "connect.checkStart") {
          pending.resolve();
          await resume.promise;
        }
        return reply;
      } };
    });
    const ask = gateway.voice.tool("ask_for_approval", args);
    await pending.promise;
    await line.end();
    const intervals = vi.spyOn(globalThis, "setInterval");
    try {
      resume.resolve();
      expect((await ask).ok).toBe(false);
      expect(intervals).not.toHaveBeenCalled();
    } finally {
      for (const timer of intervals.mock.results) if (timer.type === "return") clearInterval(timer.value);
      intervals.mockRestore();
    }
    return;
  }
  if (change === "admit") expect(read.value.parts).toContainEqual(expect.objectContaining({ label: "Computer", text: "Studio 2" }));
  const { value } = await gateway.voice.tool("ask_for_approval", args);
  if (["duplicate", "unknown", "sibling", "earlier", "reader", "denied"].includes(change)) {
    expect(value.needsTap).toBe(true);
    expect(line.asks()).toEqual([]);
    return;
  }
  expect(value.needsTap).toBeUndefined();
  expect(value.say).toContain("Studio 2");
  await readOut(gateway, line, value.say);
  await vi.waitFor(() => expect(line.state()).toBe("listening"));
  const launches: string[] = [];
  const commands: string[] = [];
  const refused = change === "receiptConflict" || change === "receiptInvalid";
  if (change.startsWith("receipt")) {
    const bridge = gateway.gateway.connectBridge;
    const resolve = bridge.ownerThreads.bind(bridge);
    vi.spyOn(bridge, "ownerThreads").mockImplementation((phone, id) => {
      const route = resolve(phone, id);
      if (id !== gateway.remote || typeof route === "string") return route;
      return { ...route, call: async (...args) => {
        const reply = await route.call(...args);
        if (args[0].startsWith("command.")) commands.push(args[0]);
        if (args[0] === "command.dispatch") throw new Error("Lost a completed action reply");
        if (args[0] === "command.receipt" && (change === "receiptMissing" || change === "receiptDenied")) {
          const code = change === "receiptMissing" ? E.ERR_RESOURCE_NOT_FOUND : E.ERR_SCOPE_DENIED;
          return { ok: false as const, error: { code, retryable: false } };
        }
        return reply;
      } };
    });
  }
  const run = vi.spyOn(gateway.owners[0]!.owner.todos!, "runAction").mockImplementation(async ({ phoneStart }) => {
    phoneStart!.check();
    if (refused) throw new ThreadTodoError(change === "receiptConflict" ? "conflict" : "invalid_arguments", "Card refused");
    await startsFor(target.connectBridge).bind(phoneStart!.ref, gateway.remote, () => {}).admit();
    launches.push(phoneStart!.ref.destination);
    if (change === "claimed") gateway.owners[0]!.grants.set(gatewayId, 3);
    if (change === "lost" || change === "claimed") throw new Error("lost answer");
    return { updatedAt: 2 };
  });
  if (change === "revoke") target.grants.set(gatewayId, 3);
  if (change === "exclude") await gateway.voice.tool("set_computer_use", { instanceId: target.id, use: "exclude" });
  if (change === "change") {
    const action = gateway.desks.get(gateway.remote)!.state.todos[0]!.action;
    if (action?.type === "start_thread") action.directorDestination!.instanceId = gatewayId;
  }
  await person(gateway, line, "Go ahead and approve it.");
  await vi.waitFor(() => expect(["allowed", "closed"]).toContain(line.state()));
  const confirmed = change === "admit" || change === "receipt";
  const unknown = change === "lost" || change === "claimed" || change === "receiptMissing" || change === "receiptDenied";
  const admitted = confirmed || unknown;
  if (change.startsWith("receipt")) expect(commands).toEqual(["command.dispatch", "command.receipt"]);
  expect(run).toHaveBeenCalledTimes(admitted || refused ? 1 : 0);
  expect(launches).toEqual(admitted ? [target.id] : []);
  expect(line.state()).toBe(confirmed ? "allowed" : "closed");
  if (refused) expect(gateway.voice.speak).toHaveBeenCalledWith(expect.stringContaining("That did not go through"));
  if (unknown) expect(gateway.voice.speak).toHaveBeenCalledWith(expect.stringContaining("don’t know"));
  if (refused || change === "receiptMissing" || change === "receiptDenied") {
    const next = await gateway.voice.tool("ask_for_approval", args);
    expect(next.value.needsTap).toBe(refused ? undefined : true);
    expect(commands).toEqual(["command.dispatch", "command.receipt"]);
  }
});
