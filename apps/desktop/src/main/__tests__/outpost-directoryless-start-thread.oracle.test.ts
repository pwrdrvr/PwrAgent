import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { OUTPOST_PERMISSION_PROFILE_IDS, canonicalOutpostPath } from "../headless/outpost-codex-sandbox";
import { buildOwnerFixture } from "./helpers/built-owner-fixture";
import { connectOwnerDriver } from "./helpers/owner-driver";

// Rule: directoryless startThread on a headless Outpost creates a scratch
// workspace outside the protected `<pwragentHome>/profiles` tree and Codex
// home, so `remoteBackend.startThread({ backend: "codex", executionMode: "auto" })`
// succeeds in both directions under PWF3 and legacy federation, while explicit
// valid workspaces succeed and protected paths (including symlinks to profile
// state or Codex home) remain refused by the Outpost's canonical path checks.

const names = ["A", "B"] as const;
type Name = typeof names[number];
type Driver = Awaited<ReturnType<typeof connectOwnerDriver>>;
type NodeState = {
  instanceId: string;
  listenUrl?: string;
  pwf3?: string;
  error?: string;
  endpoint?: string;
  peers: Array<{ instanceId: string; status: string }>;
  outbound: string[];
};

const outpostOracle = it.skipIf(process.platform === "win32");
const wait = (assertion: () => Promise<void>) => vi.waitFor(assertion, { timeout: 6000, interval: 25 });

function isWithin(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function readThreadStartCalls(fixtureDir: string): Array<Record<string, unknown>> {
  const file = join(fixtureDir, "calls.jsonl");
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(line => JSON.parse(line) as { method?: string; params?: Record<string, unknown> })
      .filter(entry => entry.method === "thread/start" && entry.params)
      .map(entry => entry.params!);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

let bundle: string;
let guard: string;
beforeAll(async () => {
  bundle = realpathSync(mkdtempSync(join(tmpdir(), "outpost-scratch-bundle-")));
  guard = await buildOwnerFixture(bundle, "headless", `
    export { getAppOverlayStore } from "../state/app-state";
    export { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
    export { Session } from "@pwragent/federation/pwf3-transport/session";
    export { body } from "@pwragent/federation/pwf3-navigation/wire";
  `);
});
afterAll(() => {
  if (bundle) rmSync(bundle, { recursive: true, force: true });
});

async function pairTwoOutposts(protocol: "auto" | "force_legacy") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `outpost-scratch-${protocol}-`)));
  const owners = new Map<Name, Driver>();
  onTestFinished(async () => {
    try {
      for (const result of await Promise.allSettled([...owners.values()].map(owner => owner.close()))) {
        if (result.status === "rejected") throw result.reason;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const homeOf = (name: Name) => join(root, name);
  const workOf = (name: Name) => join(homeOf(name), "workspace");
  const pwrHomeOf = (name: Name) => join(homeOf(name), "pwragent");
  const codexHomeOf = (name: Name) => join(homeOf(name), "codex");
  const fixtureDirOf = (name: Name) => join(homeOf(name), "fixture");

  for (const name of names) {
    const home = homeOf(name);
    for (const dir of ["workspace", "fixture", "codex", "pwragent/profiles/t/projects", "downloads"]) {
      mkdirSync(join(home, dir), { recursive: true });
    }
    writeFileSync(
      join(home, "fixture-shell"),
      '#!/bin/sh\nif [ "$1" = "-ilc" ]; then exec /bin/sh -c "$2"; fi\nexec /bin/sh\n',
      { mode: 0o700 },
    );
    writeFileSync(join(pwrHomeOf(name), "profiles/t/config.toml"), `[onboarding]
completed = false

[outpost]
federation_role = "full"

[federation]
mode = "${name === "A" ? "gateway" : "client"}"
protocol_mode = "${protocol}"
listen_host = "127.0.0.1"
listen_port = 0
instance_label = "${name}"
cloudflare_gateway_enabled = false
`);
  }

  await Promise.all(names.map(async name => {
    const home = homeOf(name);
    const child = fork(join(import.meta.dirname, "fixtures/pwf3-topology-driver.cjs"), [bundle], {
      cwd: workOf(name),
      env: {
        ...process.env,
        PWRAGENT_HOME: pwrHomeOf(name),
        PWRAGENT_PROFILE: "t",
        PWRAGENT_CODEX_COMMAND: process.execPath,
        PWRAGENT_TEST_DATA: fixtureDirOf(name),
        PWRAGENT_CODEX_HOME: codexHomeOf(name),
        CODEX_HOME: codexHomeOf(name),
        CLAUDE_CONFIG_DIR: join(home, "claude"),
        PWRAGENT_OUTPOST_FEDERATION_ROLE: "full",
        XDG_CONFIG_HOME: join(home, "xdg/config"),
        XDG_STATE_HOME: join(home, "xdg/state"),
        SHELL: join(home, "fixture-shell"),
      },
      execArgv: ["--require", guard],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    owners.set(name, await connectOwnerDriver(child));
  }));

  const call = <T>(name: Name, method: string, params?: unknown) => owners.get(name)!.call<T>(method, params);
  const state = (name: Name) => call<NodeState>(name, "state");
  const ids = Object.fromEntries(
    await Promise.all(names.map(async name => [name, (await state(name)).instanceId])),
  ) as Record<Name, string>;

  await wait(async () => {
    expect((await state("A")).listenUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
  });
  const { invite } = await call<{ invite: string }>("A", "invite");
  await call("B", "pair", invite);

  await wait(async () => {
    for (const name of names) {
      const current = await state(name);
      expect(current.outbound).toEqual([]);
      const other = name === "A" ? "B" : "A";
      expect(current.peers.some(peer => peer.instanceId === ids[other] && peer.status === "connected")).toBe(true);
    }
    if (protocol === "auto") {
      expect((await state("B")).pwf3).toBe(ids.A);
    } else {
      expect((await state("B")).pwf3).toBeUndefined();
    }
  });

  const remoteStartThread = (viewer: Name, owner: Name, params: Record<string, unknown>) =>
    call<{ backend: string; threadId: string }>(viewer, "backend", {
      id: ids[owner],
      method: "startThread",
      params,
    });

  return { homeOf, workOf, pwrHomeOf, codexHomeOf, fixtureDirOf, remoteStartThread };
}

describe("headless Outpost directoryless startThread oracle", () => {
  for (const protocol of ["auto", "force_legacy"] as const) {
    outpostOracle(`handles omitted cwd, explicit workspace, and protected paths in both directions (${protocol})`, async () => {
      const { homeOf, workOf, pwrHomeOf, codexHomeOf, fixtureDirOf, remoteStartThread } = await pairTwoOutposts(protocol);
      const directions: ReadonlyArray<readonly [Name, Name]> = [["A", "B"], ["B", "A"]];

      for (const [viewer, owner] of directions) {
        const ownerPwrHome = canonicalOutpostPath(pwrHomeOf(owner));
        const ownerProfiles = canonicalOutpostPath(join(ownerPwrHome, "profiles"));
        const ownerCodexHome = canonicalOutpostPath(codexHomeOf(owner));
        const expectedScratchRoot = canonicalOutpostPath(join(ownerPwrHome, "projects", "t"));

        // 1. Omitted cwd succeeds using a permitted Outpost scratch directory.
        const beforeOmitted = readThreadStartCalls(fixtureDirOf(owner)).length;
        const omittedResult = await remoteStartThread(viewer, owner, {
          backend: "codex",
          executionMode: "auto",
        });
        expect(omittedResult.backend).toBe("codex");
        expect(omittedResult.threadId).toBeTruthy();

        const omittedCalls = readThreadStartCalls(fixtureDirOf(owner)).slice(beforeOmitted);
        expect(omittedCalls.length).toBeGreaterThanOrEqual(1);
        const omittedCall = omittedCalls.at(-1)!;
        expect(omittedCall.permissions).toBe(OUTPOST_PERMISSION_PROFILE_IDS["workspace-write"]);
        const omittedCwd = canonicalOutpostPath(String(omittedCall.cwd));
        expect(statSync(omittedCwd).isDirectory()).toBe(true);
        expect(isWithin(omittedCwd, expectedScratchRoot)).toBe(true);
        expect(isWithin(omittedCwd, ownerProfiles)).toBe(false);
        expect(isWithin(omittedCwd, ownerCodexHome)).toBe(false);

        // 2. Valid explicit workspace outside profile and Codex home succeeds.
        const explicitWorkspace = join(workOf(owner), `explicit-${viewer}`);
        mkdirSync(explicitWorkspace, { recursive: true });
        const beforeExplicit = readThreadStartCalls(fixtureDirOf(owner)).length;
        const explicitResult = await remoteStartThread(viewer, owner, {
          backend: "codex",
          cwd: explicitWorkspace,
          executionMode: "auto",
        });
        expect(explicitResult.backend).toBe("codex");
        expect(explicitResult.threadId).toBeTruthy();

        const explicitCall = readThreadStartCalls(fixtureDirOf(owner)).slice(beforeExplicit).at(-1)!;
        expect(canonicalOutpostPath(String(explicitCall.cwd))).toBe(canonicalOutpostPath(explicitWorkspace));
        expect(explicitCall.permissions).toBe(OUTPOST_PERMISSION_PROFILE_IDS["workspace-write"]);

        // 3. Protected paths and symlinks to them remain refused by canonical path checks.
        const profileScratchChild = join(pwrHomeOf(owner), "profiles/t/projects/sub");
        mkdirSync(profileScratchChild, { recursive: true });
        const stateSymlink = join(homeOf(owner), `link-state-${viewer}`);
        const codexSymlink = join(homeOf(owner), `link-codex-${viewer}`);
        symlinkSync(join(pwrHomeOf(owner), "profiles/t/state"), stateSymlink);
        symlinkSync(codexHomeOf(owner), codexSymlink);

        const protectedCases: ReadonlyArray<{ path: string; autoError: RegExp; legacyError: RegExp }> = [
          {
            path: join(pwrHomeOf(owner), "profiles/t"),
            autoError: /PWF3 command failed \(514\)/i,
            legacyError: /This Outpost refuses a working directory inside its own state or Codex home/i,
          },
          {
            path: join(pwrHomeOf(owner), "profiles/t/projects"),
            autoError: /PWF3 command failed \(514\)/i,
            legacyError: /This Outpost refuses a working directory inside its own state or Codex home/i,
          },
          {
            path: profileScratchChild,
            autoError: /Thread creation was not confirmed/i,
            legacyError: /This Outpost refuses a working directory inside its own state or Codex home/i,
          },
          {
            path: join(pwrHomeOf(owner), "profiles/t/state"),
            autoError: /PWF3 command failed \(514\)/i,
            legacyError: /This Outpost refuses a working directory inside its own state or Codex home/i,
          },
          {
            path: codexHomeOf(owner),
            autoError: /Thread creation was not confirmed/i,
            legacyError: /This Outpost refuses a working directory inside its own state or Codex home/i,
          },
          {
            path: stateSymlink,
            autoError: /PWF3 command failed \(514\)|Thread creation was not confirmed/i,
            legacyError: /This Outpost refuses a working directory inside its own state or Codex home/i,
          },
          {
            path: codexSymlink,
            autoError: /Thread creation was not confirmed/i,
            legacyError: /This Outpost refuses a working directory inside its own state or Codex home/i,
          },
        ];
        const callsBeforeRefusals = readThreadStartCalls(fixtureDirOf(owner)).length;

        for (const refused of protectedCases) {
          await expect(
            remoteStartThread(viewer, owner, {
              backend: "codex",
              cwd: refused.path,
              executionMode: "auto",
            }),
            `${protocol} ${viewer}->${owner} should refuse ${refused.path}`,
          ).rejects.toThrow(protocol === "auto" ? refused.autoError : refused.legacyError);
        }
        expect(readThreadStartCalls(fixtureDirOf(owner)).length).toBe(callsBeforeRefusals);
      }
    }, 30_000);
  }
});
