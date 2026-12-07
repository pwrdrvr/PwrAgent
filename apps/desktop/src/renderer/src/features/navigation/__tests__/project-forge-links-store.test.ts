import { describe, expect, it } from "vitest";
import type {
  ProjectForgeLink,
  ReadProjectForgeLinksResponse,
} from "@pwragent/shared/contracts/project-forge-links";
import {
  createProjectForgeLinksStore,
  PROJECT_FORGE_LINKS_REFRESH_MS,
} from "../project-forge-links-store";
import { projectForgeLinkState, projectForgeLinksTitle } from "../project-header-card";

const fork: ProjectForgeLink = {
  provider: "github", host: "github.com", nameWithOwner: "alice/app",
  url: "https://github.com/alice/app", role: "fork", canPush: true,
};
const upstream: ProjectForgeLink = {
  provider: "github", host: "github.com", nameWithOwner: "acme/app",
  url: "https://github.com/acme/app", role: "upstream",
};

function harness() {
  let now = 0;
  const answers: ReadProjectForgeLinksResponse[] = [];
  let reads = 0;
  const store = createProjectForgeLinksStore({
    now: () => now,
    read: async () => {
      reads++;
      return answers.shift() ?? { status: "unavailable" };
    },
  });
  const notified: number[] = [];
  store.subscribe("p", () => notified.push(now));
  return {
    store, answers, notified,
    reads: () => reads,
    advance: (ms: number) => { now += ms; },
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };
}

describe("project forge links store", () => {
  it("asks main at most once per refresh window", async () => {
    const h = harness();
    h.answers.push({ status: "ready", links: [fork] });
    h.store.refresh("p");
    h.store.refresh("p");
    await h.settle();
    h.advance(PROJECT_FORGE_LINKS_REFRESH_MS - 1);
    h.store.refresh("p");
    expect(h.reads()).toBe(1);
    h.advance(1);
    h.store.refresh("p");
    expect(h.reads()).toBe(2);
  });

  it("sends one request per project however often cards open in a window", async () => {
    // Scaling audit: a sweep across projects costs one IPC each, not one per hover.
    let reads = 0;
    let now = 0;
    const store = createProjectForgeLinksStore({
      now: () => now,
      read: async () => {
        reads++;
        return { status: "ready", links: [fork] };
      },
    });
    for (let hover = 0; hover < 40; hover++) {
      store.refresh(`p${hover % 8}`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      now += 100;
    }
    expect(reads).toBe(8);
  });

  it("changes the card only when the links change", async () => {
    const h = harness();
    h.answers.push({ status: "ready", links: [fork] }, { status: "ready", links: [{ ...fork }] });
    h.store.refresh("p");
    await h.settle();
    const first = h.store.get("p");
    h.advance(PROJECT_FORGE_LINKS_REFRESH_MS);
    h.store.refresh("p");
    await h.settle();
    expect(h.store.get("p")).toBe(first);
    expect(h.notified).toHaveLength(1);

    h.answers.push({ status: "ready", links: [fork, upstream] });
    h.advance(PROJECT_FORGE_LINKS_REFRESH_MS);
    h.store.refresh("p");
    await h.settle();
    expect(h.store.get("p")).toEqual([fork, upstream]);
    expect(h.notified).toHaveLength(2);
  });

  it("keeps the last links when a read fails", async () => {
    let fail = false;
    let now = 0;
    const store = createProjectForgeLinksStore({
      now: () => now,
      read: async () => {
        if (fail) throw new Error("ipc failed");
        return { status: "ready", links: [fork] };
      },
    });
    store.refresh("p");
    await new Promise((resolve) => setTimeout(resolve, 0));
    fail = true;
    now += PROJECT_FORGE_LINKS_REFRESH_MS;
    store.refresh("p");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.get("p")).toEqual([fork]);
  });
});

describe("project forge link labels", () => {
  it.each([
    [[fork, upstream], "On GitHub"],
    [[{ ...fork, provider: "gitlab" as const, host: "gitlab.com" }], "On GitLab"],
    [[{ ...fork, host: "github.example.com" }], "On github.example.com"],
    [[fork, { ...upstream, host: "github.example.com" }], "Repositories"],
  ])("titles %j as %s", (links, title) => {
    expect(projectForgeLinksTitle(links)).toBe(title);
  });

  it.each([
    [{ role: "upstream", canPush: false }, "Upstream"],
    [{ role: "fork", canPush: true }, "Your fork"],
    [{ role: "fork", canPush: undefined }, "Fork"],
    [{ role: "repository", canPush: false }, "Read only"],
    [{ role: "repository", canPush: true }, undefined],
    [{ role: "repository", canPush: undefined }, undefined],
  ] as const)("labels %j as %s", (link, state) => {
    expect(projectForgeLinkState(link)).toBe(state);
  });
});
