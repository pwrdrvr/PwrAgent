import { beforeEach, expect, it, vi } from "vitest";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";

/*
 * A search for gh starts every installed copy. The number of searches must
 * not grow with the number of GitHub requests, and a stale path must not
 * outlive the gh it names. The sign-in is still read for each request, so an
 * account switch applies to the next one.
 */
const gh = vi.hoisted(() => ({ preference: undefined as string | undefined, command: "/fixture/gh" as string | undefined, token: "fixture-token" as string | null, login: undefined as string | undefined, discover: vi.fn(), readToken: vi.fn(), readEnterpriseToken: vi.fn() }));
vi.mock("../settings/gh-discovery", async (original) => ({ ...await original<typeof import("../settings/gh-discovery")>(), discoverGhCommands: gh.discover }));
vi.mock("../pr-status/github-graphql-client", async (original) => ({ ...await original<typeof import("../pr-status/github-graphql-client")>(), readGithubAuthToken: gh.readToken }));
vi.mock("../pr-status/github-enterprise-auth", async (original) => ({ ...await original<typeof import("../pr-status/github-enterprise-auth")>(), readEnterpriseGithubToken: gh.readEnterpriseToken }));
vi.mock("../settings/desktop-settings-singleton", () => ({ getDesktopSettingsService: () => ({
  resolveGhCommandPreference: () => gh.preference, resolveGithubEnterpriseHosts: () => ["ghe.example.com"], resolveGithubEnterpriseAccount: () => gh.login,
}) }));

const REPO: ForgeRepository = { provider: "github", host: "github.com", owner: "fixture", repo: "project" };
const client = () => new ForgeCiClient({ gitlab: { readApi: vi.fn() }, enabled: () => true, takeToken: () => true, fetch: async () => Response.json({}) });
const read = (ci: ForgeCiClient) => ci.requestGithub(REPO, { path: "repos/fixture/project" });

beforeEach(() => {
  Object.assign(gh, { preference: undefined, command: "/fixture/gh", token: "fixture-token", login: undefined });
  gh.discover.mockReset().mockImplementation(async () => ({ selectedCommand: gh.command, candidates: [] }));
  gh.readToken.mockReset().mockImplementation(async () => gh.token);
});

it.each([4, 8, 16])("searches for gh once for %i requests, concurrent or not", async (requests) => {
  const ci = client();
  await Promise.all(Array.from({ length: requests / 2 }, () => read(ci)));
  for (let sent = 0; sent < requests / 2; sent++) await read(ci);
  expect(gh.discover).toHaveBeenCalledTimes(1);
  expect(gh.readToken).toHaveBeenCalledTimes(requests);
});

it("searches again after the preference changes, the sign-in is missing, gh was absent, or five minutes", async () => {
  const ci = client();
  await read(ci);
  gh.preference = "/other/gh";
  await read(ci);
  expect(gh.discover).toHaveBeenCalledTimes(2);

  gh.token = null;
  await expect(read(ci)).rejects.toMatchObject({ code: "unauthenticated" });
  gh.token = "fixture-token";
  await read(ci);
  expect(gh.discover).toHaveBeenCalledTimes(3);

  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5 * 60_000 + 1_000);
  await read(ci);
  expect(gh.discover).toHaveBeenCalledTimes(4);
  // A clock moved back must not keep the path alive for longer.
  clock.mockReturnValue(now - 3_600_000);
  await read(ci);
  expect(gh.discover).toHaveBeenCalledTimes(5);
  clock.mockRestore();
});

it.each([undefined, "reviewer"])("searches again when a moved gh has no enterprise sign-in for account %s", async (login) => {
  const ci = client();
  gh.login = login;
  gh.readEnterpriseToken.mockReset().mockImplementation(async (command: string) => command === gh.command ? "fixture-token" : null);
  const readEnterprise = () => ci.withCiDeploymentCredential((request) => request({ ...REPO, host: "ghe.example.com" }, { path: "repos/fixture/project" }));
  await readEnterprise();
  await readEnterprise();
  expect(gh.discover).toHaveBeenCalledTimes(1);
  gh.command = "/moved/gh";
  await expect(readEnterprise()).rejects.toMatchObject({ code: "unauthenticated" });
  await expect(readEnterprise()).resolves.toEqual({});
  expect(gh.discover).toHaveBeenCalledTimes(2);
});

it("does not remember a missing gh or a failed search", async () => {
  const ci = client();
  gh.command = undefined;
  await expect(read(ci)).rejects.toMatchObject({ code: "unavailable" });
  gh.discover.mockRejectedValueOnce(new Error("probe failed"));
  await expect(read(client())).rejects.toMatchObject({ code: "provider_error" });
  gh.command = "/fixture/gh";
  await expect(read(client())).resolves.toEqual({});
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
  try {
    await expect(read(ci)).resolves.toEqual({});
  } finally {
    vi.useRealTimers();
  }
});
