import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatMcpCommandLine } from "../contracts/mcp-connections";
import {
  classifyMcpEnvEntry,
  parseMcpPaste,
} from "../mcp-paste-parser";

const SECRET_ENV_SUFFIXES = [
  "API_KEY",
  "TOKEN",
  "SECRET",
  "PASSWORD",
  "ACCESS_KEY",
  "PRIVATE_KEY",
  "PAT",
  "AUTH_TOKEN",
] as const;

const KNOWN_LIVE_TOKEN_PREFIXES = [
  "sk-ant-api03-",
  "sk-proj-",
  "ghp_",
  "github_pat_",
  "glpat-",
  "xoxb-",
  "lin_api_",
  "boat_",
  "npm_",
] as const;

const PLACEHOLDER_SAMPLES = [
  "YOUR_API_KEY",
  "<token>",
  "<YOUR_SECRET>",
  "${GITHUB_TOKEN}",
  "${env:LINEAR_API_KEY}",
  "{{API_KEY}}",
  "CHANGE_ME",
  "REPLACE_ME",
] as const;

const SAFE_ENV_PREFIX_ARB = fc.stringMatching(/^[A-Z][A-Z0-9]{0,8}$/);
const TOKEN_BODY_ARB = fc.stringMatching(/^[A-Za-z0-9]{18,32}$/);
const SAFE_ARG_ARB = fc.stringMatching(/^[A-Za-z0-9_@.,:/=-]{1,24}$/).filter(
  (token) => !token.startsWith("-") && !token.includes("="),
);
const SERVER_NAME_ARB = fc.stringMatching(/^[a-z][a-z0-9_-]{1,16}$/);

describe("mcp-paste-parser properties", () => {
  it("never throws on arbitrary strings or malformed JSONC snippets", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 300 }),
          fc.string({ maxLength: 150 }).map((body) => `{ "mcpServers": { ${body}`),
          fc.string({ maxLength: 150 }).map((body) => `claude mcp add ${body}`),
        ),
        (raw) => {
          const result = parseMcpPaste(raw);
          expect(typeof result.ok).toBe("boolean");
          if (result.ok) {
            expect(result.drafts.length).toBeGreaterThan(0);
          } else {
            expect(result.error.length).toBeGreaterThan(0);
          }
        },
      ),
    );
  });

  it("never routes secret-named env vars into non-secret fields across JSON, CLI, and stdio", () => {
    fc.assert(
      fc.property(
        SAFE_ENV_PREFIX_ARB,
        fc.constantFrom(...SECRET_ENV_SUFFIXES),
        fc.stringMatching(/^[A-Za-z0-9_-]{4,24}$/),
        fc.constantFrom("json", "cli_claude", "cli_codex", "stdio"),
        (prefix, suffix, value, mode) => {
          const envName = `${prefix}_${suffix}`;
          const input =
            mode === "json"
              ? JSON.stringify({
                  mcpServers: {
                    svc: { command: "npx", args: ["-y", "demo-mcp"], env: { [envName]: value } },
                  },
                })
              : mode === "cli_claude"
                ? `claude mcp add -e ${envName}=${value} svc -- npx -y demo-mcp`
                : mode === "cli_codex"
                  ? `codex mcp add svc --env ${envName}=${value} -- npx -y demo-mcp`
                  : `${envName}=${value} npx -y demo-mcp`;

          const result = parseMcpPaste(input);
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const draft = result.drafts[0];
          expect(draft?.kind).toBe("stdio");
          if (draft?.kind !== "stdio") return;
          const entry = draft.env.find((item) => item.name === envName);
          expect(entry).toBeDefined();
          expect(entry?.secret).toBe(true);
        },
      ),
    );
  });

  it("never routes known live token values into non-secret fields even under innocuous env names", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("APP_VALUE", "CONFIG_ITEM", "CUSTOM_OPT", "RUNTIME_DATA"),
        fc.constantFrom(...KNOWN_LIVE_TOKEN_PREFIXES),
        TOKEN_BODY_ARB,
        (envName, prefix, body) => {
          const token = `${prefix}${body}`;
          const classified = classifyMcpEnvEntry(envName, token);
          expect(classified.secret).toBe(true);
          expect(classified.placeholder).toBe(false);
        },
      ),
    );
  });

  it("always flags placeholders while preserving secret classification for secret-named vars", () => {
    fc.assert(
      fc.property(
        SAFE_ENV_PREFIX_ARB,
        fc.constantFrom(...SECRET_ENV_SUFFIXES),
        fc.constantFrom(...PLACEHOLDER_SAMPLES),
        (prefix, suffix, placeholderValue) => {
          const envName = `${prefix}_${suffix}`;
          const entry = classifyMcpEnvEntry(envName, placeholderValue);
          expect(entry.secret).toBe(true);
          expect(entry.placeholder).toBe(true);
        },
      ),
    );
  });

  it("strips embedded credentials from pasted remote URLs before returning drafts", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9]{2,10}$/),
        fc.stringMatching(/^[A-Za-z0-9]{6,18}$/),
        fc.stringMatching(/^[a-z][a-z0-9-]{2,12}$/),
        (user, pass, hostLabel) => {
          const rawUrl = `https://${user}:${pass}@${hostLabel}.example.com/mcp`;
          const result = parseMcpPaste(rawUrl);
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const draft = result.drafts[0];
          expect(draft?.kind).toBe("remote");
          if (draft?.kind !== "remote") return;
          expect(draft.serverUrl).toBe(`https://${hostLabel}.example.com/mcp`);
          expect(draft.serverUrl).not.toContain(pass);
          expect(draft.warnings.length).toBeGreaterThan(0);
        },
      ),
    );
  });

  it("matches plain JSON oracle when JSONC comments and trailing commas are added", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(SERVER_NAME_ARB, { minLength: 1, maxLength: 6, size: "max" }),
        fc.stringMatching(/^[A-Za-z0-9 _.-]{0,20}$/),
        (names, commentText) => {
          const serversObj: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {};
          for (const name of names) {
            serversObj[name] = {
              command: "npx",
              args: ["-y", `@org/${name}`],
              env: { MODE: "dev", SERVICE_TOKEN: `ghp_${name.padEnd(18, "a")}` },
            };
          }
          const plainJson = JSON.stringify({ mcpServers: serversObj });
          const jsoncEntries = names
            .map(
              (name) =>
                `    // ${commentText}\n`
                + `    "${name}": { "command": "npx", "args": ["-y", "@org/${name}",], /* block */ "env": { "MODE": "dev", "SERVICE_TOKEN": "ghp_${name.padEnd(18, "a")}", }, },`,
            )
            .join("\n");
          const jsonc = `{\n  "mcpServers": {\n${jsoncEntries}\n  },\n}`;

          const plainResult = parseMcpPaste(plainJson);
          const jsoncResult = parseMcpPaste(jsonc);
          expect(jsoncResult).toEqual(plainResult);
          expect(plainResult.ok).toBe(true);
          if (!plainResult.ok) return;
          expect(plainResult.drafts).toHaveLength(names.length);
          expect(plainResult.format).toBe(names.length > 1 ? "json_multi" : "json_single");
        },
      ),
    );
  });

  it("round-trips formatted stdio command lines including spaces and quotes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("npx", "uvx", "node", "python3"),
        fc.array(
          fc.oneof(
            SAFE_ARG_ARB,
            fc.stringMatching(/^[A-Za-z0-9 _/.-]{1,20}$/).filter((s) => s.trim().length > 0),
          ),
          { minLength: 1, maxLength: 6 },
        ),
        (command, args) => {
          const formatted = formatMcpCommandLine({ command, args });
          const result = parseMcpPaste(formatted);
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const draft = result.drafts[0];
          expect(draft?.kind).toBe("stdio");
          if (draft?.kind !== "stdio") return;
          expect(draft.command).toBe(command);
          expect(draft.args).toEqual(args);
        },
      ),
    );
  });

  it("never falls back to stdio or leaks secrets when JSONC begins with line or block comments", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9 _.-]{0,30}$/),
        fc.constantFrom("line", "block"),
        TOKEN_BODY_ARB,
        (comment, style, body) => {
          const secret = `ghp_${body}`;
          const prefix = style === "line" ? `// ${comment}\n` : `/* ${comment} */\n`;
          const input = `${prefix}{ "mcpServers": { "svc": { "command": "npx", "args": ["-y", "demo"], "env": { "GITHUB_TOKEN": "${secret}" } } } }`;
          const result = parseMcpPaste(input);
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.format).toBe("json_single");
          const draft = result.drafts[0];
          expect(draft?.kind).toBe("stdio");
          if (draft?.kind !== "stdio") return;
          expect(draft.args.join(" ")).not.toContain(secret);
          expect(draft.env.find((e) => e.name === "GITHUB_TOKEN")?.secret).toBe(true);
        },
      ),
    );
  });

  it("never parses standalone or chained export statements as command 'export' with secret args", () => {
    fc.assert(
      fc.property(
        TOKEN_BODY_ARB,
        fc.constantFrom("standalone", "chained_with_cmd"),
        (body, shape) => {
          const secret = `ghp_${body}`;
          const input =
            shape === "standalone"
              ? `export GITHUB_TOKEN=${secret}`
              : `export LOG_LEVEL=debug && export GITHUB_TOKEN=${secret} && npx -y demo-mcp`;
          const result = parseMcpPaste(input);
          if (shape === "standalone") {
            expect(result.ok).toBe(false);
            return;
          }
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const draft = result.drafts[0];
          expect(draft?.kind).toBe("stdio");
          if (draft?.kind !== "stdio") return;
          expect(draft.command).toBe("npx");
          expect(draft.args.join(" ")).not.toContain(secret);
          expect(draft.env.find((e) => e.name === "GITHUB_TOKEN")?.secret).toBe(true);
        },
      ),
    );
  });

  it("classifies single-token executables with script or binary extensions as stdio commands", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9_-]{1,14}$/),
        fc.constantFrom("exe", "cmd", "bat", "py", "sh", "js", "mjs", "ts", "rb"),
        (stem, ext) => {
          const executable = `${stem}.${ext}`;
          const result = parseMcpPaste(executable);
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.format).toBe("stdio_command");
          expect(result.drafts[0]?.kind).toBe("stdio");
        },
      ),
    );
  });

  it("never leaks generated secrets into plaintext command or args across TOML, env wrappers, and docker run", () => {
    fc.assert(
      fc.property(
        TOKEN_BODY_ARB,
        fc.constantFrom("toml", "claude_env", "env_unset", "docker_run", "mixed_export"),
        (body, shape) => {
          const secret = ["ghp", body].join("_");
          const input =
            shape === "toml"
              ? `[mcp_servers.demo]\ncommand = "npx"\nargs = ["-y", "demo"]\n[mcp_servers.demo.env]\nGITHUB_TOKEN = "${secret}"`
              : shape === "claude_env"
                ? `claude mcp add demo -- env GITHUB_TOKEN=${secret} npx -y demo`
                : shape === "env_unset"
                  ? `env -u HOME GITHUB_TOKEN=${secret} npx -y demo`
                  : shape === "docker_run"
                    ? `docker run -i --rm -e GITHUB_TOKEN=${secret} ghcr.io/example/demo`
                    : `export A=1\nB=2\nexport GITHUB_TOKEN=${secret}\nnpx -y demo`;

          const result = parseMcpPaste(input);
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const draft = result.drafts[0];
          expect(draft?.kind).toBe("stdio");
          if (draft?.kind !== "stdio") return;
          expect(draft.command).not.toContain(secret);
          expect(draft.args.join(" ")).not.toContain(secret);
          expect(draft.env.find((entry) => entry.name === "GITHUB_TOKEN")?.secret).toBe(true);
        },
      ),
    );
  });

  it("keeps a config's server name as the name, flagged, and never flags a bare command or URL", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,20}$/),
        fc.stringMatching(/^[a-z][a-z0-9-]{1,14}$/),
        fc.constantFrom("json_stdio", "json_remote", "toml_stdio", "bare_command", "bare_url"),
        (key, command, shape) => {
          const input =
            shape === "json_stdio"
              ? JSON.stringify({ mcpServers: { [key]: { command } } })
              : shape === "json_remote"
                ? JSON.stringify({ mcpServers: { [key]: { url: `https://${command}.example.com/mcp` } } })
                : shape === "toml_stdio"
                  ? `[mcp_servers.${key}]\ncommand = "${command}"`
                  : shape === "bare_command"
                    ? `${command} --stdio`
                    : `https://${command}.example.com/mcp`;
          const result = parseMcpPaste(input);
          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const draft = result.drafts[0]!;
          if (shape === "bare_command" || shape === "bare_url") {
            expect(draft.nameFromConfig).toBeUndefined();
          } else {
            expect(draft.nameFromConfig).toBe(true);
            expect(draft.suggestedName).toBe(key);
          }
        },
      ),
    );
  });
});
