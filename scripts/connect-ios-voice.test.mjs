import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { openViewer } from "../packages/federation/relay/viewer";
import { decisions, waiting } from "./ios-inbox-fixture.mjs";
import { phoneSound, voiceFleet } from "./ios-voice-fixture.mjs";

vi.mock("../packages/federation/relay/viewer", async importOriginal => ({ ...await importOriginal(), openViewer: vi.fn() }));

let dom;
afterEach(() => {
  dom?.window.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const start = Date.UTC(2026, 11, 26, 12), minutes = n => start - n * 60_000;
const key = "A".repeat(43);
const studio = "00000000-0000-4000-8000-000000000001", mini = "00000000-0000-4000-8000-000000000002";
const command = (text = "npm test") => ({ request: { title: "Codex wants to run a command", fields: [], choices: decisions, sections: [{ kind: "code", label: "Command", text }] } });
const machines = () => [
  { id: studio, name: "Studio", items: [waiting("s1", "approval", "Run the tests", minutes(3), { thread: "Login page", ...command() })], threads: [{ id: "login", title: "Login page", updatedAt: minutes(1) }] },
  { id: mini, name: "Mini", items: [waiting("m1", "approval", "Run the build", minutes(5), { thread: "Billing", ...command("npm run build") })], threads: [{ id: "billing", title: "Billing", updatedAt: minutes(2) }] },
];

/** What the shipped page finds in WebKit, with this test's sound hardware behind it. */
function webkitSound({ platform }) {
  const engine = { running: false, tones: [], intervals: [] };
  vi.stubGlobal("RTCPeerConnection", function() { return platform.peer(); });
  vi.stubGlobal("Audio", function() { return platform.audio(); });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => platform.microphone() } });
  vi.stubGlobal("AudioContext", class {
    get currentTime() { return performance.now() / 1000; }
    createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} }; }
    createOscillator() {
      return { frequency: {}, connect() {}, start(at) { this.at = at; engine.tones.push(this.frequency.value); },
        stop(at) { engine.intervals.push([this.at, at]); } };
    }
    async resume() { engine.running = true; }
    async suspend() { engine.running = false; }
    createAnalyser() { return { getByteTimeDomainData(samples) { samples.fill(128 + this.meter.read() * 127); } }; }
    createMediaStreamSource(stream) { return { connect(analyser) { analyser.meter = platform.meter(stream); }, disconnect() {} }; }
  });
  return engine;
}

/** Swift's side of the permission for later calls. It acts on each message at once, and `wait` holds up only its answers. */
function launchVault(saved) {
  const vault = { saved, fails: false, wait: undefined };
  let revoked = false;
  vault.handle = async choice => {
    const { fails, wait } = vault;
    if (choice === "ask") revoked = true;
    if (!fails && choice === "ask") vault.saved = undefined;
    if (!fails && choice === "always") {
      vault.saved = choice;
      revoked = false;
    }
    const answer = choice !== "read" ? choice : vault.saved !== "always" ? "ask" : revoked ? "revoked" : "always";
    await wait;
    if (fails) throw new Error("storage-error");
    return answer;
  };
  return vault;
}

async function phone({ preferences, paired, launch, ...options } = {}) {
  const vault = launchVault(launch);
  const fleet = voiceFleet(machines(), options), sound = phoneSound();
  const engine = webkitSound(sound);
  const other = paired && voiceFleet([machines()[1]], { ...options, ...paired });
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  const { window } = dom, { document } = window;
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  if (preferences) window.phoneApp = { preferences: JSON.stringify(preferences) };
  let hidden = false;
  Object.defineProperty(document, "hidden", { get: () => hidden });
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const host = { id: studio, hostname: "studio.example.com", label: "Studio", key, team: "team.cloudflareaccess.com", device: key, protocol: 3, provisioned: true };
  window.webkit = { messageHandlers: { phone: { postMessage: vi.fn(async ({ action, slot, voice, voiceLaunch }) =>
    voiceLaunch ? vault.handle(voiceLaunch) :
    voice ? sound.platform.native(voice) :
    action === "read" && slot === "hosts" ? JSON.stringify(other ? [host, { ...host, id: mini, hostname: "mini.example.com", label: "Mini" }] : [host]) : action === "public" ? key : action === "open" ? slot === mini && paired?.signedOut ? "sign-in" : "ready" : action === "accessStatus" ? JSON.stringify({ saved: true }) : "") } } };
  // Each test loads the app anew, so a refusal must be of the class that its copy knows.
  const { ReadError } = await import("../packages/federation/relay/viewer");
  openViewer.mockImplementation(async (...args) => {
    const viewer = await (args[0].id === mini && other || fleet).openViewer(...args), { read } = viewer;
    return { ...viewer, read: (...call) => read(...call).catch(error => { throw error.code === undefined ? error : new ReadError(error.code, error.detail); }) };
  });
  await import("../apps/ios/client");
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  await tick();
  await tick();
  const at = id => document.getElementById(id);
  const voice = at("voice"), strip = at("voice-strip"), talk = at("talk");
  const press = async (text, root = voice) => {
    [...root.querySelectorAll("button")].find(button => button.textContent === text || button.getAttribute("aria-label") === text).click();
    await tick();
  };
  return {
    fleet, other, line: fleet.line, sound, engine, window, document, at, voice, strip, talk, tick, press, vault,
    /** What the call says of Full Access: how far it goes now, and what became of the last request. */
    access: () => voice.querySelector(".voice-access").textContent,
    note: () => voice.querySelector(".voice-launch-note").textContent,
    state: () => voice.querySelector("[data-part=state]").textContent,
    microphone: () => voice.querySelector("[data-part=microphone]").textContent,
    async tell(...events) { fleet.line.tell(...events); await tick(); },
    async call() {
      talk.click();
      await tick();
      fleet.line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
      await tick();
    },
    /** Opens Settings and taps its rows. */
    async settings(...labels) {
      at("settings").click();
      await tick();
      for (const label of labels) {
        [...document.querySelectorAll("#detail-main .set-row")].find(row => (row.querySelector(".set-label") ?? row).textContent === label).click();
        await tick();
      }
    },
    async leave(away) {
      hidden = away;
      document.dispatchEvent(new window.Event("visibilitychange"));
      await tick();
    },
  };
}
const ask = (extra = {}) => ({ kind: "ask", ask: { ask: 1, computer: "Studio", backend: "codex", threadId: "thread-s1", title: "Login page", key: "s1", state: "listening", question: "Should I approve it, yes or no?", ...extra } });
const decided = ({ fleet }) => fleet.calls.filter(({ tag }) => tag === "decide").map(({ machine, call }) => [machine, call.get(3), call.get(5)]);

// A call's composer belongs to that realtime session, never the coding thread.
it("sends pasted plain text once in the same call and keeps a draft while minimized", async () => {
  const page = await phone({ version: 29 });
  await page.call();
  const input = page.voice.querySelector("[data-part=text]");
  expect(input, "GPT Live has its own text input").not.toBeNull();
  const text = "Look at https://example.invalid/path?q=one&x=two <b>plain text</b>";
  input.value = text;
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
  await page.press("Minimize call");
  expect([page.voice.open, page.strip.hidden, page.sound.live]).toEqual([false, false, 1]);
  page.strip.querySelector(".voice-back").click();
  await page.tick();
  expect(input.value).toBe(text);
  await page.press("Send to GPT Live");
  expect(page.line.messages.map(message => message.text)).toEqual([text]);
  expect(page.line.tags.filter(tag => tag.startsWith("start"))).toHaveLength(1);
  expect(page.voice.querySelector(".voice-words").textContent).toContain(text);
  expect(page.voice.querySelector(".voice-words b")).toBeNull();
  expect(page.sound.opened).toBe(1);
  expect(page.fleet.calls.filter(call => call.method === "turn.start" || call.method === "turn.steer")).toEqual([]);
  await page.press("End call");
});

it("explains unsupported text without losing the local draft or using a coding turn", async () => {
  const page = await phone({ version: 28 });
  await page.call();
  const input = page.voice.querySelector("[data-part=text]");
  expect(input, "the unsupported composer still explains what is missing").not.toBeNull();
  expect(page.voice.textContent).toContain("Update");
  expect(page.line.tags).not.toContain("text");
  await page.press("End call");
});

it("closes a reasoned ending without leaving a second ended-call strip", async () => {
  const page = await phone({ voice: false });
  page.talk.click();
  await page.tick();
  expect(page.voice.open).toBe(true);
  await page.press("Close");
  expect([page.voice.open, page.strip.hidden]).toEqual([false, true]);
});

it("retains an oversized paste and allows an explicit row tap while typing", async () => {
  const page = await phone({ version: 29 });
  await page.call();
  const input = page.voice.querySelector("[data-part=text]");
  expect(input.hasAttribute("maxlength")).toBe(false);
  input.value = "x".repeat(9000);
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
  expect(input.value.length).toBe(9000);
  expect(page.voice.querySelector(".voice-compose [type=submit]").disabled).toBe(true);
  expect(page.voice.textContent).toContain("8,000");
  await page.tell({ kind: "threads", title: "Open", threads: [{ backend: "codex", threadId: "login", title: "Login page", computer: "Studio" }] });
  page.voice.querySelector(".voice-thread").click();
  await page.tick();
  expect(page.voice.open).toBe(false);
  expect(input.value.length).toBe(9000);
  await page.press("End call", page.strip);
});

it("minimizes on a left edge swipe below the header", async () => {
  const page = await phone({ version: 29 });
  await page.call();
  const feed = page.voice.querySelector(".voice-feed");
  for (const [type, x] of [["pointerdown", 8], ["pointerup", 150]]) {
    const event = new page.window.Event(type, { bubbles: true });
    Object.assign(event, { pointerId: 2, isPrimary: true, button: 0, clientX: x, clientY: 300 });
    feed.dispatchEvent(event);
  }
  expect(page.voice.open).toBe(false);
  expect(page.sound.peers).toHaveLength(1);
  await page.press("End call", page.strip);
});

it("keeps a deferred navigation destination through speech and tool updates", async () => {
  const page = await phone({ version: 29 });
  await page.call();
  const input = page.voice.querySelector("[data-part=text]");
  input.value = "Keep this draft";
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
  await page.tell({ kind: "tool", use: 12, tool: "open_thread", state: "running" },
    { kind: "open", thread: { owner: mini, backend: "codex", threadId: "billing", title: "Billing", computer: "Mini" } });
  expect(page.voice.querySelector(".voice-thread")?.textContent).toContain("Billing");
  await page.tell({ kind: "said", role: "assistant", text: "It is ready to open.", done: true },
    { kind: "tool", use: 12, tool: "open_thread", state: "failed" });
  expect(page.voice.querySelector(".voice-thread")?.textContent).toContain("Billing");
  expect(input.value).toBe("Keep this draft");
  await page.tick(2_001);
  page.voice.querySelector(".voice-thread").click();
  await page.tick();
  expect(page.at("detail-title").textContent).toBe("Billing");
  expect(input.value).toBe("Keep this draft");
  await page.press("End call", page.strip);
});

it("makes a refused draft immediately sendable without another edit or repaint", async () => {
  const page = await phone({ version: 29 });
  await page.call();
  page.line.refuseText = true;
  const input = page.voice.querySelector("[data-part=text]"), send = page.voice.querySelector(".voice-compose [type=submit]");
  input.value = "Refused plain text";
  input.dispatchEvent(new page.window.Event("input", { bubbles: true }));
  await page.press("Send to GPT Live");
  expect(input.value).toBe("Refused plain text");
  expect(page.line.messages).toEqual([]);
  expect(send.disabled).toBe(false);
  await page.press("End call");
});

it("minimizes from the header and Back without replacing the audio peer or stealing a draft", async () => {
  const page = await phone({ version: 29 });
  await page.call();
  const header = page.voice.querySelector(".voice-top");
  const pointer = (type, y) => {
    const event = new page.window.Event(type, { bubbles: true });
    Object.assign(event, { pointerId: 1, isPrimary: true, button: 0, clientX: 160, clientY: y });
    header.dispatchEvent(event);
  };
  pointer("pointerdown", 10);
  pointer("pointerup", 100);
  expect([page.voice.open, page.strip.hidden, page.sound.live]).toEqual([false, false, 1]);
  await page.press("Mute", page.strip);
  expect(page.sound.track.enabled).toBe(false);
  page.strip.querySelector(".voice-back").click();
  await page.tick();
  page.voice.dispatchEvent(new page.window.Event("cancel", { cancelable: true }));
  expect(page.voice.open).toBe(false);
  expect(page.sound.peers).toHaveLength(1);
  expect(page.line.tags.filter(tag => tag.startsWith("start"))).toHaveLength(1);
  await page.press("End call", page.strip);
});

it("starts with one tap, and says the truth about the microphone until the call ends", async () => {
  const page = await phone();
  expect(page.talk.hidden).toBe(false);
  page.talk.click();
  await page.tick();
  expect([page.state(), page.microphone(), page.sound.opened]).toEqual(["Connecting…", "Microphone is off until the call starts", 0]);
  await page.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  expect([page.state(), page.microphone(), page.sound.live]).toEqual(["Listening", "Microphone is on", 1]);
  expect(page.line.approvals).toBe(true);
  await page.press("Mute");
  expect([page.state(), page.microphone(), page.sound.track.enabled]).toEqual(["Muted", "Microphone is off. The call ends after 30 quiet seconds.", false]);
  await page.press("Unmute");
  await page.press("Minimize call");
  expect(page.voice.open).toBe(false);
  expect(page.strip.hidden).toBe(false);
  expect(page.strip.textContent).toContain("Microphone on");
  expect(page.talk.hidden).toBe(true);
  expect(page.engine.running).toBe(true);
  await page.press("End call", page.strip);
  expect([page.sound.live, page.engine.running, page.strip.hidden, page.talk.hidden]).toEqual([0, false, true, false]);
  await page.tick(1_000);
  expect([page.line.ended, page.line.open]).toEqual([true, 0]);
});

async function askLaunch(page, use) {
  page.line.launch = { use, request: "request-" + use, computer: "Studio", project: "Checkout" };
  await page.tell({ kind: "tool", tool: "create_instance_thread", use, state: "running" });
}

it.each(["Allow once", "Allow for this call", "Always allow", "Don’t allow"])("limits Full Access to the tapped scope (%s)", async choice => {
  const page = await phone({ version: 27, preferences: { voiceApproval: "tap" } });
  await page.call();
  expect(page.line.tags).toContain("startLaunch");
  expect(page.line.approvals).toBe(false);
  await askLaunch(page, 1);
  expect(page.voice.textContent).toContain("Checkout");
  expect(page.line.decisions).toEqual([]);
  await page.press(choice);
  expect(page.line.decisions.map(d => d.allow)).toEqual([choice !== "Don’t allow"]);
  const always = choice.startsWith("Always"), call = choice.includes("call");
  expect(page.note()).toBe("Checkout on Studio: " + (always ? "allowed. Always is on for all computers this iPhone can manage."
    : call ? "allowed, and for the rest of this call." : choice === "Allow once" ? "allowed once." : "not allowed."));
  expect(page.access()).toBe(always || call ? "Full Access: " + (always ? "always" : "this call") + ". Change in Settings → Voice." : "");
  // The button that was tapped is gone, so the state of the call takes the focus.
  expect(page.document.activeElement.id).toBe("voice-state");
  await askLaunch(page, 2);
  expect(page.line.decisions.length).toBe(always || call ? 2 : 1);
  expect(page.note()).toBe(always || call ? "Checkout on Studio: Full Access allowed without asking." : "");
  await page.press("End call");
  await page.call();
  await askLaunch(page, 3);
  expect(page.voice.textContent.includes("Allow once")).toBe(!always);
  expect(page.vault.saved).toBe(always ? "always" : undefined);
  const writes = page.window.webkit.messageHandlers.phone.postMessage.mock.calls.filter(([m]) => m.action === "writePreferences");
  expect(writes).toEqual([]);
});

it("keeps long launch results in the scrolling feed so they cannot push End call off a small screen", async () => {
  const page = await phone({ version: 27 }), project = "a".repeat(159);
  await page.call();
  page.line.launch = { use: 1, request: "request-1", computer: "Studio", project };
  await page.tell({ kind: "tool", tool: "create_instance_thread", use: 1, state: "running" });
  await page.press("Always allow");
  expect(page.note()).toContain(project);
  expect(page.voice.querySelector(".voice-launch-note").closest(".voice-feed")).not.toBeNull();
  expect(page.voice.querySelector(".voice-now .voice-access").textContent).toContain("always");
  expect(page.voice.querySelector(".voice-controls .voice-end")).not.toBeNull();
  await page.press("End call");
});

it("explains Full Access before the lasting choices, and keeps them away from the refusal", async () => {
  const page = await phone({ version: 27 });
  await page.call();
  await askLaunch(page, 1);
  const card = page.voice.querySelector(".voice-launch"), buttons = [...card.querySelectorAll("button")];
  const described = node => node.getAttribute("aria-describedby").split(" ").map(id => page.at(id).textContent).join(" ");
  expect(buttons.map(node => node.textContent)).toEqual(["Don’t allow", "Allow once", "Allow for this call", "Always allow"]);
  expect(buttons[0].parentElement).not.toBe(buttons[3].parentElement);
  expect(card.getAttribute("role")).toBe("group");
  expect(page.at(card.getAttribute("aria-labelledby")).textContent).toBe("Allow Full Access?");
  expect(page.document.activeElement).toBe(page.at("voice-launch-title"));
  for (const text of ["only when parked", "nothing starts", "mishear", "without asking", "after the call"]) expect(described(card)).toContain(text);
  for (const button of buttons.slice(2)) {
    expect(described(button)).toContain("without this question");
    expect(described(button)).toContain("pair later");
  }
});

it("honors saved Mobile Voice permission on a fresh page until revoked", async () => {
  const page = await phone({ version: 27, launch: "always" });
  await page.call();
  await askLaunch(page, 1);
  expect(page.line.decisions.map(d => d.allow)).toEqual([true]);
  await page.press("End call");
  await page.settings("Ask before Full Access");
  expect(page.vault.saved).toBeUndefined();
  await page.call();
  await askLaunch(page, 2);
  expect(page.voice.textContent).toContain("Allow once");
  expect(page.line.decisions).toHaveLength(1);
});

it("takes no permission from the general preferences, which a backup can bring to another iPhone", async () => {
  const page = await phone({ version: 27, preferences: { voiceLaunch: "always" } });
  await page.call();
  expect(page.access()).toBe("");
  await askLaunch(page, 1);
  expect(page.line.decisions).toEqual([]);
  expect(page.voice.textContent).toContain("Allow once");
});

const voiceRows = page => [...page.document.querySelectorAll("[data-section=voice] .set-row")].map(row => (row.querySelector(".set-label") ?? row).textContent);

it.each(["Allow for this call", "Always allow"])("takes a running permission back at once in Settings (%s)", async choice => {
  const page = await phone({ version: 27 });
  await page.call();
  await page.settings();
  expect(voiceRows(page)).not.toContain("Ask before Full Access");
  await askLaunch(page, 1);
  await page.press(choice);
  // Settings was open below the call, and says the same.
  expect(voiceRows(page)).toContain("Ask before Full Access");
  await page.settings("Ask before Full Access");
  expect([page.access(), page.vault.saved]).toEqual(["", undefined]);
  expect(page.note()).toBe("");
  expect(voiceRows(page)).not.toContain("Ask before Full Access");
  expect(page.document.activeElement.textContent).toContain("Asks each time");
  expect(page.document.querySelector("#detail-main .set-live").textContent).toBe("Voice will ask before Full Access");
  await askLaunch(page, 2);
  expect(page.voice.textContent).toContain("Allow once");
  expect(page.line.decisions).toHaveLength(1);
});

it("stops using a permission that it cannot delete, and offers to delete it again", async () => {
  const page = await phone({ version: 27, launch: "always" });
  await page.call();
  expect(page.access()).toContain("always");
  page.vault.fails = true;
  await page.settings("Ask before Full Access");
  expect([page.access(), page.vault.saved]).toEqual(["", "always"]);
  expect(page.document.querySelector("#detail-main .set-live").textContent).toContain("couldn’t delete");
  expect(page.document.activeElement.textContent).toContain("can return when the app restarts");
  await askLaunch(page, 1);
  expect(page.line.decisions).toEqual([]);
  await page.press("Don’t allow");
  page.vault.fails = false;
  await page.settings("Delete saved permission");
  expect(page.vault.saved).toBeUndefined();
  expect(voiceRows(page)).not.toContain("Delete saved permission");
});

function holdLaunchAnswer(page) {
  const gate = Promise.withResolvers(), { openViewer: open } = page.fleet;
  page.fleet.openViewer = async (...args) => {
    const viewer = await open(...args);
    return { ...viewer, read(...call) {
      const reply = viewer.read(...call);
      return call[0] === "connect.voice" && page.line.tags.at(-1) === "decideLaunch" ? gate.promise.then(() => reply) : reply;
    } };
  };
  return gate;
}

// The computer's answer and the Keychain's can each come after the person changed their mind.
it.each([["Allow for this call", "computer"], ["Always allow", "computer"], ["Always allow", "Keychain"]])("never brings a permission back with a late answer (%s, %s)", async (choice, late) => {
  const page = await phone({ version: 27, launch: "always" });
  const gate = late === "computer" ? holdLaunchAnswer(page) : Promise.withResolvers();
  await page.call();
  page.vault.fails = true;
  await page.settings("Ask before Full Access");
  page.vault.fails = false;
  await askLaunch(page, 1);
  if (late === "Keychain") page.vault.wait = gate.promise;
  await page.press(choice);
  expect(page.line.decisions.map(d => d.allow)).toEqual([true]);
  // Nothing is claimed before both have answered.
  expect([page.note(), page.access()]).toEqual(["", ""]);
  await page.settings("Delete saved permission");
  gate.resolve();
  await page.tick();
  expect([page.access(), page.vault.saved]).toEqual(["", undefined]);
  expect(page.note()).toBe("Checkout on Studio: allowed once. The longer choice wasn’t kept.");
  await askLaunch(page, 2);
  expect(page.voice.textContent).toContain("Allow once");
});

it.each(["lock", "interruption"])("keeps a late decision one-use after a brief %s", async reason => {
  const page = await phone({ version: 27 }), gate = holdLaunchAnswer(page);
  await page.call();
  await askLaunch(page, 1);
  await page.press("Always allow");
  if (reason === "lock") {
    await page.leave(true);
    await page.leave(false);
  } else {
    for (const interrupted of [true, false]) {
      page.window.dispatchEvent(new page.window.CustomEvent("pwragent-audio", { detail: { source: "audio", interrupted } }));
    }
  }
  gate.resolve();
  await page.tick();
  expect(page.vault.saved).toBeUndefined();
  await askLaunch(page, 2);
  expect(page.line.decisions).toHaveLength(1);
  expect(page.voice.textContent).toContain("Allow once");
});

it.each(["error", "no confirmation"])("says that Always was not saved, and asks again (%s)", async reason => {
  const page = await phone({ version: 27 });
  await page.call();
  await askLaunch(page, 1);
  if (reason === "error") page.vault.fails = true;
  else page.vault.handle = async () => "";
  await page.press("Always allow");
  expect(page.note()).toBe("Checkout on Studio: allowed once. This iPhone couldn’t save Always, so voice asks again.");
  expect(page.access()).toBe("");
  await askLaunch(page, 2);
  expect(page.voice.textContent).toContain("Allow once");
});

it("says so when a request closes before anybody answers it", async () => {
  const page = await phone({ version: 27 });
  await page.call();
  await askLaunch(page, 1);
  await page.tell({ kind: "tool", tool: "create_instance_thread", use: 1, state: "failed" });
  expect(page.voice.querySelector(".voice-launch")).toBeNull();
  expect(page.note()).toBe("Checkout on Studio: the request closed, so nothing was allowed.");
  expect(page.document.activeElement.id).toBe("voice-state");
  expect(page.line.decisions).toEqual([]);
});

it("never saves a rejected decision or retries it when the event repeats", async () => {
  const page = await phone({ version: 27 });
  await page.call();
  await askLaunch(page, 1);
  page.line.launch = undefined;
  page.line.repeats = 1;
  await page.press("Always allow");
  expect(page.note()).toBe("Checkout on Studio: the request closed, so nothing was allowed.");
  expect([page.access(), page.vault.saved]).toEqual(["", undefined]);
  await page.tell({ kind: "tool", tool: "create_instance_thread", use: 1, state: "failed" });
  await askLaunch(page, 2);
  expect(page.voice.textContent).toContain("Allow once");
  expect(page.line.decisions).toHaveLength(1);
});

it("doesn’t use a persistent permission with the phone hidden", async () => {
  const page = await phone({ version: 27, launch: "always" });
  await page.call();
  await page.leave(true);
  await askLaunch(page, 1);
  expect(page.line.decisions.map(d => d.allow)).toEqual([false]);
  await page.leave(false);
  await askLaunch(page, 2);
  expect(page.line.decisions.map(d => d.allow)).toEqual([false, true]);
});

it("retires the entire launch prompt on lock, even after unlocking", async () => {
  const page = await phone({ version: 27 });
  await page.call();
  await askLaunch(page, 1);
  const button = [...page.voice.querySelectorAll("button")].find(b => b.textContent === "Always allow");
  await page.leave(true);
  await page.leave(false);
  button.click();
  await page.tick();
  expect(page.line.decisions.some(d => d.allow)).toBe(false);
  expect(page.voice.textContent).not.toContain("Allow once");
  expect(page.note()).toContain("nothing was allowed");
});

it.each([[26, true], [27, false]])("keeps ordinary calls at version %i with acting permission %s", async (version, acts) => {
  const page = await phone({ version, status: { state: "ready", ...(acts && { acts }) }, launch: "always" });
  await page.call();
  expect(page.line.tags).toContain("startPlayback");
  expect(page.access()).toBe("");
});

it("asks for no spoken approvals when Settings has them off", async () => {
  const page = await phone({ preferences: { voiceApproval: "tap" } });
  await page.call();
  expect(page.state()).toBe("Listening");
  expect(page.line.approvals).toBe(false);
});

it("shows the threads that an answer is about, and opens the one on another computer", async () => {
  const page = await phone({ version: 29 });
  await page.call();
  await page.tell({ kind: "tool", use: 1, tool: "list_waiting", state: "running" });
  expect(page.state()).toBe("Checking what waits on you");
  await page.tell({ kind: "tool", use: 1, tool: "list_waiting", state: "done" }, { kind: "threads", title: "Waiting on you", threads: [
    { backend: "codex", threadId: "login", title: "Login page", computer: "Studio", waiting: true }, { owner: mini, backend: "codex", threadId: "billing", title: "Billing", computer: "Mini" }] });
  const rows = [...page.voice.querySelectorAll(".voice-thread")];
  expect(rows.map(row => row.textContent)).toEqual(["Login pageWaits on you · Studio", "BillingMini"]);
  rows[1].click();
  await page.tick();
  expect([page.at("detail").hidden, page.at("detail-title").textContent, page.voice.open, page.strip.hidden]).toEqual([false, "Billing", false, false]);
  expect(page.line.pushes.at(-1)).toEqual({ viewing: { owner: mini, thread: { backend: "codex", threadId: "billing" } } });
  // The voice can open one too, and then it knows what is on the screen.
  await page.tell({ kind: "tool", use: 2, tool: "open_thread", state: "running" }, { kind: "open", thread: { backend: "codex", threadId: "login", title: "Login page", computer: "Studio" } });
  expect(page.at("detail-title").textContent).toBe("Login page");
  expect(page.line.pushes.at(-1)).toEqual({ viewing: { thread: { backend: "codex", threadId: "login" } } });
});

it.each([["its own", studio, "s1", undefined, "npm test"], ["another computer’s", mini, "m1", mini, "npm run build"]])("answers %s request with the same buttons, and stops the voice asking", async (_name, machine, item, owner, text) => {
  const page = await phone();
  await page.call();
  await page.tell(ask({ key: item, ...(owner && { owner }) }));
  const card = page.voice.querySelector(".voice-ask");
  expect(card.textContent).toContain(text);
  expect([...card.querySelectorAll("button")].map(node => node.textContent)).toEqual(["Decline", "Approve once", "Approve for this session"]);
  expect(decided(page)).toEqual([]);
  await page.press("Approve once", card);
  expect(page.line.pushes).toContainEqual({ dismiss: 1 });
  expect(decided(page)).toEqual([[machine, item, "accept"]]);
  // What the computer says of its withdrawn question must not hide the answer.
  await page.tell(ask({ key: item, state: "closed", note: "This was answered." }));
  expect(card.querySelector(".voice-ask-state").textContent).toBe("Approve once. Studio has your answer.");
  expect(card.querySelectorAll("button")).toHaveLength(0);
});

it("takes the buttons away when the voice was answered, and repeats a tap whose answer was lost", async () => {
  const page = await phone();
  await page.call();
  await page.tell(ask());
  await page.tell(ask({ state: "allowed" }));
  expect(page.voice.querySelector(".voice-ask").textContent).toContain("Approved.");
  expect(page.voice.querySelectorAll(".voice-ask button")).toHaveLength(0);
  page.fleet.machines[0].loses = 1;
  await page.tell(ask({ ask: 2 }));
  await page.press("Decline");
  expect(page.voice.querySelector(".voice-ask-state").textContent).toContain("Couldn’t send your answer");
  await page.press("Decline");
  const calls = page.fleet.calls.filter(({ tag }) => tag === "decide").map(({ call }) => call.get(2));
  expect(calls).toHaveLength(2);
  expect(calls[0]).toBe(calls[1]);
});

it("goes on while the phone is locked, and says so to the computer", async () => {
  const page = await phone();
  await page.call();
  await page.press("Minimize call");
  await page.leave(true);
  await page.tick(5_000);
  expect(page.sound.live).toBe(1);
  expect(page.line.pushes.at(-1)).toEqual({ visible: false });
  await page.tell({ kind: "said", role: "assistant", text: "Still here.", done: true });
  await page.leave(false);
  await page.tick(1_000);
  expect(page.line.pushes.at(-1)).toEqual({ visible: true });
  expect(page.strip.hidden).toBe(false);
  await page.press("Listening. Microphone on. Show the call", page.strip);
  expect(page.voice.querySelector(".voice-words").textContent).toBe("Still here.");
});

it("carries on once by itself when the network changed, and asks the second time", async () => {
  const page = await phone();
  await page.call();
  await page.tell({ kind: "said", role: "user", text: "Hello.", done: true });
  page.sound.peers.at(-1).become("failed");
  await page.tick(100);
  await page.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  expect(page.state()).toBe("Listening");
  expect(page.voice.querySelector(".voice-words").textContent).toMatch(/^Hello\.The network changed/u);
  expect([page.sound.live, page.line.tags.filter(tag => tag === "start").length]).toEqual([1, 2]);
  page.sound.peers.at(-1).become("failed");
  await page.tick(100);
  expect(page.state()).toBe("Call ended");
  expect(page.sound.live).toBe(0);
  await page.press("Talk again");
  expect(page.state()).toBe("Connecting…");
});

it("stays muted in the call that takes the place of a broken one", async () => {
  const page = await phone();
  await page.call();
  await page.press("Mute");
  page.sound.peers.at(-1).become("failed");
  await page.tick(100);
  await page.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  await page.tick(100);
  expect([page.state(), page.microphone(), page.sound.track.enabled]).toEqual(["Muted", "Microphone is off. The call ends after 30 quiet seconds.", false]);
  expect(Object.assign({}, ...page.line.pushes).muted).toBe(true);
});

it("does not open the microphone by itself while another app has the sound", async () => {
  const page = await phone();
  await page.call();
  await page.press("Minimize call");
  page.window.dispatchEvent(new page.window.CustomEvent("pwragent-audio", { detail: { source: "audio", interrupted: true } }));
  page.sound.peers.at(-1).become("failed");
  await page.tick(100);
  expect([page.state(), page.voice.open, page.sound.live, page.sound.opened]).toEqual(["Call ended", true, 0, 1]);
  await page.press("Talk again");
  await page.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  expect(page.state()).toBe("Listening");
});

it.each([["forgets", ["Forget this computer…", "Forget Studio"]], ["signs out of", ["Sign out"]]])("ends the call of a computer that the person %s", async (_name, taps) => {
  const page = await phone();
  await page.call();
  await page.press("Minimize call");
  await page.settings("Studio", ...taps);
  await page.tick(100);
  expect([page.sound.live, page.line.ended, page.strip.hidden]).toEqual([0, true, true]);
});

it("tells the computer when the person turns spoken approvals off during a call", async () => {
  const page = await phone();
  await page.call();
  await page.press("Minimize call");
  await page.settings();
  const approve = page.document.querySelector("[aria-label='Approve by voice']");
  expect(approve.checked).toBe(true);
  approve.click();
  await page.tick(200);
  expect(page.sound.live).toBe(1);
  expect(Object.assign({}, ...page.line.pushes).approvals).toBe(false);
});

it("delivers a voice approval opt-out and restore between consecutive microphone samples", async () => {
  const page = await phone();
  await page.call();
  await page.press("Minimize call");
  await page.settings();
  page.line.pushes.length = 0;
  const approval = () => page.document.querySelector("[aria-label='Approve by voice']");
  approval().click();
  expect(approval().checked).toBe(false);
  approval().click();
  expect(approval().checked).toBe(true);
  await page.tick();
  expect(page.line.pushes.filter(change => "approvals" in change)).toEqual([{ approvals: false }, { approvals: true }]);
});

it("keeps in sight why a thread did not open", async () => {
  const page = await phone({ version: 29 });
  await page.call();
  await page.press("Minimize call");
  await page.tell({ kind: "tool", use: 2, tool: "open_thread", state: "running" }, { kind: "open", thread: { owner: "00000000-0000-4000-8000-000000000009", backend: "codex", threadId: "x", title: "Search", computer: "Attic" } });
  const detail = () => page.voice.querySelector("[data-part=detail]").textContent;
  expect(page.voice.open).toBe(true);
  page.sound.voice = .3;
  await page.tick(1_000);
  expect([page.state(), detail()]).toEqual(["Speaking", "This iPhone isn’t connected to Attic now."]);
  await page.tick(6_000);
  expect(detail()).toBe("");
});

it("offers the inbox when the request changed before the tap", async () => {
  const page = await phone();
  await page.call();
  await page.tell(ask());
  page.fleet.machines[0].items[0].version = 2;
  await page.press("Approve once");
  const card = page.voice.querySelector(".voice-ask");
  expect(card.querySelector(".voice-ask-state").textContent).toBe("This request changed. Read it again.");
  expect([...card.querySelectorAll("button")].map(node => node.textContent)).toEqual(["Open it"]);
  await page.press("Open it", card);
  expect([page.voice.open, page.at("detail").hidden]).toEqual([false, false]);
});

it("names the computer that needs an update", async () => {
  const page = await phone({ voice: false });
  page.talk.click();
  await page.tick();
  expect(page.voice.textContent).toContain("Update PwrAgent on Studio to use voice.");
  expect(page.sound.native).toEqual([]);
});

it.each([undefined, mini])("uses the native command for a tap on a voice prompt from %s", async owner => {
  const page = await phone({ version: 17 });
  const open = page.fleet.openViewer;
  const requests = [];
  page.fleet.openViewer = async (...args) => Object.assign(await open(...args), {
    decisions: true, decisionOrigin: "paired", operations(remote) {
      const peer = remote ?? studio;
      return {
        peer, async command({ tag, requestId, payloadHash, target, typedInput }) {
          requests.push([tag, peer, typedInput.value.choice]);
          return { tag, owner: peer, requestId, payloadHash, target, state: "completed", outcome: "completed",
            result: { kind: "decide", value: { outcome: "answered" } } };
        },
      };
    },
  });
  await page.call();
  await page.tell(ask(owner ? { key: "m1", owner } : {}));
  await page.press("Approve once", page.voice.querySelector(".voice-ask"));
  expect(requests).toEqual([["operator.respond", owner ?? studio, "accept"]]);
  expect(decided(page)).toEqual([]);
  expect(page.line.pushes).toContainEqual({ dismiss: 1 });
});

it("signals one sustained loss, then the return of the same call, without duplicating an event", async () => {
  const page = await phone();
  await page.call();
  const peer = page.sound.peers[0];
  peer.become("disconnected");
  await page.tick(300);
  peer.become("connected");
  expect(page.engine.tones).toEqual([]);
  peer.become("disconnected");
  await page.tick(2_000);
  expect(page.engine.tones).toEqual([660, 440]);
  page.line.repeats = 1;
  page.line.cut();
  await page.tick(8_000);
  page.line.waiting?.();
  await page.tick();
  peer.become("connected");
  await page.tick();
  expect(page.engine.tones).toEqual([660, 440, 440, 660]);
  expect(page.sound.opened).toBe(1);
});

it("retries only the connection before a fresh call, closing unfinished words locally", async () => {
  const page = await phone();
  await page.call();
  await page.tell({ kind: "said", role: "user", text: "First" });
  page.line.refuse = new Error("offline");
  page.sound.peers[0].become("failed");
  await page.tick(1_000);
  expect(page.sound.live).toBe(0);
  page.line.refuse = undefined;
  await page.tick(2_000);
  await page.tell({ kind: "answer", sdp: "v=0" }, { kind: "live" }, { kind: "said", role: "user", text: "Next", done: true });
  expect(page.state()).toBe("Listening");
  expect(page.voice.querySelector(".voice-words").textContent).toMatch(/^First.*new call.*Next/u);
  expect(page.engine.tones.slice(-3)).toEqual([440, 550, 660]);
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(2);
  expect(decided(page)).toEqual([]);
});

it("never starts a replacement when the phone is hidden or a tool outcome is unknown", async () => {
  const page = await phone();
  await page.call();
  await page.tell({ kind: "tool", use: 1, tool: "send_message_to_thread", state: "running" });
  page.sound.peers[0].become("failed");
  await page.tick(60_000);
  expect(page.voice.querySelector("[data-part=detail]").textContent).toContain("Check");
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(1);
  await page.press("Talk again");
  await page.tell({ kind: "answer", sdp: "v=0" }, { kind: "live" });
  await page.leave(true);
  page.sound.peers.at(-1).become("failed");
  await page.tick(60_000);
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(2);
  expect(page.sound.live).toBe(0);
});

it("copies only allowlisted voice measurements and the voice socket route", async () => {
  const page = await phone();
  await page.call();
  await page.tell({ kind: "said", role: "user", text: "PRIVATE", done: true });
  const peer = page.sound.peers[0];
  peer.getStats = async () => new Map([
    ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
    ["unused", { type: "candidate-pair", nominated: true, state: "succeeded", currentRoundTripTime: 9 }],
    ["pair", { type: "candidate-pair", localCandidateId: "here", remoteCandidateId: "there", currentRoundTripTime: .125 }],
    ["here", { type: "local-candidate", candidateType: "host", protocol: "udp", address: "PRIVATE" }],
    ["there", { type: "remote-candidate", candidateType: "srflx", protocol: "PRIVATE", url: "PRIVATE" }],
    ["audio", { type: "inbound-rtp", kind: "audio", jitter: .012, packetsReceived: 97, packetsLost: 3, trackIdentifier: "PRIVATE" }],
  ]);
  await page.tick(5_500);
  await page.press("Minimize call");
  await page.settings("Copy diagnostics");
  const copy = page.window.webkit.messageHandlers.phone.postMessage.mock.calls.find(([msg]) => msg.action === "copy")[0];
  const voice = copy.data.split("Voice call").at(-1);
  for (const fact of ["Control: cloudflare", "host/udp", "srflx/unknown", "RTT 125 ms", "jitter 12 ms", "lost 3", "received 97"]) expect(voice).toContain(fact);
  expect(voice).not.toMatch(/PRIVATE|studio|v=0/iu);
  expect(copy.voiceRoute).toBe("include");
});

it.each(["end", "hide", "offline"])("bounds retries and never reopens the microphone after %s", async outcome => {
  const page = await phone();
  await page.call();
  page.line.refuse = new Error("Offline");
  page.sound.peers[0].become("failed");
  await page.tick(1_000);
  expect(page.state()).toBe("Connecting…");
  const attempts = openViewer.mock.calls.length;
  if (outcome === "end") await page.press("End call");
  if (outcome === "hide") await page.leave(true);
  if (outcome !== "offline") page.line.refuse = undefined;
  await page.tick(60_000);
  expect(page.sound.live).toBe(0);
  expect(page.sound.opened).toBe(1);
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(1);
  expect(openViewer.mock.calls.length - attempts).toBe(outcome === "offline" ? 2 : 0);
});

it("cancels automatic startup if the page hides while the replacement waits for its answer", async () => {
  const page = await phone();
  await page.call();
  page.sound.peers[0].become("failed");
  await page.tick();
  await page.leave(true);
  await page.tell({ kind: "answer", sdp: "v=0" }, { kind: "live" });
  expect(page.sound.opened).toBe(1);
  expect(page.state()).toBe("Call ended");
});

it("does not submit an answer again when sound and control fail together", async () => {
  const page = await phone();
  await page.call();
  page.fleet.machines[0].loses = 1;
  await page.tell(ask());
  await page.press("Decline");
  page.line.refuse = new Error("Offline");
  page.line.cut();
  page.sound.peers[0].become("failed");
  await page.tick(60_000);
  expect(page.state()).toBe("Call ended");
  expect(page.voice.querySelector("[data-part=detail]").textContent).toContain("Check");
  expect(decided(page)).toHaveLength(1);
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(1);
});

it.each(["pending", "unknown", "confirmed", "refused"])("uses the %s tapped decision even after the spoken question closes", async outcome => {
  const page = await phone();
  await page.call();
  await page.tell(ask());
  const release = page.fleet.hold();
  if (outcome === "unknown") page.fleet.machines[0].loses = 1;
  if (outcome === "refused") page.fleet.machines[0].items[0].version = 2;
  await page.press("Decline");
  await page.tell(ask({ state: "closed" }));
  if (outcome !== "pending") release();
  await page.tick();
  page.sound.peers[0].become("failed");
  await page.tick(1_000);
  release();
  await page.tick();
  expect(decided(page)).toHaveLength(1);
  const confirmed = outcome === "confirmed" || outcome === "refused";
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(confirmed ? 2 : 1);
  if (!confirmed) {
    expect(page.state()).toBe("Call ended");
    expect(page.voice.querySelector("[data-part=detail]").textContent).toContain("Check");
  }
});

it.each(["ERR_PEER_DISCONNECTED", "ERR_SCOPE_DENIED", "lost reply"])("keeps a legacy tap uncertain after the owner applies it (%s)", async code => {
  const page = await phone();
  const { WireErrorCode } = await import("../packages/shared/src/contracts/pwf3");
  const { ReadError } = await import("../packages/federation/relay/viewer");
  const open = page.fleet.openViewer;
  page.fleet.openViewer = async (...args) => {
    const viewer = await open(...args);
    return { ...viewer, async read(method, params, owner) {
      const result = await viewer.read(method, params, owner);
      if (method === "connect.inbox" && params.get(1) === "decide") {
        if (code === "lost reply") throw new Error("Offline");
        throw new ReadError(WireErrorCode[code]);
      }
      return result;
    } };
  };
  await page.call();
  await page.tell(ask({ key: "m1", owner: mini }));
  await page.press("Decline");
  await page.tell(ask({ key: "m1", owner: mini, state: "closed" }));
  expect(page.fleet.machines[1].items).toHaveLength(0);
  // A manual retry sees an item that is gone. That does not settle the first tap.
  if (code === "lost reply") await page.press("Decline");
  const taps = decided(page).length;
  expect(taps).toBe(code === "lost reply" ? 2 : 1);
  page.sound.peers[0].become("failed");
  await page.tick(1_000);
  expect(decided(page)).toHaveLength(taps);
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(1);
  expect(page.state()).toBe("Call ended");
  expect(page.voice.querySelector("[data-part=detail]").textContent).toContain("Check before asking again");
  expect(page.voice.querySelector(".voice-ask-state").textContent).toContain("didn’t confirm your answer");
});

it("keeps loss and recovery tones separate when sound comes back mid-cue", async () => {
  const page = await phone();
  await page.call();
  page.sound.peers[0].become("disconnected");
  await page.tick(1_550);
  page.sound.peers[0].become("connected");
  const { intervals } = page.engine;
  expect(page.engine.tones).toEqual([660, 440, 440, 660]);
  for (const [i, [start]] of intervals.entries()) {
    if (i) expect(start).toBeGreaterThanOrEqual(intervals[i - 1][1]);
  }
});

it("keeps a record of the dropped call when a new one is automatic", async () => {
  const page = await phone();
  await page.call();
  page.sound.peers[0].become("failed");
  await page.tick();
  await page.tell({ kind: "answer", sdp: "v=0" }, { kind: "live" });
  await page.press("Minimize call");
  await page.settings("Copy diagnostics");
  const copy = page.window.webkit.messageHandlers.phone.postMessage.mock.calls.find(([msg]) => msg.action === "copy")[0];
  expect(copy.data).toContain("Automatic replacement");
  expect(copy.data).toContain("Before the drop");
  expect(copy.data).toContain("gaps 1");
  expect(copy.data).toContain("Control: cloudflare (last known)");
});

it("can open a replacement after a ten-second outage even when attempts fail fast", async () => {
  const page = await phone();
  await page.call();
  page.line.refuse = new Error("Offline");
  page.sound.peers[0].become("failed");
  await page.tick(10_000);
  page.line.refuse = undefined;
  await page.tick(5_000);
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(2);
  expect(page.sound.opened).toBe(1);
});

it("recovers once when both connections fail and there is no outstanding action", async () => {
  const page = await phone();
  await page.call();
  page.line.refuse = new Error("Offline");
  page.line.cut();
  page.sound.peers[0].become("failed");
  await page.tick(3_000);
  page.line.refuse = undefined;
  await page.tick(10_000);
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(2);
  await page.tell({ kind: "answer", sdp: "v=0" }, { kind: "live" });
  expect(page.state()).toBe("Listening");
  expect(page.voice.querySelector(".voice-words").textContent).toContain("Check before asking again.");
  expect(decided(page)).toHaveLength(0);
});

it("reports Factory by voice and presents the owner's thread without navigating or taking action", async () => {
  const page = await phone();
  await page.call();
  await page.tell({ kind: "tool", use: 1, tool: "factory_status", state: "running" });
  expect(page.state()).toBe("Checking Factory");
  await page.tell({ kind: "tool", use: 1, tool: "factory_status", state: "done" },
    { kind: "threads", title: "Factory", threads: [{ owner: mini, backend: "codex", threadId: "billing", title: "Billing", computer: "Mini" }] });
  expect(page.voice.querySelector(".voice-thread").textContent).toBe("BillingMini");
  expect(page.voice.open).toBe(true);
  expect(page.at("detail").hidden).toBe(true);
});

const preferred = { voiceComputer: { id: mini, name: "Old name" } };
const callHost = () => document.querySelector('select[aria-label="Start calls on"]');
async function chooseHost(page, id) {
  const select = callHost();
  select.value = id;
  select.dispatchEvent(new window.Event("change"));
  await page.tick();
}

it("pins calls through replacement and uses the changed choice only on the next tap", async () => {
  const page = await phone({ paired: {}, preferences: preferred, version: 26 });
  page.talk.click();
  await page.tick();
  expect(page.other.line.tags).toContain("startPlayback");
  expect(page.line.tags).toEqual([]);
  const live = () => page.other.line.tell({ kind: "answer", sdp: "v=0\r\n" }, { kind: "live" });
  live();
  await page.tick();
  await page.press("Minimize call");
  page.at("inbox").click();
  await page.tick();
  const main = page.at("main");
  await page.press("Factory", main);
  const change = main.querySelector(".board-host button");
  change.focus();
  change.click();
  await page.tick();
  expect(document.activeElement).toBe(callHost());
  expect(page.at("back").textContent).toContain("Factory");
  await chooseHost(page, studio);
  page.at("back").click();
  await page.tick(400);
  expect(document.activeElement).toBe(change);
  expect(main.querySelector(".board-host").textContent).toMatch(/Through Mini.*Next call.*Studio/i);
  page.sound.peers.at(-1).become("failed");
  await page.tick(100);
  expect(page.other.line.tags.filter(tag => tag === "startPlayback")).toHaveLength(2);
  expect(page.line.tags).toEqual([]);
  live();
  await page.tick();
  await page.press("End call", page.strip);
  expect(main.querySelector(".board-host").textContent).not.toContain("Through Mini");
  page.talk.click();
  await page.tick();
  expect(page.line.tags).toContain("startPlayback");
});

it("refuses a missing saved call host without using another connected computer", async () => {
  const page = await phone({ preferences: preferred });
  page.talk.click();
  await page.tick();
  expect(page.voice.textContent).toMatch(/not paired.*Settings/i);
  expect(page.line.tags).toEqual([]);
  expect(page.sound.native).toEqual([]);
  await page.press("Close");
  await page.settings();
  expect(callHost().selectedOptions[0].textContent).toContain("not paired");
});

it("never leaves a previous Through label on a refused start", async () => {
  const page = await phone({ paired: { voice: false } });
  await page.call();
  await page.press("Minimize call");
  await page.settings();
  await chooseHost(page, mini);
  await page.press("End call", page.strip);
  page.at("back").click();
  await page.tick(400);
  page.talk.click();
  await page.tick();
  expect(page.voice.textContent).toContain("Update PwrAgent on Mini to use voice.");
  expect(page.voice.textContent).not.toContain("Through Studio");
  expect(page.other.line.tags).toEqual([]);
});

it.each([
  [{ signedOut: true }, "Sign in to Mini first"],
  [{ status: { state: "signed-out", detail: "Sign in to Codex on Mini." } }, "Sign in to Codex on Mini."],
])("never redirects a chosen computer after a sign-in refusal %j", async (paired, message) => {
  const page = await phone({ paired, preferences: preferred });
  page.talk.click();
  await page.tick();
  expect(page.voice.textContent).toContain(message);
  await page.press("Talk again");
  expect(page.voice.textContent).toContain(message);
  expect(page.line.tags).toEqual([]);
});

it("tries a disconnected pairing on its own line even when another gateway has more reach", async () => {
  const page = await phone({ paired: {}, preferences: preferred, version: 26 });
  page.other.disconnect();
  await page.tick();
  page.at("inbox").click();
  await page.tick();
  await page.press("Factory", page.at("main"));
  expect(page.at("main").textContent).toMatch(/Mini isn’t connected.*won’t switch/);
  expect(page.at("main").querySelector(".board-hint").hidden).toBe(true);
  const targets = [];
  const open = page.other.openViewer;
  page.other.openViewer = (...args) => { targets.push(args[0].id); return open(...args); };
  page.talk.click();
  await page.tick();
  expect(targets).toEqual([mini]);
  expect(page.voice.textContent).toContain("Couldn’t reach");
  page.other.down = false;
  await page.press("Talk again");
  expect(page.other.line.tags).toContain("startPlayback");
  expect(page.line.tags).toEqual([]);
});

it("retains the automatic host through an outage after choosing a different computer during recovery", async () => {
  const page = await phone({ paired: {} });
  await page.call();
  await page.press("Minimize call");
  page.line.refuse = new Error("Offline");
  page.sound.peers[0].become("failed");
  await page.tick(3000);
  await page.settings();
  await chooseHost(page, mini);
  page.line.refuse = undefined;
  await page.tick(10000);
  expect(page.line.tags.filter(tag => tag === "start")).toHaveLength(2);
  expect(page.other.line.tags).toEqual([]);
});

it("returns to the filtered Factory page after changing the automatic gateway without refetching", async () => {
  const { tuple } = await import("../packages/federation/relay/viewer");
  let reads = 0;
  const page = await phone({ paired: {}, version: 26, answer(machine, method, params) {
    if (method !== "collection.read" || params.get(2)?.get?.(2) !== "connect-factory-board") return;
    reads++;
    return new Map([[6, [tuple("project", "working", machine.name, "same", "Store")]], [10, tuple(1)]]);
  } });
  page.at("inbox").click();
  await page.tick();
  const main = page.at("main");
  await page.press("Factory", main);
  const scope = main.querySelector(".factory-bar select");
  scope.selectedIndex = 1;
  scope.dispatchEvent(new window.Event("change"));
  await page.tick();
  const before = reads, key = scope.value;
  expect(key).toBeTruthy();
  expect(main.textContent).toContain("Calls would start on Studio now.");
  const change = main.querySelector(".board-host button");
  main.scrollTop = 123;
  change.click();
  await page.tick();
  await chooseHost(page, mini);
  page.at("back").click();
  await page.tick(400);
  expect(main.textContent).toContain("Calls start on Mini.");
  expect(main.querySelector(".factory-bar select").value).toBe(key);
  expect(main.scrollTop).toBe(123);
  expect(document.activeElement).toBe(change);
  expect(reads).toBe(before);
});

it("labels the actual Settings destination after leaving Factory for Threads", async () => {
  const page = await phone({ paired: {} });
  page.at("inbox").click();
  await page.tick();
  await page.press("Factory", page.at("main"));
  page.document.querySelector('[data-tab="Threads"]').click();
  await page.tick();
  await page.settings();
  expect(page.at("back").textContent).toContain("Threads");
  page.at("back").click();
  await page.tick(400);
  expect(page.at("title").textContent).toBe("Threads");
});
