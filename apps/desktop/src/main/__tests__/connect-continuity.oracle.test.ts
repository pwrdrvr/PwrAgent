import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { operatorServerRequestItemKey } from "@pwragent/shared/contracts/operator-requests";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { readHistory, transcriptItems, tuple, turnDispatch } from "../../../../../packages/federation/relay/viewer";
import { link, thread } from "./helpers/connect-topology";
import { approval, talk, voiceGateway, type VoiceGateway } from "./helpers/phone-voice";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [], directories: [] }) }));

// All three have the same backend and thread ID. Only the intended owner's
// transcript, inbox and actual submitted text can establish correct routing.
async function fleet() {
  const t = await voiceGateway();
  const home = t.gateway, m2 = t.owners[0]!, m5 = t.owners[1]!;
  const phone = await t.dial();
  onTestFinished(() => phone.close());
  const line = await talk(await t.dial(15n, phone.user));
  for (const computer of [home, m2, m5]) {
    t.desks.get(computer.id)!.state.serverRequests.push(approval(computer.id));
  }
  const connect = async () => {
    home.grants.set(m5.id, 7);
    m5.grants.set(home.id, 7);
    const peer = await link(home, m5, 14);
    t.refresh();
    return peer;
  };
  const post = async (owner: string, text: string) => {
    const params = await turnDispatch(owner, tuple(thread.id, thread.backend), randomUUID(), Date.now(), text);
    return phone.viewer.read("command.dispatch", params, owner === home.id ? undefined : owner);
  };
  const inbox = async () => {
    const { ok, value } = await t.voice.tool("list_waiting");
    expect(ok).toBe(true);
    return (value.items as { instanceId?: string; key: string }[]).map(item => {
      const owner = item.instanceId ?? home.id;
      // Each desk received its own ID as the approval request ID.
      expect(item.key).toBe(operatorServerRequestItemKey("codex", thread.id, owner));
      return owner;
    }).sort();
  };
  return { ...t, home, m2, m5, phone, line, connect, post, inbox };
}

async function refused(t: VoiceGateway, instanceId: string, reason: string) {
  const forward = vi.fn();
  const result = await t.voice.tool("send_message_to_thread", { instanceId, threadId: thread.id, backend: thread.backend, prompt: "stay there" }, forward);
  expect(result.ok).toBe(false);
  expect(result.value.message).toBe(reason);
  expect(forward).not.toHaveBeenCalled();
}

it("keeps one M4 call and the M2 route across M5 absence, a stalled read, loss and return", async () => {
  const t = await fleet();
  const { home, m2, m5, phone, line, voice } = t;
  const available = [home.id, m2.id].sort();
  expect(await t.inbox()).toEqual(available);
  await expect(t.post(m5.id, "offline")).rejects.toMatchObject({ code: E.ERR_PEER_OFFLINE });
  await refused(t, m5.id, "This phone can’t reach that computer now.");

  const peer = await t.connect();
  expect(await t.inbox()).toEqual([...available, m5.id].sort());
  voice.notify("transcript/delta", { role: "assistant", delta: "Still " });
  await vi.waitFor(() => expect(line.events.at(-1)).toMatchObject({ kind: "said", text: "Still " }));

  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const read = m5.owner.read;
  m5.owner.read = async (...args) => {
    entered.resolve();
    await resume.promise;
    return read(...args);
  };
  const pending = readHistory(phone.viewer, { ...thread, remote: m5.id }).catch(error => error);
  try {
    await entered.promise;
    // Neither a local nor a relayed command may queue behind a stuck peer
    // on the very same viewer. Do not release the barrier until both land.
    await Promise.all([t.post(home.id, "local"), t.post(m2.id, "remote")]);
    expect([home.submitted, m2.submitted, m5.submitted]).toEqual([["local"], ["remote"], []]);
    peer.close();
    t.refresh();
  } finally {
    resume.resolve();
    m5.owner.read = read;
  }
  expect(await pending).toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
  expect(await t.inbox()).toEqual(available);
  await refused(t, m5.id, "This phone can’t reach that computer now.");
  m2.state.text = "Fresh from M2";
  const page = await readHistory(phone.viewer, { ...thread, remote: m2.id });
  expect(transcriptItems(page.get(1))[0]!.get(3)).toBe(m2.state.text);
  voice.said("assistant", "Still here.");
  await vi.waitFor(() => expect(line.events.at(-1)).toMatchObject({ kind: "said", text: "Still here.", done: true }));
  await t.connect();
  expect(await t.inbox()).toEqual([...available, m5.id].sort());
  await t.post(m5.id, "back");
  expect([home.submitted, m2.submitted, m5.submitted]).toEqual([["local"], ["remote"], ["back"]]);
  expect(voice.state).toMatchObject({ live: 1, started: 1, stopped: 0 });
  expect(phone.closed).not.toHaveBeenCalled();
  await line.end();
});

it("withholds an owner that denies phone access without losing either authorized route", async () => {
  const t = await fleet();
  const { home, m2, m5 } = t;
  await t.connect();
  m5.grants.set(home.id, 0);
  t.refresh();
  await expect(t.post(m5.id, "denied")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await refused(t, m5.id, "Studio 2 doesn’t share its threads with this phone.");
  expect(await t.inbox()).toEqual([home.id, m2.id].sort());
  await t.post(m2.id, "allowed");
  expect([home.submitted, m2.submitted, m5.submitted]).toEqual([[], ["allowed"], []]);
  await t.line.end();
});

it("dispatches exact voice commands while the all-computer inbox is waiting for M5", async () => {
  const t = await fleet();
  const { home, m2, m5, voice } = t;
  await t.connect();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  m5.state.indexed = () => {
    entered.resolve();
    return resume.promise;
  };
  const listing = t.inbox();
  try {
    await entered.promise;
    const forward = vi.fn(async (_args: unknown) => ({
      success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ disposition: "queued" }) }],
    }));
    for (const instanceId of [home.id, m2.id]) {
      const message = { backend: thread.backend, threadId: thread.id, prompt: "continue" };
      const result = await voice.tool("send_message_to_thread", { ...message, instanceId }, forward);
      expect(result.ok).toBe(true);
      expect(forward).toHaveBeenLastCalledWith(instanceId === home.id
        ? { ...message, includeRemote: false } : { ...message, instanceId });
    }
    expect(forward).toHaveBeenCalledTimes(2);
  } finally {
    resume.resolve();
  }
  expect(await listing).toEqual([home.id, m2.id, m5.id].sort());
  await t.line.end();
});
