import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { publishOperatorPullRequest, type OperatorPublication } from "../factory-operator-publication";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

async function publication() {
  const { item, checkout, git } = automaticFixture();
  const directory = await mkdtemp(join(tmpdir(), "operator-publication-"));
  const repository = { provider: "github" as const, host: "github.com", owner: "test", repo: "sample" };
  const repo = { full_name: "test/sample" };
  const pull = {
    number: 73, html_url: "https://github.com/test/sample/pull/73", state: "open", draft: false,
    head: { ref: "topic", sha: checkout.headOid, repo }, base: { ref: "main", sha: git.baseTipCommit, repo },
  };
  let visible = false;
  const attach = vi.fn(async () => {});
  const send = vi.fn(() => { visible = true; });
  const ports: OperatorPublication = {
    directory, item: item(), origin: repository, draft: false, attach,
    request: async () => visible ? [pull] : [],
    git: async (_, args) => {
      if (args[0] === "remote") return "https://github.com/test/sample.git";
      if (args[0] === "ls-remote") return checkout.headOid + "\trefs/heads/topic\n" + git.baseTipCommit + "\trefs/heads/main";
      if (args[0] === "status") return "# branch.oid " + checkout.headOid + "\n# branch.head topic";
      if (args.includes("log")) return "G";
      throw new Error("Unexpected Git operation");
    },
    authorize: async () => () => {},
    execute: async prepare => {
      const check = await prepare(repository, "topic");
      check();
      send();
      throw new Error("Acknowledgement lost");
    },
  };
  return { ports, send, attach, checkout, pull, reveal: () => { visible = true; },
    close: () => rm(directory, { recursive: true, force: true }) };
}

it("two publishers and a restart can only deliver one exact PR, including a lost acknowledgement", async () => {
  const f = await publication();
  try {
    const run = () => publishOperatorPullRequest({ ...f.ports });
    await Promise.allSettled([run(), run()]);
    await expect(run()).resolves.toMatchObject({ number: 73, factory: { reconciled: true } });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.attach).toHaveBeenCalledExactlyOnceWith(f.pull.html_url);
  } finally {
    await f.close();
  }
});

it("never resends on a negative lookup after an uncertain result, then reconciles after reconnect", async () => {
  const f = await publication();
  try {
    f.send.mockImplementation(() => {});
    for (const _ of [1, 2]) await expect(publishOperatorPullRequest(f.ports)).rejects.toThrow("PR unconfirmed");
    f.reveal();
    await expect(publishOperatorPullRequest(f.ports)).resolves.toMatchObject({ number: 73 });
    expect(f.send).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it.each(["tip", "lease", "existing", "repository"])("refuses a changed %s before submission", async cause => {
  const f = await publication();
  try {
    const execute = f.ports.execute;
    let held = true;
    if (cause === "existing") f.reveal();
    f.ports.authorize = async () => () => { if (!held) throw new Error("Lease lost"); };
    f.ports.execute = async prepare => {
      if (cause === "tip") f.checkout.headOid = "c".repeat(40);
      if (cause === "lease") held = false;
      return execute((repo, head) => prepare(cause === "repository" ? { ...repo, repo: "elsewhere" } : repo, head));
    };
    await expect(publishOperatorPullRequest(f.ports)).rejects.toThrow();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.attach).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
