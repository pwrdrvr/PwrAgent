import { describe, expect, it, vi } from "vitest";
import { checkDecisionProvider, listDecisionModels } from "../decision/decision-provider-check";

const reply = (status: number, body: unknown = {}) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body, body: { cancel: async () => {} } }) as unknown as Response;

describe("decision provider check", () => {
  const models = reply(200, { models: [{ name: "clef-flash", description: "Sample", release_date: "2026-10-01" }] });

  it("confirms the local server offers the model, reads its load, and never runs a decision", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(models)
      .mockResolvedValueOnce(reply(200, { status: "ready", requests_processing: 1, completed_decisions: 4500 }));
    await expect(checkDecisionProvider("local", { settings: { local: { endpoint: "http://localhost:9911" } }, apiKey: "sample-key", fetch }))
      .resolves.toEqual({ ok: true, detail: "Ready with clef-flash · 4500 decisions served · 1 in flight." });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["http://localhost:9911/v1/models", "http://localhost:9911/health"]);
    expect(fetch).toHaveBeenCalledWith("http://localhost:9911/v1/models", expect.objectContaining({
      headers: { Authorization: "Bearer sample-key" }, redirect: "error",
    }));
    // A System One server need not report its load.
    await expect(checkDecisionProvider("local", { settings: {}, fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(models).mockResolvedValueOnce(reply(404)) }))
      .resolves.toEqual({ ok: true, detail: "Ready with clef-flash." });
  });

  it("names a missing model, a server without System One, a refused key, and nothing listening", async () => {
    const settings = {};
    await expect(checkDecisionProvider("local", { settings: { local: { model: "clef-pro" } }, fetch: vi.fn(async () => models) }))
      .resolves.toEqual({ ok: false, detail: "The server does not offer clef-pro. It offers clef-flash." });
    await expect(checkDecisionProvider("local", { settings, fetch: vi.fn(async () => reply(404)) }))
      .resolves.toMatchObject({ ok: false, detail: expect.stringContaining("no System One API") });
    await expect(checkDecisionProvider("local", { settings, fetch: vi.fn(async () => reply(401)) }))
      .resolves.toEqual({ ok: false, detail: "The server refused the API key." });
    await expect(checkDecisionProvider("local", { settings, fetch: vi.fn(async () => { throw new TypeError("fetch failed"); }) }))
      .resolves.toEqual({ ok: false, detail: "Nothing answered at http://127.0.0.1:8787." });
  });

  it("asks Jev one yes/no question with the saved model and key", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => reply(200, { model: "jev-1.13.0", answers: { check: { type: "noul", noul: 0.9 } } }));
    await expect(checkDecisionProvider("jev", { settings: { jev: { model: "jev-preview" } }, apiKey: "sample-key", fetch }))
      .resolves.toEqual({ ok: true, detail: "Answered with jev-1.13.0." });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(init?.headers).toEqual({ Authorization: "Bearer sample-key", "Content-Type": "application/json" });
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "jev-preview", questions: { check: { type: "noul" } } });
  });

  it("needs a key before calling Jev, and names each documented failure", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(checkDecisionProvider("jev", { settings: {}, fetch })).resolves.toEqual({ ok: false, detail: "Add a TypeSafe API key first." });
    expect(fetch).not.toHaveBeenCalled();
    const status = async (code: number) => (await checkDecisionProvider("jev", { settings: {}, apiKey: "sample-key", fetch: vi.fn(async () => reply(code)) })).detail;
    await expect(status(401)).resolves.toBe("TypeSafe rejected the API key.");
    await expect(status(422)).resolves.toContain("jev-latest");
    const refused = await checkDecisionProvider("jev", { settings: {}, apiKey: "sample-key", fetch: vi.fn(async () => reply(422, { detail: "unknown model" })) });
    expect(refused.detail).toBe("TypeSafe rejected the request: unknown model. Check the model id (jev-latest).");
    await expect(status(529)).resolves.toContain("overloaded");
    await expect(status(500)).resolves.toBe("TypeSafe returned HTTP 500.");
  });
});

describe("decision model listing", () => {
  it("lists what each provider offers, with the saved key, and runs no decision", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => reply(200, {
      models: [{ name: "jev-latest", description: " Newest ", release_date: "2026-10-14" }, { name: 7 }, { name: "  " }, { name: "jev-preview" }],
    }));
    await expect(listDecisionModels("jev", { settings: {}, apiKey: "sample-key", fetch })).resolves.toEqual({
      ok: true,
      models: [{ id: "jev-latest", description: "Newest" }, { id: "jev-preview" }],
    });
    expect(fetch).toHaveBeenCalledWith("https://api.typesafe.ai/v1/models", expect.objectContaining({
      headers: { Authorization: "Bearer sample-key" }, redirect: "error",
    }));
    const local = vi.fn<typeof globalThis.fetch>(async () => reply(200, [{ name: "clef-flash" }]));
    await expect(listDecisionModels("local", { settings: { local: { endpoint: "http://localhost:9911" } }, fetch: local }))
      .resolves.toEqual({ ok: true, models: [{ id: "clef-flash" }] });
    expect(local.mock.calls[0]![0]).toBe("http://localhost:9911/v1/models");
  });

  it("keeps up to 100 valid models, however many invalid entries come first", async () => {
    const entries = [...Array.from({ length: 120 }, () => ({ name: " " })), ...Array.from({ length: 150 }, (_, index) => ({ name: `model-${index}` }))];
    const listing = await listDecisionModels("local", { settings: {}, fetch: vi.fn(async () => reply(200, { models: entries })) });
    expect(listing.ok && listing.models.map((model) => model.id)).toEqual(Array.from({ length: 100 }, (_, index) => `model-${index}`));
  });

  it("needs a Jev key before asking, and names a refused key, an error and silence", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(listDecisionModels("jev", { settings: {}, fetch })).resolves.toMatchObject({ ok: false, detail: expect.stringContaining("Add a TypeSafe API key") });
    expect(fetch).not.toHaveBeenCalled();
    await expect(listDecisionModels("jev", { settings: {}, apiKey: "sample-key", fetch: vi.fn(async () => reply(401)) }))
      .resolves.toEqual({ ok: false, detail: "TypeSafe rejected the API key." });
    await expect(listDecisionModels("local", { settings: {}, fetch: vi.fn(async () => reply(500)) }))
      .resolves.toEqual({ ok: false, detail: "http://127.0.0.1:8787 returned HTTP 500 for its model list." });
    // Only silence is unreachable; the nav shows that as offline, not as an error.
    await expect(listDecisionModels("local", { settings: {}, fetch: vi.fn(async () => { throw new TypeError("fetch failed"); }) }))
      .resolves.toEqual({ ok: false, detail: "Nothing answered at http://127.0.0.1:8787.", unreachable: true });
  });
});
