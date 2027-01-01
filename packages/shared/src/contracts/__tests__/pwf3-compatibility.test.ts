import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { desktopEntry } from "../pwf3-history-entry";
import { serializeSchema } from "../pwf3-schema";
import { historyWindow, pwf3Operations } from "../pwf3-registry";
import { fingerprints } from "./pwf3-fingerprints";
import base from "./pwf3-v1.6.32.json";
import connect from "./pwf3-connect-v1.6.33.json";
import extensions from "./pwf3-extensions.json";

it("preserves v1.6.32 with the three published v1.6.33 Connect changes after removing negotiated suffixes", () => {
  expect(Object.keys(connect)).toEqual(["collection.read/1", "events.subscribe/collection", "events.subscribe/dashboard"]);
  const published = { ...base, ...connect,
    "command.dispatch/tcp.declareLink": "dYk/5zhxcSbrW9NjiYz/jDqiisMfoZBRQv2/kh8/u/E=",
    "command.receipt/tcp.declareLink": "EW7BdVq2CM+BA5sMkjedNAlxAoRTEF6L8IHD+Q1jMug=",
    "domain.read/queue.lookup": "Ttt3MAPN4bVx7eGu9IugxaBrMxr0D1jY9xiOOl9cfDM=",
    "search.threads": "PgS8VmcYme+204KZcjSRxvmd2VNIYaXy/bHJua9f3Kg=",
  };
  // CONNECT v8, v9, v11, v15 and v25 each add a family, and v13 and v28 a read. No published operation may join it.
  const added = pwf3Operations.filter(({ method }) => method === "connect.link" || method === "connect.image" || method === "connect.inbox"
    || method === "connect.voice" || method === "connect.computers");
  expect(added.map(({ method, variant }) => method + "/" + variant)).toEqual([
    "connect.link/open", "connect.link/pull", "connect.link/push", "connect.link/close",
    "connect.image/check", "connect.image/put", "connect.image/get", "connect.image/file", "connect.inbox/list", "connect.inbox/item", "connect.inbox/decide",
    "connect.computers/scan", "connect.computers/threads",
    "connect.voice/status", "connect.voice/start", "connect.voice/pull", "connect.voice/push", "connect.voice/end", "connect.voice/startLaunch", "connect.voice/listenLaunch", "connect.voice/decideLaunch", "connect.voice/startPlayback", "connect.voice/resume", "connect.voice/listen", "connect.voice/text", "connect.voice/textStatus", "connect.voice/openStatus",
  ]);
  const serverOps = pwf3Operations.filter(op => op.variant === "tcp.servers" || op.variant === "tcp.stopServer");
  expect(serverOps.map(op => [op.method, op.variant, op.profileId, op.profileVersion, op.requiredGrantScopes])).toEqual([
    ["domain.read", "tcp.servers", 11, 3, 128n],
    ["command.dispatch", "tcp.stopServer", 11, 3, 128n],
    ["command.receipt", "tcp.stopServer", 11, 3, 128n],
  ]);
  // Owners and viewers from v1.6.41 and v1.6.42 read these bytes, so what THREADS_CORE v14 adds must stay optional.
  expect(fingerprints(serverOps, true)["domain.read/tcp.servers"]).toBe("28TQN+0sNbRY2N3VascyQpXl4GU+7qcqw6Ic0LHEvgQ=");
  const unbindOps = pwf3Operations.filter(op => op.variant === "messaging.unbind");
  expect(unbindOps.map(op => [op.method, op.profileId, op.profileVersion, op.additionalProfiles, op.requiredGrantScopes])).toEqual([
    ["command.dispatch", 7, 3, [[2, 5]], 2052n],
    ["command.receipt", 7, 3, [[2, 5]], 2052n],
  ]);
  const work = pwf3Operations.filter(op => [
    "owner", "owner.watch", "todo.cards", "operator.queue", "research.records", "notifications.inbox", "setup.proposals",
    "todo.change", "operator.respond", "research.apply", "notifications.change", "setup.decide",
  ].includes(String(op.variant)));
  expect(work).toHaveLength(17);
  const windows = pwf3Operations.filter(op => op.method === "thread.window");
  expect(windows.map(op => [op.profileId, op.profileVersion, op.requiredGrantScopes, op.coreFeatureBits]))
    .toEqual([[2, 1, 3n, 0x1100n]]);
  const merges = pwf3Operations.filter(op => op.variant === "git.merge");
  // A regular phone or desktop merge still uses the original command.
  expect(fingerprints(merges, true)["command.dispatch/git.merge"]).toBe("I7vszTUi53EOfw+vqoUwk3AISY4FxK8pPasUtc7bRgo=");
  expect(merges.map(op => [op.method, op.profileId, op.profileVersion, op.requiredGrantScopes])).toEqual([
    ["command.dispatch", 5, 2, 55n], ["command.receipt", 5, 2, 55n],
  ]);
  const reviews = pwf3Operations.filter(op => op.variant === "git.review");
  expect(reviews.map(op => [op.method, op.profileId, op.profileVersion, op.additionalProfiles, op.requiredGrantScopes, op.phoneRoute]))
    .toEqual([["domain.read", 5, 4, [[13, 21]], 19n, { cases: [{ version: 21 }] }]]);
  const starts = pwf3Operations.filter(op => op.method === "connect.admitStart" || op.method === "connect.checkStart");
  expect(starts.map(op => [op.method, op.profileId, op.profileVersion, op.requiredGrantScopes])).toEqual([
    ["connect.admitStart", 13, 22, 7n], ["connect.checkStart", 13, 22, 15n],
  ]);
  const grants = pwf3Operations.filter(op => op.method === "connect.phoneGrant");
  expect(grants.map(op => [op.profileId, op.profileVersion, op.requiredGrantScopes, op.requiresConnectOwner]))
    .toEqual([[13, 23, 3n, true]]);
  const placement = pwf3Operations.filter(op => op.method === "connect.placement");
  expect(placement.map(op => [op.profileId, op.profileVersion, op.requiredGrantScopes])).toEqual([[13, 24, 15n]]);
  const settings = pwf3Operations.filter(op => op.method === "connect.settings");
  expect(settings.map(op => [op.profileId, op.profileVersion, op.requiredGrantScopes])).toEqual([[13, 29, 3n]]);
  const earlier = pwf3Operations.filter(op => !settings.includes(op) && !placement.includes(op) && !grants.includes(op) && !starts.includes(op) && !added.includes(op) && !serverOps.includes(op) && !unbindOps.includes(op)
    && !windows.includes(op) && !work.includes(op) && !merges.includes(op) && !reviews.includes(op));
  expect(earlier).toHaveLength(Object.keys(published).length);
  expect(fingerprints(earlier, true)).toEqual(published);
  expect(fingerprints(pwf3Operations)).toEqual({ ...published, ...extensions });
});

// Only the portable response appears in the static registry. The v4
// projection and the entry split across its byte chunks have separate ABIs.
it("pins the negotiated history window and nested desktop entry alternatives", () => {
  expect(createHash("sha256").update(serializeSchema(historyWindow)).digest("base64"))
    .toBe("vj+yXTvNbSo6oy6Uku5p/vMjy4Bz/o9dAKlwqgRHlww=");
  expect(createHash("sha256").update(serializeSchema(desktopEntry)).digest("base64"))
    .toBe("BLoau9jUnBc4eBmHXtQkAZuY99SyKtairQMIz9RTXQs=");
});
