import { execFile } from "node:child_process";
import { createCommandInvocation } from "@pwrdrvr/agent-transport";
import type { CodexHookMetadataSummary } from "@pwragent/shared/contracts/agent";

export const CODEX_TOKEN_MISER_INTERPRETER_ENV = "PWRAGENT_TOKEN_MISER_INTERPRETER";
const LEGACY_PLUGIN_ID = /^pwragent-token-miser@pwragent-local(?:-[a-zA-Z0-9_-]{1,48})?$/;

// This source is part of the declaration Codex hashes. The owner supplies an
// interpreter and bridge descriptor, never a path to executable hook code.
const relay = `
const fs = require("node:fs");
const http = require("node:http");
const mode = process.argv[1];
try {
  const file = process.env.PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH;
  const descriptor = JSON.parse(fs.readFileSync(file, "utf8"));
  const url = new URL(descriptor.url);
  if (descriptor.version !== 1 || url.protocol !== "http:"
      || url.hostname !== "127.0.0.1" || !url.port
      || typeof descriptor.token !== "string" || !descriptor.token) process.exit(0);
  const chunks = [];
  let size = 0;
  process.stdin.on("error", () => process.exit(0));
  process.stdin.on("data", chunk => {
    size += chunk.length;
    if (size > 32 * 1024 * 1024) process.exit(0);
    chunks.push(chunk);
  });
  process.stdin.on("end", () => {
    try {
      const body = Buffer.concat(chunks);
      const payload = JSON.parse(body);
      const legacy = payload.token_miser_acceptance_version === 1
        || typeof payload.is_code_mode_nested === "boolean";
      const endpoint = mode === "pre" ? "/v1/codex/pre-tool-use"
        : legacy ? "/v1/post-tool-use"
        : payload.hook_event_name === "PostToolUse" && payload.tool_name === "Bash"
          ? "/v1/codex/post-tool-use" : null;
      if (!endpoint) return;
      const request = http.request({
        hostname: "127.0.0.1", port: url.port, path: endpoint, method: "POST",
        headers: {
          Authorization: "Bearer " + descriptor.token,
          "Content-Type": "application/json",
          "Content-Length": body.length,
        },
      }, response => {
        const output = [];
        let bytes = 0;
        response.on("error", () => {});
        response.on("data", chunk => {
          bytes += chunk.length;
          if (bytes > 2 * 1024 * 1024) response.destroy();
          else output.push(chunk);
        });
        response.on("end", () => {
          if (response.statusCode !== 200 || (mode !== "pre" && !legacy)) return;
          try {
            const value = JSON.parse(Buffer.concat(output)).hookOutput;
            if (value) process.stdout.write(JSON.stringify(value));
          } catch {}
        });
      });
      request.on("error", () => {});
      request.setTimeout(mode === "pre" ? 3000 : legacy ? 55000 : 5000,
        () => request.destroy());
      request.end(body);
    } catch {}
  });
} catch {}
`.trim();

function relayCommand(mode: "pre" | "post"): string {
  const source = "'" + relay.replaceAll("'", "'\\''") + "'";
  return `test -x "$${CODEX_TOKEN_MISER_INTERPRETER_ENV}" && `
    + `test -r "$PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH" && `
    + `NODE_OPTIONS= ELECTRON_RUN_AS_NODE=1 "$${CODEX_TOKEN_MISER_INTERPRETER_ENV}" `
    + `--eval ${source} ${mode} 2>/dev/null || true`;
}

const sessionSource = "/<session-flags>/config.toml";
export const CODEX_TOKEN_MISER_HOOKS = [
  {
    key: `${sessionSource}:pre_tool_use:0:0`,
    event: "PreToolUse",
    eventName: "preToolUse",
    matcher: "Bash",
    command: relayCommand("pre"),
    timeout: 10,
    status: "Token Miser is preparing bounded command capture",
  },
  {
    key: `${sessionSource}:post_tool_use:0:0`,
    event: "PostToolUse",
    eventName: "postToolUse",
    matcher: null,
    command: relayCommand("post"),
    timeout: 60,
    status: "Token Miser is checking large tool output",
  },
] as const;

export function codexTokenMiserHookLaunchArgs(preToolUse = true): string[] {
  const declared = preToolUse ? CODEX_TOKEN_MISER_HOOKS : CODEX_TOKEN_MISER_HOOKS.slice(1);
  const state = declared.map(({ key }) => `${JSON.stringify(key)}={enabled=false}`);
  return [
    ...declared.flatMap((hook) => [
      "-c",
      `hooks.${hook.event}=[{${hook.matcher ? `matcher=${JSON.stringify(hook.matcher)},` : ""}`
      + `hooks=[{type="command",command=${JSON.stringify(hook.command)},timeout=${hook.timeout},`
      + `statusMessage=${JSON.stringify(hook.status)}}]}]`,
    ]),
    "-c", `hooks.state={${state.join(",")}}`,
  ];
}

export function isCodexTokenMiserHook(hook: CodexHookMetadataSummary): boolean {
  return hook.source === "sessionFlags"
    && hook.sourcePath === sessionSource
    && hook.pluginId === null
    && hook.handlerType === "command"
    && !hook.isManaged
    && CODEX_TOKEN_MISER_HOOKS.some((expected) => hook.key === expected.key
      && hook.command === expected.command
      && hook.eventName === expected.eventName
      && hook.matcher === expected.matcher);
}

export function codexTokenMiserHookMatches(hook: CodexHookMetadataSummary, eventName: "preToolUse" | "postToolUse") {
  return hook.eventName === eventName && isCodexTokenMiserHook(hook);
}

export function codexTokenMiserThreadHookConfig(enabled: boolean) {
  return {
    "hooks.state": Object.fromEntries(CODEX_TOKEN_MISER_HOOKS.map(({ key }) => [key, { enabled }])),
  };
}

export async function listLegacyCodexTokenMiserPlugins(params: {
  command: string;
  env: NodeJS.ProcessEnv;
}): Promise<string[]> {
  // The installed-only listing is local and includes stale caches. Use Codex
  // rather than inspecting its plugin cache or parsing the user's config.
  const invocation = createCommandInvocation({
    command: params.command,
    args: ["plugin", "list", "--json"],
    env: params.env,
  });
  const output = await new Promise<string>((resolve, reject) => {
    execFile(invocation.command, invocation.args, {
      env: params.env,
      timeout: 3000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
  const data: unknown = JSON.parse(output);
  if (!data || typeof data !== "object" || !("installed" in data) || !Array.isArray(data.installed)) {
    return [];
  }
  return [...new Set<string>(data.installed.flatMap((plugin) =>
    plugin && plugin.enabled === true
      && typeof plugin.pluginId === "string" && LEGACY_PLUGIN_ID.test(plugin.pluginId)
      ? [plugin.pluginId] : []
  ))].sort();
}

export function legacyCodexTokenMiserDisableArgs(pluginIds: string[]): string[] {
  const legacy = new Set([
    "pwragent-token-miser@pwragent-local",
    "pwragent-token-miser@pwragent-local-default",
    "pwragent-token-miser@pwragent-local-dev",
    ...pluginIds.filter((id) => LEGACY_PLUGIN_ID.test(id)),
  ]);
  return [...legacy].flatMap((id) => ["-c", `plugins.${id}.enabled=false`]);
}
