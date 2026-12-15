import { createServer } from "vite";

export async function withRendererFixture(configFile, verify) {
  // Serve in the verifier's process so its listener also closes on forced exit.
  const server = await createServer({
    configFile,
    server: { host: "127.0.0.1", port: 0, open: false, ws: false },
    plugins: [{
      name: "pwragent-fixture-no-watch",
      enforce: "post",
      config(config) {
        // The config-file merge drops null overrides.
        config.server.watch = null;
      },
    }],
  });
  try {
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (!url) throw new Error("Vite did not report a local fixture URL");
    return await verify(url);
  } finally {
    await server.close();
  }
}
