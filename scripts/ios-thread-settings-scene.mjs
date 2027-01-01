import { scene } from "./ios-workflow-scene.mjs";
import { settingsFixture } from "./fixtures/ios-thread-settings.mjs";

function settings(kit, kind) {
  const [machine] = scene(kit);
  machine.version = kind === "older" ? 28 : 29;
  machine.items = []; machine.todos = [];
  machine.threads = [machine.threads[0]];
  const thread = machine.threads[0];
  thread.title = "Review the synthetic checkout task";
  thread.working = kind !== "idle";
  const snapshot = machine.settings = settingsFixture({ running: thread.working, writable: kind !== "readonly" });
  snapshot.owner = machine.id;
  snapshot.thread.threadId = thread.id;
  if (kind === "pending") {
    snapshot.model.saved = snapshot.model.next = { model: "b", effort: "high" };
    snapshot.model.pending = true; snapshot.access.queued = "full-access";
  }
  if (kind === "removed") {
    snapshot.model.saved = { model: "removed-model", effort: "high" };
    snapshot.model.unavailable = true;
  }
  machine.tools = { operations() {
    return { peer: machine.id, async command(input) {
      machine.commands.push(input);
      if (kind === "uncertain") throw { uncertain: true };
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
