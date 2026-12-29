import { Pwf3ConnectVersion, PWF3_GIT_REVIEW_VERSION, WireErrorCode as E } from "../../packages/shared/src/contracts/pwf3";
import { phoneScope } from "../../packages/shared/src/contracts/pwf3-phone";
import type { ReviewPage } from "../../packages/shared/src/contracts/pwf3-registry";
import type { MergeChoice, MergeLookup, MergeProposal } from "../../packages/federation/src/pwf3-client/git";
import { selectedReview } from "../../packages/federation/relay/viewer";
import { work, type Computer, type Review, type Thread } from "./dashboard";
import type { RemoteOwner } from "./gateway";
import type { Viewer } from "./thread-tools";
import { mergeReceipts, type MergeVault } from "./merge-receipts";

const sections = {
  checks: "Check runs", comments: "Comments", reviews: "Reviews", discussion: "Discussion", diff: "Diff",
} satisfies Record<ReviewPage["section"], string>;
const methods = { merge: "Merge", squash: "Squash", rebase: "Rebase" } satisfies Record<MergeChoice, string>;
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export function reviewAccess(viewer: Viewer, thread: Thread, remote?: RemoteOwner) {
  let services = (viewer.services ?? 0) & Number(phoneScope.git | phoneScope.merge);
  if (!(viewer.connect >= Pwf3ConnectVersion.review && viewer.gitVersion >= PWF3_GIT_REVIEW_VERSION)
    || (viewer.scopes & 7) !== 7) return 0;
  if (thread.remote) {
    if (remote?.state !== "included" || remote.access !== 7 || (remote.version ?? 0) < Pwf3ConnectVersion.review) return 0;
    services &= remote.services ?? 0;
  }
  return services & Number(phoneScope.git) ? services : 0;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}
function button(label: string, action: () => void) {
  const item = node("button", label);
  item.type = "button";
  item.onclick = () => { if (item.isConnected && !item.disabled) action(); };
  return item;
}
function refusal(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === E.ERR_CONFLICT ? "This review changed. Check it again."
    : code === E.ERR_SCOPE_DENIED ? "Access denied. Check permissions on the owner."
    : code === E.ERR_PROFILE_UNSUPPORTED ? "Update the owner and gateway to inspect this review."
    : code === E.ERR_RATE_LIMITED ? "The forge is busy. Try again later."
    : "Couldn’t verify this review. Check the owner’s forge connection.";
}

export function showReviewActions(parent: HTMLElement, host: Computer, thread: Thread, pr: Review, viewer: Viewer,
  access: () => number, vault: MergeVault, fresh: boolean, lifetime: AbortSignal) {
  const owner = thread.remote ?? host.id;
  const lab = pr.kind === "gitlab";
  const path = lab ? "/-/merge_requests/" : "/pull/";
  const url = "https://" + pr.provider + "/" + pr.org + "/" + pr.repo + path + pr.number;
  const gitThread = { backend: thread.backend, threadId: thread.id };
  const can = (scope: bigint) => !!(access() & Number(scope));
  if (!can(phoneScope.git) || !lab && pr.kind !== "github" || !/^[\w.-]+$/.test(pr.provider)
    || !pr.org.split("/").concat(pr.repo).every(s => /^[\w.-]+$/.test(s) && s !== "." && s !== "..")
    || url.length > 1024) return;
  const git = viewer.git(thread.remote);
  const target: ReviewPage["target"] = { owner, thread: gitThread, url, head: pr.sha, sourceBranch: pr.head,
    targetBranch: pr.base, ...(pr.baseSha && { base: pr.baseSha }) };
  const root = node("section");
  root.className = "review-actions";
  const pages = node("div"), merge = node("div");
  const active = () => !lifetime.aborted && root.isConnected && can(phoneScope.git);
  const writable = () => active() && can(phoneScope.merge);
  const verified = fresh && commit.test(pr.sha) && !!pr.head && !!pr.base && (lab && !pr.baseSha || commit.test(pr.baseSha));
  parent.append(root);
  const choices = node("div");
  choices.className = "review-sections";
  root.append(choices, pages, merge);
  pages.setAttribute("aria-live", "polite");
  merge.setAttribute("aria-live", "polite");
  let reading: AbortController | undefined;
  async function page(section: ReviewPage["section"], cursor?: ReviewPage["cursor"]) {
    if (!active() || reading) return;
    const controller = reading = new AbortController();
    const cancel = () => {
      controller.abort();
      reading = undefined;
      pages.replaceChildren();
    };
    const title = sections[section] + " · Page " + (cursor?.page ?? 1);
    pages.replaceChildren(node("h3", title), node("p", "Reading…"), button("Cancel", cancel));
    try {
      const result = await git.review({ target, section, ...(cursor && { cursor }) }, AbortSignal.any([lifetime, controller.signal]));
      if (!active() || controller.signal.aborted) return;
      target.base = result.target.base;
      const heading = node("h3", title);
      heading.tabIndex = -1;
      pages.replaceChildren(heading, node("p", "Checked " + new Date(result.fetchedAt).toLocaleString()));
      if (!result.rows.length) pages.append(node("p", "Nothing on this page."));
      for (const row of result.rows) {
        const content = node(section === "diff" ? "pre" : "p", row.text);
        if (section === "diff") content.className = "git-patch";
        pages.append(node("strong", row.label), content);
      }
      if (result.truncated) pages.append(node("p", "Some content was shortened."));
      if (result.next) pages.append(button("Next page", () => void page(section, result.next)));
      pages.append(button("Close " + sections[section].toLowerCase(), cancel));
      heading.focus();
    } catch (error) {
      if (active() && !controller.signal.aborted) pages.replaceChildren(node("p", refusal(error)));
    } finally {
      if (reading === controller) reading = undefined;
    }
  }
  if (verified) {
    for (const section of Object.keys(sections) as ReviewPage["section"][]) {
      choices.append(button(sections[section], () => void page(section)));
    }
  }
  if (!can(phoneScope.merge)) return;
  const receipts = mergeReceipts(host.id, vault, owner, url);
  const note = (message: string) => merge.replaceChildren(node("p", message));
  const field = (title: string, value: string) => {
    const line = node("p", title + "\n");
    line.append(node("code", value));
    return line;
  };
  function pending(lookup: MergeLookup) {
    note("Merge not confirmed. Check the original request before doing anything else.");
    merge.append(button("Check merge receipt", () => void settle(lookup)));
  }
  async function verifyMissing(key: MergeLookup) {
    if (!writable()) return;
    note("Verifying the review on its owner…");
    try {
      const observation = await selectedReview(viewer, thread, pr, thread.remote, lifetime);
      if (!writable()) return;
      if (!observation?.observed) throw Error();
      const current = work(host, observation.row).reviews.find(item =>
        item.kind === pr.kind && item.provider === pr.provider && item.org === pr.org && item.repo === pr.repo
        && item.number === pr.number);
      if (!current || !commit.test(current.sha) || !current.lifecycle || !current.base || !current.head) throw Error();
      note("The owner has no receipt. The original merge may still take effect. Forgetting the receipt stops tracking it.");
      merge.append(node("p", url), field("Owner", owner), node("p", "Current state · " + current.lifecycle),
        node("p", "Checked " + new Date(observation.observed).toLocaleString()),
        field(current.head + " → " + current.base, current.sha),
        button("Keep receipt", () => pending(key)), button("Forget missing receipt", () => void forgetMissing(key)));
    } catch {
      if (writable()) pending(key);
    }
  }
  async function forgetMissing(key: MergeLookup) {
    if (!writable()) return;
    note("Forgetting receipt…");
    try {
      await receipts.clear(key);
      if (writable()) note("Receipt forgotten. Nothing resent. Check the review again before merging.");
    } catch {
      if (writable()) pending(key);
    }
  }
  async function settle(key: MergeLookup, command?: ReturnType<typeof git.prepare>) {
    if (!writable()) return;
    note(command ? "Sending merge…" : "Checking merge receipt…");
    let receipt;
    try {
      receipt = command ? await git.dispatch(command) : await git.lookup(key);
    } catch (error) {
      if (command && error instanceof Error && "uncertain" in error && error.uncertain === false) {
        await receipts.clear(key).catch(() => {});
        if (writable()) note(refusal(error));
      } else if (writable()) {
        pending(key);
        if (!command && error instanceof Error && "code" in error && error.code === E.ERR_RESOURCE_NOT_FOUND
          && !("retryable" in error && error.retryable)) {
          merge.append(button("Verify current review", () => void verifyMissing(key)));
        }
      }
      return;
    }
    if (receipt.state !== "completed") {
      if (writable()) pending(key);
      return;
    }
    // Dispatch outlives the panel. A later visit must still be able to
    // recover a result that this panel can no longer present.
    if (!writable()) return;
    const result = receipt.result;
    note(receipt.outcome !== "completed" || !result?.ok ? "Merge refused or failed. Check the review again."
      : result.queued ? "Queued for merge." : "Merge confirmed.");
    await receipts.clear(key).catch(() => {});
  }
  async function confirm(offer: MergeProposal, method: MergeChoice) {
    if (!writable()) return;
    note("Confirm on this iPhone…");
    try {
      if (await vault("confirmMerge") !== "approved") throw Error();
    } catch {
      if (writable()) note("Authentication cancelled or unavailable. Nothing sent.");
      return;
    }
    if (!writable()) return;
    try {
      const command = git.prepare(offer, method);
      const key = await git.identity(command);
      if (!writable()) return;
      await receipts.reserve(key);
      if (!writable()) {
        await receipts.clear(key);
        return;
      }
      await settle(key, command);
    } catch {
      if (writable()) note("Couldn’t reserve a receipt. Check pending merges before continuing.");
    }
  }
  function choose(offer: MergeProposal, method: MergeChoice) {
    if (!writable()) return;
    const { expected } = offer.proposal;
    merge.replaceChildren(node("h3", "Confirm " + methods[method].toLowerCase()), node("p", url),
      field("Owner", owner), field("Head " + expected.sourceBranch, expected.head),
      field("Base " + expected.targetBranch, expected.base),
      button("Cancel", ready), button("Confirm " + methods[method].toLowerCase(), () => void confirm(offer, method)));
    merge.querySelector("button")?.focus();
  }
  async function preflight() {
    if (!writable()) return;
    note("Checking merge permissions and revisions…");
    try {
      // Require the selected owner itself to understand this exact review
      // before opening the older, independently guarded merge operation.
      const current = await git.review({ target, section: "checks" }, lifetime);
      if (!writable()) return;
      target.base = current.target.base;
      const offer = await git.preflight({ gitThread, url }, lifetime);
      if (!writable()) return;
      const { expected, methods: allowed } = offer.proposal;
      // GitLab compares against the merge base. Confirmation must pin the
      // live target tip from preflight, which can differ from that base.
      if (offer.owner !== owner || offer.target.url !== url || expected.sourceBranch !== pr.head
        || expected.targetBranch !== pr.base || expected.head !== pr.sha || !commit.test(expected.base)
        || !lab && expected.base !== pr.baseSha) return note("This review changed. Check it again.");
      if (expected.queue) return note("The queue or train controls this merge. Review it on the owner.");
      if (offer.gitPolicy.neverMergeProject !== undefined && !offer.gitPolicy.mergeBranches?.includes(pr.base)) {
        return note("Project policy blocks merging into this branch.");
      }
      const choices = allowed.filter(method => !lab || method !== "rebase");
      if (!choices.length) return note("No merge method available. Check permissions, checks and stack requirements.");
      merge.replaceChildren(node("h3", "Choose merge method"),
        ...choices.map(method => button(methods[method], () => choose(offer, method))), button("Cancel", ready));
    } catch (error) {
      if (writable()) note(refusal(error));
    }
  }
  function ready() {
    if (!writable()) return;
    merge.replaceChildren();
    if (verified && pr.lifecycle === "open") merge.append(button("Check merge options", () => void preflight()));
  }
  void receipts.pending().then(key => {
    if (!writable()) return;
    if (!key) return ready();
    if (key.target.gitThread.threadId !== thread.id || key.target.gitThread.backend !== thread.backend) {
      return note("Check the pending merge in its original thread.");
    }
    return settle(key);
  }).catch(() => { if (writable()) note("Unlock this iPhone to check merge receipts."); });
}
