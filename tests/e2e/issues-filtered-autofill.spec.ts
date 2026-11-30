import { expect, test, type APIResponse } from "@playwright/test";

async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

// Server pages hold 100 issues, newest first. The target project is sparse in
// the newest company-wide pages, so filtering only the loaded pages in the
// browser would need four pages (or show nothing). The project filter must be
// sent with the page request, so the first page already holds every match.
test("project-filtered task list asks the server for the project's tasks", async ({ page, request }) => {
  test.setTimeout(300_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Autofill QA ${Date.now()}` } }));
  const target = await json(await request.post(`/api/companies/${company.id}/projects`, { data: { name: "Target project" } }));
  const other = await json(await request.post(`/api/companies/${company.id}/projects`, { data: { name: "Other project" } }));

  // Created oldest first. Newest page: 5 target, then 2, then 1, then 30.
  const targetPerPageOldestFirst = [30, 1, 2, 5];
  for (const targetCount of targetPerPageOldestFirst) {
    for (let i = 0; i < 100; i++) {
      const projectId = i < targetCount ? target.id : other.id;
      await json(await request.post(`/api/companies/${company.id}/issues`, {
        data: { title: `${projectId === target.id ? "TARGET" : "other"} ${targetCount}-${i}`, projectId, status: "todo" },
      }));
    }
  }

  const pageRequests: Array<{ offset: string; projectId: string | null }> = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === `/api/companies/${company.id}/issues` && url.searchParams.has("offset")) {
      pageRequests.push({ offset: url.searchParams.get("offset")!, projectId: url.searchParams.get("projectId") });
    }
  });

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`/${company.issuePrefix}/issues`, { waitUntil: "domcontentloaded" });
  await page.evaluate(({ companyId, projectId }) => {
    const key = `paperclip:issues-view:${companyId}`;
    const current = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    window.localStorage.setItem(key, JSON.stringify({ ...current, projects: [projectId] }));
  }, { companyId: company.id, projectId: target.id });
  pageRequests.length = 0;
  await page.reload({ waitUntil: "domcontentloaded" });

  await page.waitForTimeout(8_000);
  const targetRows = await page.getByText(/^TARGET \d+-\d+$/).count();
  console.log(JSON.stringify({ pageRequests, targetRows }));

  expect(pageRequests.length).toBeGreaterThan(0);
  expect(pageRequests.every((req) => req.projectId === target.id)).toBe(true);
  expect(new Set(pageRequests.map((req) => req.offset))).toEqual(new Set(["0"]));
  expect(targetRows).toBe(38);
});
