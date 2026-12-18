import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { maskProxyUrlPassword, pickProxyEnvironment, type NetworkProxyKind } from "@pwragent/shared/network-proxy";
import {
  NETWORK_PROXY_FORM_FIELDS,
  addBypassEntries,
  draftBypassEntries,
  draftFromSaved,
  liftUrlPassword,
  planNetworkProxySave,
  previewNetworkProxyEnvironment,
  savedFromSnapshot,
  type NetworkProxyDraft,
  type NetworkProxySaved,
  type NetworkProxyUrlKey,
} from "@pwragent/shared/network-proxy-form";
import { NETWORK_PROXY_PASSWORD_SECRETS } from "@pwragent/shared/contracts/settings";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

/**
 * Settings → Network & Proxy against the real settings service: generated
 * form edits and saves, checked against the form's own promises.
 *
 * - The main writer accepts every save the form plans.
 * - Agents receive exactly what "What agents receive" showed at Save.
 * - Reopening Settings after a save shows no pending change and the same
 *   preview.
 * - No password is ever written to config.toml.
 */

const STORED = "StoredPw1";
const TYPED = "TypedPw3";
const IN_URL = "UrlPw2";
const HAND = "HandPw9";
const SECRETS = [STORED, TYPED, IN_URL, HAND];

const URLS: Record<NetworkProxyKind, readonly string[]> = {
  http: ["http://alice@proxy.corp.example:3128", "http://proxy.corp.example:3128", `http://bob:${HAND}@proxy.corp.example:3128`, "proxy:3128"],
  https: ["http://alice@proxy.corp.example:3128", "https://proxy.corp.example", `http://bob:${HAND}@proxy.corp.example:3128`, "ftp://nope"],
  all: ["socks5h://alice@socks.corp.example:1080", "socks5h://socks.corp.example", `socks5://bob:${HAND}@socks.corp.example:1080`, "socks5h://x:99999"],
};
const TOML_KEY: Record<NetworkProxyKind, string> = { http: "http_proxy", https: "https_proxy", all: "all_proxy" };
const URL_KEY: Record<NetworkProxyKind, NetworkProxyUrlKey> = { http: "httpProxy", https: "httpsProxy", all: "allProxy" };
const KINDS = ["http", "https", "all"] as const;

type Initial = {
  mode: "system" | "manual" | "none" | undefined;
  urls: Partial<Record<NetworkProxyKind, string>>;
  noProxy: string[];
  stored: Partial<Record<NetworkProxyKind, boolean>>;
  shellProxy: boolean;
};

type Op =
  | { op: "mode"; mode: "system" | "manual" | "none" }
  | { op: "url"; kind: NetworkProxyKind; value: string }
  | { op: "blur"; kind: NetworkProxyKind }
  | { op: "password"; kind: NetworkProxyKind }
  | { op: "remove"; kind: NetworkProxyKind }
  | { op: "add"; text: string }
  | { op: "removeChip"; index: number }
  | { op: "save" };

const kindArb = fc.constantFrom(...KINDS);
const initialArb: fc.Arbitrary<Initial> = fc.record({
  mode: fc.constantFrom(undefined, "system" as const, "manual" as const, "none" as const),
  urls: fc.record({
    http: fc.constantFrom(...URLS.http),
    https: fc.constantFrom(...URLS.https),
    all: fc.constantFrom(...URLS.all),
  }, { requiredKeys: [] }),
  noProxy: fc.subarray(["<local>", "Corp.Example", ".corp.example", "10.0.0.0/8"]),
  stored: fc.record({ http: fc.boolean(), https: fc.boolean(), all: fc.boolean() }, { requiredKeys: [] }),
  shellProxy: fc.boolean(),
});
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant("mode" as const), mode: fc.constantFrom("system" as const, "manual" as const, "none" as const) }),
  kindArb.chain((kind) => fc.record({
    op: fc.constant("url" as const),
    kind: fc.constant(kind),
    value: fc.constantFrom(...URLS[kind], "", `http://carol:${IN_URL}@proxy.corp.example:8080`),
  })),
  fc.record({ op: fc.constant("blur" as const), kind: kindArb }),
  fc.record({ op: fc.constant("password" as const), kind: kindArb }),
  fc.record({ op: fc.constant("remove" as const), kind: kindArb }),
  fc.record({ op: fc.constant("add" as const), text: fc.constantFrom("10.0.0.0/8", ".internal example.org", "bad host!", "CORP.example") }),
  fc.record({ op: fc.constant("removeChip" as const), index: fc.nat(4) }),
  fc.constant({ op: "save" as const }),
);
type Scenario = [Initial, Op[]];
const scenarioArb: fc.Arbitrary<Scenario> = fc.tuple(initialArb, fc.array(opArb, { minLength: 1, maxLength: 16, size: "max" }));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tomlFor(initial: Initial): string {
  const lines = ["# operator notes", "[network.proxy]"];
  if (initial.mode) lines.push(`mode = "${initial.mode}"`);
  for (const kind of KINDS) {
    const url = initial.urls[kind];
    if (url !== undefined) lines.push(`${TOML_KEY[kind]} = "${url}"`);
  }
  if (initial.noProxy.length > 0) lines.push(`no_proxy = [${initial.noProxy.map((entry) => `"${entry}"`).join(", ")}]`);
  return `${lines.join("\n")}\n`;
}

/** The proxy variables by uppercase name, with passwords as `***`. */
function proxyView(env: Record<string, string | undefined>) {
  const view: Record<string, string> = {};
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    const upper = env[name];
    const lower = env[name.toLowerCase()];
    if (upper !== undefined && lower !== undefined) expect(lower, `${name} casings agree`).toBe(upper);
    const value = upper ?? lower;
    if (value) view[name] = maskProxyUrlPassword(value);
  }
  return view;
}

async function replay([initial, ops]: Scenario) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-proxy-model-"));
  roots.push(root);
  const configPath = path.join(root, "config.toml");
  writeFileSync(configPath, tomlFor(initial));
  const secretStore = new MemoryDesktopSecretStore();
  for (const kind of KINDS) {
    if (initial.stored[kind]) await secretStore.setSecret(NETWORK_PROXY_PASSWORD_SECRETS[kind], STORED);
  }
  const service = new DesktopSettingsService({
    configPath,
    env: {
      HOME: root,
      PATH: "/usr/bin:/bin",
      ...(initial.shellProxy ? { HTTPS_PROXY: "http://shell.example:8080", no_proxy: "shell.lan" } : {}),
    } as NodeJS.ProcessEnv,
    secretStore,
  });

  const readSaved = async (): Promise<NetworkProxySaved> =>
    savedFromSnapshot((await service.readSettingsProjection()).network!.proxy);

  let saved = await readSaved();
  let draft: NetworkProxyDraft = draftFromSaved(saved);

  for (const [step, op] of ops.entries()) {
    const label = `step ${step}: ${JSON.stringify(op)}`;
    switch (op.op) {
      case "mode":
        draft = { ...draft, mode: op.mode };
        break;
      case "url":
        draft = { ...draft, [URL_KEY[op.kind]]: op.value };
        break;
      case "blur":
        draft = liftUrlPassword(draft, URL_KEY[op.kind]).draft;
        break;
      case "password": {
        const field = NETWORK_PROXY_FORM_FIELDS.find((candidate) => candidate.kind === op.kind)!;
        draft = { ...draft, [field.passwordKey]: TYPED };
        break;
      }
      case "remove": {
        const field = NETWORK_PROXY_FORM_FIELDS.find((candidate) => candidate.kind === op.kind)!;
        draft = { ...draft, [field.removeKey]: !draft[field.removeKey] };
        break;
      }
      case "add":
        draft = addBypassEntries(draft, op.text).draft;
        break;
      case "removeChip": {
        const entries = draftBypassEntries(draft);
        if (op.index >= entries.length) break;
        draft = { ...draft, noProxy: entries.filter((_, index) => index !== op.index).join(",") };
        break;
      }
      case "save": {
        const plan = planNetworkProxySave(draft, saved);
        if (!plan.ok) break;
        const promised = proxyView(previewNetworkProxyEnvironment(draft, saved));
        if (Object.keys(plan.patch).length > 0) {
          // The writer must accept what the form planned.
          await expect(
            service.writeConfigPatchTargeted({ network: { proxy: plan.patch } }),
            label,
          ).resolves.toBeDefined();
        }
        for (const write of plan.secrets) {
          if (write.op === "replace") await service.replaceSecret(NETWORK_PROXY_PASSWORD_SECRETS[write.kind], write.value);
          else await service.clearSecret(NETWORK_PROXY_PASSWORD_SECRETS[write.kind]);
        }
        const received = proxyView(pickProxyEnvironment(service.readHostSpawnEnvSnapshot()));
        expect({ label, received }).toEqual({ label, received: promised });

        saved = await readSaved();
        draft = draftFromSaved(saved);
        expect({ label, reopened: planNetworkProxySave(draft, saved) })
          .toEqual({ label, reopened: { ok: true, patch: {}, secrets: [] } });
        expect({ label, reopenedPreview: proxyView(previewNetworkProxyEnvironment(draft, saved)) })
          .toEqual({ label, reopenedPreview: promised });

        const file = readFileSync(configPath, "utf8");
        for (const secret of SECRETS.filter((value) => value !== HAND)) {
          expect(file, `${label}: ${secret} in config.toml`).not.toContain(secret);
        }
        expect(file, label).toContain("# operator notes");
        break;
      }
    }
  }
}

// Shrunk counterexamples, one per bug the model found.
const CASES: Array<[string, Scenario]> = [
  [
    // The writer refused every save of the bypass list once config.toml held
    // a hand-edited entry, naming an entry the operator never typed.
    "saves the bypass list around a hand-edited entry",
    [{ mode: undefined, urls: {}, noProxy: ["<local>"], stored: {}, shellProxy: false },
      [{ op: "add", text: "10.0.0.0/8" }, { op: "save" }]],
  ],
  [
    // A password typed into config.toml reached agents, but the preview
    // (and the Password field) said there was none.
    "previews a password typed into config.toml",
    [{ mode: "manual", urls: { https: `http://bob:${HAND}@proxy.corp.example:3128` }, noProxy: [], stored: {}, shellProxy: false },
      [{ op: "save" }]],
  ],
  [
    // An unrelated save deleted a stored password whose URL named no user.
    "leaves a stored password alone on an unrelated save",
    [{ mode: undefined, urls: {}, noProxy: [], stored: { http: true }, shellProxy: false },
      [{ op: "url", kind: "http", value: "proxy:3128" }, { op: "save" }]],
  ],
  [
    // The preview kept a hand-typed config.toml password after the URL it
    // belonged to was edited; the rewritten URL is saved without it.
    "drops a config.toml password with the URL it was typed into",
    [{ mode: "manual", urls: { https: `http://bob:${HAND}@proxy.corp.example:3128` }, noProxy: [], stored: {}, shellProxy: false },
      [{ op: "url", kind: "https", value: "http://alice@proxy.corp.example:3128" }, { op: "save" }]],
  ],
];

describe("Network & Proxy settings model", () => {
  it.each(CASES)("%s", async (_name, scenario) => {
    await replay(scenario);
  });

  it("keeps the form's promises across generated edits and saves", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
