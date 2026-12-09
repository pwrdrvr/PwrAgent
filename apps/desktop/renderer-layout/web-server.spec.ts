import { expect, test } from "@playwright/test";

test("renderer layout uses the port announced by its own Vite server", async ({ baseURL, request }) => {
  expect(baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(baseURL).toBe(process.env.PLAYWRIGHT_TEST_BASE_URL);
  const response = await request.get("/factory-v3-1.html");
  await expect(response).toBeOK();
  expect(await response.text()).toContain("<title>Factory v3.1 usability fixture</title>");
});
