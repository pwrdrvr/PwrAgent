import { scene } from "./ios-workflow-scene.mjs";

// The encrypted client and owner run together in connect-ios-images.test.mjs.
// Here only the rendering and keyboard run in WebKit or Chromium.
export function terminal(kit) {
  const [machine] = scene(kit);
  machine.writes = [];
  machine.sizes = [];
  machine.tools = {
    services: 80, scopes: 95,
    git() {
      return {
        watch(_thread, signal, listener) {
          const refresh = () => listener.apply({
            branch: "feat/account-settings", head: "a47d5ce396d4".padEnd(40, "0"),
            upstream: "origin/feat/account-settings", ahead: 2, behind: 0, staged: 2, unstaged: 1, untracked: 3, conflicts: 0,
            pulls: [{ number: 87, title: "Keep the shipping address in sync", url: "https://github.com/example/storefront/pull/87" }],
          });
          signal.addEventListener("abort", () => { machine.gitClosed = true; }, { once: true });
          refresh();
          return { refresh, close() {} };
        },
        async diff() {
          return {
            patch: "diff --git a/src/shipping.ts b/src/shipping.ts\n@@ -25,3 +25,3 @@\n   const key = account.id;\n-  await save(address);\n+  await save(key, address);\n   return address;\n",
            truncated: false,
          };
        },
      };
    },
    terminals() {
      return {
        async list() { return []; },
        async attach(thread, size, sink) {
          const session = { ...size, thread, shell: "zsh", cwd: "~/projects/storefront", status: "running", sessionId: "term1" };
          const data = new TextEncoder().encode("\x1b[32mstorefront\x1b[0m % git status\r\nOn branch main\r\n\r\n\x1b[32mstorefront\x1b[0m % ");
          await sink.write(data, { session });
          machine.output = text => sink.write(new TextEncoder().encode(text));
          return {
            session,
            async input(bytes) { machine.writes.push(new TextDecoder().decode(bytes)); },
            async resize(value) { machine.sizes.push(value); },
            async detach() { machine.detached = true; },
          };
        },
      };
    },
  };
  return [machine];
}
