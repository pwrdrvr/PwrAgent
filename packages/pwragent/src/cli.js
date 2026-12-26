import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { call } from "./client.js";
import { serve } from "./daemon.js";
import { formatVersion, packageVersion } from "./version.js";

const commands = new Set(["status", "list", "show", "factory-board", "factory-admission", "factory-review", "factory-scaling", "factory-publication", "factory-landing", "factory-standing", "start-thread", "register-directory", "submit", "receipt", "pause", "resume", "move", "cancel", "release", "interrupt",
  "federation-status", "federation-join", "federation-invite", "federation-leave", "federation-revoke", "outpost-model-proxy-status"]);
const help = `PwrAgent Outpost (Linux/macOS, Node 24+)

  pwragent serve --workspace /projects --codex-home /codex-home --codex-bin /path/to/codex [--opencode-bin /path/to/opencode]
  pwragent embeddings-install --confirm-download [--profile NAME]
  pwragent status | list | --version
  pwragent COMMAND --params-file /request.json

Commands: ${[...commands].join(", ")}
Parameters use the desktop owner's contracts; see README.md.
Use --profile NAME or PWRAGENT_PROFILE (default: default).
State: $PWRAGENT_HOME/profiles/NAME/state (default root: ~/.pwragent).
embeddings-install downloads BGE Small (67.6 MB) and llama.cpp (17.8 MB Apple Silicon,
24.7 MB Linux x64), verifies and probes them, then stops. Provider settings stay unchanged.
To select it, set provider = "local" and managed_local = true in [models.embeddings]
in the profile config.toml before starting serve.
serve runs in the foreground. Use systemd or a container to own its lifetime.
`;

export async function main(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: {
    help: { type: "boolean", short: "h" }, version: { type: "boolean" }, profile: { type: "string" },
    "confirm-download": { type: "boolean" },
    workspace: { type: "string" }, "codex-home": { type: "string" }, "codex-bin": { type: "string" },
    "opencode-bin": { type: "string" }, "params-file": { type: "string" },
  } });
  if (values.version || positionals[0] === "version") { console.log(formatVersion(packageVersion())); return 0; }
  if (values.help || !positionals.length) { console.log(help); return 0; }
  if (positionals.length !== 1) throw new Error("Expected one command; see --help");
  const command = positionals[0];
  if (values["confirm-download"] && command !== "embeddings-install") {
    throw new Error("--confirm-download is only for embeddings-install");
  }
  if (command !== "serve" && command !== "embeddings-install" && !commands.has(command)) throw new Error(`Unknown command: ${command}; see --help`);
  const profile = values.profile || process.env.PWRAGENT_PROFILE || "default";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(profile)) throw new Error("Invalid profile name");
  const root = process.env.PWRAGENT_HOME || path.join(homedir(), ".pwragent");
  if (!path.isAbsolute(root)) throw new Error("PWRAGENT_HOME must be absolute");
  process.env.PWRAGENT_HOME = root;
  process.env.PWRAGENT_PROFILE = profile;
  const profileDirectory = path.join(root, "profiles", profile);
  if (command === "embeddings-install") {
    if (!values["confirm-download"]) throw new Error("Review --help and pass --confirm-download to install BGE Small and llama.cpp");
    if (process.platform !== "linux" && process.platform !== "darwin") throw new Error("Outpost supports Linux and macOS only");
    const { provisionManagedEmbeddings } = await import("../dist/index.js");
    const shutdown = new AbortController();
    const cancel = () => shutdown.abort();
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
      const verified = await provisionManagedEmbeddings(profileDirectory, shutdown.signal);
      console.log(JSON.stringify({ profile, verified, settingsChanged: false }));
      return 0;
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  }
  const directory = path.join(profileDirectory, "state", "headless");
  if (command === "serve") return serve({ directory, workspace: values.workspace, home: values["codex-home"], command: values["codex-bin"], opencodeCommand: values["opencode-bin"], profile });
  let params = {};
  if (values["params-file"]) {
    const file = values["params-file"];
    if (!statSync(file).isFile() || statSync(file).size > 256 * 1024) throw new Error("--params-file must be a JSON file of at most 256 KiB");
    params = JSON.parse(readFileSync(file, "utf8"));
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Expected a JSON parameter object");
  }
  console.log(JSON.stringify(await call(directory, command, params)));
  return 0;
}
