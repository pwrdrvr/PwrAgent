import { fields, ReadError, type openViewer } from "../../packages/federation/relay/viewer";
import { WireErrorCode } from "../../packages/shared/src/contracts/pwf3";
import { Pwf3ConnectVersion } from "../../packages/shared/src/contracts/pwf3-profiles";
import { endedUncertain, type Dispatch, type Lookup, type Receipt } from "../../packages/shared/src/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "../../packages/shared/src/contracts/pwf3-schema";
import { threadSettingsRequest, threadSettingsSnapshot } from "../../packages/shared/src/contracts/pwf3-thread-settings";
import type { Thread } from "./dashboard";
import type { RemoteOwner } from "./gateway";
import { effortLabel, launchState, pickModel, pickSetting, type LaunchPicks } from "./launch";
import { bindSheetDismiss, openModalDialog } from "./list-controls";
import { ModelPicker } from "./model-picker";
import { ThreadSettingsDraft, type SettingsGroup } from "./thread-settings-state";
import { refusalText } from "./todos";
import { toast } from "./toast";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Pending = { input: Dispatch; group: SettingsGroup; owner: string; checking: boolean; ended?: boolean; missing?: boolean; stale?: boolean; reconcile?: boolean };
const VERSION = Pwf3ConnectVersion.threadSettings;
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", style = "") => {
  const item = document.createElement(tag); item.textContent = text; item.className = style; return item;
};
const button = (text: string, run: () => void) => {
  const item = node("button", text); item.type = "button"; item.onclick = run; return item;
};
const words = (value: { model?: string; effort?: string }) => [value.model ?? "Not reported", value.effort && effortLabel(value.effort)].filter(Boolean).join(" · ");

/** Mounted beside thread status, with the same lifetime as that exact selection. */
export function threadSettings(thread: Thread, name: () => string, signal: AbortSignal, read: () => {
  session?: Viewer; owner?: RemoteOwner; denied: boolean;
}) {
  const trigger = document.getElementById("thread-settings") as HTMLButtonElement;
  const dialog = node("dialog", "", "thread-settings-sheet");
  dialog.tabIndex = -1;
  dialog.setAttribute("aria-label", "Thread settings");
  const top = node("div", "", "row"), title = node("strong", "Thread settings");
  const close = bindSheetDismiss(dialog, { signal });
  top.append(title, button("Done", close));
  const subtitle = node("p", thread.title, "settings-subtitle"), status = node("p", "", "settings-status");
  status.setAttribute("role", "status");
  const announcement = node("p", "", "thread-settings-announcement");
  announcement.setAttribute("role", "status"); announcement.setAttribute("aria-atomic", "true");
  const model = node("section"), access = node("section");
  const grabber = node("div", "", "sheet-grabber"); grabber.setAttribute("aria-hidden", "true");
  model.tabIndex = access.tabIndex = -1;
  dialog.append(grabber, top, subtitle, status, announcement, model, access);
  document.body.append(dialog);
  const local = new window.AbortController();
  const picker = new ModelPicker({
    model(_backend, id) {
      const options = optionsNow();
      if (!options || !id) return;
      picks = pickModel(options, picks, id);
      stageModel();
    },
    recent() {},
    setting(value) {
      const options = optionsNow();
      if (!options) return;
      picks = pickSetting(options, picks, value);
      stageModel();
    },
  }, local.signal);
  let session: Viewer | undefined, draft: ThreadSettingsDraft | undefined;
  let sequence = 0, reading = false, dirty = false, hidden = document.hidden;
  let picks: LaunchPicks = {}, confirmation: string | undefined, message = "", fresh = false;
  const messages: Partial<Record<SettingsGroup, string>> = {};
  let lastGroup: SettingsGroup | undefined, renderKey = "";
  const requests = new Map<SettingsGroup, Pending>();
  const available = () => {
    const value = read(), viewer = value.session;
    const ownerAvailable = !thread.remote || !value.owner
      || value.owner.state === "included" && ((value.owner.access ?? 0) & 3) === 3;
    return !hidden && !signal.aborted && !value.denied && ownerAvailable && viewer && (viewer.scopes & 3) === 3 ? viewer : undefined;
  };
  const compatible = (viewer: Viewer) => viewer.connect >= VERSION && (!thread.remote || (read().owner?.version ?? 0) >= VERSION);
  const writable = () => fresh && !!available() && !!draft?.snapshot?.writable;
  function optionsNow() {
    const snapshot = draft?.snapshot;
    return snapshot && { models: snapshot.model.models, more: snapshot.model.more, model: snapshot.model.saved.model,
      speed: snapshot.model.speed, access: [] as ("default" | "auto" | "full-access")[] };
  }
  function stageModel() {
    const options = optionsNow();
    if (!options || !writable()) return;
    const chosen = launchState(options, picks);
    if (!chosen.model) return;
    clearFinished("model");
    draft!.stageModel({ model: chosen.model.id, effort: chosen.effort });
    draw();
  }
  const labelModel = (value: { model?: string; effort?: string }) => words({ ...value,
    model: draft?.snapshot?.model.models.find(row => row.id === value.model)?.label ?? value.model });
  function conflicts(group: SettingsGroup, parent: HTMLElement) {
    if (!draft?.[group]?.conflict) return false;
    parent.append(node("p", "Changed on " + name() + ". Review its current value before saving."),
      button("Use " + name() + "’s", () => { draft?.resolve(group, false); if (group === "model") picks = {}; clearFinished(group); confirmation = undefined; draw(); }),
      button("Keep mine", () => { draft?.resolve(group, true); confirmation = undefined; draw(); }));
    return true;
  }
  function clearFinished(group: SettingsGroup) {
    if (requests.has(group)) return;
    delete messages[group]; if (lastGroup === group) lastGroup = undefined;
  }
  function requestLabel(request: Pending) {
    const input = request.input;
    if (input.tag === "thread.model") return labelModel({ model: input.typedInput.model, effort: input.typedInput.modelOptions?.reasoningEffort });
    if (input.tag === "execution.set") {
      const value = input.typedInput.phoneSettings?.option ?? input.typedInput.mode;
      return draft?.snapshot?.access?.options.find(option => option.value === value)?.label ?? value;
    }
    return "Settings change";
  }
  function pending(group: SettingsGroup, parent: HTMLElement) {
    const request = requests.get(group);
    if (!request) return false;
    const again = button("Check again", () => void check(group));
    again.disabled = !available() || requests.get(group)?.checking === true;
    parent.append(node("p", requestLabel(request) + ": " + (messages[group] || "Waiting for " + name() + "…")), again);
    if (request.missing) {
      const send = button("Send again", () => void check(group, true));
      send.disabled = !writable() || request.checking; parent.append(send);
    }
    if (request.stale) {
      const review = button("Review current settings", () => { request.reconcile = true; fresh = false; void refresh(); });
      review.disabled = !available() || request.checking; parent.append(review);
    }
    return true;
  }
  function draw() {
    const before = document.activeElement;
    const region = model.contains(before) ? model : access.contains(before) ? access : undefined;
    const question = before instanceof window.HTMLElement && before.hasAttribute("data-confirmation");
    const label = before instanceof window.HTMLButtonElement && dialog.contains(before) ? before.textContent : undefined;
    render();
    if (label && before !== document.activeElement) {
      const replacement = [...(region ?? dialog).querySelectorAll("button")].find(item => item.textContent === label && !item.disabled);
      (replacement ?? region)?.focus({ preventScroll: true });
    }
    if (question) dialog.querySelector<HTMLElement>("[data-confirmation]")?.focus({ preventScroll: true });
  }
  function focusConfirmation() {
    draw();
    dialog.querySelector<HTMLElement>("[data-confirmation]")?.focus({ preventScroll: false });
  }
  function render() {
    const snapshot = draft?.snapshot;
    const current = available();
    trigger.hidden = read().denied || signal.aborted;
    if (!current || !snapshot?.writable) picker.dismiss();
    // Keep this discoverable while closed without advertising stale settings.
    trigger.textContent = "Thread settings";
    trigger.setAttribute("aria-label", "Thread settings");
    if (!dialog.open) return;
    subtitle.textContent = thread.title + (snapshot ? " · " + snapshot.backendLabel : "") + " on " + name();
    status.textContent = !current ? "Last known · Reconnect to " + name() + " to change settings."
      : current.connect < VERSION ? "Update PwrAgent on the paired computer to use thread settings."
      : !compatible(current) ? "This route to " + name() + " does not support thread settings. Update PwrAgent on that computer. If it is behind another gateway, pair this iPhone directly with it."
      : snapshot?.reason || message || (lastGroup && !requests.has(lastGroup) && messages[lastGroup]
        && (lastGroup === "model" ? "Model and reasoning: " : "Access: ") + messages[lastGroup]) || (reading ? "Checking settings…" : "");
    const pendingWords = [...requests].map(([group, request]) => requestLabel(request) + ": " + (messages[group] ?? "Saving…")).join(" ");
    if (announcement.textContent !== pendingWords) announcement.textContent = pendingWords;
    const key = JSON.stringify([snapshot, draft?.model, draft?.access, picks, confirmation,
      [...requests].map(([group, value]) => [group, value.checking, value.missing, value.stale, value.ended, value.reconcile]), messages, !!current, fresh]);
    if (key === renderKey) return;
    renderKey = key;
    model.replaceChildren(node("h2", "Model and reasoning"));
    access.replaceChildren(node("h2", "Access"));
    model.hidden = !snapshot;
    access.hidden = !snapshot?.access;
    if (!snapshot) return;
    if (snapshot.turnId) model.append(node("p", "This turn: " + (snapshot.model.effective
      ? labelModel(snapshot.model.effective) : "not reported by " + name())));
    model.append(node("p", (snapshot.model.saved.model ? snapshot.turnId && !(snapshot.model.unavailable && thread.backend === "codex") ? "Next turn: " : "Saved: " : "Default for the next turn: ") + labelModel(snapshot.model.saved.model ? snapshot.model.saved : snapshot.model.next)));
    if (snapshot.model.unavailable) model.append(node("p", name() + " no longer lists this model. "
      + (thread.backend === "codex" ? "The next turn will use " + labelModel(snapshot.model.next) + "." : "The computer will still try it.")));
    if (snapshot.queuedMessages) model.append(node("p", "Messages already queued on " + name() + " may keep their own settings."));
    const modelPending = pending("model", model);
    if (snapshot.writable) {
      const options = optionsNow()!;
      const state = launchState(options, picks);
      // Speed is outside this edit. The owner preserves it and refuses an
      // incompatible model; this picker offers reasoning only.
      picker.show({ backends: [{ id: thread.backend, label: snapshot.backendLabel, launch: {
        ...options, models: options.models.map(row => ({ ...row, speeds: ["standard"] })),
      } }], backend: thread.backend, recents: [], computer: name(),
        text: !state.model && snapshot.model.unavailable ? snapshot.model.saved.model : undefined,
        state: { ...state, model: state.model && { ...state.model, speeds: ["standard"] }, speed: "standard" } });
      picker.node.disabled = !writable() || requests.has("model");
      model.append(picker.node);
      const conflict = conflicts("model", model);
      if (!modelPending && draft?.model) {
        model.append(node("p", "Not saved: " + labelModel(draft.model.value)));
        const save = button(snapshot.turnId ? "Save for next turn" : "Save model", () => void saveModel());
        const chosen = options.models.find(row => row.id === draft!.model?.value.model);
        const speedMissing = snapshot.model.speed !== "standard" && !chosen?.speeds.includes(snapshot.model.speed);
        if (speedMissing) model.append(node("p", "This model doesn’t offer the thread’s saved speed. Change speed on " + name() + " first."));
        const effortMissing = !!chosen?.efforts.length && !draft.model.value.effort;
        if (effortMissing) model.append(node("p", "Choose a reasoning level before saving."));
        save.disabled = !writable() || conflict || !!speedMissing || !chosen || !!state.gone.length || effortMissing;
        model.append(save);
      }
    }
    if (!snapshot.access) return;
    const settings = snapshot.access;
    const label = (value: string) => settings.options.find(option => option.value === value)?.label ?? value;
    access.append(node("p", (snapshot.turnId || settings.queued ? "Now: " : "Saved: ") + label(settings.applied)));
    if (settings.queued) access.append(node("p", "When this turn ends: " + label(settings.queued)));
    if (!settings.editable) { access.append(node("p", "Change this access mode on " + name() + ".")); return; }
    const accessPending = pending("access", access);
    if (accessPending || !snapshot.writable) return;
    const choices = node("div", "", "settings-access-options");
    choices.setAttribute("role", "group"); choices.setAttribute("aria-label", "Access mode");
    for (const option of settings.options) {
      const select = button(option.label, () => { clearFinished("access"); draft?.stageAccess(option.value); confirmation = undefined; draw(); });
      select.disabled = !writable() || !option.available || requests.has("access");
      select.setAttribute("aria-pressed", String((draft?.access?.value ?? settings.queued ?? settings.applied) === option.value));
      choices.append(select);
    }
    access.append(choices);
    const conflict = conflicts("access", access);
    if (accessPending) return;
    if (settings.queued && !draft?.access) access.append(button("Cancel change", () => {
      draft?.stageAccess(settings.applied);
      if (settings.options.find(option => option.value === settings.applied)?.fullAccess) {
        confirmation = settings.revision; focusConfirmation();
      } else void saveAccess();
    }));
    const option = settings.options.find(row => row.value === draft?.access?.value);
    if (!option || conflict) return;
    access.append(node("p", "Not saved: " + option.label), node("p", snapshot.turnId
      ? option.timing === "now" ? "Can apply to this turn now." : "Applies when this turn ends."
      : "Applies to the next turn."));
    if (confirmation === settings.revision && option.fullAccess) {
      const question = node("strong", "Allow Full Access for “" + thread.title + "” on " + name() + "?");
      question.tabIndex = -1; question.dataset.confirmation = "";
      access.append(question,
        node("p", "It can use the network and change almost any file on " + name() + " without asking."),
        node("p", option.timing === "now" ? snapshot.turnId ? "This turn can receive it now." : "The next turn will use it." : "It starts when this turn ends."),
        button("Allow Full Access", () => void saveAccess(true)),
        button("Keep current access", () => { draft?.resolve("access", false); confirmation = undefined; draw(); }));
    } else access.append(button("Save access", () => {
      if (option.fullAccess) { confirmation = settings.revision; focusConfirmation(); }
      else void saveAccess();
    }));
  }
  async function refresh() {
    const viewer = available();
    if (!viewer || !compatible(viewer) || !dialog.open) return draw();
    if (reading) { dirty = true; return; }
    reading = true;
    const ticket = ++sequence;
    try {
      const owner = viewer.operations(thread.remote).peer;
      draft ??= new ThreadSettingsDraft(owner, thread.backend, thread.id);
      const value = decodeValue(threadSettingsSnapshot, await viewer.read("connect.settings",
        fields(encodeValue(threadSettingsRequest, { owner, thread: { backend: thread.backend, threadId: thread.id } })), thread.remote, signal));
      if (ticket !== sequence || viewer !== available()) return;
      const accessRevision = draft.snapshot?.access?.revision;
      draft.apply(value, ticket);
      for (const [group, request] of requests) {
        if (!request.ended && !request.reconcile) continue;
        lastGroup = group;
        draft.settle(group, request.input.requestId, false);
        draft.resolve(group, false); requests.delete(group);
        if (group === "model") picks = {};
        messages[group] = request.ended ? "The previous request ended without a confirmed outcome. These are the computer’s current saved settings. Review them before saving another change."
          : "The previous request is unconfirmed and may still finish. These are the computer’s current saved settings. Check it on the computer before saving another change.";
      }
      if (accessRevision !== value.access?.revision) confirmation = undefined;
      fresh = true; message = "";
      if (!value.writable) { picks = {}; confirmation = undefined; lastGroup = undefined; }
    } catch (error) {
      if (ticket === sequence && !signal.aborted) {
        fresh = false;
        message = refusalText(error, name()) ?? "Settings are unavailable on this route. Check that the paired computer and " + name() + " support thread settings, or pair this iPhone directly with " + name() + ".";
      }
    } finally {
      reading = false; draw();
      if (dirty) { dirty = false; void refresh(); }
    }
  }
  async function saveModel() {
    const edit = draft?.model;
    if (!edit) return;
    const input = { backend: thread.backend, model: edit.value.model,
      modelOptions: { model: edit.value.model, ...(edit.value.effort !== undefined && { reasoningEffort: edit.value.effort }) },
      phoneSettings: { expectedRevision: edit.revision } };
    await save("model", "thread.model", input);
  }
  async function saveAccess(confirmed = false) {
    const edit = draft?.access;
    if (!edit || (confirmed && confirmation !== draft?.snapshot?.access?.revision)) return;
    const option = draft?.snapshot?.access?.options.find(option => option.value === edit.value);
    if (!option) return;
    await save("access", "execution.set", { mode: option.mode, modeDetails: true,
      phoneSettings: { expectedRevision: edit.revision, option: edit.value, ...(confirmed && { confirmFullAccess: true }) } });
  }
  async function save(group: SettingsGroup, tag: "thread.model" | "execution.set", typedInput: unknown) {
    const viewer = available();
    if (!viewer || !writable() || !draft) return;
    const requestId = crypto.randomUUID();
    if (!draft.begin(group, requestId)) return;
    const client = viewer.operations(thread.remote);
    const input = { tag, owner: client.peer, target: { backend: thread.backend, threadId: thread.id },
      requestId, createdAtMs: BigInt(Date.now()), typedInput } as Dispatch;
    // The native client computes the payload hash and owns dispatch/lookup.
    requests.set(group, { input, group, owner: client.peer, checking: true });
    messages[group] = "Saving…"; lastGroup = group; confirmation = undefined; fresh = false; draw();
    try { settle(group, await client.command(input, signal)); }
    catch (error) {
      const uncertain = !!error && typeof error === "object" && "uncertain" in error && error.uncertain;
      if (!uncertain) { draft.settle(group, requestId, false); requests.delete(group); }
      messages[group] = uncertain ? name() + " didn’t confirm this. Check again before saving another change."
        : refusalText(error, name()) ?? "The computer refused this change. Review its current settings and permissions.";
    } finally {
      const request = requests.get(group); if (request) request.checking = false;
      if (!signal.aborted) { draw(); void refresh(); }
    }
  }
  function settle(group: SettingsGroup, receipt: Receipt) {
    if (signal.aborted) return;
    const request = requests.get(group);
    if (receipt.tag !== "thread.model" && receipt.tag !== "execution.set") return;
    if (!request || receipt.owner !== request.owner || receipt.requestId !== request.input.requestId
      || receipt.target.threadId !== thread.id || receipt.target.backend !== thread.backend) return;
    lastGroup = group;
    if (endedUncertain(receipt)) {
      request.ended = true;
      messages[group] = "The request ended without a confirmed outcome. Checking the computer’s saved settings…";
      void refresh(); return;
    }
    if (receipt.state === "uncertain") request.stale = true;
    if (receipt.state !== "completed") { messages[group] = name() + " hasn’t confirmed this change yet."; return; }
    const success = receipt.outcome === "completed";
    draft?.settle(group, receipt.requestId, success); requests.delete(group);
    messages[group] = success ? "Saved on " + name() + "." : "The computer refused this change. Review its current settings.";
    if (success && group === "model") picks = {};
    if (!dialog.open) toast(messages[group] + " · " + thread.title, { warn: !success });
  }
  async function check(group: SettingsGroup, resend = false) {
    const viewer = available(), request = requests.get(group);
    if (!viewer || !request || request.checking) return;
    const client = viewer.operations(thread.remote);
    if (client.peer !== request.owner) return;
    request.checking = true;
    const sending = resend && request.missing && writable();
    try {
      const receipt = sending ? await client.command(request.input, signal)
        : await client.receipt({ tag: request.input.tag, owner: request.owner,
          requestId: request.input.requestId, target: request.input.target, phoneSettings: true } as Lookup, signal);
      request.missing = false; settle(group, receipt);
    } catch (error) {
      const uncertain = !!error && typeof error === "object" && "uncertain" in error && error.uncertain;
      if (sending && !uncertain) {
        draft?.settle(group, request.input.requestId, false); requests.delete(group); lastGroup = group;
        messages[group] = refusalText(error, name()) ?? "The computer refused this change. Review permissions and provider availability.";
        return;
      }
      request.missing = error instanceof ReadError && error.code === WireErrorCode.ERR_RESOURCE_NOT_FOUND;
      messages[group] = request.missing ? name() + " did not find this request. Send again reuses the same request identity."
        : refusalText(error, name()) ?? "The computer could not confirm this request. Check the connection and settings permission.";
    }
    finally { request.checking = false; draw(); void refresh(); }
  }
  trigger.hidden = false;
  trigger.onclick = () => { message = ""; openModalDialog(dialog); draw(); void refresh(); };
  dialog.addEventListener("close", () => {
    draft?.discard(); picks = {}; confirmation = undefined;
    clearFinished("model"); clearFinished("access");
    if (!signal.aborted && !trigger.hidden) trigger.focus({ preventScroll: true });
  });
  signal.addEventListener("abort", () => {
    sequence++; local.abort(); trigger.hidden = true; trigger.onclick = null;
    if (dialog.open) dialog.close(); dialog.remove();
  }, { once: true });
  function update() {
    const next = available();
    if (next !== session) {
      sequence++; session = next; fresh = false; confirmation = undefined;
      if (!next) { draft?.discard(); picks = {}; }
      else { for (const group of requests.keys()) void check(group); void refresh(); }
    }
    draw();
  }
  return {
    update,
    changed() { if (dialog.open) void refresh(); },
    hide() { hidden = true; update(); },
    resume() { hidden = false; update(); },
  };
}
