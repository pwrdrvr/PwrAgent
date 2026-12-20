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
  const published = { ...base, ...connect };
  expect(pwf3Operations).toHaveLength(Object.keys(published).length);
  expect(fingerprints(pwf3Operations, true)).toEqual(published);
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
