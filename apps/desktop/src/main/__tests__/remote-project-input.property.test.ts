import fc from "fast-check";
import { expect, it } from "vitest";
import { isRemoteProjectBranch, isRemoteProjectFolderName, parseRemoteProjectRequest, remoteProjectGitUrl } from "../federation/remote-project-input";

const root = "/workspace";
const urls = [
  ["https://github.com/example/repo.git", true],
  ["https://gitlab.example.com/group/team/repo", true],
  ["https://gitlab.example.com:8443/group/team/repo/", true],
  ["https://github.com/a/../repo.git", false],
  ["https://github.com/example/./repo", false],
  ["https://user:secret@example.com/org/repo", false],
  ["https://example.com/org/repo.git?x=1", false],
  ["https://example.com/org/repo.git#ref", false],
  ["https://localhost/org/repo", false],
  ["https://github.com./org/repo", false],
  ["https://example.com:99999/org/repo", false],
  ["https://github.com/org/%2e%2e", false],
  ["https://github.com/org/repo\n", false],
  ["https://github.com/org/repo;cmd", false],
  ["http://github.com/org/repo", false],
  ["file:///org/repo", false],
  ["ext::command", false],
  ["fd::0", false],
  ["--upload-pack=bad", false],
  ["/org/repo", false],
  ["C:\\repo", false],
] as const;
const branches = [
  [undefined, true], ["feature/foo", true], ["release-2.0", true], ["division./release", true], ["-option", false], ["HEAD", false],
  ["@", false], ["feature/../foo", false], ["foo/./bar", false], ["foo//bar", false], ["foo/", false],
  ["foo.lock/bar", false], ["foo.", false], ["feature;cmd", false], ["x".repeat(256), false],
] as const;
const names = [
  [undefined, true], ["demo", true], ["My Project", true], ["..", false], ["x/y", false], ["x\\y", false],
  ["x\0y", false], ["é".repeat(128), false], ["C:", false], ["\\\\host\\folder", false], ["con.txt", false],
  ["lpt³", false], ["Com1 .txt", false], ["project.", false], ["project ", false], [".git", false],
] as const;

it("enumerates the URL, branch and destination policy cross-product", () => {
  for (const [url, urlAllowed] of urls) {
    for (const [branch, branchAllowed] of branches) {
      for (const [folderName, nameAllowed] of names) {
        const input = { action: "clone", root, url, branch, folderName, requestId: "a" };
        const accepted = () => parseRemoteProjectRequest("clone", input);
        if (urlAllowed && branchAllowed && nameAllowed) {
          expect(accepted(), JSON.stringify(input)).toMatchObject({ action: "clone", root, url, requestId: "a" });
        } else {
          expect(accepted, JSON.stringify(input)).toThrow();
        }
      }
    }
  }
});

it("preserves all admitted fields and refuses extra fields and route substitution", () => {
  const request = { action: "clone", root, url: urls[0][0], branch: "feature/foo", folderName: "Demo", requestId: "copy-123" };
  expect(parseRemoteProjectRequest("clone", request)).toStrictEqual(request);
  expect(() => parseRemoteProjectRequest("listRoots", { action: "browse" })).toThrow();
  expect(() => parseRemoteProjectRequest("listRoots", { action: "listRoots", caller: "operator" })).toThrow();
  expect(() => parseRemoteProjectRequest("browse", { action: "browse", location: { root, segments: [], absolutePath: "/private" } })).toThrow();
  expect(() => parseRemoteProjectRequest("clone", { ...request, requestId: "unsafe/request" })).toThrow();
});

it("checks wire types, paths and field limits before filesystem access", () => {
  for (const value of [null, [], "request", false]) {
    expect(() => parseRemoteProjectRequest("listRoots", value)).toThrow("Invalid remote project request.");
  }
  const browse = (location: unknown, filter?: unknown) => parseRemoteProjectRequest("browse", { action: "browse", location, filter });
  for (const badRoot of [false, "", "x\0y", "a".repeat(4097)]) {
    expect(() => browse({ root: badRoot, segments: [] })).toThrow("Choose an allowed project root.");
  }
  for (const segments of [null, "project", Array.from({ length: 49 }, () => "x"), ["x".repeat(255), "y".repeat(255)]]) {
    expect(() => browse({ root: "a".repeat(3800), segments })).toThrow("Choose a folder inside an allowed project root.");
  }
  for (const filter of [null, 42, "x".repeat(256), "a\nb"]) {
    expect(() => browse({ root, segments: [] }, filter)).toThrow("Enter a shorter folder filter.");
  }
  expect(browse({ root, segments: [] }, "Docs")).toEqual({ action: "browse", location: { root, segments: [] }, filter: "Docs" });
  expect(browse({ root, segments: [] }, "")).toStrictEqual({ action: "browse", location: { root, segments: [] } });
  expect(() => remoteProjectGitUrl(42)).toThrow("Enter an HTTPS Git repository URL");
  expect(() => remoteProjectGitUrl("https://github.com/org/" + "x".repeat(2049))).toThrow("Enter an HTTPS Git repository URL");
});

it("rejects path separators and controls regardless of the filesystem hosting the owner", () => {
  fc.assert(fc.property(fc.string(), fc.constantFrom("/", "\\", ":", "\0", "\n", "*", '"', "?", "<", ">", "|"), (prefix, separator) => {
    expect(isRemoteProjectFolderName(`${prefix}${separator}suffix`)).toBe(false);
  }));
});

it("rejects unsafe Git URL and reference spellings before Git can interpret them", () => {
  fc.assert(fc.property(fc.string({ maxLength: 40 }), fc.constantFrom(" ", "\n", "\\", "\0", "&", "$", "`", "%", "'"), (part, byte) => {
    expect(() => remoteProjectGitUrl(`https://github.com/owner/${part}${byte}repo`)).toThrow();
    expect(isRemoteProjectBranch(`feature/${part}${byte}branch`)).toBe(false);
  }));
});
