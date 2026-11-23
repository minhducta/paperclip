import { expect, test, type APIResponse } from "@playwright/test";

async function json(response: APIResponse) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

// Server pages are company-wide (100 per page, newest first) while the project
// filter runs in the browser. A project that is sparse in the newest pages
// leaves a list too short to scroll; the list must keep requesting pages.
test("project-filtered task list keeps loading pages while it cannot scroll", async ({ page, request }) => {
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

  const offsets: string[] = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === `/api/companies/${company.id}/issues` && url.searchParams.has("offset")) {
      offsets.push(url.searchParams.get("offset")!);
    }
  });

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`/${company.issuePrefix}/issues`, { waitUntil: "domcontentloaded" });
  await page.evaluate(({ companyId, projectId }) => {
    const key = `paperclip:issues-view:${companyId}`;
    const current = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    window.localStorage.setItem(key, JSON.stringify({ ...current, projects: [projectId] }));
  }, { companyId: company.id, projectId: target.id });
  await page.reload({ waitUntil: "domcontentloaded" });

  await page.waitForTimeout(8_000);
  const targetRows = await page.getByText(/^TARGET \d+-\d+$/).count();
  console.log(JSON.stringify({ offsets, targetRows }));

  expect(new Set(offsets)).toEqual(new Set(["0", "100", "200", "300"]));
  expect(targetRows).toBe(38);
});
