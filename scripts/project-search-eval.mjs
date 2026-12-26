#!/usr/bin/env node
// Measures project search recall and latency on this checkout.
//
//   node scripts/project-search-eval.mjs [--llama-server PATH --model PATH] [--set heldOut] [--passes 3] [--json]
//   Narrow a run with --mode text|hybrid and --category NAME.
//   Add --concurrency 2 to check recall quickly. Its timings are not comparable.
//
// Without a model it measures text and symbol matching only. With one it also
// runs the hybrid search, using the same flags as PwrAgent's managed encoder.
// It downloads nothing and contacts only the llama-server it starts.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({ options: {
  "llama-server": { type: "string" }, model: { type: "string" }, passes: { type: "string", default: "3" },
  set: { type: "string", default: "tuning" }, concurrency: { type: "string", default: "1" },
  mode: { type: "string" }, category: { type: "string" },
  root: { type: "string" }, labels: { type: "string" }, json: { type: "boolean", default: false },
} });
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(options.root ?? repository);
const labels = JSON.parse(await fs.readFile(options.labels ?? path.join(repository, "scripts/project-search-eval.json"), "utf8"))[options.set];
const passes = Number(options.passes);
const require = createRequire(path.join(repository, "apps/desktop/package.json"));
const { build } = require("esbuild");

const BGE = { dimensions: 384, context: 512, queryPrefix: "Represent this sentence for searching relevant passages: " };

await fs.mkdir(path.join(repository, "apps/desktop/.local"), { recursive: true });
const directory = await fs.mkdtemp(path.join(repository, "apps/desktop/.local/project-search-eval-"));
let server;
try {
  await fs.writeFile(path.join(directory, "package.json"), '{"type":"commonjs"}');
  await build({
    entryPoints: {
      service: path.join(repository, "apps/desktop/src/main/project-search/project-search-service.ts"),
      "project-search-worker": path.join(repository, "apps/desktop/src/main/project-search/project-search-worker.ts"),
      embeddings: path.join(repository, "packages/owner-core/src/embeddings.ts"),
      manifest: path.join(repository, "apps/desktop/src/main/embeddings/managed-embedding-manifest.ts"),
    },
    outdir: directory, bundle: true, platform: "node", format: "cjs", logLevel: "error", packages: "external",
    define: { "import.meta.url": "moduleUrl" },
    banner: { js: 'const moduleUrl = require("node:url").pathToFileURL(__filename).href;' },
    plugins: [{
      name: "workspace-source",
      setup(context) {
        context.onResolve({ filter: /^@pwragent\// }, ({ path: name }) => {
          const [, workspace, ...rest] = name.split("/");
          return { path: path.join(repository, "packages", workspace, "src", rest.join("/") + ".ts") };
        });
      },
    }],
  });
  const load = createRequire(path.join(directory, "index.js"));
  const { createProjectSearchService } = load("./service.js");
  const { createEmbeddingService, createEmbeddingSpace } = load("./embeddings.js");
  const { MANAGED_EMBEDDING_REVISION } = load("./manifest.js");

  let provider = null;
  if (options["llama-server"] && options.model) {
    const key = randomBytes(24).toString("hex");
    server = spawn(options["llama-server"], [
      "-m", options.model, "--host", "127.0.0.1", "--port", "0", "--embedding", "--pooling", "cls",
      "--ctx-size", String(BGE.context), "--batch-size", "2048", "--ubatch-size", "2048", "--parallel", "1",
      "--threads", "2", "--threads-batch", "2", "--n-gpu-layers", "99", "--fit", "off", "--no-webui", "--no-slots",
    ], { env: { PATH: "/usr/bin:/bin", LLAMA_API_KEY: key, LLAMA_LOG_VERBOSITY: "3" }, stdio: ["ignore", "ignore", "pipe"] });
    const endpoint = await new Promise((resolve, reject) => {
      let log = "";
      server.stderr.on("data", (chunk) => {
        log = (log + chunk).slice(-65_536);
        const port = /listening on http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/u.exec(log)?.[1];
        if (port) resolve(`http://127.0.0.1:${port}/v1/embeddings`);
      });
      server.once("exit", () => reject(new Error("llama-server stopped: " + log.slice(-1_000))));
      setTimeout(() => reject(new Error("llama-server did not start in 60 s")), 60_000).unref();
    });
    const space = createEmbeddingSpace({
      provider: "local", model: path.basename(options.model), dimensions: BGE.dimensions, queryPrefix: BGE.queryPrefix,
      documentPrefix: "", configVersion: MANAGED_EMBEDDING_REVISION, locality: "local",
    }, "eval");
    provider = { space, async embed(input, _purpose, signal) {
      const response = await fetch(endpoint, {
        method: "POST", signal, headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: "bge", input }),
      });
      if (!response.ok) throw new Error(`Embedding request failed with ${response.status}.`);
      return { vectors: (await response.json()).data.toSorted((a, b) => a.index - b.index).map((row) => row.embedding) };
    } };
  }

  const embeddings = createEmbeddingService(() => provider);
  const service = createProjectSearchService({ privateStorageRoots: () => [] });
  const percentile = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)];
  const report = [];
  const misses = [];
  const details = [];
  for (const mode of provider ? ["text", "hybrid"] : ["text"]) {
    if (options.mode && options.mode !== mode) continue;
    for (const [category, queries] of Object.entries(labels)) {
      if (options.category && options.category !== category) continue;
      const ranks = [];
      const times = [];
      const measure = async ([query, expected]) => {
        for (let pass = 0; pass < passes; pass++) {
          const started = performance.now();
          const result = await service.search({ root, query, limit: 30, semantic: mode === "hybrid", embeddings });
          times.push(performance.now() - started);
          if (pass) continue;
          if (mode === "hybrid" && result.semantic.status !== "used") throw new Error(result.semantic.message);
          // A result is relevant when it cites the labeled file. Count files, as a
          // reader would. The labels quote every query, so they never count.
          const matches = result.matches.filter((match) => !match.path.startsWith("scripts/project-search-eval."));
          const files = [...new Set(matches.slice(0, 10).map((match) => match.path))];
          details.push({ mode, category, query, expected, matches: matches.map(({ path: file, score }) => [file, score.lexical?.rank, score.vector?.rank]) });
          const rank = files.indexOf(expected) + 1;
          ranks.push(rank);
          if (rank < 1 || rank > 5) misses.push({ mode, category, query, expected, rank, top: files.slice(0, 3) });
        }
      };
      const waiting = [...queries];
      await Promise.all(Array.from({ length: Number(options.concurrency) }, async () => {
        for (let next = waiting.shift(); next; next = waiting.shift()) await measure(next);
      }));
      times.sort((left, right) => left - right);
      const within = (limit) => ranks.filter((rank) => rank > 0 && rank <= limit).length;
      report.push({
        mode, category, queries: queries.length, "recall@1": within(1), "recall@5": within(5), "recall@10": within(10),
        mrr: Number((ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / ranks.length).toFixed(3)),
        p50ms: Math.round(percentile(times, 0.5)), p95ms: Math.round(percentile(times, 0.95)),
      });
    }
  }
  if (options.json) console.log(JSON.stringify({ host: `${os.cpus()[0].model}, ${os.cpus().length} logical CPUs`, load: os.loadavg()[0], passes, report, misses, details }, null, 2));
  else {
    console.table(report);
    for (const miss of misses) console.log(`${miss.mode} ${miss.category} rank ${miss.rank || "-"}: ${miss.query}\n  wanted ${miss.expected}\n  got ${miss.top.join(", ")}`);
  }
} finally {
  server?.removeAllListeners("exit");
  server?.kill();
  await fs.rm(directory, { recursive: true, force: true });
}
