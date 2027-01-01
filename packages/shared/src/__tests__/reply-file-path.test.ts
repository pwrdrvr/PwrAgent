import { expect, it } from "vitest";
import { replyFileName, replyFilePath } from "../reply-file-path";

it.each([
  ["/w/a%20b.pdf", "/w/a b.pdf"],
  ["/w/a b.pdf:12", "/w/a b.pdf"],
  ["/w/a.ts#L3-L9", "/w/a.ts"],
  ["/w/100%.md", "/w/100%.md"],
  ["file:///w/a.ts", "/w/a.ts"],
  ["file://localhost/w/a.ts", "/w/a.ts"],
  ["file:///C:/w/a.ts", "C:/w/a.ts"],
  ["C:%5Cw%5Ca.ts:4", "C:\\w\\a.ts"],
  ["C:\\w\\a.ts", "C:\\w\\a.ts"],
  ["src/app.rs:12:4", "src/app.rs"],
  ["~/out/a.csv", "~/out/a.csv"],
])("reads the file in %s", (link, file) => { expect(replyFilePath(link)).toBe(file); });

it.each(["https://example.com/a.ts", "javascript:alert(1)", "pwragent://thread/a", "//host/a.ts", "%5C%5Chost%5Ca.ts",
  "file://host/share/a.ts", "#part", "?q", "", " ", "/w/folder/", "/w/a%00b", "/" + "a".repeat(5000)])(
  "finds no file in %s", link => { expect(replyFilePath(link)).toBeUndefined(); });

it("names a file from either kind of computer", () => {
  expect(["/w/a b.pdf", "C:\\w\\a.ts", "a.rs"].map(replyFileName)).toEqual(["a b.pdf", "a.ts", "a.rs"]);
});
