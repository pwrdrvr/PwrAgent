import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  NETWORK_PROXY_ENV_NAMES,
  PROTECTED_NO_PROXY_HOSTS,
  applyNetworkProxyEnvironment,
  isValidNoProxyEntry,
  mergeNoProxyEntries,
  parseNoProxyEntries,
  proxyUrlWithPassword,
  redactUrlCredentials,
  validateProxyUrl,
  type NetworkProxyKind,
  type NetworkProxyMode,
  type NetworkProxySettings,
} from "../network-proxy";

// `packages/shared` compiles without DOM or Node types; the runtime has URL.
declare const URL: new (input: string) => { hostname: string };

const PROTECTED = [...PROTECTED_NO_PROXY_HOSTS];

/** NO_PROXY input as an operator or a login shell might type it. */
const noProxyFragmentArb = fc.oneof(
  fc.constantFrom(
    "", " ", ",", "*", "localhost", "LOCALHOST", "127.0.0.1", "::1", "[::1]", ".corp.example",
    "*.internal", "10.0.0.0/8", "host:8443", "fd00::/8", "Example.COM", "bad host", "-x", "999.1.1.1",
    "a,,b", "\tspaced\n", "<local>",
  ),
  fc.stringMatching(/^[a-z0-9.*:\-/[\] ,]{0,16}$/),
);
const noProxyInputArb = fc.array(noProxyFragmentArb, { maxLength: 8 });

const hostLabelArb = fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/);
const hostArb = fc.oneof(
  fc.array(hostLabelArb, { minLength: 1, maxLength: 3 }).map((labels) => labels.join(".")),
  fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255), fc.nat(255)).map((octets) => octets.join(".")),
);
/** Distinctive enough that finding it in redacted text means it leaked. */
const secretArb = fc.stringMatching(/^[A-Za-z0-9!$&'()*+;=~-]{6,16}$/).map((value) => `S3cr${value}`);
const usernameArb = fc.stringMatching(/^[a-z][a-z0-9._-]{0,8}$/);

describe("validateProxyUrl", () => {
  it("reads host, port and credentials as WHATWG URL does, and never keeps the password", () => {
    fc.assert(fc.property(
      fc.constantFrom<NetworkProxyKind>("http", "https", "all"),
      hostArb,
      fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
      fc.option(usernameArb, { nil: undefined }),
      fc.option(secretArb, { nil: undefined }),
      (kind, host, port, username, password) => {
        const scheme = kind === "all" ? "socks5h" : "http";
        const userinfo = username
          ? `${username}${password ? `:${encodeURIComponent(password)}` : ""}@`
          : "";
        const raw = `${scheme}://${userinfo}${host}${port !== undefined ? `:${port}` : ""}`;
        const result = validateProxyUrl(raw, kind);
        expect(result.ok).toBe(true);
        if (!result.ok || result.empty) return;
        const oracle = new URL(`http://${userinfo}${host}:${port ?? 1}`);
        expect(result.host).toBe(oracle.hostname);
        expect(result.port).toBe(port ?? (kind === "all" ? 1080 : 80));
        expect(result.username).toBe(username);
        expect(result.password).toBe(username ? password : undefined);
        if (password) expect(result.url).not.toContain(encodeURIComponent(password));
        // Revalidating the stored form is a fixed point.
        const again = validateProxyUrl(result.url, kind);
        expect(again.ok && !again.empty ? again.url : undefined).toBe(result.url);
      },
    ));
  });

  it.each([
    ["proxy.example.com:3128", "http", "Start with a scheme"],
    ["ftp://proxy.example.com", "https", "Use http://, https://"],
    ["socks5://proxy.example.com", "http", "Use http://, https://"],
    ["http://proxy.example.com:0", "http", "port from 1 to 65535"],
    ["http://proxy.example.com:65536", "http", "port from 1 to 65535"],
    ["http://proxy.example.com:abc", "http", "port from 1 to 65535"],
    ["http://proxy.example.com/path", "http", "no path, query or fragment"],
    ["http://proxy.example.com?x=1", "http", "no path, query or fragment"],
    ["http://proxy one:3128", "http", "Remove spaces"],
    ["http://a,b", "http", "Remove spaces"],
    ["http://proxy\n.example.com", "http", "Remove spaces"],
    ["http://", "http", "not a valid URL"],
  ] as const)("rejects %j for %s", (raw, kind, message) => {
    const result = validateProxyUrl(raw, kind);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(message);
  });

  it("accepts blank as unset, a trailing slash, IPv6 and mixed case", () => {
    expect(validateProxyUrl("  ", "http")).toEqual({ ok: true, empty: true });
    const result = validateProxyUrl("HTTP://Proxy.Example.COM:3128/", "https");
    expect(result).toMatchObject({ ok: true, url: "http://proxy.example.com:3128", portDefaulted: false });
    expect(validateProxyUrl("socks5h://[::1]:1080", "all")).toMatchObject({
      ok: true,
      url: "socks5h://[::1]:1080",
      host: "::1",
    });
  });
});

describe("NO_PROXY merging", () => {
  it("always leads with the protected loopback hosts, once each, whatever the operator typed", () => {
    fc.assert(fc.property(noProxyInputArb, noProxyInputArb, (typed, inherited) => {
      const userEntries = parseNoProxyEntries(typed).entries;
      const merged = mergeNoProxyEntries(userEntries, inherited);
      expect(merged.slice(0, PROTECTED.length)).toEqual(PROTECTED);
      const canonical = merged.map((entry) => entry.toLowerCase().replace(/^\[(.*)\]$/, "$1"));
      for (const host of PROTECTED) {
        expect(canonical.filter((entry) => entry === host)).toHaveLength(1);
      }
      expect(new Set(canonical).size).toBe(canonical.length);
      for (const entry of merged) expect(entry).toMatch(/^[^\s,]+$/);
      // Every valid entry the operator typed survives, in order.
      expect(merged.filter((entry) => userEntries.includes(entry))).toEqual(userEntries);
      // Merging again changes nothing.
      expect(mergeNoProxyEntries(merged)).toEqual(merged);
    }));
  });

  it("keeps only entries a reader understands when parsing operator input", () => {
    fc.assert(fc.property(noProxyInputArb, (typed) => {
      const parsed = parseNoProxyEntries(typed);
      for (const entry of parsed.entries) expect(isValidNoProxyEntry(entry)).toBe(true);
      for (const entry of parsed.invalid) expect(isValidNoProxyEntry(entry)).toBe(false);
      for (const entry of parsed.entries) expect(PROTECTED).not.toContain(entry);
    }));
  });

  it.each([
    ["*", true], [".corp.example", true], ["*.internal", true], ["10.0.0.0/8", true], ["fd00::/8", true],
    ["[::1]:8080", true], ["host:8443", true], ["192.168.1.10", true], ["bad host", false], ["999.1.1.1", false],
    ["10.0.0.0/33", false], ["host:0", false], ["-x", false], ["<local>", false], ["", false],
  ] as const)("isValidNoProxyEntry(%j) is %s", (entry, valid) => {
    expect(isValidNoProxyEntry(entry)).toBe(valid);
  });

  it("reports duplicates, including a typed protected host", () => {
    expect(parseNoProxyEntries("a.example, A.example  localhost [::1] b.example")).toEqual({
      entries: ["a.example", "b.example"],
      invalid: [],
      duplicates: ["A.example", "localhost", "[::1]"],
    });
  });
});

const caseVariant = (name: string) => fc.constantFrom(name, name.toLowerCase(), name[0] + name.slice(1).toLowerCase());
const inheritedEnvArb = fc.dictionary(
  fc.oneof(...NETWORK_PROXY_ENV_NAMES.map(caseVariant), fc.constantFrom("PATH", "HOME", "CODEX_HOME", "npm_config_proxy")),
  fc.oneof(
    fc.constantFrom("http://inherited.example:8080", "http://u:InheritedPw@inherited.example:3128", "corp.example,.lan", ""),
    noProxyFragmentArb,
  ),
  { maxKeys: 6 },
);
const settingsArb: fc.Arbitrary<NetworkProxySettings> = fc.record({
  mode: fc.constantFrom<NetworkProxyMode>("system", "manual", "none"),
  httpProxy: fc.option(fc.constantFrom("http://alice@proxy.corp.example:3128", "not a url", ""), { nil: undefined }),
  httpsProxy: fc.option(fc.constantFrom("https://proxy.corp.example", "http://bob@10.0.0.1:8080"), { nil: undefined }),
  allProxy: fc.option(fc.constantFrom("socks5h://proxy.corp.example:1080", "ftp://x"), { nil: undefined }),
  noProxy: fc.option(noProxyInputArb, { nil: undefined }),
});
const platformArb = fc.constantFrom("darwin", "linux", "win32");

function proxyKeys(env: Record<string, string | undefined>): string[] {
  return Object.keys(env).filter((key) => (NETWORK_PROXY_ENV_NAMES as readonly string[]).includes(key.toUpperCase()));
}

describe("applyNetworkProxyEnvironment", () => {
  it("protects loopback whenever a proxy is left in place, and leaves other variables alone", () => {
    fc.assert(fc.property(inheritedEnvArb, settingsArb, platformArb, (inherited, settings, platform) => {
      const env = applyNetworkProxyEnvironment({ ...inherited }, settings, { platform, passwords: { http: "PwOne" } });
      for (const [key, value] of Object.entries(inherited)) {
        if (!proxyKeys({ [key]: value }).length) expect(env[key]).toBe(value);
      }
      const keys = proxyKeys(env);
      if (settings.mode === "none") expect(keys).toEqual([]);
      if (platform === "win32") {
        const upper = keys.map((key) => key.toUpperCase());
        expect(new Set(upper).size).toBe(upper.length);
      }
      const hasProxy = keys.some((key) => key.toUpperCase() !== "NO_PROXY" && env[key]?.trim());
      if (!hasProxy) return;
      const noProxyKeys = keys.filter((key) => key.toUpperCase() === "NO_PROXY");
      expect(noProxyKeys.length).toBe(platform === "win32" ? 1 : 2);
      for (const key of noProxyKeys) {
        expect(env[key]!.split(",").slice(0, PROTECTED.length)).toEqual(PROTECTED);
      }
    }));
  });

  it("manual mode replaces every inherited proxy with exactly the configured ones, in both casings", () => {
    fc.assert(fc.property(inheritedEnvArb, settingsArb, (inherited, settings) => {
      const manual = { ...settings, mode: "manual" as const };
      const env = applyNetworkProxyEnvironment({ ...inherited }, manual, { platform: "darwin" });
      for (const key of proxyKeys(env)) expect(env[key]).not.toContain("inherited.example");
      for (const [kind, name] of [["httpProxy", "HTTP_PROXY"], ["httpsProxy", "HTTPS_PROXY"], ["allProxy", "ALL_PROXY"]] as const) {
        const configured = manual[kind];
        const valid = configured && validateProxyUrl(configured, kind === "httpProxy" ? "http" : kind === "httpsProxy" ? "https" : "all");
        const expected = valid && valid.ok && !valid.empty ? valid.url : undefined;
        expect(env[name]).toBe(expected);
        expect(env[name.toLowerCase()]).toBe(expected);
      }
    }));
  });

  it("system mode keeps inherited proxies and their bypass entries", () => {
    const env = applyNetworkProxyEnvironment(
      { https_proxy: "http://proxy.corp.example:3128", NO_PROXY: "corp.example", no_proxy: ".lan,localhost", PATH: "/bin" },
      { mode: "system" },
      { platform: "darwin" },
    );
    expect(env).toEqual({
      https_proxy: "http://proxy.corp.example:3128",
      NO_PROXY: "localhost,127.0.0.1,::1,corp.example,.lan",
      no_proxy: "localhost,127.0.0.1,::1,corp.example,.lan",
      PATH: "/bin",
    });
  });

  // Shrunk counterexample: a merged env held two casings of one variable,
  // which Windows would collapse unpredictably.
  it("collapses inherited duplicate casings to one uppercase name on Windows", () => {
    expect(applyNetworkProxyEnvironment({ ALL_PROXY: "", All_proxy: "" }, { mode: "system" }, { platform: "win32" }))
      .toEqual({});
    expect(applyNetworkProxyEnvironment(
      { http_proxy: "http://lower.example", HTTP_PROXY: "http://upper.example" },
      { mode: "system" },
      { platform: "win32" },
    )).toEqual({ HTTP_PROXY: "http://upper.example", NO_PROXY: "localhost,127.0.0.1,::1" });
  });

  it("system mode with no inherited proxy changes nothing", () => {
    const inherited = { no_proxy: "only.this", PATH: "/bin" };
    expect(applyNetworkProxyEnvironment({ ...inherited }, { mode: "system" })).toEqual(inherited);
  });

  it("joins the stored password into the URL only in the child environment", () => {
    const env = applyNetworkProxyEnvironment(
      {},
      { mode: "manual", httpsProxy: "http://alice@proxy.corp.example:3128", noProxy: [".corp.example"] },
      { platform: "win32", passwords: { https: "p@ss:w/rd" } },
    );
    expect(env).toEqual({
      HTTPS_PROXY: "http://alice:p%40ss%3Aw%2Frd@proxy.corp.example:3128",
      NO_PROXY: "localhost,127.0.0.1,::1,.corp.example",
    });
  });
});

describe("redactUrlCredentials", () => {
  it("never lets a proxy password or token-as-username through", () => {
    fc.assert(fc.property(
      hostArb,
      usernameArb,
      secretArb,
      fc.constantFrom("", "proxy failed: ", "HTTPS_PROXY=", "{\"url\":\"", "connect ECONNREFUSED via "),
      fc.constantFrom("", " (retrying)", "\"}", "\nnext line"),
      (host, username, secret, prefix, suffix) => {
        const url = proxyUrlWithPassword(`http://${username}@${host}:3128`, secret);
        const tokenUrl = `https://${secret}@${host}/repo.git`;
        const text = `${prefix}${url}${suffix} and ${tokenUrl}`;
        const redacted = redactUrlCredentials(text);
        expect(redacted).not.toContain(secret);
        expect(redacted).not.toContain(encodeURIComponent(secret));
        expect(redacted).toContain(`http://***@${host}:3128`);
      },
    ));
  });

  // Shrunk counterexample: encodeURIComponent leaves `'` in a password, and
  // the first pattern stopped there.
  it("redacts a password holding characters encodeURIComponent leaves alone", () => {
    const url = proxyUrlWithPassword("http://a@a:3128", "S3cr0'&-*;");
    expect(redactUrlCredentials(url)).toBe("http://***@a:3128");
  });

  // Every log line runs through this. An unbounded scheme pattern rescanned a
  // long alphanumeric run from each of its characters: 1.4 s for this 50 KB
  // line before the fix, a few milliseconds after.
  it("stays linear on a long alphanumeric run followed by an @", () => {
    const text = `${"a".repeat(50_000)} mail@example.com`;
    const started = Date.now();
    expect(redactUrlCredentials(text)).toBe(text);
    expect(Date.now() - started).toBeLessThan(250);
  });

  it("leaves text without URL credentials untouched", () => {
    for (const text of ["no urls here", "mail me@example.com", "http://proxy.example.com:3128", "a@b c://d"]) {
      expect(redactUrlCredentials(text)).toBe(text);
    }
  });
});
