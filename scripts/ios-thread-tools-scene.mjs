import { scene } from "./ios-workflow-scene.mjs";

// The encrypted client and owner run together in connect-ios-images.test.mjs.
// Here only the rendering and keyboard run in WebKit or Chromium.
export function terminal(kit) {
  const [machine] = scene(kit);
  machine.writes = [];
  machine.sizes = [];
  machine.tools = {
    services: 64, scopes: 79,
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
