import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, preview } from "vite";

const root = import.meta.dirname;
const configFile = resolve(root, "vite.config.ts");
const inputs = Object.fromEntries(
  readdirSync(root)
    .filter((file) => file.endsWith(".html"))
    .map((file) => [file.replace(/\.html$/, ""), resolve(root, file)]),
);

const outDir = mkdtempSync(join(tmpdir(), "pwragent-renderer-layout-"));
let cleaned = false;
const cleanup = () => {
  if (cleaned) return;
  cleaned = true;
  rmSync(outDir, { recursive: true, force: true });
};

process.on("exit", cleanup);

let server;
const shutdown = () => {
  server?.httpServer.close(() => {
    cleanup();
    process.exit(0);
  });
  setTimeout(() => {
    cleanup();
    process.exit(0);
  }, 1000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try {
  await build({
    configFile,
    logLevel: "warn",
    build: {
      outDir,
      emptyOutDir: true,
      minify: false,
      rollupOptions: { input: inputs },
    },
  });

  server = await preview({
    configFile,
    logLevel: "warn",
    build: { outDir },
    preview: {
      host: "127.0.0.1",
      port: 5591,
      strictPort: Boolean(process.env.CI),
    },
  });

  const localUrl = server.resolvedUrls?.local[0];
  if (!localUrl) {
    throw new Error("Vite preview server did not report a local URL");
  }
  console.log(`Local: ${localUrl}`);
} catch (error) {
  cleanup();
  console.error(error);
  process.exit(1);
}
