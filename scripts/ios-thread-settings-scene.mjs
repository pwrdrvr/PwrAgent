import { scene } from "./ios-workflow-scene.mjs";
import { settingsFixture } from "./fixtures/ios-thread-settings.mjs";

function settings(kit, kind) {
  const [machine] = scene(kit);
  machine.version = kind === "older" ? 29 : 30;
  machine.items = []; machine.todos = [];
  machine.threads = [machine.threads[0]];
  const thread = machine.threads[0];
  thread.title = "Review the synthetic checkout task";
  thread.working = kind !== "idle";
  const snapshot = machine.settings = settingsFixture({ running: thread.working, writable: !["readonly", "missing"].includes(kind) });
  if (kind === "readonly") snapshot.reason = "This iPhone is paired as read only.";
  snapshot.owner = machine.id;
  snapshot.thread.threadId = thread.id;
  if (kind === "pending") {
    snapshot.model.saved = snapshot.model.next = { model: "b", effort: "high" };
    snapshot.model.models.find(row => row.id === "b").effort = "high";
    snapshot.model.pending = true; snapshot.access.queued = "full-access";
  }
  if (kind === "removed") {
    snapshot.model.saved = { model: "removed-model", effort: "high" };
    snapshot.model.unavailable = true;
  }
  machine.tools = { operations() {
    return { peer: machine.id, async command(input) {
      machine.commands.push(input);
      if (["uncertain", "offline"].includes(kind)) throw { uncertain: true };
      return { ...input, state: "completed", outcome: "completed", payloadHash: new Uint8Array(32) };
    } };
  } };
  return [machine];
}
export const idle = kit => settings(kit, "idle");
export const running = kit => settings(kit, "running");
export const pending = kit => settings(kit, "pending");
export const readonly = kit => settings(kit, "readonly");
export const removed = kit => settings(kit, "removed");
export const older = kit => settings(kit, "older");
export const uncertain = kit => settings(kit, "uncertain");

export const conflict = kit => settings(kit, "conflict");
export const offline = kit => settings(kit, "offline");
export const missing = kit => settings(kit, "missing");
function remote(kit, version) {
  const [gateway] = settings(kit, "running"), [owner] = settings(kit, "running");
  gateway.threads = [];
  owner.id = "00000000-0000-4000-8000-000000000002";
  owner.name = "Mini"; owner.version = version; owner.settings.owner = owner.id;
  return [gateway, owner];
}
export const oldOwner = kit => remote(kit, 29);
export const secondGateway = kit => remote(kit, 20);
