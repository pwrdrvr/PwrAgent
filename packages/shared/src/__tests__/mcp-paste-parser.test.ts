import { describe, expect, it } from "vitest";
import {
  classifyMcpEnvEntry,
  classifyMcpHeaderEntry,
  isPlaceholderSecretValue,
  parseMcpPaste,
  stripJsoncCommentsAndTrailingCommas,
} from "../mcp-paste-parser";

describe("mcp-paste-parser", () => {
  describe("remote URLs", () => {
    it("parses HTTPS MCP URLs and infers a clean display name", () => {
      const result = parseMcpPaste("https://mcp.linear.app/mcp");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("remote_url");
      expect(result.drafts).toHaveLength(1);
      expect(result.drafts[0]).toMatchObject({
        kind: "remote",
        suggestedName: "Linear",
        serverUrl: "https://mcp.linear.app/mcp",
        transport: "http",
        headers: [],
      });
    });

    it("parses loopback HTTP SSE URLs", () => {
      const result = parseMcpPaste("http://127.0.0.1:3000/sse");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("remote_url");
      expect(result.drafts[0]).toMatchObject({
        kind: "remote",
        suggestedName: "Local MCP (3000)",
        serverUrl: "http://127.0.0.1:3000/sse",
        transport: "sse",
      });
    });

    it("normalizes bare host/path URLs and extracts multiline headers with secret classification", () => {
      const result = parseMcpPaste([
        "mcp.example.com/mcp",
        "Authorization: Bearer sk-live-secret1234567890",
        "X-Workspace-Id: ws_123",
      ].join("\n"));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("remote_url");
      const draft = result.drafts[0];
      expect(draft?.kind).toBe("remote");
      if (draft?.kind !== "remote") return;
      expect(draft.serverUrl).toBe("https://mcp.example.com/mcp");
      expect(draft.headers).toEqual([
        {
          name: "Authorization",
          value: "Bearer sk-live-secret1234567890",
          secret: true,
          secretReason: "name",
          placeholder: false,
        },
        {
          name: "X-Workspace-Id",
          value: "ws_123",
          secret: false,
          placeholder: false,
        },
      ]);
      expect(draft.warnings).toEqual([]);
    });

    it("extracts ipcBearerToken for local unix:// IPC URLs with Authorization header", () => {
      const result = parseMcpPaste(
        'unix:///tmp/my-app.sock/mcp -H "Authorization: Bearer local-session-token-99"',
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const draft = result.drafts[0];
      expect(draft?.kind).toBe("remote");
      if (draft?.kind !== "remote") return;
      expect(draft.transport).toBe("ipc");
      expect(draft.ipcBearerToken).toBe("local-session-token-99");
      expect(draft.warnings).toEqual([]);
    });

    it("strips embedded userinfo credentials from pasted URLs and warns", () => {
      const result = parseMcpPaste("https://alice:supersecret@mcp.example.com/mcp");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const draft = result.drafts[0];
      expect(draft?.kind).toBe("remote");
      if (draft?.kind !== "remote") return;
      expect(draft.serverUrl).toBe("https://mcp.example.com/mcp");
      expect(draft.serverUrl).not.toContain("supersecret");
      expect(draft.warnings.some((w) => /embedded credentials/i.test(w))).toBe(true);
    });

    it("flags GitHub hosted MCP URL with a built-in setup hint", () => {
      const result = parseMcpPaste("https://api.githubcopilot.com/mcp");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const draft = result.drafts[0];
      expect(draft?.kind).toBe("remote");
      if (draft?.kind !== "remote") return;
      expect(draft.suggestedName).toBe("GitHub");
      expect(draft.warnings.some((w) => /Set up GitHub/i.test(w))).toBe(true);
    });
  });

  describe("raw stdio commands", () => {
    it("parses npx commands and infers a clean name", () => {
      const result = parseMcpPaste("npx -y @modelcontextprotocol/server-github");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("stdio_command");
      expect(result.drafts[0]).toMatchObject({
        kind: "stdio",
        suggestedName: "GitHub",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: [],
      });
    });

    it("parses uvx commands with leading env assignments and classifies secrets", () => {
      const result = parseMcpPaste(
        "LOG_LEVEL=debug GITHUB_TOKEN=ghp_1234567890abcdef1234 uvx mcp-server-fetch --timeout 30",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("stdio_command");
      const draft = result.drafts[0];
      expect(draft?.kind).toBe("stdio");
      if (draft?.kind !== "stdio") return;
      expect(draft.suggestedName).toBe("Fetch");
      expect(draft.command).toBe("uvx");
      expect(draft.args).toEqual(["mcp-server-fetch", "--timeout", "30"]);
      expect(draft.env).toEqual([
        { name: "LOG_LEVEL", value: "debug", secret: false, placeholder: false },
        {
          name: "GITHUB_TOKEN",
          value: "ghp_1234567890abcdef1234",
          secret: true,
          secretReason: "name",
          placeholder: false,
        },
      ]);
    });

    it("handles shell prompts, backslash continuations, and multiline export lines", () => {
      const result = parseMcpPaste([
        "$ export OPENAI_API_KEY=YOUR_API_KEY",
        "$ npx -y @org/mcp-postgres \\",
        "  --read-only '/Users/me/My Projects'",
      ].join("\n"));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const draft = result.drafts[0];
      expect(draft?.kind).toBe("stdio");
      if (draft?.kind !== "stdio") return;
      expect(draft.command).toBe("npx");
      expect(draft.args).toEqual(["-y", "@org/mcp-postgres", "--read-only", "/Users/me/My Projects"]);
      expect(draft.env).toEqual([
        {
          name: "OPENAI_API_KEY",
          value: "YOUR_API_KEY",
          secret: true,
          secretReason: "name",
          placeholder: true,
        },
      ]);
      expect(draft.warnings.some((w) => /placeholder/i.test(w))).toBe(true);
    });

    it("rejects unterminated quotes cleanly", () => {
      const result = parseMcpPaste('npx -y "@modelcontextprotocol/server-filesystem');
      expect(result.ok).toBe(false);
    });
  });

  describe("JSON and JSONC snippets", () => {
    it("parses JSONC mcpServers with comments, trailing commas, and markdown fences", () => {
      const snippet = [
        "```jsonc",
        "{",
        "  // Primary servers",
        '  "mcpServers": {',
        '    "filesystem": {',
        '      "command": "npx",',
        '      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], /* trailing */',
        '      "env": {',
        '        "NODE_ENV": "production",',
        '        "CUSTOM_CRED": "sk-ant-api03-abcdef1234567890",',
        "      },",
        "    },",
        '    "linear": {',
        '      "url": "https://mcp.linear.app/mcp",',
        "    },",
        "  },",
        "}",
        "```",
      ].join("\n");

      const result = parseMcpPaste(snippet);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("json_multi");
      expect(result.drafts).toHaveLength(2);
      expect(result.drafts[0]).toMatchObject({
        kind: "stdio",
        suggestedName: "filesystem",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        env: [
          { name: "NODE_ENV", value: "production", secret: false, placeholder: false },
          {
            name: "CUSTOM_CRED",
            value: "sk-ant-api03-abcdef1234567890",
            secret: true,
            secretReason: "value",
            placeholder: false,
          },
        ],
      });
      expect(result.drafts[1]).toMatchObject({
        kind: "remote",
        suggestedName: "linear",
        serverUrl: "https://mcp.linear.app/mcp",
      });
    });

    it("parses VS Code servers wrapper and single server objects", () => {
      const vscodeResult = parseMcpPaste(JSON.stringify({
        servers: {
          fetch: { command: "uvx", args: ["mcp-server-fetch"] },
        },
      }));
      expect(vscodeResult.ok).toBe(true);
      if (vscodeResult.ok) {
        expect(vscodeResult.format).toBe("json_single");
        expect(vscodeResult.drafts[0]).toMatchObject({
          kind: "stdio",
          suggestedName: "fetch",
          command: "uvx",
          args: ["mcp-server-fetch"],
        });
      }

      const singleResult = parseMcpPaste(JSON.stringify({
        command: "node",
        args: ["/opt/mcp/server.js"],
        cwd: "/opt/mcp",
        env: { API_TOKEN: "${MY_TOKEN}" },
      }));
      expect(singleResult.ok).toBe(true);
      if (singleResult.ok) {
        expect(singleResult.format).toBe("json_single");
        expect(singleResult.drafts[0]).toMatchObject({
          kind: "stdio",
          command: "node",
          args: ["/opt/mcp/server.js"],
          cwd: "/opt/mcp",
          env: [{ name: "API_TOKEN", value: "${MY_TOKEN}", secret: true, placeholder: true }],
        });
      }
    });

    it("accepts an unwrapped named JSON property fragment copied from mcpServers", () => {
      const result = parseMcpPaste('"sentry": { "url": "https://mcp.sentry.dev/mcp" },');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.drafts[0]).toMatchObject({
        kind: "remote",
        suggestedName: "sentry",
        serverUrl: "https://mcp.sentry.dev/mcp",
      });
    });

    it("does not strip // inside URL strings when stripping JSONC comments", () => {
      const stripped = stripJsoncCommentsAndTrailingCommas(
        '{ "url": "https://mcp.example.com/mcp", /* comment */ } // end',
      );
      expect(JSON.parse(stripped)).toEqual({ url: "https://mcp.example.com/mcp" });
    });

    it("returns an actionable error on malformed JSON", () => {
      const result = parseMcpPaste('{ "mcpServers": { "broken": [ } }');
      expect(result.ok).toBe(false);
    });
  });

  describe("CLI add commands", () => {
    it("parses claude mcp add for stdio with -e, --scope, and --", () => {
      const result = parseMcpPaste(
        "claude mcp add --scope user -e GITHUB_TOKEN=ghp_1234567890abcdef1234 -e DEBUG=1 github -- npx -y @modelcontextprotocol/server-github",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("cli_claude");
      expect(result.drafts[0]).toMatchObject({
        kind: "stdio",
        suggestedName: "github",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        env: [
          {
            name: "GITHUB_TOKEN",
            value: "ghp_1234567890abcdef1234",
            secret: true,
            secretReason: "name",
            placeholder: false,
          },
          {
            name: "DEBUG",
            value: "1",
            secret: false,
            placeholder: false,
          },
        ],
      });
    });

    it("preserves flags belonging to the server command even without --", () => {
      const result = parseMcpPaste(
        "claude mcp add postgres -e PG_PASSWORD=secret-pass npx -y @modelcontextprotocol/server-postgres --read-only",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.drafts[0]).toMatchObject({
        kind: "stdio",
        suggestedName: "postgres",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-postgres", "--read-only"],
        env: [
          { name: "PG_PASSWORD", value: "secret-pass", secret: true, placeholder: false },
        ],
      });
    });

    it("parses claude mcp add --transport http with headers", () => {
      const result = parseMcpPaste(
        'claude mcp add --transport http linear https://mcp.linear.app/mcp -H "Authorization: Bearer lin_api_1234567890abcdef"',
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("cli_claude");
      expect(result.drafts[0]).toMatchObject({
        kind: "remote",
        suggestedName: "linear",
        serverUrl: "https://mcp.linear.app/mcp",
        transport: "http",
        headers: [
          {
            name: "Authorization",
            value: "Bearer lin_api_1234567890abcdef",
            secret: true,
            placeholder: false,
          },
        ],
      });
    });

    it("parses claude mcp add-json", () => {
      const result = parseMcpPaste(
        `claude mcp add-json weather '{"command":"uvx","args":["mcp-weather"],"env":{"WEATHER_API_KEY":"<YOUR_KEY>"}}'`,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("cli_claude");
      expect(result.drafts[0]).toMatchObject({
        kind: "stdio",
        suggestedName: "weather",
        command: "uvx",
        args: ["mcp-weather"],
        env: [{ name: "WEATHER_API_KEY", value: "<YOUR_KEY>", secret: true, placeholder: true }],
      });
    });

    it("parses codex mcp add for both stdio and --url", () => {
      const stdioRes = parseMcpPaste(
        "codex mcp add context7 --env UPSTASH_KEY=sk-proj-abcdefghijklmno -- npx -y @upstash/context7-mcp",
      );
      expect(stdioRes.ok).toBe(true);
      if (stdioRes.ok) {
        expect(stdioRes.format).toBe("cli_codex");
        expect(stdioRes.drafts[0]).toMatchObject({
          kind: "stdio",
          suggestedName: "context7",
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          env: [{ name: "UPSTASH_KEY", value: "sk-proj-abcdefghijklmno", secret: true }],
        });
      }

      const urlRes = parseMcpPaste(
        "codex mcp add linear --url https://mcp.linear.app/mcp --bearer-token-env-var LINEAR_TOKEN",
      );
      expect(urlRes.ok).toBe(true);
      if (urlRes.ok) {
        expect(urlRes.format).toBe("cli_codex");
        expect(urlRes.drafts[0]).toMatchObject({
          kind: "remote",
          suggestedName: "linear",
          serverUrl: "https://mcp.linear.app/mcp",
        });
        expect(urlRes.drafts[0]?.warnings.some((w) => /LINEAR_TOKEN/.test(w))).toBe(true);
      }
    });

    it("parses gemini mcp add with --transport sse and --env", () => {
      const result = parseMcpPaste(
        "gemini mcp add --transport sse --scope user local-sse http://localhost:4000/sse",
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("cli_gemini");
      expect(result.drafts[0]).toMatchObject({
        kind: "remote",
        suggestedName: "local-sse",
        serverUrl: "http://localhost:4000/sse",
        transport: "sse",
      });
    });
  });

  describe("secret and placeholder classification", () => {
    it("classifies secret env names, live token prefixes, and placeholders accurately", () => {
      expect(classifyMcpEnvEntry("PGPASSWORD", "YOUR_PASSWORD")).toMatchObject({ secret: true, placeholder: true });
      expect(classifyMcpEnvEntry("DATABASE_URL", "postgres://admin:s3cr3t@db.local:5432/app").secret).toBe(true);
      expect(classifyMcpEnvEntry("NODE_ENV", "production").secret).toBe(false);
      const syntheticSlack = ["xoxb", "1234567890", "abcdef"].join("-");
      expect(classifyMcpEnvEntry("CUSTOM_SETTING", syntheticSlack).secret).toBe(true);
      expect(classifyMcpEnvEntry("APP_PATH", "/Users/operator/very-long-workspace-directory-name/sub").secret).toBe(false);
      expect(classifyMcpHeaderEntry("x-api-key", "abc123").secret).toBe(true);
      expect(classifyMcpHeaderEntry("Accept", "application/json").secret).toBe(false);

      expect(isPlaceholderSecretValue("YOUR_API_KEY")).toBe(true);
      expect(isPlaceholderSecretValue("<token>")).toBe(true);
      expect(isPlaceholderSecretValue("${GITHUB_TOKEN}")).toBe(true);
      expect(isPlaceholderSecretValue("Bearer ${API_KEY}")).toBe(true);
      expect(isPlaceholderSecretValue("ghp_1234567890abcdef1234")).toBe(false);
    });
  });

  describe("review regressions", () => {
    it("parses JSONC pastes with leading line or block comments as JSON without leaking secrets to args", () => {
      const token = ["ghp", "leadingCommentSecret12345678"].join("_");
      const withLineComment = [
        "// Copied from project docs",
        "{",
        '  "mcpServers": {',
        `    "github": { "command": "npx", "args": ["-y", "@org/gh"], "env": { "GITHUB_TOKEN": "${token}" } }`,
        "  }",
        "}",
      ].join("\n");
      const withBlockComment = `/* header comment */\n{ "command": "npx", "args": ["-y", "@org/gh"], "env": { "GITHUB_TOKEN": "${token}" } }`;

      for (const sample of [withLineComment, withBlockComment]) {
        const result = parseMcpPaste(sample);
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.format).toBe("json_single");
        const draft = result.drafts[0];
        expect(draft?.kind).toBe("stdio");
        if (draft?.kind !== "stdio") continue;
        expect(draft.command).toBe("npx");
        expect(draft.args.join(" ")).not.toContain(token);
        expect(draft.env).toEqual([
          { name: "GITHUB_TOKEN", value: token, secret: true, secretReason: "name", placeholder: false },
        ]);
      }

      const commentOnly = parseMcpPaste("// just a comment");
      expect(commentOnly.ok).toBe(false);
    });

    it("rejects standalone export statements and extracts every chained export secret into env", () => {
      const token = ["ghp", "chainedExportSecret12345678"].join("_");

      const standalone = parseMcpPaste(`export GITHUB_TOKEN=${token}`);
      expect(standalone.ok).toBe(false);

      const multiExportOnly = parseMcpPaste(`export A=1\nexport GITHUB_TOKEN=${token}`);
      expect(multiExportOnly.ok).toBe(false);

      const chainedOnly = parseMcpPaste(`export A=1 && export GITHUB_TOKEN=${token}`);
      expect(chainedOnly.ok).toBe(false);

      const chainedWithCmd = parseMcpPaste(
        `export A=1 && export GITHUB_TOKEN=${token} && npx -y @modelcontextprotocol/server-github`,
      );
      expect(chainedWithCmd.ok).toBe(true);
      if (!chainedWithCmd.ok) return;
      const draft = chainedWithCmd.drafts[0];
      expect(draft?.kind).toBe("stdio");
      if (draft?.kind !== "stdio") return;
      expect(draft.command).toBe("npx");
      expect(draft.args).toEqual(["-y", "@modelcontextprotocol/server-github"]);
      expect(draft.env).toEqual([
        { name: "A", value: "1", secret: false, placeholder: false },
        { name: "GITHUB_TOKEN", value: token, secret: true, secretReason: "name", placeholder: false },
      ]);
    });

    it("parses single-token executables and scripts with extensions as stdio commands, not HTTPS URLs", () => {
      for (const executable of ["mcp-server.exe", "my-mcp.cmd", "server.py", "run-mcp.sh", "server.js"]) {
        const result = parseMcpPaste(executable);
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.format).toBe("stdio_command");
        expect(result.drafts[0]).toMatchObject({
          kind: "stdio",
          command: executable,
          args: [],
        });
      }
    });

    it("preserves executable paths containing spaces in JSON/TOML records when args is omitted", () => {
      const macPath = "/Applications/My App/mcp-server";
      const winPath = "C:\\Program Files\\MyApp\\mcp-server.exe";

      for (const cmdPath of [macPath, winPath]) {
        const result = parseMcpPaste(JSON.stringify({ command: cmdPath }));
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.drafts[0]).toMatchObject({
          kind: "stdio",
          command: cmdPath,
          args: [],
        });
      }
    });

    it("warns on Codex stdio env_vars and maps Codex env_http_headers and bearer_token_env_var to ${VAR} headers", () => {
      const stdioRes = parseMcpPaste(JSON.stringify({
        command: "npx",
        args: ["-y", "demo"],
        env_vars: ["AWS_PROFILE", "AWS_REGION"],
      }));
      expect(stdioRes.ok).toBe(true);
      if (stdioRes.ok) {
        expect(stdioRes.drafts[0]?.warnings.some((w) => /env_vars.*AWS_PROFILE/.test(w))).toBe(true);
      }

      const remoteRes = parseMcpPaste(JSON.stringify({
        url: "https://mcp.example.com/mcp",
        bearer_token_env_var: "MCP_API_TOKEN",
        env_http_headers: { "X-Api-Key": "EXAMPLE_KEY" },
      }));
      expect(remoteRes.ok).toBe(true);
      if (remoteRes.ok && remoteRes.drafts[0]?.kind === "remote") {
        expect(remoteRes.drafts[0].headers).toEqual([
          {
            name: "Authorization",
            value: "Bearer ${MCP_API_TOKEN}",
            secret: false,
            placeholder: false,
          },
          {
            name: "X-Api-Key",
            value: "${EXAMPLE_KEY}",
            secret: false,
            placeholder: false,
          },
        ]);
      }
    });

    it("parses custom oauthClient configuration on remote JSON server entries", () => {
      const parsed = parseMcpPaste(JSON.stringify({
        url: "https://mcp.google.example/mcp",
        oauth: {
          clientId: "google-client-123",
          clientSecret: "google-secret-456",
          issuer: "https://accounts.google.com",
          tokenEndpoint: "https://oauth2.googleapis.com/token",
        },
      }));
      expect(parsed.ok).toBe(true);
      if (parsed.ok && parsed.drafts[0]?.kind === "remote") {
        expect(parsed.drafts[0].oauthClient).toEqual({
          clientId: "google-client-123",
          clientSecret: "google-secret-456",
          issuer: "https://accounts.google.com",
          tokenEndpoint: "https://oauth2.googleapis.com/token",
        });
      }
    });

    it("parses pasted Codex TOML [mcp_servers.*] blocks without leaking secrets into stdio args", () => {
      const secret = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1"].join("_");
      const toml = [
        "[mcp_servers.github]",
        'command = "npx"',
        'args = ["-y", "@modelcontextprotocol/server-github"]',
        "[mcp_servers.github.env]",
        `GITHUB_TOKEN = "${secret}"`,
      ].join("\n");
      const result = parseMcpPaste(toml);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.format).toBe("toml_single");
      const draft = result.drafts[0];
      expect(draft?.kind).toBe("stdio");
      if (draft?.kind !== "stdio") return;
      expect(draft.command).toBe("npx");
      expect(draft.args).toEqual(["-y", "@modelcontextprotocol/server-github"]);
      expect(draft.env.find((e) => e.name === "GITHUB_TOKEN")).toMatchObject({
        secret: true,
        value: secret,
      });
    });

    it("peels env wrappers and flags in both CLI add and raw stdio commands without leaking secrets", () => {
      const secret = ["ghp", "B1c2D3e4F5g6H7i8J9k0L1"].join("_");
      const cases = [
        `claude mcp add github -- env GITHUB_TOKEN=${secret} npx -y @modelcontextprotocol/server-github`,
        `env -u HOME GITHUB_TOKEN=${secret} npx -y @modelcontextprotocol/server-github`,
        `env -- GITHUB_TOKEN=${secret} npx -y @modelcontextprotocol/server-github`,
        `/usr/bin/env GITHUB_TOKEN=${secret} npx -y @modelcontextprotocol/server-github`,
        `FOO=1 env GITHUB_TOKEN=${secret} npx -y @modelcontextprotocol/server-github`,
        `env -S "GITHUB_TOKEN=${secret} npx -y @modelcontextprotocol/server-github"`,
        `env --split-string="GITHUB_TOKEN=${secret} npx -y @modelcontextprotocol/server-github"`,
        `export A=1\nB=2\nexport GITHUB_TOKEN=${secret}\nnpx -y @modelcontextprotocol/server-github`,
        `export A=1 && export GITHUB_TOKEN=${secret}\nnpx -y @modelcontextprotocol/server-github`,
      ];
      for (const input of cases) {
        const result = parseMcpPaste(input);
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        const draft = result.drafts[0];
        expect(draft?.kind).toBe("stdio");
        if (draft?.kind !== "stdio") continue;
        expect(draft.command).toBe("npx");
        expect(draft.args).toEqual(["-y", "@modelcontextprotocol/server-github"]);
        expect(draft.args.join(" ")).not.toContain(secret);
        expect(draft.env.find((e) => e.name === "GITHUB_TOKEN")).toMatchObject({
          secret: true,
          value: secret,
        });
      }

      const splitCmdOnly = parseMcpPaste('env -S "npx -y demo-mcp"');
      expect(splitCmdOnly.ok).toBe(true);
      if (splitCmdOnly.ok && splitCmdOnly.drafts[0]?.kind === "stdio") {
        expect(splitCmdOnly.drafts[0].command).toBe("npx");
        expect(splitCmdOnly.drafts[0].args).toEqual(["-y", "demo-mcp"]);
      }

      const missingCmd = parseMcpPaste(`claude mcp add github -- GITHUB_TOKEN=${secret}`);
      expect(missingCmd.ok).toBe(false);
    });

    it("moves secret docker/podman run -e KEY=VALUE flags into vaulted env entries", () => {
      const secret = ["ghp", "C1d2E3f4G5h6I7j8K9l0M1"].join("_");
      const result = parseMcpPaste(
        `docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN=${secret} -e LOG_LEVEL=info ghcr.io/github/github-mcp-server`,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const draft = result.drafts[0];
      expect(draft?.kind).toBe("stdio");
      if (draft?.kind !== "stdio") return;
      expect(draft.command).toBe("docker");
      expect(draft.args).toEqual([
        "run",
        "-i",
        "--rm",
        "-e",
        "GITHUB_PERSONAL_ACCESS_TOKEN",
        "-e",
        "LOG_LEVEL=info",
        "ghcr.io/github/github-mcp-server",
      ]);
      expect(draft.env.find((e) => e.name === "GITHUB_PERSONAL_ACCESS_TOKEN")).toMatchObject({
        secret: true,
        value: secret,
      });

      const attachedAndFlagCases = [
        `docker run --add-host host.docker.internal:host-gateway --pull always -e=GITHUB_TOKEN=${secret} ghcr.io/example/demo`,
        `podman run -l app=mcp -m 512m -eGITHUB_TOKEN=${secret} ghcr.io/example/demo`,
      ];
      for (const cmd of attachedAndFlagCases) {
        const parsed = parseMcpPaste(cmd);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok || parsed.drafts[0]?.kind !== "stdio") continue;
        expect(parsed.drafts[0].args.join(" ")).not.toContain(secret);
        expect(parsed.drafts[0].args).toContain("GITHUB_TOKEN");
        expect(parsed.drafts[0].env.find((e) => e.name === "GITHUB_TOKEN")).toMatchObject({
          secret: true,
          value: secret,
        });
      }
    });

    it("rejects malformed hostnames like http://<) and https://foo.0x/mcp as remote URLs and flags <password> placeholders", () => {
      for (const invalidUrl of ["http://<)", "https://foo.0x/mcp"]) {
        const badUrl = parseMcpPaste(invalidUrl);
        if (badUrl.ok) {
          expect(badUrl.format).not.toBe("remote_url");
        }
      }

      const dbUrl = parseMcpPaste("DATABASE_URL=postgres://user:<password>@localhost:5432/db npx -y mcp-postgres");
      expect(dbUrl.ok).toBe(true);
      if (!dbUrl.ok || dbUrl.drafts[0]?.kind !== "stdio") return;
      expect(dbUrl.drafts[0].env[0]?.placeholder).toBe(true);

      const longName = "a".repeat(95);
      const longJson = parseMcpPaste(JSON.stringify({ mcpServers: { [longName]: { url: "https://example.com/mcp" } } }));
      expect(longJson.ok).toBe(true);
      if (longJson.ok) {
        expect(longJson.drafts[0]!.suggestedName.length).toBeLessThanOrEqual(80);
      }
    });
  });
});
