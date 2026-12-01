import { before, beforeEach, after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";

const url = "http://127.0.0.1:5174";

/** A trend view fixture as the trend spec the server builds from it (analysis/trend_spec.py), for the chart's tests. */
function specOf(view) {
  const groups = [...view.groups, { key: "other", label: "Other points", show: false, traces: view.other ?? [] }];
  const name = (t) => {
    const what = t.role_label ?? t.description ?? t.point;
    return t.on && t.on.relation !== "self" && t.on.label ? `${what} · ${t.on.label}` : what;
  };
  const unit = (u) => (u ?? "").replace(/^degF$/, "°F").replace(/^degC$/, "°C");
  const tag = (p) => p.replace(/^[^:]*:/, "").replace(/\.(PV|CV|OUT|SP|MV)$/i, "");
  const series = groups.flatMap((g) => g.traces.map((t) => ({ key: t.id, point: t.point, tag: tag(t.point), label: name(t),
    description: t.description ?? null, unit: unit(t.uom), uom: t.uom, role: t.role ?? null, on: t.on ?? null, link: t.link ?? t.id,
    as: t.sampled ? "step" : "line", axis: t.axis, values: t.values, min: t.min, max: t.max, mean: t.mean, last: t.last,
    limits: t.limits ?? [], show: !!t.show })));
  const lead = (u) => new Date(Date.parse(`${u}Z`) - 12 * 3600000).toISOString().slice(0, 16);
  return { version: 1, subject: view.unit, unit: view.unit, unit_label: view.unit_label,
    title: [view.unit_label, view.template.title].filter(Boolean).join(" · "), template: view.template, provider: view.provider,
    step_minutes: view.step_minutes, time: { start: view.start, end: view.end, centre: view.centre },
    panels: groups.filter((g) => g.traces.length).map((g) => ({ key: g.key, label: g.label, show: g.show, axis: "auto", series: g.traces.map((t) => t.id) })),
    series, focus: null,
    events: ["alarms", "log", "cases", "maintenance", "downtime"].map((lane) => ({ lane, label: lane, show: true })),
    marks: (view.upsets ?? []).filter((u) => u >= view.start && lead(u) <= view.end)
      .map((u) => ({ kind: "window", start: lead(u), end: u, label: "12 h before the incident", tone: "warn" })),
    missing: view.missing ?? [], errors: view.errors ?? [] };
}
let server, browser, context, page, errors;
before(async () => {
  server = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", "5174", "--strictPort"], {
    cwd: new URL("..", import.meta.url), stdio: "ignore",
  });
  for (let attempt = 0; ; attempt++) {
    try { const response = await fetch(url); if (response.ok) break; } catch {}
    if (attempt === 100 || server.exitCode !== null) throw Error("UI preview did not start on port 5174");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.kill("SIGTERM"); });
beforeEach(async () => {
  // The offline worker (P5.14d) would answer page loads before the fixtures below can; its own test turns it on.
  context = await browser.newContext({ serviceWorkers: "block", timezoneId: "UTC" });
  page = await context.newPage();
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("Fuzer page rendering failed")) errors.push(message.text());
  });
  const fixtures = {
    "/auth/me": { mode: "local", configured: true, user: null },
    "/work/inbox": { person: "", roles: [], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } },
    "/work/counts": { open: 0, overdue: 0, stages: { dispatch: 0, planned: 0, field: 0, back: 0, desk: 0 }, waiting_on_you: null },
    "/stats": { facility: "Test facility", pack: "okan", records: 0, entities: {}, edges: 0, open_reviews: {}, rebuild: {} },
    "/settings": { project: null, projects: [], settings: [] },
    "/demo/config": { enabled: true },
    "/assistant/agents": { agents: [], unavailable: [] },
    "/work/items": { items: [], total: 0, overdue: 0, due_soon: 0 },
    "/attention": { places: [], open: 0, unplaced: 0, data_work: 0, truncated: false },
    "/map": { type: "FeatureCollection", features: [], truncated: false },
    "/board": { cards: [], total: 0, page: 1, per_page: 50 },
    "/incidents": { items: [], total: 0 },
    "/related": { subjects: [], incidents: [], studies: [], lessons: [] },
    "/downtime": { lost_oil_bbl: 0, events: 0, hours: 0, items: [] },
    "/jobs/health": { available: false, level: "unknown", summary: "" },
    "/jobs": { available: false, dagster: { url: "", reachable: false },
      scheduler: { running: false, last_heartbeat: null }, jobs: [], sensors: [], checks: [],
      health: { summary: "No jobs configured" }, claude: null },
    "/ontology/declared": { groups: [], views: [], kinds: [], relations: [] },
    "/settings/detection/promotions": { proposals: [], patterns: [], rules: [], unreviewed: 0 },
    "/work/performance/detectors": { detectors: [], confirmed: 0, by_origin: {}, min_closed: 5, noisy: 0.5 },
    "/work/performance/skills": { skills: [], specialists: [], min_rated: 5 },
    "/work/names": { "user:9abd0c5686d748c987c6101bfc432705": "Adam Reeder" },
    "/work/kinds": { sap_notification: "SAP notification", machine_trip: "Machine trip", field_report: "Field report" },
  };
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || path.endsWith(".svg") || path.endsWith(".png")) return route.continue();
    await route.fulfill({ json: fixtures[path] ?? [] });
  });
  // All work's rows (GET /cases) made from the test's own /exceptions and /work/people, shaped and filtered as the
  // server does (ops/worklist.py), so a test that serves exceptions serves the List and the Board too.
  await page.route(/\/cases(\?|$)/, async (route) => {
    const u = new URL(route.request().url());
    const f = Object.fromEntries(u.searchParams.entries());
    const state = f.state || "open";
    // The page may navigate or close while this reads; then nothing is answered.
    const got = await page.evaluate(async (s) => {
      const read = async (p) => { try { const r = await fetch(p); return r.ok ? await r.json() : []; } catch { return []; } };
      return { rows: await read(`/exceptions?state=${s}`), people: await read("/work/people") };
    }, state === "all" ? "any" : state).catch(() => null);
    if (!got) return route.abort().catch(() => {});
    await route.fulfill({ json: workList(Array.isArray(got.rows) ? got.rows : [], f, Array.isArray(got.people) ? got.people : []) })
      .catch(() => {});
  });
});

/** GET /cases from exception rows: each row with its stage, holder, kind and dates, the filters applied, and each
 * dimension's counts with its own filter left out. */
function workList(rows, f = {}, people = []) {
  const field = new Set(people.filter((p) => (p.roles ?? []).includes("operator")).map((p) => p.name));
  const shaped = rows.map((r) => {
    const last = r.evidence?.field?.[r.evidence.field.length - 1];
    const back = !!r.back_from_field;  // the latest hand-on returned it from the field (#1364)
    const stage = r.stage ?? (r.state && r.state !== "open" ? "closed" : !r.item_id ? (r.planned ? "planned" : "dispatch")
      : back ? "back" : r.role === "operator" || field.has(r.assignee) || last?.status === "on_site" ? "field" : "desk");
    return { subjects: [], unmatched: [], joined: [], ...r, uid: `e${r.id}`, exception_id: r.id, kind: r.type,
      kind_label: r.type.replace(/_/g, " "), stage, holder: r.assignee ?? (r.role ? `role:${r.role}` : "none"),
      queue: r.queue ?? "none", source: r.source ?? null, due_at: r.due_at ?? null, overdue: !!r.overdue,
      opened: r.first_seen, updated: r.last_seen, state: !r.state || r.state === "open" ? "open" : "closed",
      facility: r.facility ?? "none", area: r.area ?? "none", asset: r.asset ?? "none" };
  });
  const dims = ["kind", "stage", "holder", "queue", "source", "facility", "area", "asset"];
  const on = (r, d) => !f[d] || f[d].split(",").includes(String(r[d]));
  const words = (f.q ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const base = shaped.filter((r) => (!words || `${r.title} ${r.key}`.toLowerCase().replace(/[^a-z0-9]/g, "").includes(words))
    && (f.overdue !== "true" || r.overdue)
    && (!f.waiting_on || r.assignee === f.waiting_on || (!r.assignee && !!r.role))
    && (!f.within || f.within.split(",").some((e) => [r.facility, r.area, r.asset, ...r.subjects].includes(e))));
  const facets = Object.fromEntries(dims.map((d) => [d, base.filter((r) => dims.every((x) => x === d || on(r, x)))
    .reduce((n, r) => ({ ...n, [r[d]]: (n[r[d]] ?? 0) + 1 }), {})]));
  const matched = base.filter((r) => dims.every((d) => on(r, d)));
  const labels = Object.assign({}, ...rows.map((r) => r.place_labels ?? {}));
  return { rows: matched, total: matched.length, facets: { ...facets, overdue: matched.filter((r) => r.overdue).length }, labels };
}
afterEach(async () => {
  await context.close();
  assert.deepEqual(errors, [], "No unhandled rendering errors");
});

async function waveScreenshot(name) {
  if (!process.env.WAVE_SCREENSHOTS) return;
  await mkdir(process.env.WAVE_SCREENSHOTS, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${process.env.WAVE_SCREENSHOTS}/${name}.png`, fullPage: true });
}

/** An entity page's tabs, once its counts have answered (or could not be read): the row the page settles on. */
async function entityTabsRead(want) {
  await page.waitForFunction((w) => [...document.querySelectorAll('nav[aria-label="Views of this entity"] a')]
    .map((a) => a.textContent.trim()).join("|") === w, want.join("|"));
}

test("Wave 1 Downtime rankings fit mobile and recover a failed ranking read", async () => {
  let failed = true;
  await page.route("**/downtime?*", route => route.fulfill({ json: { lost_oil_bbl: 423, events: 1, hours: 2, items: [] } }));
  await page.route("**/downtime/ranking?*", route => {
    const by = new URL(route.request().url()).searchParams.get("by");
    return route.fulfill(by === "reason" && failed
      ? { status: 503, json: { detail: "Reason ranking unavailable" } }
      : { json: [{ label: `Very-long-${by}-equipment-reference-without-spaces-0123456789`,
        description: "Compressor equipment with a long descriptive name", fuzer_id: "fz-compressor", lost_oil_bbl: 423 }] });
  });

  await page.goto(`${url}/#/downtime`);
  const reason = page.locator("section").filter({ has: page.getByRole("heading", { name: "By reason", exact: true }) }).last();
  await reason.getByRole("alert").filter({ hasText: "Reason ranking unavailable" }).waitFor();
  failed = false;
  await reason.getByRole("button", { name: "Try again", exact: true }).click();
  await reason.getByRole("link").waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    for (const name of ["By equipment", "By equipment class", "By reason"]) {
      const heading = page.getByRole("heading", { name, exact: true });
      await heading.scrollIntoViewIfNeeded();
      const box = await heading.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width);
    }
    await page.getByText("Oil lost (bbl)", { exact: true }).first().waitFor();
    const bar = await page.locator(".downtime-rankings .ui-bar").first().boundingBox();
    assert.ok(bar && bar.width > 0 && bar.height > 0, "Ranking bars must remain visible without loading a graph page");
    await waveScreenshot(`downtime-${width}`);
  }
});

  test("Wave 1 sign-in distinguishes approval from enabled accounts lacking application access", async () => {
    let user = { ...signedInUser, enabled: false };
    const protectedRequests = [];
    await page.route("**/auth/me", route => route.fulfill({ json: { mode: "microsoft", configured: true, user } }));
    page.on("request", request => {
      if (["/stats", "/work/inbox", "/auth/access"].includes(new URL(request.url()).pathname)) protectedRequests.push(request.url());
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${url}/#/browse?q=pump`);
    await page.getByRole("heading", { name: "Your account is ready for approval", exact: true }).waitFor();
    await page.getByRole("list", { name: "Access next steps" }).waitFor();
    await waveScreenshot("sign-in-approval-1440");
    await page.setViewportSize({ width: 390, height: 900 });
    await waveScreenshot("sign-in-approval-390");
    user = { ...signedInUser, enabled: true, permissions: [], roles: [] };
    await page.getByRole("button", { name: "Check approval", exact: true }).click();
    await page.getByRole("heading", { name: "Your account needs application access", exact: true }).waitFor();
    await page.getByRole("button", { name: "Check access", exact: true }).waitFor();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await waveScreenshot(`sign-in-no-access-${width}`);
    }
    assert.deepEqual(protectedRequests, []);
  });

  test("Wave 1 Users account filters compose and restore from URL without writes", async () => {
    const { writes } = await usersFixture();
    await page.goto(`${url}/#/users?status=not-enabled&q=participant`);
    await page.getByRole("searchbox", { name: "Find accounts", exact: true }).waitFor();
    assert.equal(await page.locator(".access-account").count(), 1);
    await page.getByText("1 of 2 accounts", { exact: true }).waitFor();
    await page.getByRole("searchbox", { name: "Find accounts", exact: true }).fill("missing");
    await page.getByText("No accounts match", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Clear account filters", exact: true }).click();
    await page.getByText("2 of 2 accounts", { exact: true }).waitFor();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => window.scrollTo(0, 0));
      // The account list and its search start in the first viewport; the guidance above it stays folded.
      const search = await page.getByRole("searchbox", { name: "Find accounts", exact: true }).boundingBox();
      assert.ok(search && search.y + search.height < 900, "Account search should be in the first viewport");
      await waveScreenshot(`users-all-accounts-${width}`);
    }
    await page.getByLabel("Account status filter", { exact: true }).selectOption("owners");
    await page.reload();
    await page.getByText("Owner recovery", { exact: true }).waitFor();
    assert.equal(await page.locator(".access-account").count(), 1);
    assert.deepEqual(writes, []);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await waveScreenshot(`users-accounts-${width}`);
    }
  });

  test("Wave 1 workflow people separate saved assignments from effective roles and expose recovery", async () => {
    await usersFixture({ ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] });
    const people = [{ name: "user:applicant", display_name: "New participant", roles: [], assigned_roles: ["engineer"],
      account_enabled: false, owner: false, assigned: 2, overdue: 1, away: false, away_until: null, delegate: null }];
    await page.route("**/work/workload", route => route.fulfill({ json: { people, agents: [], agent_failures: [], roles: {} } }));
    await page.route("**/work/people/user%3Aapplicant", route => route.fulfill({ status: 503, json: { detail: "Assignment save unavailable" } }));
    await page.goto(`${url}/#/users?view=workflow&person=user%3Aapplicant`);
    const card = page.locator(".access-account");
    await card.getByText("Saved workflow assignments: engineer", { exact: true }).waitFor();
    await card.getByText("Effective workflow roles: None (account disabled)", { exact: true }).waitFor();
    await page.getByRole("navigation", { name: "Workflow administration sections" }).getByRole("link", { name: "People", exact: true }).click();
    await card.getByRole("checkbox", { name: "operator", exact: true }).check();
    await card.getByRole("button", { name: "Save workflow assignments", exact: true }).click();
    await card.getByRole("button", { name: "Confirm Save workflow assignments", exact: true }).click();
    await card.getByRole("alert").filter({ hasText: "Assignment save unavailable" }).waitFor();
    await card.getByRole("button", { name: "Reload saved assignments", exact: true }).click();
    await card.getByRole("checkbox", { name: "operator", exact: true }).waitFor();
    assert.equal(await card.getByRole("checkbox", { name: "operator", exact: true }).isChecked(), false);
    assert.equal(await page.getByRole("status").filter({ hasText: "Workflow change saved" }).count(), 0,
      "Inspecting recorded assignments must not report a successful save");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await waveScreenshot(`users-workflow-${width}`);
    }
  });

test("Wave 1 disabled owners retain status but have no effective workflow roles on any surface", async () => {
  await usersFixture();
  const account = { id: "disabled-owner", actor: "user:disabled-owner", display_name: "Disabled owner",
    owner: true, enabled: false, roles: [] };
  const people = [{ name: account.actor, display_name: account.display_name, owner: true, account_enabled: false,
    roles: [], assigned_roles: ["engineer"], assigned: 1, overdue: 0, away: false, away_until: null, delegate: null }];
  await page.route("**/auth/access", route => route.fulfill({ json: { accounts: [account], roles: [], permissions: { read: "Browse evidence" } } }));
  await page.route("**/work/workload", route => route.fulfill({ json: { people, agents: [], agent_failures: [], roles: {} } }));
  await page.goto(`${url}/#/users`);
  await page.getByText("Workflow access: none while this account is disabled.", { exact: false }).waitFor();
  await page.goto(`${url}/#/users?view=workflow`);
  const card = page.locator(".access-account");
  await card.getByText("Effective workflow roles: None (account disabled)", { exact: true }).waitFor();
  assert.equal(await card.getByText("All human roles from owner status;", { exact: false }).count(), 0);
  await page.goto(`${url}/#/teams`);
  const row = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "Disabled owner", exact: true }) });
  await row.getByRole("cell", { name: "None (account disabled)", exact: true }).waitFor();
});

test("Wave 1 account search updates the URL without adding per-character Back steps", async () => {
  await usersFixture();
  await page.goto(`${url}/#/list`);
  await page.getByRole("heading", { name: "All work", exact: true }).waitFor();
  await page.evaluate(() => { location.hash = "#/users"; });
  const search = page.getByRole("searchbox", { name: "Find accounts", exact: true });
  await search.waitFor();
  const length = await page.evaluate(() => history.length);
  await search.pressSequentially("participant");
  assert.equal(await page.evaluate(() => history.length), length);
  await page.reload();
  assert.equal(await search.inputValue(), "participant");
  await page.goBack();
  await page.getByRole("heading", { name: "All work", exact: true }).waitFor();
});

test("Home guides empty-register setup and routes recover instead of silently showing Browse", async () => {
  await page.goto(url);
  await page.getByText("Connect data before exploring", { exact: true }).waitFor();
  assert.match(await page.getByRole("link", { name: "Open source setup" }).getAttribute("href"), /view=add/);
  await page.goto(`${url}/#/?q=pump`);
  await page.getByRole("heading", { name: "Explore", exact: true }).waitFor();
  await page.goto(`${url}/#/unknown`);
  await page.getByText("Page not found", { exact: true }).waitFor();
  await page.goto(`${url}/#/%E0%A4%A`);
  await page.getByText("Page not found", { exact: true }).waitFor();
});

const investigation = {
  title: "Why investigate train B's March trips?",
  since: "2024-03-01", until: "2024-04-01", asset_id: "fz-compressor", asset_label: "20-K-2200B",
  asset_fields: [{ name: "Description", value: "Train B second-stage compressor", source: "sap" }],
  asset_records: [{ source: "sap", record_type: "floc", key: "OKAN-20-K2200B", observed_at: "2026-11-06T12:00:00Z" }],
  evidence: [{
    id: "fz-downtime", kind: "downtime", label: "OKDT-00001", at: "2024-03-14T03:20:00",
    text: "Compressor tripped; lift gas shortfall recorded.", lost_oil_bbl: 423,
    records: [{ source: "ec", record_type: "downtime", key: "OKDT-00001", observed_at: "2026-11-06T12:00:00Z" }],
  }],
  findings: [{ text: "The linked record reports 423 bbl of lost oil, not a daily rate.", evidence_ids: ["fz-downtime"] }],
  limitations: ["Historical synthetic data does not prove a root cause or the effectiveness of a repair."],
};

test("Core consistency Home leaves out a figure it could not read rather than show it as zero", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "Ada"));
  await page.route("**/stats", route => route.fulfill({ status: 503, json: { detail: "Statistics unavailable" } }));
  await page.route("**/work/inbox?*", route => route.fulfill({ json: { person: "Ada", roles: ["data_steward"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
  await page.goto(url);
  await page.getByRole("complementary", { name: "Needs you" }).getByText("Nothing waiting for you.").waitFor();
  assert.equal(await page.getByRole("link", { name: /^Records to review/ }).count(), 0);
});

test("a report waiting on an agent no worker has claimed says the agent worker may not be running (#393)", async () => {
  const report = (unclaimed, minutesAgo) => ({ day: "2025-12-30", version: 1, versions: [1], drafted_by: "template", markdown: "# Report",
    checks: { ok: true, uncited_lines: [], unknown_citations: [], unknown_numbers: [] }, seconds: null, changes: null,
    production_day: null, facts: { sections: {} }, review: { item_id: 5, status: "drafting", outcome: null, closed_at: null, comments: null,
      step: { id: 9, element: "draft", name: "Draft report", kind: "agent", assignee: null, role: "reporter", due_at: null, error: null,
        created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), unclaimed } } });
  let current = report(true, 90);
  await page.route("**/reports/daily", route => route.fulfill({ json: [{ day: "2025-12-30", status: "drafting" }] }));
  await page.route("**/reports/daily/2025-12-30*", route => route.fulfill({ json: current }));
  // The daily report is Daily operations' narrative now: an old link lands on that report at the same day.
  const win = { key: "1d", at: "2025-12-30", start: "2025-12-30", end: "2025-12-30", days: 1, label: "30 Dec 2025", asked: true,
    previous: { start: "2025-12-29", end: "2025-12-29" } };
  const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
  const view = { scope, window: win, repeats: {}, scopes: [scope], definition: { schema: 1, key: "operations",
    title: "Daily operations", version: 1, for: [], scope: { kinds: ["facility"] }, source: "platform",
    window: { default: "1d", options: ["1d"], at: "production_day" },
    rows: [{ id: "report", panels: [{ id: "narrative", type: "narrative", size: 2 }] }] } };
  await page.route("**/reports/operations?*", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/operations/panels/**", (route) => route.fulfill({ json: { id: "narrative", type: "narrative",
    title: "Daily report", scope, window: win, as_of: "2025-12-30", note: null, scoped: true, refs: [], href: "/cases/5",
    day: "2025-12-30", status: "drafting", version: 1, ok: true } }));
  await page.goto(`${url}/#/reports?day=2025-12-30`);
  await page.waitForURL(/#\/reports\/operations\?at=2025-12-30/);
  await page.getByRole("heading", { name: "Daily operations" }).waitFor();
  const note = page.getByRole("note").filter({ hasText: "Waiting for an agent worker" });
  await note.waitFor();
  assert.match(await note.innerText(), /none has picked this step up in 90 min/);
  assert.equal(await note.getByRole("link", { name: "application settings" }).count(), 1);
  current = report(false, 90);  // a worker holds it: just drafting
  await page.reload();
  await page.getByText("the reporter agent is drafting it", { exact: false }).waitFor();
  // The reload shows the answer kept from before at once, then the fresh one (stale-while-revalidate).
  await page.getByRole("note").filter({ hasText: "Waiting for an agent worker" }).waitFor({ state: "detached" });
});

test("P5.26e a published daily report shows readers the report alone, drawn from the records now when they changed", async () => {
  await page.route("**/reports/daily", route => route.fulfill({ json: [] }));
  await page.route("**/reports/daily/2025-12-30*", route => route.fulfill({ json: { day: "2025-12-30", version: 2,
    versions: [1, 2], drafted_by: "template", markdown: "# Daily operations report 2025-12-30\n\n- Production efficiency 100% [fz-a]",
    checks: { ok: false, uncited_lines: ["x"], unknown_citations: [], unknown_numbers: [] }, seconds: null, changes: null,
    production_day: null, facts: { sections: {} }, stale_of: 2, review: { item_id: 5, status: "published", outcome: "published",
      closed_at: "2025-12-31T09:55:00Z", comments: null, step: null } } }));
  const win = { key: "1d", at: "2025-12-30", start: "2025-12-30", end: "2025-12-30", days: 1, label: "30 Dec 2025", asked: true,
    previous: { start: "2025-12-29", end: "2025-12-29" } };
  const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
  const view = { scope, window: win, repeats: {}, scopes: [scope], definition: { schema: 1, key: "operations",
    title: "Daily operations", version: 1, for: [], scope: { kinds: ["facility"] }, source: "platform",
    window: { default: "1d", options: ["1d"], at: "production_day" },
    rows: [{ id: "report", panels: [{ id: "narrative", type: "narrative", size: 2 }] }] } };
  await page.route("**/reports/operations?*", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/operations/panels/**", (route) => route.fulfill({ json: { id: "narrative", type: "narrative",
    title: "Daily report", scope, window: win, as_of: "2025-12-30", note: null, scoped: true, refs: [], href: "/cases/5",
    day: "2025-12-30", status: "published", version: 2, ok: false } }));
  await page.goto(`${url}/#/reports/operations?at=2025-12-30`);
  await page.getByText("Production efficiency 100%").waitFor();
  await page.getByText("The day's records changed after version 2 was drafted", { exact: false }).waitFor();
  assert.equal(await page.getByText("drafted by", { exact: false }).count(), 0, "how it was drafted is for the reviewer");
  assert.equal(await page.getByText("No citation:", { exact: false }).count(), 0);
});

test("a report page wraps its rows four, two and one across, keeps scope and window in its link, and drops phone: false panels", async () => {
  const win = { key: "7d", at: "2026-11-24", start: "2026-11-18", end: "2026-11-24", days: 7, label: "7 days to 24 Nov 2026",
    previous: { start: "2026-11-11", end: "2026-11-17" } };
  const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
  const stat = (id) => ({ id, type: "stat", size: 1, measure: "work.backlog" });
  const view = { scope, window: win, repeats: {}, scopes: [scope, { id: "fz-a1", label: "OKAN-10", kind: "area" }],
    definition: { schema: 1, key: "work", title: "Work and dispatch", version: 1, for: [], scope: { kinds: ["facility", "area"] },
      window: { default: "7d", options: ["7d", "30d"] }, source: "platform", rows: [
        { id: "headline", panels: [stat("a"), stat("b"), stat("c"), stat("d")] },
        { id: "more", panels: [{ id: "t", type: "table", size: 2, measure: "work.arrivals", grain: "type", phone: false },
          { id: "w", type: "cases", size: 2, filter: { overdue: true } }] },
        { id: "plan-a", requires: "plan.estimate_hours", panels: [stat("p1")] },
        { id: "plan-b", requires: "plan.estimate_hours", panels: [stat("p2")] }] },
    unknown: [{ rows: ["plan-a", "plan-b"], note: "No business plan loaded" }] };
  const asked = [];
  await page.route("**/reports/work?*", (route) => { asked.push(new URL(route.request().url()).searchParams.toString()); return route.fulfill({ json: view }); });
  await page.route("**/reports/work", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/work/panels/**", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    const base = { id, title: "", scope, window: win, as_of: "2026-11-23", note: null, scoped: true, refs: [], href: "/metrics/work.backlog" };
    if (id === "t") return route.fulfill({ json: { ...base, type: "table", title: "Opened by type", columns: [{ key: "label", label: "Type" },
      { key: "value", label: "Cases opened", unit: "cases", align: "end" }], rows: [{ key: "x", cells: { label: "context gap", value: 5 }, href: "/list?kind=x" }], total: 1 } });
    if (id === "w") return route.fulfill({ json: { ...base, type: "cases", title: "Overdue", cases: [], total: 0, overdue: 0, labels: {}, href: "/list?overdue=true" } });
    if (id === "d") return route.fulfill({ json: { ...base, type: "stat", title: "Safeguards bypassed", measure: "safety.bypasses_active",
      value: null, unknown: true, note: "no bypass register loaded", unit: "bypasses", target: 0, better: "lower", previous: null,
      source: "bypass register", history: [] } });
    if (id === "c") return route.fulfill({ json: { ...base, type: "stat", title: "Cases opened", measure: "work.arrivals", value: 12, unit: "cases",
      target: null, better: "none", previous: null, previous_unknown: true, source: "cases", history: [] } });
    return route.fulfill({ json: { ...base, type: "stat", title: "Open cases", measure: "work.backlog", value: 12, unit: "cases", target: null,
      better: "lower", previous: 10, source: "cases", history: [] } });
  });
  const tops = async () => page.locator(".report-type-stat").evaluateAll((ns) => ns.map((n) => Math.round(n.getBoundingClientRect().top)));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/reports/work`);
  await page.getByRole("heading", { level: 1, name: "Work and dispatch" }).waitFor();
  await page.getByText("12 cases").first().waitFor();
  // a measure whose register isn't loaded is unknown, and says why: never 0
  const unknown = page.locator(".report-type-stat", { hasText: "Safeguards bypassed" });
  await unknown.getByText("no bypass register loaded").waitFor();
  assert.equal(await unknown.locator(".report-stat-value").innerText(), "Unknown");
  // every figure says what it is read from and the day it is for; a window with no history is never 0
  await unknown.getByText("bypass register · Nov 23").waitFor();
  const fresh = page.locator(".report-type-stat", { hasText: "Cases opened" });
  await fresh.getByText("no history the period before").waitFor();
  // rows reading a measure that is unknown here are one line, said once, instead of empty panels
  assert.equal(await page.getByText("No business plan loaded").count(), 1);
  assert.equal(await page.locator(".report-type-stat").count(), 4);
  assert.equal(new Set(await tops()).size, 1, "four stats share a row on a desk");
  await page.setViewportSize({ width: 820, height: 1180 });
  assert.equal(new Set(await tops()).size, 2, "two across on an iPad");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(new Set(await tops()).size, 2, "stats two across on a phone");
  assert.equal(await page.getByRole("table", { name: "Opened by type" }).isVisible(), false, "a phone: false panel is left out on a phone");
  await page.getByRole("combobox", { name: "Window" }).selectOption("30d");
  await page.waitForFunction(() => location.hash.includes("window=30d"));
  assert.ok(asked.some((q) => q.includes("window=30d")));
  await page.setViewportSize({ width: 1440, height: 900 });
});

// P5.28h (#1396, tour D A8): the efficiency tile read a bare 100% beside oil figures it did not seem to match; it names
// the volumes it is the ratio of.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.28h the efficiency tile names the volumes it is the ratio of (${size})`, async () => {
    await page.setViewportSize(viewport);
    const win = { key: "1d", at: "2026-11-25", start: "2026-11-25", end: "2026-11-25", days: 1, label: "25 Nov 2026",
      previous: { start: "2026-11-24", end: "2026-11-24" } };
    const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
    const view = { scope, window: win, repeats: {}, scopes: [scope], unknown: [],
      definition: { schema: 1, key: "operations", title: "Daily operations", version: 1, for: [], scope: { kinds: ["facility"] },
        window: { default: "1d", options: ["1d"] }, source: "platform",
        rows: [{ id: "headline", panels: [{ id: "efficiency", type: "stat", size: 1, measure: "production.efficiency" }] }] } };
    await page.route("**/reports/operations?*", (route) => route.fulfill({ json: view }));
    await page.route("**/reports/operations", (route) => route.fulfill({ json: view }));
    await page.route("**/reports/operations/panels/**", (route) => route.fulfill({ json: { id: "efficiency", type: "stat",
      title: "Production efficiency", measure: "production.efficiency", value: 100, unknown: false, unit: "%", target: 95,
      better: "higher", previous: 100, history: [], as_of: "2026-11-25", source: "production days", note: null, scoped: true,
      refs: [], href: "/metrics/production.efficiency", scope, window: win,
      parts: { value: 46997, of: 46999, unit: "bbl", of_what: "the facility could deliver" } } }));
    await page.goto(`${url}/#/reports/operations`);
    const tile = page.locator(".report-type-stat", { hasText: "Production efficiency" });
    await tile.getByText("46,997 bbl of the 46,999 bbl the facility could deliver").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

test("a report's AI note cites what it rests on by name and keeps a note that fails its checks from readers; a note shows its live values and adds for the period", async () => {
  const win = { key: "7d", at: "2026-11-24", start: "2026-11-18", end: "2026-11-24", days: 7, label: "7 days to 24 Nov 2026",
    previous: { start: "2026-11-11", end: "2026-11-17" } };
  const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
  const view = { scope, window: win, repeats: {}, scopes: [scope],
    definition: { schema: 1, key: "work", title: "Work and dispatch", version: 1, for: [], scope: { kinds: ["facility"] },
      window: { default: "7d", options: ["7d"] }, source: "platform", rows: [
        { id: "commentary", panels: [{ id: "summary", type: "summary", size: 2 }, { id: "notes", type: "note", size: 2 }] }] } };
  const note = { id: 7, report: "work", scope: "fz-f1", window: "7d", at: "2026-11-24", start: "2026-11-18",
    body: "Backlog at {work.backlog} after the trip.", by: "Dana", written_at: "2026-11-24T08:00:00Z", edited_at: null, own: true,
    values: { "{work.backlog}": { key: "work.backlog", scope: "fz-f1", value: 1250, unit: "cases", error: null } } };
  const added = [];
  let checks = { ok: true, uncited_points: [], unknown_citations: [], unknown_numbers: [] };
  await page.route("**/reports/work?*", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/work", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/work/notes", (route) => { added.push(route.request().postDataJSON()); return route.fulfill({ json: { ...note, id: 8 } }); });
  await page.route("**/reports/work/panels/**", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    const base = { id, title: "", scope, window: win, as_of: null, note: null, scoped: true, refs: [], href: null };
    if (id === "notes") return route.fulfill({ json: { ...base, type: "note", text: null, values: {}, notes: [note] } });
    return route.fulfill({ json: { ...base, type: "summary", can_write: false, due: false, summary: {
      report: "work", scope: "fz-f1", window: "7d", at: "2026-11-24", headline: "Backlog up to 42 cases this week",
      points: [{ text: "Most of it waits for dispatch.", cites: ["work.backlog", "case:12", "plan.lines"] }], checks,
      labels: { "work.backlog": "Open cases" },
      written_at: "2026-11-24T07:00:00Z", by: "user:a", model: "m", cost_usd: 0.001 } } });
  });
  await page.goto(`${url}/#/reports/work`);
  await page.getByText("Backlog up to 42 cases this week").waitFor();
  await page.getByRole("link", { name: "case 12" }).waitFor();
  // P5.26e: a measure is cited by its label, never its key
  await page.getByRole("link", { name: "Open cases" }).waitFor();
  assert.equal(await page.getByText("work.backlog").count(), 0);
  assert.equal(await page.getByText("plan.lines").count(), 0);
  await page.getByText("1,250 cases", { exact: true }).waitFor();
  // a note that fails its checks is for whoever can write it again: a reader sees no note, and no flags
  checks = { ok: false, uncited_points: [], unknown_citations: [], unknown_numbers: ["12%"] };
  await page.reload();
  await page.getByText("No note for this period.").waitFor();
  assert.equal(await page.getByText("12% not on the page").count(), 0);
  assert.equal(await page.getByText("Backlog up to 42 cases this week").count(), 0);
  await page.getByRole("textbox", { name: "Add a note" }).fill("Compressor back on Thursday.");
  await page.getByRole("button", { name: "Add note" }).click();
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(added.map((a) => [a.body, a.window, a.at ?? null, a.scope]), [["Compressor back on Thursday.", "7d", null, "fz-f1"]]);
});

test("a custom report is edited in place on a desk: move, size, add a panel from the model, check the definition and save a version; a phone only reads", async () => {
  const win = { key: "7d", at: "2026-11-24", start: "2026-11-18", end: "2026-11-24", days: 7, label: "7 days to 24 Nov 2026",
    previous: { start: "2026-11-11", end: "2026-11-17" } };
  const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
  const stat = (id, measure) => ({ id, type: "stat", size: 1, measure });
  const definition = { schema: 1, key: "custom-5", title: "My work", version: 2, for: [], scope: { kinds: ["facility", "area"] },
    window: { default: "7d", options: ["7d", "30d"] }, source: "custom",
    rows: [{ id: "r0", panels: [stat("backlog", "work.backlog"), stat("closed", "work.closed")] }] };
  const custom = { key: "custom-5", title: "My work", for: [], scope: definition.scope, window: { default: "7d" }, source: "custom",
    version: 2, owner: "user:me", mine: true, shared: "", updated_at: "2026-11-24T08:00:00Z", updated_by: "user:me", can_share: false,
    origin: { key: "work", title: "Work and dispatch", version: 3, copied_version: 1 } };
  const view = { scope, window: win, repeats: {}, scopes: [scope], definition, custom };
  const saved = [], drafts = [];
  await page.route("**/reports/custom-5?*", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/custom-5", (route) => {
    if (route.request().method() === "PUT") { saved.push(route.request().postDataJSON()); return route.fulfill({ json: { ...custom, version: 3 } }); }
    return route.fulfill({ json: view });
  });
  const result = (id) => ({ id, type: "stat", title: id, scope, window: win, as_of: "2026-11-23", note: null, scoped: true, refs: [],
    href: null, measure: "work.backlog", value: 12, unit: "cases", target: null, better: "lower", previous: null, history: [] });
  await page.route("**/reports/custom-5/panels/**", (route) => route.fulfill({ json: result(new URL(route.request().url()).pathname.split("/").pop()) }));
  await page.route("**/reports/custom-5/draft/panels/**", (route) => { drafts.push(route.request().postDataJSON()); return route.fulfill({ json: result("draft") }); });
  await page.route("**/model?*", (route) => route.fulfill({ json: { kinds: ["facility", "area"], types: ["stat", "trend", "figure", "table", "cases", "note", "summary"],
    charts: ["bar", "pareto", "share"], case_filters: [], views: [], row_sets: [{ key: "cases.open", label: "Open cases", definition: "", scoped: true }],
    measures: [{ key: "work.arrivals", label: "Cases opened", group: "Work", unit: "cases", definition: "", grains: ["queue"], scoped: true, windowed: true }] } }));
  await page.route("**/reports/check", (route) => route.fulfill({ json: { definition: route.request().postDataJSON().definition, text: "title: My work" } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/reports/custom-5`);
  await page.getByText("copied from").waitFor();
  await page.getByText("(changed since: version 3)").waitFor();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Move closed up" }).click();
  await page.getByRole("combobox", { name: "Size of backlog" }).selectOption("2");
  await page.getByRole("button", { name: "+ Add panel" }).last().click();
  await page.getByRole("combobox", { name: "Measure" }).selectOption("work.arrivals");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll(".report-type-stat").length === 3);
  assert.ok(drafts.length && drafts[0].definition.rows.at(-1).panels[0].measure === "work.arrivals", "an unsaved panel is read from the draft");
  await page.getByRole("button", { name: "Definition" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await page.waitForFunction(() => !location.hash.includes("edit=1"));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].base, 2, "a save names the version it was edited from");
  assert.deepEqual(saved[0].definition.rows.map((r) => r.panels.map((p) => `${p.id}:${p.size}`)), [["closed:1", "backlog:2"], ["arrivals:1"]]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByText("copied from").waitFor();
  await page.getByRole("button", { name: "Edit" }).waitFor({ state: "detached" });  // a phone reads
  assert.equal(await page.getByRole("button", { name: "Copy to my reports" }).count(), 0);
  await page.setViewportSize({ width: 1440, height: 900 });
});

test("P7.6 a regulatory report marks figures on estimated or missing data and drills each figure to its records", async () => {
  const report = { id: 1, template: "flare_emissions_monthly", title: "Monthly flare and emissions report", period: "2026-11",
    version: 2, versions: [1, 2], status: "draft", drafted_by: "agent:reporter", item_id: 27, created_at: "2026-11-13T10:00:00Z",
    coverage: { since: "2026-11-01", through: "2026-11-12", partial: true, label: "November 2026" },
    marked: [{ key: "meter:w", label: "Metered gas, KR 12-03H", basis: "estimated", flags: ["1 estimated: 2026-11-12"] }],
    review: { id: 3, state: "open", item_id: 27, case_state: "open", assignee: null },
    sections: [
      { title: "Metered gas", figures: [{ key: "meter:w", label: "Metered gas, KR 12-03H", value: 1390.0, unit: "Mscf",
        basis: "estimated", note: null, flags: ["1 estimated: 2026-11-12"], subject: "fz-well-1", rows: [
          { label: "2026-11-11", value: 725.2, basis: "measured", ref: "record:measurement:daily_volume:KR12-03H>2026-11-11" },
          { label: "2026-11-12", value: 664.8, basis: "estimated", ref: "record:measurement:daily_volume:KR12-03H>2026-11-12" }] }] },
      { title: "Flare events", figures: [{ key: "flare_events", label: "Flare episodes", value: 1, unit: null, basis: "measured",
        note: null, flags: [], rows: [{ label: "2026-11-12 03:20 to 07:00 at H1-V-8001", value: 82.7, unit: "Mscf", basis: "measured",
          ref: "case:26", text: "About 82.7 Mscf over its baseline, an estimate; cause unknown" }] }] },
    ] };
  await page.route("**/reports/daily", route => route.fulfill({ json: [] }));
  await page.route("**/reports/regulatory", route => route.fulfill({ json: {
    templates: [{ name: "flare_emissions_monthly", title: "Monthly flare and emissions report", period: "month", role: "role:hse_specialist",
      description: "" }],
    reports: [{ template: "flare_emissions_monthly", title: report.title, period: "2026-11", version: 2, status: "draft", marked: 1,
      coverage: report.coverage, item_id: 27, created_at: report.created_at }] } }));
  await page.route("**/reports/regulatory/flare_emissions_monthly/2026-11*", route => route.fulfill({ json: report }));
  await page.goto(`${url}/#/reports?report=flare_emissions_monthly:2026-11`);
  await page.getByRole("heading", { name: "Monthly flare and emissions report, November 2026" }).waitFor();
  await page.getByText("1 figure on estimated or missing data").waitFor();
  await page.getByText("the month is not over", { exact: false }).waitFor();
  assert.equal(await page.getByRole("link", { name: "review case (open)" }).getAttribute("href"), "#/cases/27");
  await page.getByRole("cell", { name: "▸ Metered gas, KR 12-03H" }).click();
  assert.equal(await page.getByRole("link", { name: "KR12-03H>2026-11-12" }).getAttribute("href"), "#/e/fz-well-1");
  await page.getByRole("cell", { name: "▸ Flare episodes" }).click();
  assert.equal(await page.getByRole("link", { name: "case 26" }).getAttribute("href"), "#/cases/26");
  await page.getByText("cause unknown", { exact: false }).waitFor();
});

test("P7.6b a marked report is approved by a person with their reason, then exported", async () => {
  const report = { id: 1, template: "flare_emissions_monthly", title: "Monthly flare and emissions report", period: "2026-11",
    version: 1, versions: [1], status: "draft", drafted_by: "agent:reporter", item_id: 27, created_at: "2026-11-13T10:00:00Z",
    approved_by: null, approved_at: null, approval_note: null, submitted: null,
    coverage: { since: "2026-11-01", through: "2026-11-12", partial: true, label: "November 2026" },
    marked: [{ key: "meter:w", label: "Metered gas, KR 12-03H", basis: "estimated", flags: ["1 estimated: 2026-11-12"] }],
    review: { id: 3, state: "open", item_id: 27, case_state: "open", assignee: null }, sections: [] };
  let approved = null, exported = 0;
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "Hana"));
  await page.route("**/reports/daily", route => route.fulfill({ json: [] }));
  await page.route("**/reports/regulatory", route => route.fulfill({ json: { templates: [], reports: [] } }));
  await page.route("**/reports/obligations", route => route.fulfill({ json: { obligations: [{ name: "flaring_return" }], calendar: [
    { obligation: "flaring_return", template: "flare_emissions_monthly", regulator: "the regulator", period: "2026-10", due: "2026-11-15",
      opens: "2026-11-05", overdue: false, days_left: 2, report: null, draft_ahead: false }] } }));
  await page.route("**/reports/regulatory/flare_emissions_monthly/2026-11/approve", route => {
    approved = route.request().postDataJSON();
    return route.fulfill({ json: { status: "approved" } });
  });
  await page.route("**/reports/regulatory/flare_emissions_monthly/2026-11/export*", route => {
    exported++;
    return route.fulfill({ json: { filename: "r-DRAFT.csv", content: "DRAFT x", sha256: "ab" } });
  });
  await page.route("**/reports/regulatory/flare_emissions_monthly/2026-11?*", route => route.fulfill({ json: report }));
  await page.route("**/reports/regulatory/flare_emissions_monthly/2026-11", route => route.fulfill({ json: report }));
  await page.goto(`${url}/#/reports?report=flare_emissions_monthly:2026-11`);
  const approve = page.getByRole("button", { name: "Approve report", exact: true });
  await approve.waitFor();
  await page.getByText("for the regulator: due 2026-11-15, in 2 days; not started", { exact: false }).waitFor();
  assert.equal(await page.getByRole("link", { name: "flaring_return, 2026-10" }).getAttribute("href"),
    "#/regulatory?report=flare_emissions_monthly%3A2026-10");
  assert.equal(await approve.isDisabled(), true);  // a marked figure needs the approver's reason first
  await page.getByRole("textbox", { name: "Why it can go as it is" }).fill("The estimates are the system's own.");
  await approve.click();
  await page.getByRole("button", { name: "Confirm Approve report" }).click();
  for (let i = 0; i < 50 && !approved; i++) await page.waitForTimeout(50);
  assert.deepEqual(approved, { by: "Hana", version: 1, note: "The estimates are the system's own." });
  await page.getByRole("button", { name: "Export CSV (draft)" }).click();
  for (let i = 0; i < 50 && !exported; i++) await page.waitForTimeout(50);
  assert.equal(exported, 1);
});

test("a case's process diagram opens on the waiting step at a readable size, the whole process a click away (#406), drawn by Fuzer with no bpmn-js", async () => {
  const xml = readFileSync(new URL("../../src/fuzer/workflow/definitions/upset.bpmn", import.meta.url), "utf8");
  const step = { id: 3, process_id: 1, element: "triage", name: "Triage", kind: "user", state: "waiting", flow: null, role: "engineer",
    assignee: null, requires_human: false, due_at: null, escalated_at: null, attempts: 0, error: null,
    created_at: "2026-11-09T09:00:00Z", finished_at: null, finished_by: null };
  await page.route("**/work/items/7", route => route.fulfill({ json: { id: 7, title: "Upset case", type: "upset", state: "open",
    subjects: [], created_by: "agent:sre", created_at: "2026-11-09T09:00:00Z", events: [],
    processes: [{ id: 1, process_key: "upset", version: 1, definition_id: 1, parent_token: null, state: "running", outcome: null,
      data: {}, started_by: "agent:sre", started_at: "2026-11-09T09:00:00Z", path: [], open: [step] }] } }));
  await page.route("**/work/definitions/1/bpmn", route => route.fulfill({ body: xml, contentType: "application/xml" }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/cases/7`);
  const whole = page.getByRole("button", { name: "Show the whole process", exact: true });
  await whole.waitFor();
  await page.locator(".fz-node.fz-open").waitFor();
  const zoom = async () => Number((await page.locator(".process-surface svg > g").getAttribute("transform")).match(/scale\(([\d.]+)\)/)[1]);
  assert.ok(await zoom() >= 0.75, "a big process opens at a readable size");
  await whole.click();
  assert.ok(await zoom() < 0.75, "Fit shows the whole process");
  await page.getByRole("button", { name: "Zoom to the waiting step", exact: true }).click();
  assert.ok(await zoom() >= 0.75);
  await page.getByRole("button", { name: "Zoom in", exact: true }).waitFor();
  assert.equal(await page.locator(".bjs-powered-by, .djs-container").count(), 0, "the case view doesn't use bpmn-js");
  const gap = await page.locator(".bpmn-legend").evaluate((el) => getComputedStyle(el).columnGap);
  assert.ok(parseFloat(gap) >= 12, `legend entries need space between them, got ${gap}`);
});

test("a case names the signed-in person who opened and started it, never their account id", async () => {
  const xml = readFileSync(new URL("../../src/fuzer/workflow/definitions/task.bpmn", import.meta.url), "utf8");
  const who = "user:9abd0c5686d748c987c6101bfc432705";
  await page.route("**/work/items/8", route => route.fulfill({ json: { id: 8, title: "Start a purchase order", type: "task", state: "open",
    subjects: [], created_by: who, created_at: "2026-11-09T09:00:00Z",
    events: [{ id: 1, kind: "created", actor: who, element: null, at: "2026-11-09T09:00:00Z", data: {} },
      { id: 2, kind: "item_changed", actor: who, element: null, at: "2026-11-09T09:30:00Z", data: { priority: { from: 0.75, to: 0.9 } } }],
    processes: [{ id: 2, process_key: "task", version: 1, definition_id: 2, parent_token: null, state: "running", outcome: null,
      data: {}, started_by: who, started_at: "2026-11-09T09:00:00Z", path: [], open: [] }] } }));
  await page.route("**/work/definitions/2/bpmn", route => route.fulfill({ body: xml, contentType: "application/xml" }));
  await page.goto(`${url}/#/cases/8`);
  await page.locator(".case-opened", { hasText: "Adam Reeder" }).waitFor();
  await page.getByText("How this case is routed").click();  // a one-step task's diagram is folded
  await page.locator(".fz-node").first().waitFor();
  assert.ok(!(await page.locator("main").innerText()).includes("user:9abd"), "no account id on the case");
  // #1358: a priority change reads in the priority words, not "0.75 → 0.9"
  await page.getByText(/changed priority Medium → High/).waitFor();
  assert.ok(!(await page.locator("main").innerText()).includes("0.75"));
});

test("a case links to Ask about it and shows an answer attached from Ask in its history (P4.5)", async () => {
  await page.route("**/work/items/8", route => route.fulfill({ json: { id: 8, title: "Pump vibration rising", type: "machine_health",
    state: "open", subjects: [], created_by: "detector:machine_health", created_at: "2026-11-09T09:00:00Z", processes: [],
    events: [{ id: 1, kind: "attached", actor: "user:ana", at: "2026-11-09T10:00:00Z",
      data: { answer_id: "a1", conversation_id: "c1", question: "Is it the bearing?", answer: "The 1x peak points at the coupling.", figures: [] } }] } }));
  await page.goto(`${url}/#/cases/8`);
  await page.getByRole("heading", { name: "Pump vibration rising" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Ask Ops IQ about this case", exact: true }).getAttribute("href"), "#/ask?case=8");
  const entry = page.locator(".ev-attached");
  await entry.getByText("attached an answer from Ask", { exact: false }).waitFor();
  await entry.getByText("Is it the bearing?", { exact: true }).waitFor();
  await entry.getByText("The 1x peak points at the coupling.", { exact: true }).waitFor();
});

test("a case reaches its incidents, studies and lessons (P4.5c)", async () => {
  await page.route("**/work/items/8", route => route.fulfill({ json: { id: 8, title: "Pump vibration rising", type: "machine_health",
    state: "open", subjects: ["fz-p-1"], created_by: "detector:machine_health", created_at: "2026-11-09T09:00:00Z", processes: [], events: [] } }));
  const asked = [];
  await page.route("**/related?*", route => { asked.push(new URL(route.request().url()).search); return route.fulfill({ json: {
    subjects: ["fz-p-1"],
    incidents: [{ id: "fz-incident-1", description: "Trip on high vibration", unit: "P-1", start: "2026-10-01", end: "2026-10-01",
      signals: 1, events: 2, downtime_records: 1, notifications: 0, lost_oil_bbl: 0 }],
    studies: [{ id: 4, kind: "correlate", status: "done", summary: "suction pressure leads vibration", created_by: "user:ana", created_at: "2026-10-02T10:00:00Z" }],
    lessons: [{ id: 3, title: "Check the coupling first", status: "approved", failure_mode: "VIB", scope_kind: "equipment_class", scope_key: "PU" }] } }); });
  await page.goto(`${url}/#/cases/8`);
  const card = page.locator(".related-work");
  await card.getByRole("heading", { name: "Incidents, studies and lessons" }).waitFor();
  assert.deepEqual(asked, ["?case=8"]);
  assert.equal(await card.getByRole("link", { name: "Trip on high vibration" }).getAttribute("href"), "#/e/fz-incident-1");
  assert.equal(await card.getByRole("link", { name: "suction pressure leads vibration" }).getAttribute("href"), "#/studies?id=4");
  assert.equal(await card.getByRole("link", { name: "Check the coupling first" }).getAttribute("href"), "#/lessons?status=approved");
});

test("a case opens with the specialist's brief above the decision, and the person says whether they followed it (P4.3)", async () => {
  const posted = [];
  let verdict = null;
  const item = () => ({ id: 19, title: "Machine health on 20-K-2100C", type: "machine_health", state: "open", subjects: [],
    created_by: "detector:machine_health", created_at: "2026-11-12T03:00:00Z", events: [], processes: [],
    brief: { expected: true, due: "2026-11-13T03:00:00Z", verdict, entry: { pack: "maintenance-integrity/compression",
      ledger: { cost_usd: 0.62 }, budget_usd: 0.5, over_budget: true, late: false, brief: {
        what_happened: "Stage 1 ran within 4 % of its surge line for most of the week.",
        evidence: [{ ref: "tag:20-FT-2101", says: "suction flow fell 12 %" }],
        analysis: [{ method: "surge", says: "5th percentile margin 3.8 %" }],
        similar: [{ case: "INC-2024-07", fixed_by: "anti-surge valve recalibrated" }],
        proposal: { disposition: "Plan an anti-surge valve check", confidence: 0.72, why: "margin under 5 %" },
        could_not_check: ["no OEM map revision date"] } } } });
  await page.route("**/work/items/19", route => route.fulfill({ json: item() }));
  await page.route("**/work/items/19/brief/verdict", route => {
    const body = route.request().postDataJSON();
    posted.push(body);
    verdict = { by: body.by, at: "2026-11-12T04:00:00Z", followed: body.followed, note: body.note ?? null };
    return route.fulfill({ json: verdict });
  });
  await page.goto(`${url}/#/cases/19`);
  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "pat"));
  await page.reload();
  const card = page.locator(".ui-card, .card").filter({ has: page.getByText("Specialist brief", { exact: true }) }).first();
  await card.waitFor();
  await card.getByText("Stage 1 ran within 4 % of its surge line", { exact: false }).waitFor();
  await card.getByText("Proposed: Plan an anti-surge valve check", { exact: true }).waitFor();
  await card.getByText("72% confident", { exact: false }).waitFor();
  // what it could not check is the agent's working, kept for what would answer it, not a list on the case (#1384)
  assert.equal(await card.getByText("no OEM map revision date", { exact: true }).count(), 0);
  // what the brief cost is AI usage's, not the case's (#1348)
  assert.equal(await card.getByText("budget", { exact: false }).count(), 0);
  await card.getByRole("button", { name: "Evidence, analysis and similar cases" }).click();
  await card.getByRole("cell", { name: "anti-surge valve recalibrated" }).waitFor();
  await card.getByLabel("Note on the proposal").fill("checked the valve first");
  await card.getByRole("button", { name: "Partly followed" }).click();
  await card.getByText("Partly followed by", { exact: false }).waitFor();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].followed, "partly");
  assert.equal(posted[0].note, "checked the valve first");
  assert.equal(posted[0].by, "pat");
  await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
});

test("sending a case to the field says it went, and the case reads again as its workflow moves on (red team #2)", async () => {
  let reads = 0;
  const sent = [];
  const item = () => ({ id: 21, title: "Separator level high", type: "upset", state: "open", subjects: [],
    created_by: "detector:sre", created_at: "2026-11-12T03:00:00Z", events: [], processes: [],
    payload: { exception_id: 7 } });
  await page.route("**/work/items/21", (route) => { reads += 1; return route.fulfill({ json: item() }); });
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ops_lead"] },
    { name: "sam", roles: ["operator"], holding: 2 }] }));
  await page.route("**/exceptions/7/dispatch", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto(`${url}/#/cases/21`);
  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "riley"));
  await page.reload();
  await page.getByText("Send to the field…").click();
  await page.getByLabel("Send to").selectOption("sam");
  await page.getByLabel("What to check or do (they see this)").fill("check the level glass");
  const before = reads;
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Sent to sam. It is on their field jobs" }).waitFor();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "sam");
  // the case reads again at once, and once more a moment later, after its workflow has moved on to the field check
  await new Promise((r) => setTimeout(r, 700));
  const first = reads;
  for (let i = 0; i < 40 && reads === first; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(first > before && reads > first, `read again at once and a moment later (${before} → ${first} → ${reads})`);
  await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
});

/** An event's options as the server gives them (ops/options.py): four wells down on Okan, dispatch now recommended. */
const caseOptions = (extra = {}) => ({
  applies: true, why_not: null, exception_id: 7, item_id: 21, type: "machine_trip", stage: "desk",
  loss: { oil_bbld: 1281.8, gas_mscfd: 850.9, usd_per_day: 99751, wells: 4,
    basis: "the latest test rate of the 4 producing well(s) it is on, stopped" },
  if_it_trips: null, criticality: "B", prices: { oil_bbl: 75, gas_mscf: 4.25, source: "pack okan" },
  options: [
    { key: "dispatch", label: "Dispatch now", detail: "to a field operator", available: true, hours: 4,
      by: "2026-11-22T16:00:00Z", deferred: { oil_bbl: 214, gas_mscf: 142, usd: 16625 },
      risk: { level: "Low", why: "criticality B" }, ready: true, blockers: [], warnings: [], clashes: [] },
    { key: "window", label: "Ride along with the next visit", detail: "OKJ-01 well work, Wed 25 Nov", available: true,
      hours: 76, by: "2026-11-25T16:00:00Z", deferred: { oil_bbl: 4059, gas_mscf: 2695, usd: 315879 },
      risk: { level: "High", why: "criticality B" }, ready: true, blockers: [], warnings: [], clashes: [], start: "2026-11-25T12:00:00Z" },
    { key: "shelve", label: "Shelve until later", detail: "Tue 22 Dec", available: true, hours: 724,
      by: "2026-12-22T16:00:00Z", deferred: { oil_bbl: 38668, gas_mscf: 25669, usd: 3009165 },
      risk: { level: "High", why: "criticality B" }, ready: true, blockers: [], warnings: [], clashes: [] },
    { key: "escalate", label: "Escalate to the ops lead", detail: "decides what happens next", available: true, hours: 12,
      by: "2026-11-23T00:00:00Z", deferred: { oil_bbl: 641, gas_mscf: 425, usd: 49876 },
      risk: { level: "Medium", why: "criticality B" }, ready: true, blockers: [], warnings: [], clashes: [], to: "role:ops_lead" },
  ],
  recommended: "dispatch", reason: "Waiting for the next visit defers about 4,100 bbl ($320,000) against about 210 bbl ($17,000) if it goes now; waiting leaves the risk high; nothing blocks it.",
  unknown: [], decided: null, ...extra,
});

for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`a case's options sit side by side with their cost, and the recommended one is one tap (P5.20, ${size})`, async () => {
    await page.setViewportSize(viewport);
    const chosen = [];
    let options = caseOptions();
    await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "20-K-2300B tripped", type: "machine_trip",
      state: "open", subjects: [], created_by: "agent:sre", created_at: "2026-11-22T12:00:00Z", events: [], processes: [],
      payload: { exception_id: 7 } } }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: options }));
    await page.route("**/exceptions/7/options/choose", (route) => {
      chosen.push(route.request().postDataJSON());
      options = caseOptions({ applies: false, why_not: "the field has it", options: [] });
      return route.fulfill({ json: { choice: { id: 1, chosen: "dispatch", recommended: "dispatch", accepted: true }, event: { id: 7, item_id: 21, stage: "field", state: "open" } } });
    });
    await page.goto(`${url}/#/cases/21`);
    await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "riley"));
    await page.reload();
    const card = page.getByLabel("Options");
    await card.getByText("Costing about 1,300 bbl/d, $100,000 a day").waitFor();
    for (const label of ["Dispatch now", "Ride along with the next visit", "Shelve until later", "Escalate to the ops lead"])
      await card.getByText(label, { exact: true }).first().waitFor();
    await card.getByText("about 4,100 bbl, $320,000 deferred").waitFor();  // estimates to two figures
    await card.getByText("Recommended", { exact: true }).waitFor();
    assert.equal(await page.getByText("Send to the field…").count(), 0, "the options dispatch it: no second Send to the field");
    // one primary button on the card: the recommended option's
    assert.deepEqual(await card.locator(".ui-button-primary").allTextContents(), ["Dispatch now"]);
    if (size === "phone") {
      const box = await card.getByRole("button", { name: "Dispatch now", exact: true }).boundingBox();
      assert.ok(box && box.height >= 44, `tap target ${box?.height}`);
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(width <= 390, `no sideways scroll (${width})`);
    }
    await card.getByRole("button", { name: "Dispatch now", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Dispatched to the operator queue, as recommended." }).waitFor();
    assert.deepEqual(chosen, [{ by: "riley", option: "dispatch" }]);
    await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
  });
}

// P5.29b (#1401): a message about a tag the field already has a case on says so and links that case, with no clash;
// a shelf that is not offered says why in words, never a word quoted from the title (tour E, E6, E14).
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.29b the case the field already has is linked, and a refused shelf says why in words (${size})`, async () => {
    await page.setViewportSize(viewport);
    const base = caseOptions();
    const options = caseOptions({
      field_case: { exception: 5, item_id: 1170, title: "25-XV-4021 position indicator flickers" },
      options: base.options.map((o) => (o.key === "shelve" ? { key: "shelve", label: "Shelve for 30 days", available: false,
        unavailable: "it is past or heading past a limit with about 210 bbl/d behind it" } : o)),
    });
    await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "25-XV-4021 flickers", type: "message",
      state: "open", subjects: [], created_by: "user:demo", created_at: "2026-11-26T01:00:00Z", events: [], processes: [],
      payload: { exception_id: 7 } } }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: options }));
    await page.goto(`${url}/#/cases/21`);
    const card = page.getByLabel("Options");
    await card.getByText("The field already has a case on it:").waitFor();
    const link = card.getByRole("link", { name: "25-XV-4021 position indicator flickers" });
    assert.match(await link.getAttribute("href") ?? "", /#\/cases\/1170$/);
    await card.getByText("Shelve for 30 days").waitFor();
    await card.getByText(": it is past or heading past a limit with about 210 bbl/d behind it").waitFor();
    assert.equal(await card.getByText(/“limits?”/).count(), 0);
    assert.equal(await card.getByText("clash", { exact: true }).count(), 0);
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= viewport.width, `no sideways scroll (${width})`);
  });
}

// P5.30b (#1409, tour F): Options follow the case. A brief that says keep on watch is recommended as Keep on watch,
// one tap (F3); "The field already has a case on it" offers Add to that job, which opens that job (F6); a ride-along
// on a work order nobody is named on says the planner adds it to the order (F5).
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.30b Keep on watch follows the brief, Add to that job opens the job, and a work order names its planner (${size})`, async () => {
    await page.setViewportSize(viewport);
    const chosen = [], joined = [];
    const base = caseOptions();
    let options = caseOptions({
      loss: null, if_it_trips: { oil_bbld: 20000, gas_mscfd: 0, usd_per_day: 1500000, wells: 177, basis: "behind it" },
      field_case: { exception: 5, item_id: 1170, title: "20-K-2200C seal gas check" },
      options: [...base.options.map((o) => (o.key === "window" ? { ...o, deferred: null, operator: "role:maintenance_planner",
        order: "SAP order 4000123" } : { ...o, deferred: null })),
      { key: "watch", label: "Keep on watch", detail: "no field work now; the case stays where it is", available: true,
        hours: null, by: null, deferred: null, risk: null, ready: true, blockers: [], warnings: [], clashes: [], unknown: [],
        proposed: true, basis: "the specialist brief proposes it" }],
      recommended: "watch", deciding: "brief",
      reason: "The specialist brief proposes keeping it on watch, and nothing is deferred while it is.",
    });
    await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "20-K-2200C to watch", type: "machine_health",
      state: "open", subjects: [], created_by: "agent:rotating", created_at: "2026-11-25T12:00:00Z", events: [], processes: [],
      payload: { exception_id: 7 } } }));
    await page.route("**/work/items/1170", (route) => route.fulfill({ json: { id: 1170, title: "20-K-2200C seal gas check",
      type: "message", state: "open", subjects: [], created_by: "user:demo", created_at: "2026-11-25T12:00:00Z", events: [],
      processes: [], payload: { exception_id: 5 } } }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: options }));
    await page.route("**/exceptions/7/options/choose", (route) => {
      const body = route.request().postDataJSON();
      chosen.push(body);
      return route.fulfill({ json: { choice: { id: 9, chosen: body.option, recommended: "watch", accepted: body.option === "watch" },
        event: { id: 7, item_id: 21, stage: "desk", state: "open" }, item: null } });
    });
    await page.route("**/exceptions/7/join", (route) => {
      joined.push(route.request().postDataJSON());
      return route.fulfill({ json: { event: { id: 7, item_id: 1170, joined_to: 5, state: "open" }, item: null } });
    });
    await page.goto(`${url}/#/cases/21`);
    await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "riley"));
    await page.reload();
    let card = page.getByLabel("Options");
    const watch = card.locator(".case-option.recommended");
    await watch.getByText("Keep on watch", { exact: true }).first().waitFor();
    await watch.getByText("The specialist brief proposes keeping it on watch", { exact: false }).waitFor();
    // nothing is sent: no time, deferral or risk of its own beside the others
    assert.equal(await watch.getByText(/^Done by/).count(), 0);
    assert.equal(await watch.getByText(/^Risk/).count(), 0);
    assert.deepEqual(await card.locator(".ui-button-primary").allTextContents(), ["Keep on watch"]);
    if (size === "phone") {
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(width <= 390, `no sideways scroll (${width})`);
    }
    await card.getByRole("button", { name: "Keep on watch", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Kept on watch, as recommended. The choice and why are on the case." }).waitFor();
    assert.deepEqual(chosen, [{ by: "riley", option: "watch" }]);

    // a ride-along on a work order nobody is named on goes to the planner, who adds it to the order
    options = { ...options, recommended: "window", reason: "The visit on Wed 25 Nov does it with nothing deferred while it waits." };
    await page.reload();
    card = page.getByLabel("Options");
    await card.getByRole("button", { name: "Add to the visit", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Sent to the maintenance planner queue to add to SAP order 4000123, as recommended." }).waitFor();
    assert.deepEqual(chosen[1], { by: "riley", option: "window" });

    // the field already has a case on it: Add to that job joins it and opens that job
    await page.reload();
    card = page.getByLabel("Options");
    await card.getByText("The field already has a case on it:").waitFor();
    await card.getByRole("button", { name: "Add to that job" }).click();
    await page.waitForURL(/#\/cases\/1170$/);
    assert.deepEqual(joined, [{ by: "riley", into: 5 }]);
    await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
  });
}

test("another option than the recommended one takes an optional why, which goes with the choice (P5.20, #1347)", async () => {
  const chosen = [];
  await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "20-K-2300B tripped", type: "machine_trip",
    state: "open", subjects: [], created_by: "agent:sre", created_at: "2026-11-22T12:00:00Z", events: [], processes: [],
    payload: { exception_id: 7 } } }));
  await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions() }));
  await page.route("**/exceptions/7/options/choose", (route) => {
    chosen.push(route.request().postDataJSON());
    return route.fulfill({ json: { choice: { id: 2, chosen: "window", recommended: "dispatch", accepted: false }, event: { id: 7, item_id: 21, stage: "desk", state: "open" } } });
  });
  await page.goto(`${url}/#/cases/21`);
  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "riley"));
  await page.reload();
  const card = page.getByLabel("Options");
  await card.getByRole("button", { name: "Add to the visit…" }).click();
  const go = card.getByRole("button", { name: "Add to the visit", exact: true });
  assert.equal(await go.isDisabled(), false, "nothing holds the button back");
  assert.equal(await go.getAttribute("title"), null, "no reason hidden in a hover tooltip");
  await card.getByLabel("Why (optional, kept on the case)").fill("crew already on OKJ-01 that day");
  await go.click();
  await page.getByRole("status").filter({ hasText: "Added to the visit for the operator queue. The choice and why are on the case." }).waitFor();
  assert.deepEqual(chosen, [{ by: "riley", option: "window", reason: "crew already on OKJ-01 that day" }]);
  await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
});

for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.28b a ride along says whose field step it is, and no risk word shows without a basis (${size})`, async () => {
    await page.setViewportSize(viewport);
    const chosen = [];
    const base = caseOptions();
    // no criticality on record: no risk on any option; the ride along goes to the visit's operator, sam
    const options = caseOptions({
      criticality: null, recommended: "window", reason: "The visit on Wed 25 Nov does it with nothing deferred while it waits.",
      options: base.options.map(({ risk, ...o }) => (o.key === "window" ? { ...o, operator: "sam" } : o)),
    });
    await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "20-K-2300B tripped", type: "machine_trip",
      state: "open", subjects: [], created_by: "agent:sre", created_at: "2026-11-22T12:00:00Z", events: [], processes: [],
      payload: { exception_id: 7 } } }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: options }));
    await page.route("**/exceptions/7/options/choose", (route) => {
      chosen.push(route.request().postDataJSON());
      return route.fulfill({ json: { choice: { id: 4, chosen: "window", recommended: "window", accepted: true },
        event: { id: 7, item_id: 21, stage: "field", state: "open" } } });
    });
    await page.goto(`${url}/#/cases/21`);
    await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "riley"));
    await page.reload();
    const card = page.getByLabel("Options");
    await card.getByText("Recommended", { exact: true }).waitFor();
    assert.equal(await card.getByText(/^Risk/).count(), 0, "no risk word without a basis");
    await card.getByRole("button", { name: "Add to the visit", exact: true }).click();
    await page.getByRole("status")
      .filter({ hasText: "Added to the visit for sam, as recommended. The choice and why are on the case." }).waitFor();
    assert.deepEqual(chosen, [{ by: "riley", option: "window" }]);
    if (size === "phone") {
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(width <= 390, `no sideways scroll (${width})`);
    }
    await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
  });
}

for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.26h after Escalate the case reads again once its workflow has moved on, and waits for its options to draw (${size})`, async () => {
    await page.setViewportSize(viewport);
    // the escalation is saved before the case's step reaches its new queue: the read made at once still shows the old one
    let chosen = 0, readsAfter = 0, optionsAnswered = false;
    const step = (role) => ({ id: 50, kind: "user", name: "Work the case", element: "work", role, assignee: null, process_id: 1,
      due_at: null, created_at: "2026-11-22T12:00:00Z" });
    const item = (role) => ({ id: 21, title: "20-K-2300B tripped", type: "machine_trip", state: "open", subjects: [],
      created_by: "agent:sre", created_at: "2026-11-22T12:00:00Z", events: [], payload: { exception_id: 7 },
      processes: [{ id: 1, process_key: "queue_item", state: "running", definition_id: 3, open: [step(role)] }] });
    await page.route("**/work/items/21", (route) => {
      if (chosen) readsAfter++;
      return route.fulfill({ json: item(chosen && readsAfter > 1 ? "engineer" : "ops_lead") });
    });
    await page.route("**/work/items/21/options", async (route) => {
      if (!optionsAnswered) await new Promise((r) => setTimeout(r, 600));
      optionsAnswered = true;
      return route.fulfill({ json: chosen ? caseOptions({ applies: false, why_not: "escalated", options: [] })
        : caseOptions({ recommended: "escalate", reason: "an engineer decides" }) });
    });
    await page.route("**/exceptions/7/options/choose", (route) => {
      chosen++;
      return route.fulfill({ json: { choice: { id: 3, chosen: "escalate", recommended: "escalate", accepted: true },
        event: { id: 7, item_id: 21, stage: "desk", state: "open" } } });
    });
    await page.goto(`${url}/#/cases/21`);
    await page.evaluate(() => { localStorage.setItem("fuzer.reviewer", "riley"); localStorage.clear(); localStorage.setItem("fuzer.reviewer", "riley"); });
    await page.reload();
    // nothing of the case moves under the reader: Waiting on and the options draw together, once the options answer
    const waiting = page.getByLabel("Next step");
    await page.getByLabel("Options").waitFor();
    assert.equal(await waiting.count(), 1, "Waiting on drew with the options, not before them");
    await waiting.getByText(/With .*ops lead/i).waitFor();
    await page.getByLabel("Options").getByRole("button", { name: "Escalate", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Escalated" }).waitFor();
    // the read made at once still has the old queue; the one after the workflow moved on shows where it went
    await waiting.getByText(/With .*engineer/i).waitFor({ timeout: 5000 });
    assert.equal(chosen, 1, "the escalation went once: only reads repeat");
    await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
  });
}

// P5.25d (#1347): a dispatch that is not ready and not recommended goes with one optional why box, its fields stay
// inside the option's card, and "Dispatched to …" shows in view on every width.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["iPad landscape", { width: 1194, height: 834 }],
  ["iPad portrait", { width: 834, height: 1194 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`dispatch now needs no hidden why, keeps its fields in its card and says where it went (#1347, ${size})`, async () => {
    await page.setViewportSize(viewport);
    const chosen = [];
    const blocked = caseOptions({ recommended: "escalate", reason: "It can't go now and waiting leaves the risk high: an engineer decides the way round.",
      options: caseOptions().options.map((o) => o.key === "dispatch"
        ? { ...o, ready: false, blockers: ["Spares: Rod packing set: 0 in stock, 2 needed; nothing on order"] } : o) });
    let options = blocked;
    await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "20-K-2300B tripped", type: "machine_trip",
      state: "open", subjects: [], created_by: "agent:sre", created_at: "2026-11-22T12:00:00Z", events: [], processes: [],
      payload: { exception_id: 7 } } }));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ops_lead"] },
      { name: "kai", display_name: "Kai Moana", roles: ["operator"], holding: 1 }] }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: options }));
    await page.route("**/exceptions/7/options/choose", async (route) => {
      chosen.push(route.request().postDataJSON());
      await new Promise((r) => setTimeout(r, 400));  // a slow server: the option says it is dispatching meanwhile
      options = caseOptions({ applies: false, why_not: "the field has it", stage: "field", options: [] });
      return route.fulfill({ json: { choice: { id: 3, chosen: "dispatch", recommended: "escalate", accepted: false }, event: { id: 7, item_id: 21, stage: "field", state: "open" } } });
    });
    await page.goto(`${url}/#/cases/21`);
    await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "riley"));
    await page.reload();
    const card = page.getByLabel("Options");
    const option = card.locator(".case-option").filter({ hasText: "Dispatch now" });
    await option.getByRole("button", { name: "Dispatch now…" }).click();
    const form = option.locator(".case-option-form");
    await form.getByLabel("Send to").selectOption("kai");
    await form.getByLabel("What to check or do (they see this)").fill("Walk down PTW-30015 isolations before the valve is touched");
    assert.equal(await form.locator("input, select").count(), 5, "who, what, when, priority and one why");
    assert.equal(await form.getByText("Why", { exact: false }).count(), 1, "one why box");
    const edge = await option.boundingBox();
    for (const box of await form.locator("input, select, .ui-button").evaluateAll((els) => els.map((e) => {
      const r = e.getBoundingClientRect(); return { left: r.left, right: r.right };
    }))) assert.ok(box.left >= edge.x - 1 && box.right <= edge.x + edge.width + 1, `a field runs out of its card (${JSON.stringify(box)} in ${edge.x}+${edge.width})`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
    const go = form.getByRole("button", { name: "Dispatch now", exact: true });
    assert.equal(await go.isDisabled(), false, "not ready, not recommended, no why: it still goes");
    assert.equal(await go.getAttribute("title"), null);
    await go.click();
    await option.getByRole("status").filter({ hasText: "Dispatching…" }).waitFor();
    const done = page.getByRole("status").filter({ hasText: "Dispatched to Kai Moana. The choice and why are on the case." });
    await done.waitFor();
    const box = await done.boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height, `the confirmation is in view (${box?.y})`);
    assert.deepEqual(chosen, [{ by: "riley", option: "dispatch", to: "kai", ask: "Walk down PTW-30015 isolations before the valve is touched" }]);
    await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
  });
}

// P5.27c (#1381): the ops lead reading a job that waits on a gas test and a permit is not offered "Escalate to the ops
// lead, Recommended": escalating is closed, nothing is recommended, and the one line says the blocker is theirs.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`options never escalate to whoever reads them (#1381, ${size})`, async () => {
    await page.setViewportSize(viewport);
    const blocker = "Field: waits on a gas test and a permit, from sam's report";
    const options = caseOptions({ recommended: null, reason: `It can't go now (${blocker}): clear that, then dispatch it.`,
      options: caseOptions().options.map((o) => o.key === "dispatch" ? { ...o, ready: false, blockers: [blocker] }
        : o.key === "escalate" ? { key: "escalate", label: "Escalate", available: false, unavailable: "it would come back to you" } : o) });
    await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "Gas detector at 65-HCV-1004", type: "round_finding",
      state: "open", subjects: [], created_by: "alex", created_at: "2026-11-22T12:00:00Z", events: [], processes: [],
      payload: { exception_id: 7 } } }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: options }));
    await page.goto(`${url}/#/cases/21`);
    const card = page.getByLabel("Options");
    await card.getByText("clear that, then dispatch it.").waitFor();
    assert.equal(await card.getByText("Recommended", { exact: true }).count(), 0, "nothing recommended");
    await card.getByText("it would come back to you").waitFor();
    assert.equal(await card.getByRole("button", { name: /Escalate/ }).count(), 0, "no escalate button");
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(width <= viewport.width, `no sideways scroll (${width})`);
  });
}

// P5.25d (#1347): once the field has reported it done, the case offers no dispatch, and no cost beside Close out.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`a case the field reported done shows no options and no second send (#1347, ${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "Small drip from the drain valve", type: "field_report",
      state: "open", subjects: [], created_by: "sam", created_at: "2026-11-22T12:00:00Z", events: [], processes: [],
      payload: { exception_id: 7 } } }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions({ applies: false, stage: "back",
      why_not: "the field reported it done: close it out", options: [] }) }));
    await page.goto(`${url}/#/cases/21`);
    await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "riley"));
    await page.reload();
    await page.getByRole("heading", { name: "Small drip from the drain valve" }).waitFor();
    await page.getByLabel("Next step").waitFor();
    assert.equal(await page.getByLabel("Options").count(), 0);
    assert.equal(await page.getByText("Dispatch now").count(), 0);
    assert.equal(await page.getByText("Send to the field…").count(), 0);
    await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
  });
}
test("an option whose parts can't be checked says unknown and why, not ready (P6.6)", async () => {
  const said = "Parts readiness unknown: no stock source.";
  const opts = caseOptions();
  opts.options = opts.options.map((o) => o.key === "dispatch" ? { ...o, unknown: [said] } : o);
  await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "20-K-2300B tripped", type: "machine_trip",
    state: "open", subjects: [], created_by: "agent:sre", created_at: "2026-11-22T12:00:00Z", events: [], processes: [],
    payload: { exception_id: 7 } } }));
  await page.route("**/work/items/21/options", (route) => route.fulfill({ json: opts }));
  await page.goto(`${url}/#/cases/21`);
  const dispatch = page.getByLabel("Options").locator(".case-option").filter({ hasText: "Dispatch now" }).first();
  await dispatch.getByText(said, { exact: true }).waitFor();
  await dispatch.getByText("unknown", { exact: true }).waitFor();
  assert.equal(await dispatch.getByText("ready", { exact: true }).count(), 0);
});

test("an event to dispatch opens its options from its row on All work (P5.20)", async () => {
  const row = { id: 7, type: "machine_trip", key: "K-2300B", title: "20-K-2300B tripped", source: "sre", state: "open",
    priority: 0.9, value_usd: null, subjects: [], unmatched: [], item_id: null, case_state: null, assignee: null, role: null,
    raised_count: 1, first_seen: "2026-11-22T12:00:00Z", last_seen: "2026-11-22T12:00:00Z", stage: "dispatch" };
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [row] }));
  const none = caseOptions().options.map((o) => o.key === "window"
    ? { key: "window", label: "Ride along with the next visit", available: false, unavailable: "nothing scheduled on its area or assets in the next 21 days" } : o);
  await page.route("**/exceptions/7/options", (route) => route.fulfill({ json: caseOptions({ item_id: null, stage: "dispatch", options: none }) }));
  await page.goto(`${url}/#/exceptions?list=open`);
  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "riley"));
  await page.reload();
  await page.getByText("20-K-2300B tripped").first().waitFor();
  await page.getByRole("button", { name: "Options", exact: true }).click();
  // an option that can't be taken is a line under the others, not an empty tile
  await page.getByLabel("Options").getByText(": nothing scheduled on its area or assets in the next 21 days").waitFor();
  assert.equal(await page.locator(".case-option").count(), 3);
  await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
});

test("how often the recommended option is taken shows per work type (P5.20)", async () => {
  await page.route("**/work/performance", (route) => route.fulfill({ json: { queues: [], types: [], compliance: null, rounds: [] } }));
  await page.route("**/options/acceptance*", (route) => route.fulfill({ json: { days: 90, decided: 4, accepted: 3, rate: 0.75,
    types: [{ type: "machine_trip", label: "Compressor trip", decided: 4, accepted: 3, rate: 0.75, chosen: { dispatch: 3, window: 1 } }] } }));
  await page.goto(`${url}/#/performance?by=type`);
  const card = page.locator(".card").filter({ hasText: "Recommended options taken" });
  await card.getByText("75% of 4 choices, last 90 days").waitFor();
  await card.getByText("Compressor trip").waitFor();
  await card.getByText("dispatch now 3, next visit 1").waitFor();
});

test("a standing condition is shelved with a reason and an expiry, and shows as shelved (P3.5c)", async () => {
  const row = (extra = {}) => ({ id: 5, type: "machine_health", key: "K-1", title: "Seal weeping", source: "screen", state: "open",
    priority: null, value_usd: null, subjects: [], unmatched: [], item_id: null, case_state: null, assignee: null, role: null,
    raised_count: 1, first_seen: "2026-11-01T00:00:00Z", last_seen: "2026-11-01T00:00:00Z", ...extra });
  let rows = [row()];
  const shelved = [];
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: rows }));
  await page.route("**/exceptions/5/shelve", (route) => {
    const body = route.request().postDataJSON();
    shelved.push(body);
    rows = [row({ shelved_until: "2099-01-01T23:59:00Z", shelved_by: body.by, shelved_reason: body.reason })];
    return route.fulfill({ json: rows[0] });
  });
  await page.goto(`${url}/#/exceptions?list=open`);
  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "pat"));
  await page.reload();
  await page.getByText("Seal weeping").waitFor();
  await page.getByRole("button", { name: "More", exact: true }).click();  // Plan and Shelve sit behind More (#1070)
  await page.getByRole("button", { name: "Shelve until a date" }).click();
  const shelve = page.getByRole("button", { name: "Shelve", exact: true });
  assert.equal(await shelve.isDisabled(), true);
  await page.getByLabel("Shelve until").fill("2099-01-01");
  await page.getByLabel("Why it can wait").fill("Repair at the next outage");
  await shelve.click();
  await page.getByRole("button", { name: "Back on the list" }).waitFor();
  await page.getByText("Repair at the next outage", { exact: false }).waitFor();
  assert.deepEqual(shelved, [{ by: "pat", reason: "Repair at the next outage", until: "2099-01-01T23:59:00Z" }]);
  await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
});

test("Metrics lists every registered KPI with its value and drills by a grain to its records (P7.1b)", async () => {
  const decl = { key: "context.completeness", label: "Asset context completeness", group: "Context", unit: "%",
    definition: "Of what an asset's class usually has, the share it has.", formula: "mean over assets", standard: null,
    grains: ["area", "class"], period: "now", better: "higher", records: "assets", dated: false };
  await page.route("**/metrics", route => route.fulfill({ json: [decl] }));
  await page.route("**/metrics/context.completeness*", route => {
    const grain = new URL(route.request().url()).searchParams.get("grain");
    return route.fulfill({ json: { ...decl, value: 71.4, as_of: null, note: null, grain, refs: ["E-1"],
      rows: grain ? [{ key: "B1", label: "Train B1", value: 64.2, refs: ["E-1", "E-2"] }] : [] } });
  });
  await page.goto(`${url}/#/metrics`);
  await page.getByRole("heading", { name: "Metrics" }).waitFor();
  await page.getByText("71.4%").waitFor();
  await page.getByRole("link", { name: "area" }).click();
  await page.getByRole("heading", { name: "Asset context completeness" }).waitFor();
  await page.getByRole("cell", { name: "Train B1" }).waitFor();
  await page.getByRole("button", { name: "2 records" }).click();
  assert.equal(await page.getByRole("link", { name: "E-2" }).getAttribute("href"), "#/e/E-2");
});

test("All work counts what planned work and shutdowns held back (P3.5b)", async () => {
  await page.route("**/exceptions/suppressed", route => route.fulfill({ json: { findings: 1, raised: 3,
    windows: [{ kind: "shutdown", id: 4, reason: "Train B1 shutdown", start_at: "2026-11-10T00:00:00Z",
      end_at: "2026-11-14T00:00:00Z", created_by: "sap", raised: 3, findings: 1 }],
    items: [{ id: 1, type: "machine_trip", key: "B1@1", title: "Train B1 tripped", source: "trips", subjects: [],
      value_usd: null, window_kind: "shutdown", window_id: 4, reason: "Train B1 shutdown", raised: 3,
      first_seen: "2026-11-11T03:20:00Z", last_seen: "2026-11-11T05:20:00Z" }] } }));
  await page.goto(`${url}/#/exceptions?list=open`);
  await page.getByRole("heading", { name: "Suppressed: 1 finding, raised 3 times" }).waitFor();
  await page.getByText("Train B1 shutdown", { exact: false }).first().waitFor();
  await page.getByRole("button", { name: "What was held back" }).click();
  await page.getByRole("cell", { name: "Train B1 tripped" }).waitFor();
});

test("a case shows the alarms and operator log entries around its event (P3.5a)", async () => {
  await page.route("**/work/items/8", route => route.fulfill({ json: { id: 8, title: "Train B1 tripped", type: "machine_trip",
    state: "open", subjects: [], created_by: "trips", created_at: "2026-11-11T03:20:00Z", events: [], processes: [] } }));
  await page.route("**/work/items/8/around", route => route.fulfill({ json: {
    window: { start: "2026-11-10T23:10", end: "2026-11-11T09:10" },
    alarms: [{ point_id: "fz-timeseries-1", point: "KRGP:B1.VT2003.PV", type: "hihi", level: "1", limit: 11.2, peak: 11.956,
      start: "2026-11-11T02:55", end: "2026-11-11T03:10" }],
    log: [{ id: "fz-log_entry-1", at: "2026-11-11 03:12", author: "Control Room Operator",
      text: "B1-K-2001 tripped on high vibration (B1-VT-2003). Sales gas to zero." }],
    basis: "Alarms on points of the assets this event is on" } }));
  await page.goto(`${url}/#/cases/8`);
  await page.getByRole("heading", { name: "Around the event" }).waitFor();
  await page.getByRole("link", { name: "KRGP:B1.VT2003.PV" }).waitFor();
  await page.getByText("High-high", { exact: true }).waitFor();
  await page.getByRole("link", { name: /tripped on high vibration/ }).waitFor();
});

test("a case leads its evidence with the safeguards bypassed and the open changes on its system (P3.9b)", async () => {
  await page.route("**/work/items/9", route => route.fulfill({ json: { id: 9, title: "Train B1 tripped", type: "machine_trip",
    state: "open", subjects: [], created_by: "trips", created_at: "2026-11-11T03:20:00Z", events: [], processes: [] } }));
  await page.route("**/work/items/9/safeguards", route => route.fulfill({ json: {
    bypasses: [{ id: "fz-bypass-1", label: "BYP-KR-031", safeguard: "SG-KR-003", function: "Suction scrubber high-high level trip",
      action: "Trips the compressor", state: "active", bypassed_from: "2026-11-09T08:00", expires: "2026-11-11T20:00",
      reason: "B1-LT-2005 reading high after calibration", authorised_by: "Shift supervisor", moc: "",
      protects: ["fz-tag-2"], protects_labels: ["B1-V-2005"], acts_on: ["fz-tag-3"], acts_on_labels: ["B1-LT-2005"],
      overdue: true, overdue_hours: 14.5, say: "" }],
    changes: [{ id: "fz-change-1", label: "MOC-KR-0138", title: "Raise the discharge temperature high alarm", change_type: "limit",
      state: "implemented", opened: "2026-10-03T09:00", closes: "2027-01-01T17:00", about: ["fz-tag-4"], about_labels: ["B1-TT-2002"] }],
    basis: "Bypasses in place now" } }));
  await page.goto(`${url}/#/cases/9`);
  const banner = page.getByRole("region", { name: "Safeguards and changes" });
  await banner.getByText("A safeguard is bypassed on this system").waitFor();
  await banner.getByRole("link", { name: "BYP-KR-031" }).waitFor();
  await banner.getByRole("link", { name: "B1-V-2005" }).waitFor();
  await banner.getByText(/overdue since/).waitFor();
  await banner.getByText("no change record", { exact: false }).waitFor();
  await banner.getByRole("link", { name: "MOC-KR-0138" }).waitFor();
});

test("a case says why it stopped for a person, and Settings shows the gate policy (#622)", async () => {
  await page.route("**/work/items/8", route => route.fulfill({ json: { id: 8, title: "Alarm on P-101", type: "false_alarm",
    state: "open", subjects: [], created_by: "agent:sre", created_at: "2026-11-12T06:00:00Z", events: [], processes: [] } }));
  await page.route("**/work/items/8/gates", route => route.fulfill({ json: [
    { id: 1, kind: "auto_close", actor: "agent:sre", confidence: 0.7, threshold: 0.95, criticality: "C", could_not_check: [],
      fired: true, reason: "An automatic close as duplicate or false alarm stopped for a person: its confidence 70% is below the 95% needed on a C-criticality asset.",
      at: "2026-11-12T06:01:00Z" }] }));
  await page.goto(`${url}/#/cases/8`);
  await page.getByRole("heading", { name: "Gates" }).waitFor();
  await page.getByText("Stopped for a person", { exact: true }).waitFor();
  await page.getByText("its confidence 70% is below the 95% needed", { exact: false }).waitFor();

  const set = [];
  let policy = { fixed: [{ kind: "field_dispatch", label: "Dispatching people to the field" }], safety_case_types: ["iow_breach"],
    confidence: [{ kind: "auto_close", label: "An automatic close as duplicate or false alarm", default: 0.95,
      by_criticality: { A: null }, updated_by: null, updated_at: null }] };
  await page.route("**/settings/gates", route => route.fulfill({ json: policy }));
  await page.route("**/settings/gates/auto_close", route => {
    const body = route.request().postDataJSON();
    set.push(body);
    policy = { ...policy, confidence: [{ ...policy.confidence[0], default: body.default, updated_by: body.by }] };
    return route.fulfill({ json: policy.confidence[0] });
  });
  await page.goto(`${url}/#/settings`);
  await page.getByRole("heading", { name: "Human gates" }).waitFor();
  await page.getByText("dispatching people to the field", { exact: false }).waitFor();
  const row = page.getByRole("row").filter({ hasText: "An automatic close" });
  await row.getByText("always a person", { exact: true }).waitFor();
  await row.getByRole("button", { name: "Change" }).click();
  await row.getByLabel(/Goes ahead at/).fill("97");
  await row.getByRole("button", { name: "Save" }).click();
  await row.getByText("97%", { exact: true }).waitFor();
  assert.equal(set[0].default, 0.97);
  assert.deepEqual(set[0].by_criticality, {});
});

test("a write-back waits on the case for a named approver and then for its batch (#636)", async () => {
  await page.route("**/work/items/9", route => route.fulfill({ json: { id: 9, title: "Write back to SAP 10004002", type: "writeback",
    state: "open", subjects: [], created_by: "agent:maintenance", created_at: "2026-11-12T06:00:00Z", events: [], processes: [] } }));
  let row = { id: 21, system: "sap", kind: "notification", record: "10004002", action: "complete", payload: { text: "Gland repacked" },
    state: "awaiting_approval", drafted_by: "agent:maintenance", drafted_at: "2026-11-12T06:00:00Z", approver_role: "maintenance_planner",
    item_id: 9, source_ref: null, approved_by: null, approved_at: null, due_at: null, sent_at: null, confirmed_at: null, error: null,
    reason: null };
  const approvals = [];
  await page.route(/\/writebacks\?/, route => route.fulfill({ json: [row] }));
  await page.route(/\/writebacks\/21$/, route => route.fulfill({ json: { ...row, label: "Notification",
    approvers: ["maintenance_planner", "ops_lead"], cadence: "in the next 15-minute batch", adapter: "export",
    history: [{ id: 1, state: "awaiting_approval", by: "agent:maintenance", note: null, at: "2026-11-12T06:00:00Z" }] } }));
  await page.route(/\/writebacks\/21\/approve$/, route => {
    approvals.push(route.request().postDataJSON());
    row = { ...row, state: "approved", approved_by: "pat", due_at: "2026-11-12T06:15:00Z" };
    return route.fulfill({ json: row });
  });
  await page.goto(`${url}/#/cases/9`);
  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "pat"));
  await page.reload();
  await page.getByRole("heading", { name: "Notification for SAP 10004002" }).waitFor();
  await page.getByText("waiting for approval", { exact: true }).waitFor();
  await page.getByText("then sent in the next 15-minute batch", { exact: false }).waitFor();
  await page.getByLabel("Change to write").fill("Gland repacked; no leak");
  await page.getByRole("button", { name: "Approve for SAP" }).click();
  await page.getByText("approved, waiting for its batch", { exact: true }).waitFor();
  assert.equal(approvals[0].by, "pat");
  assert.equal(approvals[0].payload.text, "Gland repacked; no leak");
  assert.equal(await page.getByRole("button", { name: "Approve for SAP" }).count(), 0);
  await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
});

test("Ask says up front when no AI provider is configured, without calling one (#404)", async () => {
  const posts = [];
  page.on("request", (request) => { if (request.method() !== "GET") posts.push(request.url()); });
  await page.route("**/assistant/agents", route => route.fulfill({ json: { agents: [], unavailable: [], provider: "anthropic", provider_configured: false } }));
  await page.goto(`${url}/#/ask`);
  const note = page.getByRole("note").filter({ hasText: "No AI provider is configured." });
  await note.waitFor();
  assert.equal(await note.getByRole("link", { name: "application settings" }).count(), 1);
  assert.deepEqual(posts, []);
});

test("Ask opened from a case names it, links back and sends it only with the first question (P4.5a)", async () => {
  await page.route("**/assistant/agents", route => route.fulfill({ json: { agents: [], unavailable: [], provider: "anthropic", provider_configured: true } }));
  await page.route("**/assistant/context?*", route => route.fulfill({ json: { item_id: 9, subject: "fz-p-1",
    label: "case 9: Pump vibration rising", text: "This conversation is about case 9" } }));
  const asked = [];
  await page.route("**/assistant/ask", route => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { job_id: `j${asked.length}`, conversation_id: "c1" } });
  });
  await page.route("**/assistant/jobs/*", route => route.fulfill({ json: { id: "j", conversation_id: "c1", question: "q",
    status: "done", answer: "Looks like the coupling.", steps: [], model_calls: 1, seconds: 1,
    usage: { cost_usd: 0.01, models: {}, model_calls: 1 } } }));
  await page.goto(`${url}/#/ask?case=9`);
  const about = page.getByRole("note").filter({ hasText: "Asking about" });
  await about.waitFor();
  assert.equal(await about.getByRole("link", { name: "case 9: Pump vibration rising" }).getAttribute("href"), "#/cases/9");
  const box = page.getByRole("textbox", { name: "Question for the operations assistant" });
  assert.equal(await box.getAttribute("placeholder"), "Ask about case 9: Pump vibration rising…");
  await box.fill("Is it the bearing?");
  await box.press("Enter");
  await page.getByText("Looks like the coupling.").waitFor();
  // P4.5b: one action puts the answer and its charts on the case
  const attached = [];
  await page.route("**/assistant/answers/*/attach", route => {
    attached.push({ url: route.request().url(), body: route.request().postDataJSON() });
    return route.fulfill({ json: { item_id: 9, figures: [] } });
  });
  await page.getByRole("button", { name: "Attach to case 9", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Attached to case 9" }).waitFor();
  assert.equal(attached.length, 1);
  assert.equal(attached[0].body.item_id, 9);
  assert.match(attached[0].url, /\/assistant\/answers\/j\/attach$/);
  await box.fill("And the seal?");
  await Promise.all([page.waitForRequest("**/assistant/ask"), box.press("Enter")]);
  assert.equal(asked[0].case_id, 9);
  assert.equal(asked[0].question, "Is it the bearing?");
  assert.equal(asked[1].case_id, undefined, "a follow-up has the case in its conversation already");
  assert.equal(asked[1].conversation_id, "c1");
});

test("the Work badge says what it counts and the Cases filters are labelled (#397, #409)", async () => {
  await context.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  await page.route("**/work/inbox?*", route => route.fulfill({ json: { person: "ana", roles: ["engineer"], mine: [], queue: [],
    counts: { mine: { total: 1 }, queue: { total: 0 } } } }));
  // the badge is the List's Waiting on me, counted by the server (red team #4)
  await page.route("**/work/counts?*", route => route.fulfill({ json: { open: 3, overdue: 0,
    stages: { dispatch: 0, planned: 0, field: 0, back: 0, desk: 3 }, waiting_on_you: { total: 1, overdue: 0, to_dispatch: 0 } } }));
  await page.route("**/stats", route => route.fulfill({ json: { facility: "OKAN", pack: "okan", records: 1, entities: {}, edges: 0,
    open_reviews: { match: 14 }, rebuild: {} } }));
  await page.goto(`${url}/#/cases`);
  const badge = page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /^Work/ }).locator(".count");
  await page.waitForFunction(() => document.querySelector("nav[aria-label=Main] .count")?.getAttribute("title")
    === "1 item waiting on you");
  assert.equal(await badge.locator("[aria-hidden=true]").innerText(), "1", "a data question is counted in the steward's queue, not again");
  // Under All work the shared filter bar labels them (#502).
  await page.getByRole("combobox", { name: "Held by", exact: true }).waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Kind of work", exact: true }).count(), 1);
  assert.equal(await page.getByRole("option", { name: "Anyone", exact: true }).count(), 1);
});

// P5.25b (#1345): one My work, and the Work tab lands on it, for every role on a phone and on a desk.
for (const [name, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  test(`the Work tab opens My work for every role (P5.25b, ${name})`, async () => {
    await page.route("**/work/counts?*", route => route.fulfill({ json: { open: 3, overdue: 0,
      stages: { dispatch: 0, planned: 0, field: 0, back: 0, desk: 3 }, waiting_on_you: { total: 7, overdue: 0, to_dispatch: 0 } } }));
    await page.setViewportSize({ width, height });
    for (const [who, roles] of [["fred", ["operator"]], ["ann", ["ops_lead", "operator"]], ["ana", ["engineer"]]]) {
      await page.evaluate((p) => localStorage.setItem("fuzer.reviewer", p), who).catch(() => undefined);
      await context.addInitScript((p) => localStorage.setItem("fuzer.reviewer", p), who);
      await page.unroute("**/work/inbox?*");
      await page.route("**/work/inbox?*", route => route.fulfill({ json: { person: who, roles, mine: [], queue: [],
        counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
      await page.goto(`${url}/#/reports`);
      const work = width < 900
        ? page.getByRole("navigation", { name: "Quick" }).getByRole("link", { name: /^Work, 7 items waiting on you/ })
        : page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /^Work/ });
      await work.click();
      await page.waitForURL(/#\/inbox$/);
      await page.getByRole("heading", { level: 1, name: "My work" }).waitFor();
      assert.match(page.url(), /#\/inbox$/, `${who} stays on My work`);
      // My work, List and Board are Work's tabs, My work the current one (a phone has no Board)
      const tabs = page.getByRole("navigation", { name: "Work pages", exact: true });
      await tabs.getByRole("link", { name: "My work" }).and(page.locator('[aria-current="page"]')).waitFor();
      await tabs.getByRole("link", { name: "List" }).waitFor();
    }
    // the demo account acting as every role (tour B, finding 2): My work as well, from Tower and from a case
    await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true, user: {
      id: "demo", actor: "user:demo", display_name: "Demo account", roles: ["operator", "ops_lead", "engineer", "data_steward"],
      permissions: ["operate", "read"], inspect: true, owner: false, acting_here: [] } } }));
    await page.unroute("**/work/inbox?*");
    await page.route("**/work/inbox?*", route => route.fulfill({ json: { person: "user:demo",
      roles: ["operator", "ops_lead", "engineer", "data_steward"], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
    for (const from of ["/", "/list"]) {
      await page.goto(`${url}/#${from}`);
      const work = width < 900
        ? page.getByRole("navigation", { name: "Quick" }).getByRole("link", { name: /^Work/ })
        : page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /^Work/ });
      await work.click();
      await page.waitForURL(/#\/inbox$/);
      await page.getByRole("heading", { level: 1, name: "My work" }).waitFor();
    }
    await page.unroute("**/auth/me");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// #1372: a case's history says a repeated entry once, with how many times, and on a phone the title folded into the
// top bar never runs over Back or the account (tour A finding 22).
const longCase = { id: 71, title: "Glycol contactor 20-V-2401 needs action: differential pressure high across the tower",
  type: "upset", state: "open", subjects: [], created_by: "agent:sre", created_at: "2026-11-09T09:00:00Z", processes: [],
  events: [
    { id: 1, kind: "created", actor: "agent:sre", element: null, data: {}, at: "2026-11-09T09:00:00Z" },
    { id: 4, kind: "item_changed", actor: "riley", element: null, count: 3, at: "2026-11-09T12:00:00Z",
      data: { due: { from: "2026-11-10T09:00:00Z", to: "2026-11-11T09:00:00Z" }, reason: "Triaged: not urgent" } },
    { id: 5, kind: "handed_off", actor: "riley", element: "field_check", at: "2026-11-09T13:00:00Z",
      data: { from: "role:operator", to: "role:operator", reason: "check the seal too" } },
  ] };
for (const [name, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  test(`a case's history says a repeat once, and its title folds clear of Back (#1372, ${name})`, async () => {
    await page.route("**/work/items/71", (route) => route.fulfill({ json: longCase }));
    await page.setViewportSize({ width, height });
    await page.goto(`${url}/?ios=1#/cases/71`);
    const history = page.locator(".timeline");
    await history.getByText("(3 times)", { exact: true }).waitFor();
    assert.equal(await history.locator("li").count(), 3);
    await history.getByText(/sent Field check again to the operator queue/).waitFor();
    assert.equal(await history.getByText("from the operator queue to the operator queue", { exact: false }).count(), 0);
    if (width < 900) {
      await page.evaluate(() => {
        const pad = document.createElement("div");
        pad.style.height = "3000px";
        document.querySelector("main").append(pad);
        window.scrollTo(0, 800);
      });
      await page.waitForFunction(() => document.documentElement.classList.contains("ios-folded"));
      const box = (sel) => page.locator(sel).first().evaluate((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right }; });
      const title = await box(".topbar-title"), back = await box(".topbar .back-button"), account = await box(".topbar .account-button");
      assert.ok(title.right - title.left > 60, `the title has room (${JSON.stringify(title)})`);
      assert.ok(title.left >= back.right, `title ${JSON.stringify(title)} clear of Back ${JSON.stringify(back)}`);
      assert.ok(title.right <= account.left, `title ${JSON.stringify(title)} clear of the account ${JSON.stringify(account)}`);
      // a wider right side (a sync note, Share) narrows the title on both sides, so it still stays clear of Back
      await page.evaluate(() => {
        const note = document.createElement("span");
        note.className = "wide-note";
        note.style.cssText = "display:inline-block;width:110px;height:10px";
        document.querySelector(".topbar-end").prepend(note);
        window.scrollTo(0, 810);
      });
      await page.waitForFunction(() => {
        const t = document.querySelector(".topbar-title").getBoundingClientRect(), n = document.querySelector(".wide-note").getBoundingClientRect();
        return t.right <= n.left;
      });
      const narrowed = await box(".topbar-title");
      assert.ok(narrowed.left >= (await box(".topbar .back-button")).right, `title ${JSON.stringify(narrowed)} clear of Back`);
      await page.evaluate(() => document.querySelector(".wide-note").remove());
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

test("Core consistency Sources uses keyboard links, UTC ingestion times and explicit unknown state", async () => {
  await page.route("**/sources/datasets/sap_equipment", route => route.fulfill({ status: 503, json: { detail: "Dataset unavailable" } }));
  await page.route("**/sources/catalog", route => route.fulfill({ json: {
    systems: [{ id: 1, name: "sap", enabled: true, connections: [], datasets: [
      { name: "sap_equipment", record_type: "equipment", present: true, status: "active", health: null,
        last_run: null, rows: null, loaded_at: null },
      { name: "sap_floc", record_type: "floc", present: true, status: "active",
        health: { state: "failed", problems: ["read interrupted"] }, last_run: "failed", rows: 0,
        loaded_at: "2026-11-06T14:00:00+02:00" },
      { name: "legacy_export", record_type: "row", present: true, status: "active", health: null,
        last_run: null, rows: 1, loaded_at: "2024-03-14T03:20:00" },
    ] }], types: { connections: {} },
  } }));
  await page.goto(`${url}/#/sources`);
  const table = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Last ingested (not event date)", exact: true }) });
  await table.getByText("Health unknown", { exact: true }).first().waitFor();
  await table.getByText("Time unknown", { exact: true }).waitFor();
  await table.getByText(/^Nov 6(, 2026)?, 12:00 PM$/).waitFor();
  await table.getByText("Mar 14, 2024, 3:20 AM plant time", { exact: true }).waitFor();
  // the how-to lives in the docs, so the table is on the first screen (#415)
  assert.equal(await page.locator("details, summary").count(), 0);
  assert.equal(await table.getByText("failed", { exact: true }).first().getAttribute("class").then(c => c.includes("ui-badge-danger")), true);
  const dataset = table.getByRole("link", { name: "sap_equipment", exact: true });
  await dataset.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("alert").waitFor();
  await page.getByRole("link", { name: "Return to Sources", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Try again", exact: true }).count(), 1);
});

test("Core consistency asset failure has retry and Explore exit without replacing provenance", async () => {
  let failed = true;
  await page.route("**/entities/asset-consistency/map", route => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/entities/asset-consistency", route => route.fulfill(failed
    ? { status: 503, json: { detail: "Record unavailable" } }
    : { json: { fuzer_id: "asset-consistency", kind: "log_entry", label: "Historical evidence",
      golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.goto(`${url}/#/e/asset-consistency`);
  await page.getByRole("link", { name: "Return to Explore", exact: true }).waitFor();
  failed = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByRole("heading", { name: "Historical evidence", exact: true }).waitFor();
  assert.match(await page.getByRole("main").innerText(), /No direct source records are linked/);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.locator(".entity .grid").evaluate(e => getComputedStyle(e).gridTemplateColumns.split(" ").length), 1);
});

test("Core consistency Jobs preserves metadata units, missing outcomes and actionable failures", async () => {
  let failed = true;
  await page.route("**/jobs", route => route.fulfill({ json: {
    available: true, dagster: { reachable: false, url: "http://scheduler.invalid" },
    scheduler: { running: true, last_heartbeat: null }, health: { level: "ok", summary: "Scheduler observed" },
    jobs: [{ name: "refresh_all", triggers: [], recent_runs: [],
      last_run: { run_id: "consistency", status: "FAILURE", start: null, end: null, seconds: null } }],
    checks: [], sensors: [], claude: null,
  } }));
  await page.route("**/jobs/runs/consistency", route => route.fulfill(failed
    ? { status: 503, json: { detail: "Run unavailable" } }
    : { json: { run_id: "consistency", job: "refresh_all", status: "FAILURE", trigger: "manual", start: null,
      seconds: 0.5, tags: {}, errors: [{ step: "sap_equipment", kind: "failure", message: "Read failed" }],
      assets: [{ asset: "optional_export", time: "2026-11-06T14:00:00+02:00",
        metadata: { missing: true, loaded: false, seconds: 0.5 } }], log_tail: [] } }));
  await page.goto(`${url}/#/jobs`);
  await page.getByRole("link", { name: "Inspect refresh_all last run", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("link", { name: "Return to Jobs", exact: true }).waitFor();
  failed = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByText("some earlier steps may have completed", { exact: false }).waitFor();
  await page.getByText("Scheduler start: Time unknown", { exact: false }).waitFor();
  await page.getByText(/^Scheduler observation: Nov 6(, 2026)?, 12:00 PM$/).waitFor();
  assert.equal(await page.locator(".ui-badge-danger").first().evaluate(e => {
    const probe = document.createElement("span");
    probe.style.color = "var(--danger)";
    document.body.append(probe);
    const matches = getComputedStyle(e).color === getComputedStyle(probe).color;
    probe.remove();
    return matches;
  }), true, "Shared badge tone must not be overridden by legacy badge styles");
  assert.equal(await page.getByRole("cell", { name: "0.5", exact: true }).count(), 1);
  assert.equal(await page.getByText("50.0%", { exact: true }).count(), 0);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (process.env.FUZER_REVIEW_DIR) await page.screenshot({ path: `${process.env.FUZER_REVIEW_DIR}/consistency-jobs-${width}.png`, fullPage: true });
  }
});

test("Jobs shows each detector tier's detectors, runs, time and findings (P3.2)", async () => {
  await page.route("**/jobs", route => route.fulfill({ json: {
    available: true, dagster: { reachable: false, url: "http://scheduler.invalid" },
    scheduler: { running: true, last_heartbeat: null }, health: { level: "ok", summary: "Scheduler observed" },
    jobs: [], checks: [], sensors: [], claude: null,
  } }));
  await page.route("**/jobs/tiers", route => route.fulfill({ json: { tiers: [
    { tier: "5min", label: "Every 5 minutes", cron: "*/5 * * * *", detectors: [{ name: "compressor_trips", title: "A compressor train that tripped" }],
      runs: 288, seconds: 576, avg_seconds: 2, last_at: new Date().toISOString(), failures: 1, found: 1 },
    { tier: "6h", label: "Every 6 hours", cron: "20 */6 * * *", detectors: [], runs: 0, seconds: 0, avg_seconds: 0,
      last_at: null, failures: 0, found: 0 },
  ] } }));
  await page.goto(`${url}/#/jobs`);
  await page.getByRole("heading", { name: "Detector tiers", exact: true }).waitFor();
  await page.getByText("288 runs, 10 min in all (2 s each), 1 found", { exact: false }).waitFor();
  await page.getByText(", 1 failed", { exact: false }).waitFor();
  assert.equal(await page.getByText("Every 6 hours", { exact: true }).count(), 0);  // a tier with nothing in it is left out
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

const signedInUser = {
  id: "test-account", actor: "user:test-account", display_name: "Test participant", enabled: true,
  owner: false, roles: ["reader"], permissions: ["read"], csrf: "browser-csrf-test",
};

const setupSettings = {
  project: "okan", projects: ["okan"],
  deployment: { mode: "microsoft", configured: true, bootstrap_present: true },
  settings: [
    { key: "agents.provider", group: "Agents", type: "choice", value: "anthropic", default: "anthropic",
      global: null, project: null, from: "default", restart: true, scopes: ["global", "project"], description: "Assistant provider" },
    { key: "agents.api_key", group: "Agents", type: "secret", value: "env:DEMO_AI_KEY", default: "env:ANTHROPIC_API_KEY",
      global: null, project: "env:DEMO_AI_KEY", from: "project", resolves: false, restart: true,
      scopes: ["global", "project"], description: "Assistant secret reference" },
    { key: "assistant.timeout_seconds", group: "Agents", type: "int", value: 300, default: 300,
      global: null, project: null, from: "default", restart: false, scopes: ["global", "project"],
      description: "Question timeout", min: 30, max: 900 },
    { key: "sources.pi.url", group: "Sources", type: "str", value: "https://legacy.invalid", default: "",
      global: null, project: null, from: "environment", restart: true, scopes: ["global", "project"],
      description: "Legacy source seeding" },
  ],
};

test("The demo account goes anywhere, view only on configuration, and picks the role it acts as (#1068)", async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, id: "demo", actor: "user:demo", display_name: "Demo account", roles: ["operator"],
      permissions: ["operate", "read"], inspect: true } } }));
  await page.route("**/settings?*", (route) => route.fulfill({ json: setupSettings }));
  await page.route("**/settings", (route) => route.fulfill({ json: setupSettings }));
  await page.route("**/sources/catalog", (route) => route.fulfill({ json: { systems: [], types: { connections: {} } } }));
  let healthAsked = 0;
  await page.route("**/jobs/health", (route) => { healthAsked += 1; return route.fulfill({ json: {
    available: true, level: "red", summary: "writeback_run_schedule failing; scheduler not running" } }); });
  let picked = [];
  const sent = [];
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [
    { name: "operator", kind: "person", members: [], processes: [] }, { name: "ops_lead", kind: "person", members: [], processes: [] },
    { name: "sre", kind: "agent", members: [], processes: [] }] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [
    { name: "user:demo", roles: picked.length ? picked : ["operator", "ops_lead"], assigned_roles: picked }] }));
  await page.route("**/work/me/roles", (route) => {
    picked = route.request().postDataJSON().roles; sent.push(picked);
    return route.fulfill({ json: { name: "user:demo", roles: picked, picked } });
  });
  await page.goto(`${url}/#/sources`);
  await page.getByRole("heading", { name: "Source readiness", exact: true }).waitFor();
  // a data steward's fixes are the demo's to do here; systems, connections and settings stay view only
  await page.getByText("Demo account: you can rerun a load, profile it, add a check and approve a mapping here.", { exact: false }).waitFor();
  // The account is the badge at the top right, on every screen: a circle, not an oval.
  const badge = await page.getByRole("button", { name: /^Account/ }).boundingBox();
  assert.equal(badge.width, badge.height, "the account badge is round");
  await page.getByRole("button", { name: /^Account/ }).click();
  const acting = page.getByRole("combobox", { name: "Acting as" });
  await acting.locator("option", { hasText: "ops lead" }).waitFor({ state: "attached" });
  assert.equal(await acting.inputValue(), "");  // every role until one is picked
  assert.equal(await acting.locator("option").count(), 3);  // every role, and the two human roles; no agent role
  await acting.selectOption("ops_lead");
  await page.waitForFunction(() => document.querySelector('select[aria-label="Acting as"]')?.value === "ops_lead");
  assert.deepEqual(sent, [["ops_lead"]]);
  await page.goto(`${url}/#/settings`);
  await page.getByText("View only: the demo account can look at this page but can't change it.").waitFor();
  await page.goto(`${url}/#/inbox`);
  assert.equal(await page.getByText("View only:", { exact: false }).count(), 0);  // work pages are the demo's to act on
  // #1358: the scheduler's alerts go to whoever can act on Jobs; a view-only account isn't shown them in red
  assert.equal(await page.locator("a.health").count(), 0);
  assert.equal(healthAsked, 0);
});

test("Source readiness belongs in Sources and Settings remains application-wide on desktop/mobile", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] } } }));
  await page.route("**/settings?*", (route) => route.fulfill({ json: setupSettings }));
  await page.route("**/settings", (route) => route.fulfill({ json: setupSettings }));
  let catalogFails = true;
  await page.route("**/sources/catalog", (route) => route.fulfill(catalogFails
    ? { status: 503, json: { detail: "Catalog unavailable. Try again." } }
    : { json: { systems: [], types: { connections: {} } } }));
  await page.route("**/jobs/health", (route) => route.fulfill({ json: {
    available: false, level: "unknown", summary: "Scheduler has not run here yet.",
  } }));
  const mutations = [];
  page.on("request", (request) => { if (!["GET", "HEAD"].includes(request.method())) mutations.push(request.url()); });
  await page.goto(`${url}/#/sources`);
  await page.getByRole("heading", { name: "Source readiness", exact: true }).waitFor();
  await page.getByText("Catalog unavailable. Try again.", { exact: false }).waitFor();
  catalogFails = false;
  await page.getByRole("button", { name: "Refresh source readiness" }).click();
  await page.getByText("0 connections", { exact: false }).waitFor();
  assert.match(await page.getByRole("link", { name: "Systems & connections" }).getAttribute("href"), /view=systems/);
  if (process.env.FUZER_REVIEW_DIR) await page.screenshot({ path: `${process.env.FUZER_REVIEW_DIR}/setup-readiness-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.FUZER_REVIEW_DIR) await page.screenshot({ path: `${process.env.FUZER_REVIEW_DIR}/setup-readiness-mobile.png`, fullPage: true });
  await page.goto(`${url}/#/settings`);
  await page.getByRole("heading", { name: "Application readiness", exact: true }).waitFor();
  await page.getByText("Attention: the owner bootstrap secret", { exact: false }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Source readiness", exact: true }).count(), 0);
  await page.getByRole("link", { name: "Configure assistant", exact: true }).click();
  await page.getByRole("textbox", { name: "Filter settings" }).waitFor();
  assert.equal(await page.getByRole("textbox", { name: "Filter settings" }).inputValue(), "agents.");
  await page.getByText("agents.api_key", { exact: true }).waitFor();
  assert.equal(await page.getByText("sources.pi.url", { exact: true }).count(), 0);
  await page.goBack();
  await page.getByRole("heading", { name: "Application readiness", exact: true }).waitFor();
  await page.getByRole("link", { name: "Assistant limits", exact: true }).click();
  assert.equal(await page.getByRole("textbox", { name: "Filter settings" }).inputValue(), "assistant.");
  await page.getByText("assistant.timeout_seconds", { exact: true }).waitFor();
  assert.deepEqual(mutations, []);
});

test("Detection under Settings switches a detector and sets a threshold for one equipment class", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] } } }));
  await page.route("**/settings?*", (route) => route.fulfill({ json: setupSettings }));
  await page.route("**/settings", (route) => route.fulfill({ json: setupSettings }));
  const param = { key: "sre.drift_rise", description: "Share of its starting value a drift must climb", type: "float",
    value: 0.05, default: 0.05, from: "default", updated_by: null, updated_at: null, min: 0, max: 1, by_class: true,
    classes: [{ qualifier: "CO", value: 0.3, updated_by: "ana", updated_at: "2026-11-12T00:00:00" }] };
  const detectors = { project: "okan", classes: [{ code: "CO", name: "Compressors", units: 12 }, { code: "PU", name: "Pumps", units: 30 }],
    detectors: [
      { name: "drifts", title: "A slow climb in what wears and fouls", kind_label: "Statistical", cadence_label: "Once a day",
        raises: ["upset"], about: "Vibration climbing.", on: true, switched: null, applicable: true, note: null,
        last_run: { status: "ran", note: null, found: 3, at: "2026-11-12T00:00:00" },
        score: { recall: 0.8, precision: 0.9, false_alarms_per_week: 1, since: "2024-11-01", until: "2024-11-08" },
        eval: "replay:sre:drifts", settings: [param] },
      { name: "hydraulics", title: "A flowline pressure drop still rising", kind_label: "Model", cadence_label: "Once a day",
        raises: ["upset"], about: "", on: true, switched: null, applicable: false, note: "not applicable: missing a well with a choke",
        last_run: null, score: null, eval: "replay:sre:hydraulics", settings: [] },
    ] };
  const writes = [];
  await page.route("**/settings/detectors**", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: detectors });
    writes.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    return route.fulfill({ json: {} });
  });
  await page.goto(`${url}/#/settings?view=detection`);
  await page.getByText("A slow climb in what wears and fouls", { exact: false }).waitFor();
  await page.getByText("Recall 80%, precision 90%", { exact: false }).waitFor();
  await page.getByText("not applicable: missing a well with a choke", { exact: false }).first().waitFor();
  await page.getByRole("button", { name: "Change" }).first().click();
  await page.getByText("Compressors: 0.3 (ana)", { exact: false }).waitFor();
  await page.getByLabel("Equipment class").selectOption("PU");
  await page.getByLabel("Value", { exact: true }).fill("0.2");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Give a short reason", { exact: false }).waitFor();
  assert.deepEqual(writes, []);
  await page.getByLabel("Reason for Share of its starting value a drift must climb").fill("pumps foul quickly");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Applies from the detector's next run", { exact: false }).waitFor();
  assert.equal(writes[0].path, "/settings/detectors/drifts/params/sre.drift_rise");
  assert.equal(writes[0].body.class, "PU");
  assert.equal(writes[0].body.value, "0.2");
  assert.equal(writes[0].body.reason, "pumps foul quickly");
  await page.getByLabel("Reason to switch A slow climb in what wears and fouls").fill("under review");
  await page.getByRole("button", { name: "Switch off" }).click();
  await page.getByText("Switched off from its next run", { exact: false }).waitFor();
  assert.deepEqual(writes[1], { path: "/settings/detectors/drifts/on", body: { on: false, by: writes[1].body.by, reason: "under review" } });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("Detection shows close-out rates beside each detector, duplicates counted as noise (P6.3a), and mutes a noisy provider for one class (P3.8b)", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] } } }));
  await page.route("**/settings?*", (route) => route.fulfill({ json: setupSettings }));
  await page.route("**/settings", (route) => route.fulfill({ json: setupSettings }));
  const rates = (cases, closed, real, false_alarm) => ({ cases, closed, real, false_alarm,
    confirmed_rate: closed ? real / closed : null, false_alarm_rate: closed ? false_alarm / closed : null });
  const detectors = { project: "okan", classes: [{ code: "CO", name: "Compressors", units: 12 }],
    trust_levels: { route: "Route directly", triage: "Triage first", mute: "Muted" },
    detectors: [{ name: "trips", title: "A machine that tripped", kind_label: "Rule", cadence_label: "Every 30 minutes",
      raises: ["machine_trip"], about: "", on: true, switched: null, applicable: true, note: null, last_run: null,
      score: null, eval: "test:trips", settings: [], closeouts: { ...rates(10, 8, 6, 1), duplicate: 1, data_problem: 0,
        noise: 2, noise_rate: 0.25, by_class: [] } }],
    providers: [{ system: "healthwatch", name: "healthwatch", label: "HealthWatch predictive health", type: "health_alert",
      enabled: true, closeouts: rates(4, 4, 1, 3),
      trust: [{ class: "", trust: "triage", reason: "new vendor", updated_by: "ana", updated_at: "2026-11-12T00:00:00" }] }] };
  const writes = [];
  await page.route("**/settings/detectors**", (route) => route.fulfill({ json: detectors }));
  await page.route("**/settings/providers/**", (route) => {
    writes.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    return route.fulfill({ json: {} });
  });
  await page.goto(`${url}/#/settings?view=detection`);
  await page.getByText("Confirmed 75%, noise 25%", { exact: false }).waitFor();
  await page.getByText("1 false alarm, 1 duplicate", { exact: false }).waitFor();
  await page.getByText("Confirmed 25%, false alarm 75%", { exact: false }).waitFor();
  await page.getByText("Triage first", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Change" }).nth(1).click();
  await page.getByText('"new vendor"', { exact: false }).waitFor();
  await page.getByLabel("Equipment class").selectOption("CO");
  await page.getByRole("combobox", { name: "Trust" }).selectOption("mute");
  await page.getByLabel("Reason to change trust in HealthWatch predictive health").fill("three false alarms on compressors");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Applies to its next alerts", { exact: false }).waitFor();
  assert.deepEqual(writes, [{ path: "/settings/providers/healthwatch/healthwatch/trust",
    body: { trust: "mute", class: "CO", by: writes[0].body.by, reason: "three false alarms on compressors" } }]);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("P6.3 a tuning proposal on Detection shows its replay and is accepted, confirmed, by the person", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] } } }));
  await page.route("**/settings?*", (route) => route.fulfill({ json: setupSettings }));
  await page.route("**/settings", (route) => route.fulfill({ json: setupSettings }));
  const proposal = { id: 41, item_id: 912, title: "Tune steps: signals.step_z 2.0 to 2.5", detector: "steps",
    param: "signals.step_z", class: null, current: 2.0, proposed: 2.5, cases: 14, windows: 3, noise_rate: 0.86,
    before: { noise: 12, real: 2 }, after: { noise: 5, real: 2 }, missed: [] };
  const posts = [];
  await page.route("**/settings/detectors**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "POST") {
      posts.push({ path, body: route.request().postDataJSON() });
      return route.fulfill({ json: {} });
    }
    if (path.endsWith("/settings/detectors/tuning")) return route.fulfill({ json: posts.length ? [] : [proposal] });
    return route.fulfill({ json: { project: "okan", classes: [], trust_levels: {}, detectors: [], providers: [] } });
  });
  await page.goto(`${url}/#/settings?view=detection`);
  await page.getByText("Tune steps: signals.step_z 2.0 to 2.5", { exact: true }).waitFor();
  await page.getByText("noisy cases raised 12 to 5, real cases raised 2 to 2", { exact: false }).waitFor();
  await page.getByText("It misses no real case.", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Accept tuning" }).click();
  await page.getByText("Set signals.step_z to 2.5 for steps?", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Confirm Accept tuning" }).click();
  await page.getByText("Tune steps: signals.step_z 2.0 to 2.5", { exact: true }).waitFor({ state: "detached" });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, "/settings/detectors/tuning/41/accept");
  assert.ok(posts[0].body.by);
});

test("reader Settings and Sources do not request protected configuration or connection details", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true, user: signedInUser } }));
  const administrative = [];
  page.on("request", (request) => {
    if (["/settings", "/sources/catalog", "/jobs/health"].includes(new URL(request.url()).pathname)) administrative.push(request.url());
  });
  await page.goto(`${url}/#/settings`);
  await page.getByText("Facility configuration requires administrator access.", { exact: false }).waitFor();
  await page.goto(`${url}/#/sources`);
  await page.getByText("Source configuration requires administrator access.", { exact: false }).waitFor();
  assert.deepEqual(administrative, []);
  const nav = page.getByRole("navigation", { name: "Main", exact: true });
  assert.equal(await nav.getByRole("link", { name: "Sources", exact: true }).count(), 0);
  assert.equal(await nav.getByRole("link", { name: "Jobs", exact: true }).count(), 0);
  await page.route("**/demo/investigation", (route) => route.fulfill({ json: investigation }));
  await page.goto(`${url}/#/investigate/okan`);
  await page.getByRole("heading", { name: "Understand the issue", exact: true }).waitFor();
  assert.equal(await nav.getByRole("link", { name: "Demo", exact: true }).count(), 0);
  await nav.getByRole("link", { name: "Explore", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Explore", exact: true }).waitFor();
  // Ask runs a paid model: no top-bar button without AI access, and Ops IQ's menu entry opens its Skills, which read
  // and change what the agents follow without calling one.
  assert.equal(await page.locator(".iq-button").count(), 0);
  assert.equal(await nav.getByRole("link", { name: "Ops IQ", exact: true }).getAttribute("href"), "#/skills");
  await page.goto(`${url}/#/settings`);
  assert.equal(await page.getByRole("link", { name: "Users", exact: true }).count(), 0);
});

test("owner administration remains available within Settings secondary navigation", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, owner: true } } }));
  await page.goto(`${url}/#/settings`);
  const area = page.getByRole("navigation", { name: "Settings pages", exact: true });
  assert.equal(await area.getByRole("link", { name: "Users", exact: true }).getAttribute("href"), "#/users");
});

async function usersFixture(user = { ...signedInUser, owner: true }) {
  const permissions = { read: "Browse evidence", operate: "Operate shared work", configure: "Configure application", ai: "Run paid AI" };
  const roles = [
    { name: "reader", description: "Read evidence", permissions: ["read"] },
    { name: "operator", description: "Review and act", permissions: ["read", "operate"] },
  ];
  const accounts = [
    { ...signedInUser, id: "owner", actor: "user:owner", display_name: "Owner", owner: true },
    { id: "applicant", actor: "user:applicant", display_name: "New participant", enabled: false, owner: false, roles: [] },
  ];
  const people = [{ name: "user:applicant", roles: [], assigned_roles: ["engineer"], owner: false,
    assigned: 0, overdue: 0, away: false, away_until: null, delegate: null }];
  const workflow = [
    { name: "engineer", kind: "person", description: "Human engineering review", assignment: "queue", default_sla: null,
      escalate_to: null, members: [], processes: ["upset"], waiting: 1, overdue: 0, uncovered: true },
    { name: "operator", kind: "person", description: "Human operations", assignment: "queue", default_sla: null,
      escalate_to: null, members: [], processes: [], waiting: 0, overdue: 0, uncovered: false },
  ];
  const writes = [], administration = [];
  await page.route("**/auth/me", route => route.fulfill({ json: { mode: "microsoft", configured: true, user } }));
  await page.route("**/auth/access", route => { administration.push(route.request().url()); return route.fulfill({ json: { accounts, roles, permissions } }); });
  await page.route("**/work/roles/catalog", route => route.fulfill({ json: workflow }));
  await page.route("**/work/people", route => route.fulfill({ json: people }));
  await page.route("**/auth/projects/*/document-groups", route => route.fulfill({ json: { restricted: {}, classes: [] } }));
  await page.route("**/work/workload", route => route.fulfill({ json: { people, agents: [], agent_failures: [], roles: {} } }));
  await page.route("**/auth/accounts/*", route => {
    const body = route.request().postDataJSON(), id = new URL(route.request().url()).pathname.split("/").at(-1);
    writes.push({ path: `/auth/accounts/${id}`, body });
    if (id === "owner") return route.fulfill({ status: 400, json: { detail: "Keep at least one enabled owner" } });
    Object.assign(accounts.find(a => a.id === id), body);
    people[0].roles = body.enabled ? people[0].assigned_roles : [];
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/work/people/*", route => {
    const body = route.request().postDataJSON();
    writes.push({ path: new URL(route.request().url()).pathname, body });
    people[0].assigned_roles = body.roles;
    people[0].roles = accounts[1].enabled ? body.roles : [];
    return route.fulfill({ json: { name: people[0].name, roles: body.roles } });
  });
  await page.route("**/auth/roles/*", route => {
    const body = route.request().postDataJSON(), name = new URL(route.request().url()).pathname.split("/").at(-1);
    writes.push({ path: `/auth/roles/${name}`, body });
    Object.assign(roles.find(r => r.name === name), body);
    return route.fulfill({ json: { ok: true } });
  });
  return { writes, administration };
}

test("Users unifies guided approval, effective access, stable workflow assignment and role definitions", async () => {
  const { writes } = await usersFixture();
  await page.goto(`${url}/#/access`);
  await page.waitForURL(/#\/users$/);
  await page.getByRole("heading", { name: "Users", exact: true }).waitFor();
  const participant = page.locator(".access-account").filter({ has: page.getByRole("heading", { name: /New participant/ }) });
  await participant.getByText("None: account not enabled", { exact: true }).waitFor();
  await participant.getByText("Human workflow assignments (1)", { exact: true }).click();
  await participant.getByText("Assignments are retained", { exact: false }).waitFor();
  assert.equal(await participant.getByRole("checkbox", { name: "engineer", exact: true }).isChecked(), true);
  await participant.getByRole("checkbox", { name: "Enabled", exact: true }).check();
  await participant.getByRole("checkbox", { name: "operator", exact: true }).first().check();
  await participant.getByRole("button", { name: "Save account access", exact: true }).click();
  assert.equal(writes.length, 0);
  await participant.getByRole("button", { name: "Confirm Save account access", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Account access saved for New participant" }).waitFor();
  await participant.getByText("Browse evidence, Operate shared work", { exact: true }).waitFor();
  await participant.getByText("Human workflow assignments (1)", { exact: true }).click();
  await participant.getByRole("checkbox", { name: "operator", exact: true }).check();
  await participant.getByRole("button", { name: "Save workflow assignments", exact: true }).click();
  assert.equal(writes.length, 1);
  await participant.getByRole("button", { name: "Confirm Save workflow assignments", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Workflow assignments saved for New participant" }).waitFor();
  assert.equal(writes[1].path, "/work/people/user%3Aapplicant");
  assert.deepEqual(writes[1].body.roles, ["engineer", "operator"]);
  await page.getByRole("button", { name: "Application role definitions" }).click();
  const role = page.locator(".access-role").filter({ has: page.getByRole("heading", { name: "operator", exact: true }) });
  await role.getByRole("checkbox", { name: "Operate shared work", exact: true }).uncheck();
  await role.getByRole("button", { name: "Save application role", exact: true }).click();
  assert.equal(writes.length, 2);
  await role.getByRole("button", { name: "Confirm Save application role", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Application role operator saved" }).waitFor();
  await participant.getByText("Browse evidence", { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await participant.getByText("Change account access", { exact: true }).click();
  await participant.getByRole("checkbox", { name: "Enabled", exact: true }).uncheck();
  await participant.getByRole("button", { name: "Save account access", exact: true }).press("Enter");
  await participant.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
  assert.equal(writes.length, 3);
  await participant.getByRole("button", { name: "Save account access", exact: true }).click();
  await participant.getByRole("button", { name: "Confirm Save account access", exact: true }).click();
  await participant.getByText("None: account not enabled", { exact: true }).waitFor();
});

test("Users keeps last-owner failures actionable and legacy roster links compatible", async () => {
  const { writes } = await usersFixture();
  await page.goto(`${url}/#/users`);
  const owner = page.locator(".access-account").filter({ has: page.getByRole("heading", { name: "Owner Owner", exact: true }) });
  await owner.getByText("Change account access", { exact: true }).click();
  await owner.getByRole("checkbox", { name: "Owner (all capabilities)", exact: true }).uncheck();
  await owner.getByRole("button", { name: "Save account access", exact: true }).click();
  await owner.getByRole("button", { name: "Confirm Save account access", exact: true }).click();
  await owner.getByRole("alert").filter({ hasText: "Keep at least one enabled owner" }).waitFor();
  assert.equal(writes.length, 1);
  await page.goto(`${url}/#/settings?view=people`);
  await page.waitForURL(/#\/users\?view=workflow$/);
  await page.getByRole("heading", { name: "Workflow assignments & routing", exact: true }).waitFor();
  await page.goto(`${url}/#/teams?role=engineer`);
  await page.getByRole("heading", { name: "Team workload", exact: true }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Main", exact: true }).getByRole("link", { name: "Work", exact: true }).getAttribute("aria-current"), "page");
  assert.equal(await page.getByRole("button", { name: "Save workflow assignments", exact: true }).count(), 0);
  assert.match(await page.getByRole("main").getByRole("link", { name: "Users", exact: true }).last().getAttribute("href"), /view=workflow.*role=engineer/);
});

test("Users restricts non-owner administrators to workflow routing and blocks readers without admin requests", async () => {
  const { administration } = await usersFixture({ ...signedInUser, permissions: ["read", "configure"], roles: ["administrator"] });
  await page.goto(`${url}/#/users`);
  await page.getByRole("heading", { name: "Workflow assignments & routing", exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Accounts & access", exact: true }).count(), 0);
  assert.deepEqual(administration, []);
  await page.route("**/auth/me", route => route.fulfill({ json: { mode: "microsoft", configured: true, user: signedInUser } }));
  await page.reload();
  await page.getByText("Users administration requires configuration access.", { exact: false }).waitFor();
  assert.deepEqual(administration, []);
  await page.goto(`${url}/#/teams?role=engineer`);
  await page.getByRole("heading", { name: "Team workload", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Save workflow assignments", exact: true }).count(), 0);
});

test("Users workflow routing and coverage reuse confirmed actions without granting application access", async () => {
  const { writes } = await usersFixture({ ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] });
  let routing;
  await page.route("**/work/roles/engineer", route => {
    routing = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  let away;
  await page.route("**/work/people/user%3Aapplicant/away", route => {
    away = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`${url}/#/users?view=workflow&role=engineer`);
  const engineer = page.locator(".ui-disclosure.card").filter({ has: page.locator(".ui-disclosure-toggle strong").filter({ hasText: /^engineer$/ }) });
  await engineer.getByRole("textbox", { name: "engineer default SLA", exact: true }).fill("PT8H");
  await engineer.getByRole("button", { name: "Save routing for engineer", exact: true }).click();
  assert.equal(routing, undefined);
  await engineer.getByRole("button", { name: "Confirm Save routing for engineer", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Workflow change saved" }).waitFor();
  assert.equal(routing.default_sla, "PT8H");
  const person = page.locator(".access-account");
  await person.getByText("Availability and coverage", { exact: true }).click();
  await person.getByRole("button", { name: "set away", exact: true }).click();
  await person.getByLabel("Away until for user:applicant", { exact: true }).fill("2027-01-01T10:00");
  await person.getByRole("button", { name: "Set away", exact: true }).click();
  assert.equal(away, undefined);
  await person.getByRole("button", { name: "Confirm Set away", exact: true }).click();
  await person.getByRole("button", { name: "set away", exact: true }).waitFor();
  assert.match(away.until, /^2027-01-01T/);
  assert.equal(writes.length, 0, "No account or application-role writes");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("Users loading failures recover explicitly and access-refresh errors remain visible", async () => {
  await usersFixture();
  let failed = true, attempts = 0;
  await page.route("**/auth/access", route => {
    attempts++;
    return route.fulfill(failed ? { status: 503, json: { detail: "Access catalog unavailable" } }
      : { json: { accounts: [], roles: [], permissions: {} } });
  });
  await page.goto(`${url}/#/users`);
  await page.getByRole("alert").filter({ hasText: "Access catalog unavailable" }).waitFor();
  assert.equal(attempts, 1);
  failed = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByText("No accounts have signed in yet.", { exact: true }).waitFor();
  await page.route("**/auth/me", route => route.fulfill({ status: 503, json: { detail: "Session check unavailable" } }));
  await page.evaluate(() => window.dispatchEvent(new Event("fuzer:access-changed")));
  await page.getByRole("alert").filter({ hasText: "Access could not be refreshed" }).waitFor();
  await page.route("**/auth/me", route => route.fulfill({ json: { mode: "microsoft", configured: true, user: signedInUser } }));
  await page.getByRole("button", { name: "Reload access", exact: true }).click();
  await page.getByText("Users administration requires configuration access.", { exact: false }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save account access", exact: true }).count(), 0);
});

test("a dataset shows its four quality measures with a trend, and marks the one that dropped (P2.6)", async () => {
  const m = (key, label, now, best, trend, dropped = false) => ({ key, label, now, best, dropped, trend });
  await page.route("**/sources/datasets/sap_equipment", (route) => route.fulfill({ json: {
    dataset: { name: "sap_equipment", source: "sap", status: "active", load_mode: "snapshot", schedule: null },
    connection: { id: 1, name: "files", type: "folder", enabled: true, secrets: {} },
    runs: [], health: null, work_items: [{ id: 7, title: "sap_equipment: completeness fell from 97% to 41%", state: "open",
      assignee: "bo", role: null, created_at: "2026-11-12T05:00:00Z" }], reviews: [], suggested_checks: [], next_load: null,
    scorecard: { drop: 15, window_days: 30, at: "2026-11-12T05:00:00Z", measures: [
      m("completeness", "Completeness", 41.2, 97.4, [97.4, 97.1, 41.2], true), m("validity", "Validity", 100, 100, [100, 100, 100]),
      m("timeliness", "Timeliness", null, null, [null, null, null]), m("agreement", "Agreement", 98.5, 99, [99, 98.5, 98.5])] } } }));
  await page.goto(`${url}/#/sources?view=dataset&name=sap_equipment`);
  const card = page.getByRole("region", { name: "Quality scorecard", exact: true });
  await card.getByText("41%", { exact: true }).waitFor();
  await card.getByText("dropped", { exact: true }).waitFor();
  await card.getByText("97 · 97 · 41 (best 97%)", { exact: false }).waitFor();
  await card.getByText("can't be said yet", { exact: true }).waitFor();
  assert.equal(await card.getByText("dropped", { exact: true }).count(), 1);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflows at ${width}`);
    await card.scrollIntoViewIfNeeded();
    await waveScreenshot(`scorecard-${width}`);
  }
});

test("source load lifecycle confirms consequences, exposes progress and recovers without automatic replay", async () => {
  const detail = {
    dataset: { name: "sap_equipment", source: "sap", status: "active", load_mode: "snapshot", schedule: null },
    connection: { id: 1, name: "files", type: "folder", enabled: true, secrets: {} },
    runs: [], health: null, work_items: [], reviews: [], suggested_checks: [], next_load: null,
  };
  await page.route("**/sources/datasets/sap_equipment", (route) => route.fulfill({ json: detail }));
  let attempts = 0, release;
  await page.route("**/sources/datasets/sap_equipment/run*", async (route) => {
    attempts++;
    if (attempts === 1) {
      await new Promise((resolve) => { release = resolve; });
      await route.fulfill({ status: 503, json: { detail: "Export unavailable" } });
    } else await route.fulfill({ json: { loaded: ["sap_equipment"], held: [], unchanged: [], paused: [],
      records: 2, inserted: 2, updated: 0, removed: 0 } });
  });
  await page.goto(`${url}/#/sources?view=dataset&name=sap_equipment`);
  await page.getByRole("button", { name: "Load now", exact: true }).click();
  await page.getByRole("group", { name: "Confirm Load now", exact: true }).waitFor();
  assert.equal(attempts, 0);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Load now", exact: true }).evaluate(el => el === document.activeElement), true);
  assert.equal(attempts, 0);
  await page.getByRole("button", { name: "Load now", exact: true }).click();
  await page.getByRole("button", { name: "Confirm Load now", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Loading source records" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Load now", exact: true }).isDisabled(), true);
  release();
  await page.getByRole("alert").filter({ hasText: "Export unavailable" }).waitFor();
  assert.equal(attempts, 1);
  await page.getByRole("button", { name: "Load now", exact: true }).click();
  await page.getByRole("button", { name: "Confirm Load now", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Loaded 2 records" }).waitFor();
  assert.equal(attempts, 2);
  assert.match(await page.getByRole("link", { name: "Inspect recorded source runs" }).getAttribute("href"), /tab=runs/);
  detail.dataset.status = "paused";
  await page.reload();
  await page.getByText("Before loading, resume the dataset", { exact: false }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Load now", exact: true }).isDisabled(), true);
  detail.dataset.status = "active";
  detail.secrets = { token: false };
  await page.reload();
  await page.getByText("Before loading, resume the dataset", { exact: false }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Load now", exact: true }).isDisabled(), true);
  assert.equal(attempts, 2);
  detail.secrets = {};
  await page.route("**/sources/datasets/sap_equipment/run*", (route) =>
    route.fulfill({ json: { loaded: [], held: ["sap_equipment"], unchanged: [], records: 0 } }));
  await page.reload();
  // The page shows what it last read at once, then the fresh answer: Load now is enabled once that arrives.
  await page.waitForFunction(() => [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Load now" && !b.disabled));
  await page.getByRole("button", { name: "Load now", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Confirm Load now", exact: true }).press("Enter");
  await page.getByRole("status").filter({ hasText: "Load held" }).waitFor();
  assert.equal(await page.getByRole("status").filter({ hasText: "Loaded 2" }).count(), 0);
});

test("review lifecycle confirms shared decisions and exposes failures without marking them done", async () => {
  await page.route("**/review?*", (route) => route.fulfill({ json: [
    { id: 7, kind: "check", payload: { dataset: "sap_equipment", failed: [{ kind: "duplicate keys", value: 2 }] } },
  ] }));
  let attempts = 0;
  await page.route("**/review/7", (route) => {
    attempts++;
    return route.fulfill(attempts === 1 ? { status: 429, json: { detail: "Server busy; check recorded decision" } }
      : { json: { ok: true } });
  });
  await page.goto(`${url}/#/review?kind=check`);
  await page.getByRole("button", { name: "Seen", exact: true }).click();
  await page.getByRole("group", { name: "Confirm review decision" }).waitFor();
  assert.equal(attempts, 0);
  await page.getByRole("button", { name: "Confirm decision", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Server busy" }).waitFor();
  assert.equal(attempts, 1);
  await page.getByRole("button", { name: "Confirm decision", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Saved #7" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Seen", exact: true }).count(), 0);
  assert.equal(attempts, 2);
});

test("a drawing disagreement records which side needs changing and says neither was changed (#475)", async () => {
  await page.route("**/review?*", (route) => route.fulfill({ json: [{ id: 11, kind: "pid_mismatch", label: "20-PT-2201B", payload: {
    check: "placement", sheet: "OKAN-20-PID-005", document: "fz-document-1", tag: "20-PT-2201B", fuzer_id: "fz-instrument-1",
    point: null, drawn_on: "20-K-2200B", register: [{ parent: "20-V-2201B", sources: ["sap"] }],
    detail: "the drawing shows it on 20-K-2200B; sap has it under 20-V-2201B",
    question: "OKAN-20-PID-005 shows 20-PT-2201B on 20-K-2200B, but sap has it under 20-V-2201B. Which is right, the drawing or the register?",
    finding: finding("agentic", "A drawing read by a model, compared with the register", [
      { label: "Drawing", value: "OKAN-20-PID-005", kind: "text" }, { label: "Tag", value: "20-PT-2201B", kind: "text" },
      { label: "Drawn on", value: "20-K-2200B", kind: "text" }, { label: "Register", value: "sap has it under 20-V-2201B", kind: "text" }]) } }] }));
  let sent;
  await page.route("**/review/11", (route) => { sent = route.request().postDataJSON(); return route.fulfill({ json: { decided: 11 } }); });
  await page.goto(`${url}/#/review?kind=pid_mismatch`);
  await page.getByRole("heading", { name: /Instrument drawn on another entity/ }).waitFor();
  assert.match(await page.locator(".review .finding").innerText(), /Found by\s+Agent\s+Method\s+A drawing read by a model[\s\S]*Drawn on\s+20-K-2200B/);
  assert.equal(await page.getByRole("link", { name: "Open OKAN-20-PID-005" }).count(), 1);
  await page.getByRole("button", { name: "Drawing is right, change SAP" }).click();
  await page.getByRole("button", { name: "Confirm decision", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Nothing was changed in either system" }).waitFor();
  assert.equal(sent.decision, "choose");
  assert.equal(sent.value, "drawing");
});

test("a match review spells out its reasons and where its score sits against the thresholds (#410)", async () => {
  const side = (ref, source, m) => ({ ref, source, key: null, block: "76-HCV-1003", fields: { description: "Control valve", ...(m ? { manufacturer: m } : {}) } });
  await page.route("**/review?*", (route) => route.fulfill({ json: [{ id: 9, kind: "match", payload: {
    left: side("sap:equipment:1", "sap", "Fisher"), right: side("maximo:asset:2", "maximo"), score: 0.7, review_min: 0.6, auto_accept: 0.9,
    why: "same tag 76-HCV-1003; description similarity 1.00; manufacturer unknown on at least one side, counted as neutral (0.50); the score weighs manufacturer 60%, description 40%" } }] }));
  await page.goto(`${url}/#/review?kind=match`);
  await page.getByText("Same tag 76-HCV-1003; description similarity 1.00", { exact: false }).waitFor();
  await page.getByText("scores from 0.60 to 0.90 come here for a person to decide", { exact: false }).waitFor();
  await page.getByLabel("Match score 0.70 of 1").waitFor();
});

test("an event grouped on two units says which unit each incident is on and links the other (#402)", async () => {
  const inc = (id, unit) => ({ id, description: "Train C trip", unit, start: "2024-11-05", end: "2024-11-05", signals: 2, events: 1,
    downtime_records: 1, notifications: 0, lost_oil_bbl: 300 });
  await page.route("**/incidents?*", (route) => route.fulfill({ json: { total: 2,
    items: [inc("fz-incident-000000000001", "20-V-2001"), inc("fz-incident-000000000002", "20-V-2101C")] } }));
  await page.route("**/feedback/briefs", (route) => route.fulfill({ json: { incidents: 0, rated: 0, ratings: 0, items: [] } }));
  await page.goto(`${url}/#/incidents`);
  await page.getByText("on 20-V-2001", { exact: true }).waitFor();
  const first = page.locator(".timeline li").first();
  await first.getByText("also on", { exact: false }).waitFor();
  assert.equal(await first.getByRole("link", { name: "20-V-2101C", exact: true }).getAttribute("href"), "#/e/fz-incident-000000000002");
});

test("incident lists sit inside one titled card with padding, on the Incidents page and an asset's page", async () => {
  const id = "fz-equipment-0123456789ab";
  const inc = { id: "fz-incident-000000000001", description: "Level alarm on 10-V-2004", unit: "10-V-2004", start: "2025-12-30",
    end: "2025-12-30", signals: 1, events: 1, downtime_records: 0, notifications: 0, lost_oil_bbl: 0 };
  await page.route("**/incidents?*", (route) => route.fulfill({ json: { total: 1, items: [inc] } }));
  await page.route("**/feedback/briefs", (route) => route.fulfill({ json: { incidents: 0, rated: 0, ratings: 0, items: [] } }));
  await page.route(`**/entities/${id}/map`, (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route(`**/entities/${id}/incidents?*`, (route) => route.fulfill({ json: { total: 1, items: [inc] } }));
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "equipment", label: "10-V-2004",
    golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ["/#/incidents", `/#/e/${id}`]) {
    await page.goto(`${url}${path}`);
    const row = page.locator(".timeline li").first();
    await row.waitFor();
    const card = page.locator(".card", { has: page.locator(".timeline") }).last();
    assert.equal(await card.locator(".timeline").count(), 1, `${path}: the list is drawn once, inside a card`);
    assert.equal(await card.locator("h2").count(), 1, `${path}: the card carries its own heading`);
    const [c, r] = [await card.boundingBox(), await row.boundingBox()];
    assert.ok(r.x - c.x >= 12, `${path}: rows are padded from the card edge`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
});

test("the map fits the field's wells and platforms, not the export line, and says when base tiles fail (#398)", async () => {
  const pt = (id, kind, lon, lat) => ({ type: "Feature", id, geometry: { type: "Point", coordinates: [lon, lat] }, properties: { kind, label: id } });
  await page.route("**/map", (route) => route.fulfill({ json: { type: "FeatureCollection", features: [
    pt("W1", "well", 5.000, 4.000), pt("W2", "well", 5.010, 4.010), pt("P1", "area", 5.005, 4.005),
    { type: "Feature", id: "L1", geometry: { type: "LineString", coordinates: [[5.005, 4.005], [6.5, 5.5]] },
      properties: { kind: "pipeline", service: "oil export", label: "Export" } }] } }));
  const zooms = [];
  await page.route("https://*.google.com/vt/**", (route) => {
    zooms.push(Number(/[&?]z=(\d+)/.exec(route.request().url())?.[1]));
    return route.fulfill({ status: 503, body: "" });
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/map`);
  await page.getByText("Base map unavailable", { exact: false }).waitFor();
  // Fitted to points about 1 km apart the tiles come at a close zoom; fitting the 200 km export line would ask for about 8.
  assert.ok(Math.max(...zooms) >= 12, `expected a close fit to the field, tiles came at zoom ${[...new Set(zooms)]}`);
});

test("the base map is Standard, Satellite or Terrain, and Standard follows the theme rather than being its own choice", async () => {
  const pt = (id, kind, lon, lat) => ({ type: "Feature", id, geometry: { type: "Point", coordinates: [lon, lat] }, properties: { kind, label: id } });
  await page.route("**/map", (route) => route.fulfill({ json: { type: "FeatureCollection", features: [
    pt("W1", "well", 5.000, 4.000), pt("P1", "area", 5.005, 4.005)] } }));
  const hosts = [];
  const tile = (route) => { hosts.push(route.request().url()); return route.fulfill({ status: 503, body: "" }); };
  await page.route("https://*.google.com/vt/**", tile);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/`);
  await page.evaluate(() => { localStorage.removeItem("fuzer.basemap"); localStorage.setItem("fuzer.theme", "light"); });
  await page.goto(`${url}/#/map`);
  await page.reload();
  const group = page.getByRole("group", { name: "Base map" });
  await group.waitFor();
  // The picker is icons, each named for a screen reader and on hover.
  assert.deepEqual(await group.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label"))), ["Standard", "Satellite", "Terrain"]);
  assert.equal(await group.getByRole("button", { name: "Standard" }).getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator(".map-controls select").count(), 0, "no dropdown");
  const box = await group.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390, "the control fits a phone");
  await expectHost(hosts, "google.com/vt/lyrs=m&");
  await group.getByRole("button", { name: "Satellite" }).click();
  await expectHost(hosts, "google.com/vt/lyrs=y&");
  await group.getByRole("button", { name: "Terrain" }).click();
  await expectHost(hosts, "google.com/vt/lyrs=p&");
  // The choice is remembered; a dark theme darkens the standard map.
  await group.getByRole("button", { name: "Standard" }).click();
  await page.evaluate(() => localStorage.setItem("fuzer.theme", "dark"));
  hosts.length = 0;
  await page.reload();
  await expectHost(hosts, "google.com/vt/lyrs=m&");
  await page.locator(".map-basemap-standard-dark").waitFor();
  await page.getByRole("group", { name: "Base map" }).getByRole("button", { name: "Terrain" }).click();
  await page.locator(".map-basemap-terrain-dark").waitFor();
  await page.evaluate(() => { localStorage.removeItem("fuzer.basemap"); localStorage.removeItem("fuzer.theme"); });
  await page.setViewportSize({ width: 1280, height: 900 });
});

// A stand-in for Apple's MapKit JS: enough of its API to draw, recorded on window.__mk for the assertions.
const MAPKIT_STUB = `(() => {
  const listeners = {};
  const rec = window.__mk = { maps: [], tokens: [] };
  class Coordinate { constructor(latitude, longitude) { this.latitude = latitude; this.longitude = longitude; } }
  class CoordinateSpan { constructor(latitudeDelta, longitudeDelta) { this.latitudeDelta = latitudeDelta; this.longitudeDelta = longitudeDelta; } }
  class CoordinateRegion { constructor(center, span) { this.center = center; this.span = span; } }
  class Style { constructor(o) { Object.assign(this, o); } }
  class Overlay { constructor(points, o = {}) { this.points = points; Object.assign(this, o); } }
  class Annotation { constructor(coordinate, factory, o = {}) { this.coordinate = coordinate; this.element = factory(); Object.assign(this, o); } }
  class Map {
    constructor(el, o) { this.el = el; this.options = o; this.overlays = []; this.annotations = []; this.events = {};
      this.region = new CoordinateRegion(new Coordinate(0, 0), new CoordinateSpan(100, 100)); rec.maps.push(this); }
    addEventListener(t, f) { (this.events[t] ??= []).push(f); }
    addOverlays(list) { this.overlays.push(...list); } addOverlay(o) { this.overlays.push(o); }
    removeOverlays(list) { this.overlays = this.overlays.filter((o) => !list.includes(o)); }
    addAnnotations(list) { for (const a of list) { this.annotations.push(a); this.el.appendChild(a.element); } }
    addAnnotation(a) { this.addAnnotations([a]); }
    removeAnnotations(list) { for (const a of list) a.element.remove(); this.annotations = this.annotations.filter((a) => !list.includes(a)); }
    setRegionAnimated(r) { this.region = r; } setCenterAnimated(c) { this.region = new CoordinateRegion(c, this.region.span); }
    destroy() { this.destroyed = true; for (const a of this.annotations) a.element.remove(); }
  }
  Map.MapTypes = { Standard: "standard", MutedStandard: "mutedStandard", Hybrid: "hybrid", Satellite: "satellite" };
  Map.ColorSchemes = { Light: "light", Dark: "dark" };
  window.mapkit = {
    Coordinate, CoordinateSpan, CoordinateRegion, Style, Map, Annotation,
    PolylineOverlay: Overlay, PolygonOverlay: Overlay, CircleOverlay: Overlay,
    FeatureVisibility: { Hidden: "hidden", Adaptive: "adaptive" },
    addEventListener(t, f) { (listeners[t] ??= []).push(f); },
    fail(status) { for (const f of listeners.error ?? []) f({ status }); },
    init(o) { o.authorizationCallback((t) => { rec.tokens.push(t);
      setTimeout(() => { for (const f of listeners["configuration-change"] ?? []) f({ status: "Initialized" }); }); }); },
  };
})();`;

test("with a MapKit key the maps are Apple Maps: Standard or Satellite by the theme, popups at the tap, Leaflet if Apple refuses", async () => {
  const pt = (id, kind, lon, lat) => ({ type: "Feature", id, geometry: { type: "Point", coordinates: [lon, lat] }, properties: { kind, label: id } });
  await page.route("**/mapkit/token", (route) => route.fulfill({ json: { token: "signed.jwt.token", expires: 1 } }));
  await page.route("https://cdn.apple-mapkit.com/**", (route) => route.fulfill({ contentType: "text/javascript", body: MAPKIT_STUB }));
  await page.route("**/map", (route) => route.fulfill({ json: { type: "FeatureCollection", features: [
    pt("W1", "well", 5.000, 4.000), pt("P1", "area", 5.010, 4.010),
    { type: "Feature", id: "L1", geometry: { type: "LineString", coordinates: [[5.0, 4.0], [5.01, 4.01]] },
      properties: { kind: "pipeline", service: "gas lift", label: "Lift line" } }] } }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/`);
  await page.evaluate(() => { localStorage.removeItem("fuzer.basemap"); localStorage.setItem("fuzer.theme", "dark"); });
  await page.goto(`${url}/#/map`);
  await page.reload();
  const group = page.getByRole("group", { name: "Base map" });
  await group.waitFor();
  // The picker is icons, each named for a screen reader and on hover.
  assert.deepEqual(await group.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label"))), ["Standard", "Satellite"]);
  const state = () => page.evaluate(() => { const m = window.__mk.maps.at(-1);
    return { type: m.mapType, scheme: m.colorScheme, tokens: window.__mk.tokens, overlays: m.overlays.length,
             dashes: m.overlays.map((o) => o.style.lineDash.join(" ")), span: m.region.span.longitudeDelta }; });
  let s = await state();
  assert.deepEqual([s.type, s.scheme, s.tokens], ["standard", "dark", ["signed.jwt.token"]]);
  assert.equal(s.overlays, 2, "the line and its halo");
  assert.ok(s.dashes.includes("6 6"), "gas lift keeps its dash");
  assert.ok(s.span < 0.1, `fitted to the field, span ${s.span}`);
  assert.equal(await page.locator(".leaflet-container").count(), 0, "no Leaflet map");
  // #13: the stand-in copies of the markers go once MapKit draws its own.
  await page.waitForFunction(() => !document.querySelector(".mk-standin"));
  await group.getByRole("button", { name: "Satellite" }).click();
  assert.equal((await state()).type, "hybrid");
  // A Terrain choice saved from the free tiles shows as Standard on Apple Maps, which has no terrain map.
  await page.evaluate(() => localStorage.setItem("fuzer.basemap", "terrain"));
  await page.reload();
  await group.waitFor();
  assert.equal((await state()).type, "standard");
  assert.equal(await group.getByRole("button", { name: "Standard" }).getAttribute("aria-pressed"), "true");
  // A point opens its popup at the tap, with the link to the asset.
  await page.locator('.mk-point[title="P1"]').click();
  await page.locator(".map-popup").getByRole("link", { name: "P1" }).waitFor();
  await page.locator(".map-popup").getByRole("button", { name: "Close" }).click();
  assert.equal(await page.locator(".map-popup").count(), 0);
  // Apple refuses the token later: the same map redraws on free tiles.
  await page.evaluate(() => window.mapkit.fail("Unauthorized"));
  await page.locator(".leaflet-container").waitFor();
  assert.deepEqual(await page.getByRole("group", { name: "Base map" }).getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label"))),
                   ["Standard", "Satellite", "Terrain"]);
  await page.evaluate(() => { localStorage.removeItem("fuzer.basemap"); localStorage.removeItem("fuzer.theme"); });
});

async function expectHost(hosts, part) {
  for (let i = 0; i < 50 && !hosts.some((h) => h.includes(part)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(hosts.some((h) => h.includes(part)), `expected tiles from ${part}, got ${hosts.slice(-3)}`);
}

test("Add a source offers a connection for a subfolder when its folder's tables are all loaded (#412)", async () => {
  const system = { id: 1, name: "contractor", kind: null, description: null, owner: "ana", steward: null, timezone: null, encoding: null,
    decimal: null, date_format: null, rank: null, enabled: true, notes: null, datasets: [],
    connections: [{ id: 4, name: "files", type: "folder", config: {}, display: "data folder" }] };
  await page.route("**/sources/catalog", (route) => route.fulfill({ json: { systems: [system],
    types: { connections: { folder: { config: { path: "" }, secrets: [] } }, load_modes: [], drift_policies: [], statuses: [] },
    check_kinds: {}, data_dir: "/data", rebuild: { built_at: null, needed: false, changes: [] } } }));
  await page.route("**/sources/connections/4/test", (route) => route.fulfill({ json: { ok: true, steps: [] } }));
  await page.route("**/sources/connections/4/tables", (route) => route.fulfill({ json: { connection: "files", system: "contractor",
    type: "folder", tables: [{ table: "equipment", dataset: "contractor_equipment" }],
    subfolders: [{ name: "incoming", path: "incoming", tables: 6 }] } }));
  await page.goto(`${url}/#/sources?view=add&system=contractor&connection=4`);
  await page.getByText("Only tables directly in its folder are read.", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Add a connection for incoming/ (6 tables)" }).click();
  await page.getByRole("heading", { name: /Where is the data\?/ }).waitFor();
  assert.equal(await page.getByPlaceholder("name (default folder)").inputValue(), "incoming");
  assert.equal(await page.locator("input[value='incoming']").count() >= 2, true);  // the name and the path
});

test("a system says how its records matched, what is left for a steward and every automatic match (P2.1)", async () => {
  const system = { id: 1, name: "inspect", kind: null, description: null, owner: "ana", steward: null, timezone: null, encoding: null,
    decimal: null, date_format: null, rank: null, enabled: true, notes: null, datasets: ["inspections"], connections: [] };
  await page.route("**/sources/catalog", (route) => route.fulfill({ json: { systems: [system],
    types: { connections: {}, load_modes: [], drift_policies: [], statuses: [] },
    check_kinds: {}, data_dir: "/data", rebuild: { built_at: null, needed: false, changes: [] } } }));
  await page.route("**/sources/systems/inspect/workflows", (route) => route.fulfill({ json: { types: [], rules: [],
    webhook: { path: "/webhooks/inspect", secret: null, ready: false } } }));
  await page.route("**/sources/systems/inspect/context", (route) => route.fulfill({ json: {
    source: "inspect", records: 61, built_at: "2026-11-12T04:00:00Z", expects_match: ["tag"], needs_steward: 2, share: 0.0328, target: 0.1,
    decided: { key: 58, score: 1, pinned: 0, new: 2 }, links: { pct: 100, resolved: 1, total: 1, by_rel: {},
      listed: [{ src: "fz-tag-1", rel: "located_at", dst: "fz-area-1", src_label: "20-P-1001A", dst_label: "Train A", dst_kind: "area",
        confidence: 1, with_others: false, basis: "named by its key" }], unlinked: [] },
    steward: { to_confirm: 1, disagree: 0, unresolved: 0, unmatched: 1 },
    automatic: [{ ref: "inspect:inspection:20-p-1001a", source_key: "20-p-1001a", fuzer_id: "fz-tag-1", label: "20-P-1001A", kind: "tag",
      method: "key", confidence: 1, basis: "same key as the register", with: ["pi_af", "sap"] },
      { ref: "inspect:inspection:20 K 2100C", source_key: "20 K 2100C", fuzer_id: "fz-tag-2", label: "20-K-2100C", kind: "tag",
        method: "score", confidence: 0.993, basis: "matched on its values", with: ["sap"] }],
    unmatched: [{ source_key: "99-X-9999", fuzer_id: "fz-tag-9", label: "99-X-9999", kind: "tag" }] } }));
  await page.goto(`${url}/#/sources?view=systems`);
  await page.getByRole("button", { name: /inspect/ }).first().click();
  await page.getByText("61 records: 59 matched on their own, 2 new.", { exact: false }).waitFor();
  await page.getByText("2 need a steward (3%)", { exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "1 match to confirm", exact: true }).getAttribute("href"), "#/masterdata?tab=questions&kind=match");
  assert.equal(await page.getByRole("link", { name: "99-X-9999", exact: true }).getAttribute("href"), "#/e/fz-tag-9");
  let accepted = null;
  await page.route("**/sources/systems/inspect/context/new", (route) => {
    accepted = route.request().postDataJSON();
    return route.fulfill({ json: { accepted: 1 } });
  });
  await page.getByRole("button", { name: "They are new entities", exact: true }).click();
  await page.getByText("The record stays as new entities", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Confirm They are new entities", exact: true }).click();
  await page.getByRole("button", { name: "Automatic matches (59)", exact: true }).click();
  await page.getByRole("cell", { name: "99%", exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "20-K-2100C", exact: true }).getAttribute("href"), "#/e/fz-tag-2");
  assert.equal(accepted?.reason, "new entities, not ones the register has");
  let unlinked = null;
  await page.route("**/sources/systems/inspect/links/unlink", (route) => {
    unlinked = route.request().postDataJSON();
    return route.fulfill({ json: { unlinked: {} } });
  });
  await page.getByRole("button", { name: "Links it states (1)", exact: true }).click();
  await page.getByRole("button", { name: "Not this link", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
  for (let i = 0; i < 50 && !unlinked; i++) await page.waitForTimeout(50);
  assert.deepEqual([unlinked?.src, unlinked?.rel, unlinked?.dst], ["fz-tag-1", "located_at", "fz-area-1"]);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflows at ${width}`);
    await waveScreenshot(`system-context-${width}`);
  }
});

test("installing a source pack says what it added on Sources, Routing and Detection, linked there (P1.5)", async () => {
  await page.route("**/sources/catalog", (route) => route.fulfill({ json: { systems: [],
    types: { connections: {}, load_modes: [], drift_policies: [], statuses: [] },
    check_kinds: {}, data_dir: "/data", rebuild: { built_at: null, needed: false, changes: [] } } }));
  let posted = null;
  await page.route("**/sources/packs", (route) => {
    posted = route.request().postDataJSON();
    return route.fulfill({ json: { system: ["system measurement"], connections: ["export"],
      datasets: ["measurement_meters", "measurement_daily_volumes_with_a_very_long_name"],
      mappings: ["measurement/meter"], checks: ["measurement_meters: not_null meter_id"],
      exception_types: ["short_gas_day"], exception_rules: ["short day"], detectors: ["source_health"],
      unchanged: ["mapping measurement/day"] } });
  });
  await page.goto(`${url}/#/sources?view=systems`);
  await page.getByRole("button", { name: "Import a source pack…" }).click();
  await page.getByPlaceholder("fuzer_source_pack: 1 …").fill("fuzer_source_pack: 1\nsystem: {name: measurement}\n");
  await page.getByRole("button", { name: "Import", exact: true }).click();
  await page.getByRole("heading", { name: "On Detection" }).waitFor();
  assert.equal(posted.yaml.startsWith("fuzer_source_pack: 1"), true);
  for (const [name, target] of [["measurement_meters", "#/sources?view=dataset&name=measurement_meters"],
    ["short_gas_day", "#/routing?type=short_gas_day"], ["source_health", "#/settings?view=detection"]]) {
    assert.equal(await page.getByRole("link", { name, exact: true }).getAttribute("href"), target);
  }
  await page.getByRole("button", { name: "1 already in place" }).waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflows at ${width}`);
    await waveScreenshot(`pack-installed-${width}`);
  }
});

test("Rules shows each source's match thresholds with the precision measured at them, and adopts them (P2.2)", async () => {
  const row = (source, inUse, recommended, at) => ({ kind: "equipment", source, labels: "answer key and steward decisions",
    measured_at: "2026-11-12T02:00:00Z", measured_by: "ana", pairs: 5, same: 3, ambiguous: 0, target: 0.99,
    recommended, in_use: inUse, at_auto_accept: at });
  let rules = { ranks: [{ name: "sap", rank: 10, enabled: true }], rules: [],
    calibration: [row("maximo", { auto_accept: 0.9, review_min: 0.6 }, { auto_accept: 1.0, review_min: 0.6 },
      { threshold: 0.92, precision: 0.75, lower: 0.3, pairs: 4, recall: 1 })] };
  let adopted = 0;
  await page.route("**/sources/rules", (route) => route.fulfill({ json: rules }));
  await page.route("**/sources/calibration/adopt", (route) => {
    adopted++;
    rules = { ...rules, calibration: [row("maximo", { auto_accept: 1.0, review_min: 0.6 }, { auto_accept: 1.0, review_min: 0.6 },
      { threshold: 1.0, precision: 1, lower: 0.44, pairs: 3, recall: 0.67 })] };
    return route.fulfill({ json: { maximo: { auto_accept: 1.0, review_min: 0.6 } } });
  });
  await page.goto(`${url}/#/sources?view=rules`);
  const card = page.locator(".match-confidence");
  await card.getByText("75% correct of 4 pairs").waitFor();
  await card.getByText("measured: 1.00").waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflows at ${width}`);
    await waveScreenshot(`match-confidence-${width}`);
  }
  await card.getByRole("button", { name: /Use the measured thresholds for maximo/ }).click();
  await card.getByText("100% correct of 3 pairs").waitFor();
  assert.equal(adopted, 1);
  assert.equal(await card.getByRole("button", { name: /Use the measured thresholds/ }).count(), 0);
});

test("Data review is the Questions tab of Master data, old links land on the same kind, and a case opens its question (P2.3)", async () => {
  await page.route("**/review?*", (route) => {
    const kind = new URL(route.request().url()).searchParams.get("kind");
    return route.fulfill({ json: kind === "conflict" ? [
      { id: 4, kind: "conflict", label: "20-P-1001A", description: "Export pump", payload: { fuzer_id: "fz-1", field: "manufacturer",
        chosen: "Flowserve", values: [{ value: "Flowserve", source: "sap", source_key: "1" }, { value: "FLOWSERVE", source: "maximo", source_key: "MX-1" }] } },
      { id: 9, kind: "conflict", label: "20-K-2200B", description: "Compressor", payload: { fuzer_id: "fz-2", field: "model",
        chosen: "JGK/4", values: [{ value: "JGK/4", source: "sap", source_key: "2" }, { value: "JGK4", source: "maximo", source_key: "MX-2" }] } },
    ] : [] });
  });
  await page.goto(`${url}/#/review?kind=conflict`);
  await page.waitForURL(/#\/masterdata\?tab=questions&kind=conflict/);
  await page.getByRole("heading", { level: 1, name: "Master data" }).waitFor();
  assert.equal(await page.getByRole("link", { name: /Questions/ }).getAttribute("aria-current"), "page");
  await page.getByText("20-P-1001A").first().waitFor();
  // Opened from its case: that question comes first.
  await page.goto(`${url}/#/masterdata?tab=questions&kind=conflict&item=9`);
  await page.getByText("20-K-2200B").first().waitFor();
  const first = await page.locator(".review").first().innerText();
  assert.match(first, /20-K-2200B/);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflows at ${width}`);
    await waveScreenshot(`masterdata-questions-${width}`);
  }
});

test("ten like answers become a rule a steward accepts, and it answers the rest (P6.5)", async () => {
  await context.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  const rule = { source: "ptw", kind: "sap:equipment", prefix: "eq", suffix: "",
    rule: "A PTW value that is a SAP equipment key with 'EQ' before names that item" };
  let learned = { proposals: [{ ...rule, taught: 10, would_answer: 2, rows: 2,
    examples: [{ id: 1, value: "EQ-30000003", kind: "tag", key: "20-K-2100B" }],
    values: [{ value: "EQ-30000011", rows: 1, rel: "covers", fuzer_id: "fz-1", key: "20-P-2101A" },
             { value: "EQ-30000019", rows: 1, rel: "covers", fuzer_id: "fz-2", key: "20-V-2001" }] }], rules: [] };
  let sent = null;
  await page.route("**/stewardship/unresolved", (route) => route.fulfill({ json: [
    { source: "ptw", rel: "covers", value: "EQ-30000011", rows: 1, aliased: false, built_at: "2026-11-12T00:00:00Z" }] }));
  await page.route("**/stewardship/learned", (route) => route.fulfill({ json: learned }));
  await page.route("**/stewardship/learned/accept", (route) => {
    sent = route.request().postDataJSON();
    learned = { proposals: [], rules: [{ ...rule, id: 4, status: "accepted", decided_by: "ana", decided_at: "2026-11-12T08:00:00Z",
      reason: null, answers: 2 }] };
    return route.fulfill({ json: { recorded: 2 } });
  });
  await page.goto(`${url}/#/masterdata?tab=unresolved`);
  await page.getByText("A PTW value that is a SAP equipment key with 'EQ' before names that item.").waitFor();
  await page.getByRole("button", { name: "It would answer 2 more values on 2 rows" }).click();
  assert.equal(await page.getByRole("link", { name: "20-V-2001" }).getAttribute("href"), "#/e/fz-2");
  await page.getByRole("button", { name: "Accept rule" }).click();
  await page.getByRole("button", { name: "Confirm Accept rule" }).click();
  await page.getByRole("cell", { name: rule.rule }).waitFor();
  assert.deepEqual(sent, { source: "ptw", kind: "sap:equipment", prefix: "eq", suffix: "", by: "ana", reason: "10 like answers" });
});

test("like questions are answered once, for new ones too when asked (P2.3c)", async () => {
  await context.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  let groups = [{ kind: "match", key: "match|jde+maximo|the maker is unknown on one side", count: 6, items: [1, 2, 3, 4, 5, 6],
    label: "jde and maximo records at the same tag where the maker is unknown on one side", standing: null,
    options: [{ decision: "accept", label: "The same item, each pair" }, { decision: "reject", label: "Keep each pair apart" }] }];
  let sent = null;
  await page.route("**/review/groups?*", (route) => route.fulfill({ json: groups }));
  await page.route("**/review/groups", (route) => {
    sent = route.request().postDataJSON();
    groups = [];
    return route.fulfill({ json: { decided: [1, 2, 3, 4, 5], skipped: [{ id: 6, why: "already pinned the other way" }], rebuild: null } });
  });
  await page.goto(`${url}/#/masterdata?tab=questions&kind=match`);
  const card = page.locator(".like-questions");
  await card.getByText("6 × jde and maximo records at the same tag where the maker is unknown on one side").waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflows at ${width}`);
    await waveScreenshot(`like-questions-${width}`);
  }
  await card.getByLabel("and new ones like these").check();
  await card.getByRole("button", { name: "Keep each pair apart" }).click();
  const ask = page.getByRole("dialog", { name: "Keep each pair apart for all 6 questions, and for new ones like them?" });
  await ask.getByRole("button", { name: "Confirm", exact: true }).click();
  await page.getByText("Answered 5 of 6; 1 left for you (already pinned the other way).").waitFor();
  assert.deepEqual(sent, { key: "match|jde+maximo|the maker is unknown on one side", decision: "reject", standing: true, by: "ana" });
});

test("review custom-value confirmation and cancellation do not resubmit the containing form", async () => {
  await page.route("**/review?*", (route) => route.fulfill({ json: [
    { id: 8, kind: "conflict", payload: { fuzer_id: "tag-1", field: "description", chosen: "a",
      values: [{ value: "a", source: "sap", source_key: "1" }] } },
  ] }));
  const writes = [];
  await page.route("**/review/8", (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { decided: 8 } });
  });
  await page.goto(`${url}/#/review?kind=conflict`);
  await page.getByPlaceholder("or type the correct value").fill("corrected value");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await page.getByRole("group", { name: "Confirm review decision" }).count(), 0);
  assert.deepEqual(writes, []);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Confirm decision", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Saved #8" }).waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].value, "corrected value");
});

test("a question that came back says why, and can be sent for a field check (P2.4)", async () => {
  await page.route("**/review?*", (route) => route.fulfill({ json: [
    { id: 9, kind: "conflict", label: "20-P-1001A", description: null, payload: { fuzer_id: "tag-1", field: "manufacturer",
      chosen: "Flowserve", values: [{ value: "Flowserve", source: "sap", source_key: "1" }, { value: "Sulzer", source: "jde", source_key: "2" }],
      returned: { kind: "master_data", system: "jde", why: "JDE's owner rejected the correction: the nameplate says Sulzer. Look at it again." } } },
  ] }));
  const writes = [];
  await page.route("**/review/9", (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { decided: 9 } });
  });
  await page.goto(`${url}/#/masterdata?tab=questions&kind=conflict`);
  await page.getByText("JDE's owner rejected the correction: the nameplate says Sulzer.").waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `overflows at ${width}`);
    await waveScreenshot(`question-returned-${width}`);
  }
  await page.getByRole("button", { name: "Check it in the field", exact: true }).click();
  await page.getByRole("button", { name: "Confirm decision", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Saved #9" }).waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].decision, "field");
});

test("an asset says what is known, what is missing and what each gap holds back; Master data ranks the gaps (P2.5)", async () => {
  await page.route("**/entities/tag-e5002/map", (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/entities/tag-e5002", (route) => route.fulfill({ json: { fuzer_id: "tag-e5002", kind: "tag",
    label: "E1-E-5002", golden: { description: { value: "Propane Chiller" } }, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.route("**/entities/tag-e5002/context", (route) => route.fulfill({ json: {
    fuzer_id: "tag-e5002", label: "E1-E-5002", description: "Propane Chiller", class_name: "Heat exchangers", area: "Train E1",
    criticality: null, score: 0.571, blocked: ["excursions", "iow_breaches"], of: null, item_id: 41,
    known: [{ check: "class", label: "Equipment class", has: true, expected: true },
      { check: "limits", label: "Limits", has: false, expected: true },
      { check: "documents", label: "Documents", has: false, expected: false }],
    gaps: [{ check: "limits", label: "Limits", missing: "no alarm limits, IOWs or normal ranges", prevents: "excursion and IOW cases",
      usual: "89% of heat exchangers have it", detectors: [{ name: "excursions", title: "Process excursions" }, { name: "iow_breaches", title: "IOW breaches" }] }],
    suggestions: [{ target: "doc-pc", target_label: "Propane chiller datasheet", rel: "applies_to", confidence: 0.4,
      kinds: ["class_guide"], basis: ["it applies to its equipment class"] }] } }));
  const answers = [];
  await page.route("**/entities/tag-e5002/placement", (route) => { answers.push(route.request().postDataJSON()); return route.fulfill({ json: { accepted: true } }); });
  await page.route("**/entities/tag-e5002/lineage", (route) => route.fulfill({ json: { fuzer_id: "tag-e5002", kind: "tag",
    merged_into: null, systems: [], rules: {}, reviewed: [], fixes: [], pins: [], identity: [], work: { count: 0, recent: [] },
    writebacks: [], note: "" } }));
  await page.goto(`${url}/#/e/tag-e5002?tab=record`);
  const panel = page.locator(".asset-context");
  await panel.getByText("Holds back Process excursions; IOW breaches; excursion and IOW cases. 89% of heat exchangers have it.").waitFor();
  await panel.getByText("57% of what heat exchangers usually have").waitFor();
  assert.equal(await panel.getByText("Missing", { exact: true }).count(), 1);
  assert.equal(await panel.getByText("Not recorded", { exact: true }).count(), 1);
  assert.equal(await panel.getByRole("link", { name: "Open case", exact: true }).getAttribute("href"), "#/cases/41");
  // a ranked suggestion for the gap, with its evidence; the steward's answer is posted (P2.1d)
  await panel.getByText("it applies to its equipment class").waitFor();
  await panel.getByRole("button", { name: "Yes", exact: true }).click();
  for (let i = 0; i < 50 && !answers.length; i++) await page.waitForTimeout(50);
  assert.deepEqual(answers[0] && { rel: answers[0].rel, target: answers[0].target, accept: answers[0].accept },
    { rel: "applies_to", target: "doc-pc", accept: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `asset overflows at ${width}`);
    await panel.scrollIntoViewIfNeeded();
    await waveScreenshot(`asset-context-${width}`);
  }
  await page.route("**/stewardship/context", (route) => route.fulfill({ json: {
    checks: [{ check: "limits", label: "Limits" }, { check: "measured", label: "Historian points" }],
    top: [{ fuzer_id: "tag-e5002", label: "E1-E-5002", description: "Propane Chiller", class_name: "Heat exchangers", area: "Train E1",
      criticality: null, score: 0.571, missing: ["measured", "limits"], blocked: ["excursions", "iow_breaches", "drifts"], value: 3, item_id: 41 }],
    areas: [{ name: "Train E1", assets: 6, blocked: 2, score: 0.842, gaps: [{ check: "limits", label: "Limits", assets: 2 }] }],
    classes: [{ name: "Wells", assets: 2, blocked: 0, score: null, gaps: [] }] } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/masterdata?tab=context`);
  const top = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Checks held back", exact: true }) });
  await top.getByText("historian points, limits", { exact: true }).waitFor();
  await top.getByText("Propane Chiller · Heat exchangers · criticality not assessed", { exact: true }).waitFor();
  assert.equal(await top.getByRole("link", { name: "Open", exact: true }).getAttribute("href"), "#/cases/41");
  await page.getByText("limits (2)", { exact: true }).waitFor();
  await page.getByText("too few to say", { exact: true }).waitFor();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `master data overflows at ${width}`);
    await waveScreenshot(`context-tab-${width}`);
  }
});

test("the menu is a grid of app icons whose names are a setting", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url);
  const nav = page.getByRole("navigation", { name: "Main", exact: true });
  const home = nav.getByRole("link", { name: "Tower", exact: true });
  await home.waitFor();
  const icon = await home.locator(".nav-tile-icon").boundingBox();
  assert.ok(icon && Math.abs(icon.width - icon.height) < 1, "Each page is a square icon");
  assert.equal(await home.locator(".nav-tile-label").isVisible(), true);
  await page.goto(`${url}/#/settings`);
  await page.getByRole("checkbox", { name: "Names under the menu icons" }).uncheck();
  // The names leave the screen, not the links: each icon is still named for a screen reader and on hover.
  await page.waitForFunction(() => document.querySelector("#sidebar .nav-tile-label").getBoundingClientRect().width <= 1);
  assert.equal(await home.getAttribute("title"), "Tower");
  await page.reload();
  await home.waitFor();
  assert.equal(await page.getByRole("checkbox", { name: "Names under the menu icons" }).isChecked(), false);
  await page.getByRole("checkbox", { name: "Names under the menu icons" }).check();
  await page.waitForFunction(() => document.querySelector("#sidebar .nav-tile-label").getBoundingClientRect().width > 20);
});

test("main menu has no Demo entry and keeps existing primary destinations and specialist routes", async () => {
  await page.goto(url);
  const nav = page.getByRole("navigation", { name: "Main", exact: true });
  await nav.getByRole("link", { name: "Explore", exact: true }).waitFor();
  const expected = ["#/", "#/inbox", "#/plan", "#/browse", "#/ask", "#/reports", "#/sources", "#/jobs", "#/settings"];
  const links = await nav.locator("a").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
  assert.deepEqual(new Set(links), new Set(expected));
  assert.equal(links.length, new Set(links).size, "One navigation entry per existing surface");
  assert.deepEqual(await nav.locator("a .nav-tile-label").allTextContents(), ["Tower", "Work", "Plan", "Explore", "Ops IQ", "Reports", "Sources", "Jobs", "Settings"]);
  // Demo left the menu; its page still opens from a direct link.
  await page.goto(`${url}/#/demo`);
  await page.getByRole("heading", { level: 1, name: "Demo", exact: true }).waitFor();
  assert.equal(await nav.getByRole("link", { name: "Demo", exact: true }).count(), 0);
  assert.equal(await page.getByRole("navigation", { name: "Demo pages", exact: true }).count(), 0);
  await nav.getByRole("link", { name: "Reports", exact: true }).click();
  const reports = page.getByRole("navigation", { name: "Reports pages", exact: true });
  await reports.waitFor();
  assert.deepEqual(await reports.locator("a").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("href"))),
    ["#/reports", "#/downtime", "#/incidents", "#/metrics", "#/regulatory", "#/lessons", "#/studies"]);
  // Explore is one page, the entity list; the plant-wide map, network and 3D keep their links and light Explore.
  await nav.getByRole("link", { name: "Explore", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Explore", exact: true }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Explore pages", exact: true }).count(), 0);
  for (const route of ["#/map", "#/network", "#/3d"]) {
    await page.goto(`${url}/${route}`);
    await nav.locator('a[href="#/browse"][aria-current="page"]').waitFor();
  }
  // Work opens on My work (#1345); the old links to it land there and light Work.
  for (const [route, to] of [["#/work", /#\/inbox$/], ["#/list?waiting_on=me", /#\/inbox$/], ["#/field", /#\/inbox$/]]) {
    await page.goto(`${url}/${route}`);
    await page.waitForURL(to);
    await nav.locator('a[href="#/inbox"][aria-current="page"]').waitFor();
  }
  // My work, List, Board and Master data are Work's pages (P5.26f).
  assert.deepEqual(await page.getByRole("navigation", { name: "Work pages", exact: true }).locator("a").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("href"))),
    ["#/inbox", "#/list", "#/board", "#/masterdata"]);
  for (const route of ["#/handover", "#/review", "#/masterdata"]) {
    await page.goto(`${url}/${route}`);
    await nav.locator('a[href="#/inbox"][aria-current="page"]').waitFor();
  }
  // The pages that left the menu still open, under the entry that owns them now (#554).
  await page.route("**/plan/schedules", (route) => route.fulfill({ json: [] }));
  await page.route("**/plan/resources/load*", (route) => route.fulfill({ json: { start: "2026-11-01", end: "2026-12-01", days: 30, resources: [] } }));
  await page.route("**/plan/resources", (route) => route.fulfill({ json: [] }));
  for (const [route, owner, area] of [["#/processes", "Workflows", "Settings pages"],
    ["#/plan?resources=1", "Resources", "Plan pages"], ["#/plan?schedules=1", "Schedules", "Plan pages"]]) {
    await page.goto(`${url}/${route}`);
    await page.getByRole("navigation", { name: area, exact: true }).locator(`a[aria-current="page"]`, { hasText: owner }).waitFor();
  }
  await nav.getByRole("link", { name: "Sources", exact: true }).click();
  await page.getByRole("navigation", { name: "Sources pages", exact: true }).getByRole("link", { name: "Ontology", exact: true }).waitFor();
  await page.goto(`${url}/#/ontology`);
  await nav.locator('a[href="#/sources"][aria-current="page"]').waitFor();
  await nav.getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("navigation", { name: "Settings pages", exact: true }).getByRole("link", { name: "Docs", exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  await nav.getByRole("link", { name: "Sources", exact: true }).click();
  await page.waitForURL(/#\/sources$/);
  const menu = page.getByRole("button", { name: "Open menu", exact: true });
  await menu.waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Open menu");
  await page.waitForFunction(() =>
    document.querySelector('#sidebar nav[aria-label="Main"] a[href="#/sources"][aria-current="page"]'));
  await page.getByRole("heading", { name: "Sources", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  // The sheet doesn't repeat the bottom bar (#31): its icons are the rest, and every page inside an area is named under
  // them, so Map or Incidents is one tap from anywhere.
  await menu.click();
  assert.deepEqual(await page.locator('#sidebar nav[aria-label="Main"] .nav-tile:visible .nav-tile-label').allTextContents(),
    ["Plan", "Ops IQ", "Sources", "Jobs", "Settings"]);
  const pages = page.getByRole("navigation", { name: "All pages", exact: true });
  await pages.getByRole("link", { name: "Incidents", exact: true }).click();
  await page.waitForURL(/#\/incidents$/);
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await pages.isVisible(), false, "the desk's sidebar has the area tabs instead");
});

test("primary destination navigation keeps page headings and active context aligned", async () => {
  await page.route("**/demo/investigation", (route) => route.fulfill({ json: investigation }));
  await page.goto(url);
  const nav = page.getByRole("navigation", { name: "Main", exact: true });
  await nav.locator("a").first().waitFor();
  const destinations = [
    { label: "Tower", href: "#/", heading: "Tower" },
    { label: "Explore", href: "#/browse", heading: "Explore" },
    { label: "Reports", href: "#/reports", heading: "Reports", area: "Reports pages", current: "Reports" },
    { label: "Work", href: "#/inbox", heading: "My work", area: "Work pages", current: "My work" },
    { label: "Plan", href: "#/plan", heading: "Plan", area: "Plan pages", current: "Plan" },
    { label: "Sources", href: "#/sources", heading: "Sources" },
    { label: "Jobs", href: "#/jobs", heading: "Jobs" },
    { label: "Settings", href: "#/settings", heading: "Application settings", area: "Settings pages", current: "Application settings" },
  ];
  await nav.getByRole("link", { name: "Explore", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { level: 1, name: "Explore", exact: true }).waitFor();
  await page.waitForFunction(() =>
    document.querySelector('#sidebar nav[aria-label="Main"] a[aria-current="page"]')?.getAttribute("href") === "#/browse");
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), "H1");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Explore");
  for (const destination of destinations) {
    await page.goto(`${url}/${destination.href}`);
    await page.waitForFunction((href) =>
      document.querySelector('#sidebar nav[aria-label="Main"] a[aria-current="page"]')?.getAttribute("href") === href,
    destination.href);
    await page.getByRole("heading", { level: 1, name: destination.heading, exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { level: 1 }).count(), 1);
    if (destination.area) {
      const area = page.getByRole("navigation", { name: destination.area, exact: true });
      await area.getByRole("link", { name: destination.current, exact: true }).waitFor();
      assert.equal(await area.locator('a[aria-current="page"]').count(), 1);
      assert.equal(await area.getByRole("link", { name: destination.current, exact: true }).getAttribute("aria-current"), "page");
    }
  }
});

test("fresh Microsoft visitor gets a responsive sign-in entry without preloading protected APIs", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true, user: null } }));
  const protectedRequests = [];
  page.on("request", (request) => {
    if (["/stats", "/jobs", "/assistant/ask", "/demo/investigation"].includes(new URL(request.url()).pathname)) {
      protectedRequests.push(request.url());
    }
  });
  await page.goto(url);
  await page.getByRole("heading", { name: "Sign in" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Continue with Microsoft" }).getAttribute("href"), "/auth/login");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(protectedRequests, []);
});

test("the demo account signs in with its username and password beside Microsoft", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  let signedIn = false;
  await page.route("**/auth/me", (route) => route.fulfill({ json: signedIn
    ? { mode: "microsoft", configured: true, user: signedInUser }
    : { mode: "microsoft", configured: true, user: null, demo_sign_in: true } }));
  await page.route("**/stats", (route) => route.fulfill({ json: {
    facility: "OKAN", pack: "okan", records: 100, entities: { tag: 1 }, edges: 1, open_reviews: {}, rebuild: {},
  } }));
  const sent = [];
  await page.route("**/auth/password", async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    if (body.password !== "demo") return route.fulfill({ status: 403, json: { detail: "Wrong username or password" } });
    signedIn = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto(url);
  await page.getByRole("heading", { level: 1, name: "Sign in", exact: true }).waitFor();
  await page.getByRole("link", { name: "Continue with Microsoft" }).waitFor();
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  assert.equal(await submit.isDisabled(), true);
  await page.getByLabel("Username").fill("demo");
  await page.getByLabel("Password").fill("wrong");
  await submit.click();
  await page.getByRole("alert").filter({ hasText: "Wrong username or password" }).waitFor();
  await page.getByLabel("Password").fill("demo");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByLabel("Password").press("Enter");
  await page.getByRole("link", { name: "Skip to content" }).waitFor({ state: "attached" });
  assert.deepEqual(sent, [{ username: "demo", password: "wrong" }, { username: "demo", password: "demo" }]);
});

test("sign-in setup and session failures have useful retry paths", async () => {
  let configured = false;
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured, user: null } }));
  await page.goto(url);
  await page.getByRole("alert").filter({ hasText: "not been configured" }).waitFor();
  configured = true;
  await page.getByRole("button", { name: "Check again" }).click();
  await page.getByRole("link", { name: "Continue with Microsoft" }).waitFor();
  await page.goto(`${url}/#/?signin=expired`);
  await page.getByRole("alert").filter({ hasText: "Sign-in expired" }).waitFor();
});

test("approved reader completes the keyless journey with trusted identity and no administrative API calls", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "system"));
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true, user: signedInUser } }));
  await page.route("**/stats", (route) => route.fulfill({ json: {
    facility: "OKAN", pack: "okan", records: 100, entities: { tag: 1 }, edges: 1, open_reviews: {}, rebuild: {},
  } }));
  await page.route("**/demo/investigation", (route) => route.fulfill({ json: investigation }));
  const administrative = [];
  page.on("request", (request) => {
    if (/^\/(jobs|sources|settings)(\/|$)/.test(new URL(request.url()).pathname)) administrative.push(request.url());
  });
  await page.goto(`${url}/#/demo`);
  await page.getByRole("link", { name: "Next: Trace an issue", exact: true }).click();
  await page.getByRole("link", { name: "Start guided investigation", exact: true }).click();
  await page.getByRole("link", { name: "Next: Meet the asset", exact: true }).click();
  await page.getByRole("link", { name: "Next: Inspect the evidence", exact: true }).click();
  await page.getByRole("link", { name: "Next: Read the finding", exact: true }).click();
  await page.getByText("What the loaded records establish", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Finish investigation", exact: true }).click();
  await page.getByRole("button", { name: "Account: Test participant", exact: true }).click();
  await page.getByRole("dialog", { name: "Account" }).getByRole("heading", { name: "Test participant", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "system", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "Sources", exact: true }).count(), 0);
  assert.deepEqual(administrative, []);
});

test("pending account can bootstrap only with a setup code and then reach owner-managed access", async () => {
  let owner = false;
  await page.route("**/auth/me", (route) => route.fulfill({ json: {
    mode: "microsoft", configured: true, needs_owner: !owner,
    user: { ...signedInUser, enabled: owner, owner },
  } }));
  await page.route("**/auth/bootstrap", async (route) => {
    assert.equal(route.request().headers()["x-fuzer-csrf"], "browser-csrf-test");
    assert.equal(route.request().postDataJSON().token, "test-setup-code-at-least-thirty-two-characters");
    owner = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/auth/access", (route) => route.fulfill({ json: {
    accounts: [{ ...signedInUser, owner: true }], roles: [{ name: "reader", description: "Read", permissions: ["read"] }],
    permissions: { read: "Browse evidence", ai: "Run paid AI" },
  } }));
  await page.goto(url);
  await page.getByRole("heading", { name: "Set up the first owner" }).waitFor();
  await page.getByLabel("Owner setup code").fill("test-setup-code-at-least-thirty-two-characters");
  await page.getByRole("button", { name: "Set up owner access" }).click();
  await page.getByRole("button", { name: /^Account/ }).click();
  await page.getByRole("link", { name: "Manage users" }).click();
  await page.getByRole("heading", { name: "Users", exact: true }).waitFor();
  // How Users works is in the docs: the account menu's one Help entry opens the page for this screen.
  await page.getByRole("button", { name: /^Account/ }).click();
  assert.equal(await page.getByRole("link", { name: "Help" }).getAttribute("href"), "https://areed145.github.io/fuzer/identity/");
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Application role definitions" }).click();
  await page.getByRole("heading", { name: "Add an application role", exact: true }).waitFor();
});

test("each sign-in state names what happened and its next action at desktop and mobile without protected reads", async () => {
  const pending = { ...signedInUser, enabled: false, roles: [], permissions: [] };
  const states = [
    { name: "fresh", me: { configured: true, user: null }, heading: "Sign in", action: ["link", "Continue with Microsoft"] },
    { name: "unconfigured", me: { configured: false, user: null }, heading: "Sign-in is not available yet", action: ["button", "Check again"] },
    { name: "sign-in-failed", me: { configured: true, user: null }, hash: "#/?signin=failed", heading: "Sign-in did not complete", action: ["link", "Continue with Microsoft"] },
    { name: "sign-in-unreachable", me: { configured: true, user: null }, hash: "#/?signin=unavailable", heading: "Microsoft sign-in is unreachable", action: ["link", "Continue with Microsoft"] },
    { name: "check-failed", status: 503, heading: "Sign-in could not be checked", action: ["button", "Reload sign-in"] },
    { name: "pending", me: { configured: true, user: pending }, heading: "Your account is ready for approval", action: ["button", "Check approval"] },
    { name: "first-owner", me: { configured: true, needs_owner: true, user: pending }, heading: "Set up the first owner", action: ["button", "Set up owner access"] },
    { name: "no-read", me: { configured: true, user: { ...pending, enabled: true } }, heading: "Your account needs application access", action: ["button", "Check access"] },
  ];
  let current;
  await page.route("**/auth/me", (route) => current.status
    ? route.fulfill({ status: current.status, json: { detail: "Service unavailable" } })
    : route.fulfill({ json: { mode: "microsoft", ...current.me } }));
  const protectedRequests = [];
  page.on("request", (request) => {
    if (["/stats", "/work/inbox", "/auth/access", "/jobs"].includes(new URL(request.url()).pathname)) protectedRequests.push(request.url());
  });
  for (const state of states) {
    current = state;
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${url}/${state.hash ?? ""}`);
      await page.reload();  // a hash-only goto keeps the page, and its last session check
      await page.getByRole("heading", { level: 1, name: state.heading, exact: true }).waitFor();
      await page.getByRole(state.action[0], { name: state.action[1], exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${state.name} overflows at ${width}`);
      await waveScreenshot(`sign-in-${state.name}-${width}`);
    }
  }
  assert.deepEqual(protectedRequests, []);
});

test("sign-in recovery works from the keyboard, shows its check and moves focus to the new state", async () => {
  let configured = false;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/auth/me", async (route) => {
    if (configured) await held;  // the second check waits until the test has seen it in progress
    await route.fulfill({ json: { mode: "microsoft", configured, user: null } });
  });
  await page.goto(url);
  await page.getByRole("heading", { level: 1, name: "Sign-in is not available yet", exact: true }).waitFor();
  configured = true;
  const check = page.getByRole("button", { name: "Check again", exact: true });
  for (let i = 0; i < 10 && !(await check.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  assert.equal(await check.evaluate((el) => el === document.activeElement), true, "Check again is reachable with Tab");
  await page.keyboard.press("Enter");
  const busy = page.getByRole("button", { name: "Checking...", exact: true });
  await busy.waitFor();
  assert.equal(await busy.isDisabled(), true);
  release();
  const heading = page.getByRole("heading", { level: 1, name: "Sign in", exact: true });
  await heading.waitFor();
  await page.waitForFunction(() => document.activeElement?.tagName === "H1");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Continue with Microsoft");
});

test("the first owner can submit the setup code from the keyboard", async () => {
  let owner = false;
  await page.route("**/auth/me", (route) => route.fulfill({ json: {
    mode: "microsoft", configured: true, needs_owner: !owner, user: { ...signedInUser, enabled: owner, owner },
  } }));
  await page.route("**/auth/bootstrap", async (route) => { owner = true; await route.fulfill({ json: { ok: true } }); });
  await page.route("**/stats", (route) => route.fulfill({ json: {
    facility: "OKAN", pack: "okan", records: 100, entities: { tag: 1 }, edges: 1, open_reviews: {}, rebuild: {},
  } }));
  await page.goto(url);
  await page.getByRole("heading", { level: 1, name: "Set up the first owner", exact: true }).waitFor();
  await page.getByText("nobody can approve accounts", { exact: false }).waitFor();
  await page.getByLabel("Owner setup code").focus();
  await page.keyboard.type("test-setup-code-at-least-thirty-two-characters");
  await page.keyboard.press("Enter");
  await page.getByRole("navigation", { name: "Main", exact: true }).waitFor();
});

test("expired server session exits protected pages and preserves a sign-in recovery path", async () => {
  let expired = false;
  await page.route("**/auth/me", (route) => route.fulfill({ json: {
    mode: "microsoft", configured: true, user: expired ? null : signedInUser,
  } }));
  await page.route("**/demo/investigation", (route) => {
    expired = true;
    return route.fulfill({ status: 401, json: { detail: "Sign in with Microsoft to continue" } });
  });
  await page.goto(`${url}/#/investigate/okan`);
  await page.getByRole("alert").filter({ hasText: "Your session has ended" }).waitFor();
  await page.getByRole("heading", { level: 1, name: "Your session has ended", exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.tagName === "H1");  // focus follows the ended session
  await page.getByRole("button", { name: "Reload sign-in" }).click();
  await page.getByRole("link", { name: "Continue with Microsoft" }).waitFor();
});

test("Okan journey connects Demo, asset, source evidence and a cited finding without writes or AI", async () => {
  const methods = [];
  await page.route("**/stats", (route) => route.fulfill({ json: {
    facility: "OKAN", pack: "okan", records: 100, entities: { tag: 1 }, edges: 1, open_reviews: {}, rebuild: {},
  } }));
  await page.route("**/demo/investigation", (route) => {
    methods.push(route.request().method());
    return route.fulfill({ json: investigation });
  });
  const paid = [];
  page.on("request", (request) => { if (request.url().includes("/assistant/") && request.method() !== "GET") paid.push(request.url()); });
  await page.goto(url);
  assert.equal(await page.getByRole("link", { name: "Start guided investigation", exact: true }).count(), 0);
  await page.goto(`${url}/#/demo`);
  await page.getByRole("link", { name: "Next: Trace an issue", exact: true }).click();
  await page.getByRole("link", { name: "Start guided investigation", exact: true }).click();
  await page.getByRole("heading", { name: "Understand the issue", exact: true }).waitFor();
  await page.getByText("Synthetic demo data", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Next: Meet the asset", exact: true }).click();
  await page.getByRole("heading", { name: "Meet the asset", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "investigation-step");
  await page.getByText("Train B second-stage compressor", { exact: false }).waitFor();
  await page.getByRole("link", { name: "Next: Inspect the evidence", exact: true }).click();
  await page.getByText("423 bbl recorded lost oil", { exact: true }).waitFor();
  await page.getByText("Last observed during ingestion:", { exact: false }).waitFor();
  await page.getByRole("link", { name: "Next: Read the finding", exact: true }).click();
  await page.getByText("What the loaded records establish", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Evidence 1", exact: true }).click();
  assert.equal(await page.locator("article.investigation-evidence").getAttribute("aria-current"), "true");
  await page.reload();
  await page.getByText("423 bbl recorded lost oil", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Next: Read the finding", exact: true }).click();
  await page.getByRole("link", { name: "Finish investigation", exact: true }).click();
  await page.getByRole("heading", { name: "Meet the agents", exact: true }).waitFor();
  assert.ok(methods.length > 0 && methods.every((method) => method === "GET"));
  assert.deepEqual(paid, []);
});

test("Okan deep links support mobile, keyboard, dark theme and history without overflow", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.route("**/demo/investigation", (route) => route.fulfill({ json: investigation }));
  await page.goto(`${url}/#/investigate/okan?step=evidence&evidence=fz-downtime`);
  // The linked evidence is shown, not folded, and its heading takes focus.
  await page.locator("article.investigation-evidence h3").waitFor();
  await page.waitForFunction(() => document.activeElement?.closest("article.investigation-evidence") && document.activeElement.tagName === "H3");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  await page.getByRole("link", { name: "Next: Read the finding", exact: true }).click();
  await page.getByRole("heading", { name: "Read the finding", exact: true }).waitFor();
  await page.goBack();
  await page.getByRole("heading", { name: "Inspect the evidence", exact: true }).waitFor();
});

test("Okan unavailable records and network failures have retry and exit paths", async () => {
  let ready = false;
  await page.route("**/demo/investigation", (route) => ready
    ? route.fulfill({ json: investigation })
    : route.fulfill({ status: 404, json: { detail: "The March Okan records are not loaded." } }));
  await page.goto(`${url}/#/investigate/okan`);
  await page.getByRole("alert").filter({ hasText: "not loaded" }).waitFor();
  await page.getByRole("link", { name: "Return home", exact: true }).waitFor();
  ready = true;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByRole("heading", { name: "Understand the issue", exact: true }).waitFor();
});

test("Demo visibility fails explicitly, recovers and follows global refresh without changing tools", async () => {
  let failed = true, enabled = true, reads = 0, investigations = 0;
  await page.route("**/demo/config", route => {
    reads++;
    return route.fulfill(failed ? { status: 429, json: { detail: "Server busy" } } : { json: { enabled } });
  });
  await page.route("**/demo/investigation", route => {
    investigations++;
    return route.fulfill({ json: investigation });
  });
  await page.goto(`${url}/#/demo`);
  await page.getByRole("alert").filter({ hasText: "Server busy" }).waitFor();
  assert.equal(reads, 1, "No automatic replay of rejected reads");
  failed = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await page.getByRole("heading", { name: "Get oriented", exact: true }).waitFor();
  enabled = false;
  await page.evaluate(() => window.dispatchEvent(new Event("fuzer:changed")));
  await page.getByText("Demo is disabled", { exact: true }).waitFor();
  const nav = page.getByRole("navigation", { name: "Main", exact: true });
  assert.equal(await nav.getByRole("link", { name: "Demo", exact: true }).count(), 0);
  assert.equal(await nav.getByRole("link", { name: "Reports", exact: true }).count(), 1);
  await page.goto(`${url}/#/investigate/okan?step=finding`);
  await page.getByText("Demo is disabled", { exact: true }).waitFor();
  assert.equal(investigations, 0);
  enabled = true;
  await page.getByRole("button", { name: "Check again", exact: true }).click();
  await page.getByRole("heading", { name: "Read the finding", exact: true }).waitFor();
});

test("Demo prepares a registered specialist question and confirms paid execution exactly once", async () => {
  await page.route("**/assistant/agents", route => route.fulfill({ json: {
    agents: [{ id: "registered-specialist", label: "Registered specialist", description: "Recorded backlog evidence",
      skills: ["Work readiness"], personas: ["Planner"], limits: ["No stock reservation"], human_decisions: ["People approve schedules"] }],
    unavailable: [{ agent: "registered-specialist", capability: "Transport", needed: "No transport records loaded" }],
  } }));
  const writes = [];
  await page.route("**/assistant/ask", route => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 429, json: { detail: "Server busy; inspect recorded jobs" } });
  });
  await page.goto(`${url}/#/demo?step=agents`);
  await page.getByText("No transport records loaded", { exact: false }).waitFor();
  await page.getByRole("button", { name: /Registered specialist/ }).click();
  await page.getByRole("link", { name: "Prepare a question for Registered specialist", exact: true }).click();
  await page.getByRole("heading", { name: "Ops IQ", exact: true }).waitFor();
  assert.match(await page.getByRole("textbox", { name: "Question for the operations assistant" }).inputValue(), /Registered specialist/);
  assert.deepEqual(writes, []);
  await page.getByRole("textbox", { name: "Question for the operations assistant" }).press("Enter");
  assert.deepEqual(writes, [], "Enter cannot bypass Demo paid confirmation");
  await page.getByRole("button", { name: "paid question", exact: true }).click();
  await page.getByRole("group", { name: "Confirm paid question", exact: true }).waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(writes, []);
  await page.getByRole("button", { name: "paid question", exact: true }).click();
  await page.getByRole("button", { name: "Confirm paid question", exact: true }).click();
  await page.getByText("Server busy; inspect recorded jobs", { exact: false }).waitFor();
  assert.equal(writes.length, 1);
  await page.getByRole("link", { name: "Return to Demo", exact: true }).click();
  await page.getByRole("heading", { name: "Meet the agents", exact: true }).waitFor();
});

const demoTask = {
  task: { task_id: 42, element: "review", name: "Review recorded evidence", kind: "user", state: "waiting",
    role: "engineer", assignee: null, requires_human: true, process_id: 9, item_id: 7, process_key: "upset",
    version: 1, definition_id: 1, attempts: 0 },
  item: { id: 7, title: "Loaded shared case", type: "upset", state: "open", subjects: [], created_by: "agent:sre" },
  data: {}, form: null, bulk: [], evidence: { agents: [], messages: [], comments: [], subjects: [] },
};
/** The demo case as its page loads it, waiting on step 42: the step is worked on the case (#1222). */
const demoCase = (state = "waiting") => ({ ...demoTask.item, events: [], processes: [{ id: 9, process_key: "upset", version: 1,
  definition_id: 1, parent_token: null, state: "running", outcome: null, data: {}, started_by: "agent:sre",
  started_at: "2024-03-14T12:00:00Z", path: [], open: state === "waiting" ? [{ id: 42, process_id: 9, element: "review",
    name: "Review recorded evidence", kind: "user", state: "waiting", flow: null, role: "engineer", assignee: null,
    requires_human: true, due_at: null, escalated_at: null, attempts: 0, error: null, created_at: "2024-03-14T12:00:00Z",
    finished_at: null, finished_by: null }] : [] }] });

test("Demo workflow uses loaded shared tasks, confirms changes and exposes ambiguous failure recovery", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  await page.route("**/work/items?*", route => route.fulfill({ json: {
    items: [{ ...demoTask.item, created_at: "2024-03-14T12:00:00Z", process_key: "upset" }], total: 1, overdue: 0, due_soon: 0,
  } }));
  await page.route("**/work/inbox?*", route => route.fulfill({ json: {
    person: "ana", roles: ["engineer"], mine: [], queue: [{ ...demoTask.task, title: demoTask.item.title }],
    counts: { mine: { total: 0 }, queue: { total: 1 } },
  } }));
  await page.route("**/work/tasks/42", route => route.fulfill({ json: demoTask }));
  await page.route("**/work/items/7", route => route.fulfill({ json: demoCase() }));
  const writes = [];
  await page.route("**/work/tasks/42/*", route => {
    writes.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    return route.fulfill({ status: 503, json: { detail: "Task response uncertain" } });
  });
  await page.goto(`${url}/#/demo?step=workflow`);
  await page.getByRole("link", { name: "Loaded shared case", exact: true }).click();
  await page.getByRole("heading", { name: "Loaded shared case", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Reassign", exact: true }).count(), 0);
  await page.getByRole("link", { name: "Return to Demo", exact: true }).click();
  // the step's old address opens its case, where the step is worked (#1222)
  await page.getByRole("link", { name: "Review recorded evidence", exact: true }).click();
  await page.getByRole("heading", { name: "Loaded shared case", exact: true }).waitFor();
  await page.locator(".case-next").getByText("Review recorded evidence", { exact: true }).waitFor();
  assert.deepEqual(writes, []);
  await page.getByRole("button", { name: "take this step", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(writes, []);
  await page.getByRole("button", { name: "Complete", exact: true }).click();
  await page.getByRole("heading", { name: "Review the response", exact: true }).waitFor();
  assert.deepEqual(writes, []);
  await page.getByRole("button", { name: "step completion", exact: true }).click();
  await page.getByRole("button", { name: "Confirm step completion", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Task response uncertain" }).waitFor();
  await page.getByText("Check what was saved before trying again", { exact: false }).waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, "/work/tasks/42/complete");
  await page.getByRole("link", { name: "Return to Demo", exact: true }).click();
  await page.getByRole("heading", { name: "Follow the work", exact: true }).waitFor();
});

test("Demo reader can inspect capabilities and task evidence without paid or workflow controls", async () => {
  await page.route("**/auth/me", route => route.fulfill({ json: { mode: "microsoft", configured: true, user: signedInUser } }));
  await page.route("**/work/tasks/42", route => route.fulfill({ json: demoTask }));
  await page.route("**/work/items/7", route => route.fulfill({ json: demoCase() }));
  const writes = [];
  page.on("request", request => { if (request.method() !== "GET") writes.push(request.url()); });
  await page.goto(`${url}/#/demo?step=agents`);
  await page.getByText("Paid questions require AI access", { exact: false }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Prepare a cross-domain question", exact: true }).count(), 0);
  await page.goto(`${url}/#/inbox/task/42?demo=workflow`);
  await page.getByText("Read-only. Changes need operate access", { exact: false }).waitFor();
  assert.equal(await page.getByRole("button", { name: /take this step|Complete|send the step/ }).count(), 0);
  assert.deepEqual(writes, []);
});

test("Demo paid success retains registered agent activity, citations and reported usage in Ask", async () => {
  await page.route("**/assistant/agents", route => route.fulfill({ json: {
    agents: [{ id: "maintenance-integrity", label: "Maintenance & Integrity", description: "Recorded reliability",
      personas: ["Engineer"], skills: [], limits: [], human_decisions: [] }], unavailable: [],
  } }));
  await page.route("**/assistant/ask", route => route.fulfill({ json: { job_id: "demo-job", conversation_id: "demo-conversation" } }));
  await page.route("**/assistant/jobs/demo-job", route => route.fulfill({ json: {
    id: "demo-job", status: "done", conversation_id: "demo-conversation", question: "Review historical evidence",
    answer: "Historical evidence is available; review the cited records.\n\nEvidence: fz-downtime-0123456789ab",
    seconds: 1, specialists: ["maintenance-integrity"],
    steps: [{ agent: "maintenance-integrity", tool: "maintenance_history", args: { ref: "20-K-2200B" } }],
    model_calls: 1, usage: { model_calls: 1, input: 100, output: 20, cache_read: 0, cache_write: 0, cost_usd: 0.01, models: {} },
  } }));
  await page.goto(`${url}/#/ask?demo=agents&q=Review%20historical%20evidence`);
  await page.getByRole("button", { name: "paid question", exact: true }).click();
  await page.getByRole("button", { name: "Confirm paid question", exact: true }).click();
  await page.getByText("Historical evidence is available; review the cited records.", { exact: true }).waitFor();
  await page.getByText("1 tool calls · 1 s · $0.01", { exact: true }).waitFor();
  await page.getByText("Specialists: Maintenance & Integrity", { exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "fz-downtime-0123456789ab", exact: true }).getAttribute("href"), "#/e/fz-downtime-0123456789ab");
  assert.equal(await page.getByRole("button", { name: "Yes & share learning", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Share in facility memory…", exact: true }).count(), 0);
  await page.getByRole("link", { name: "Return to Demo", exact: true }).waitFor();
});

test("Demo confirmed task completion refreshes recorded task state and prevents replay", async () => {
  let state = "waiting", writes = 0;
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  await page.route("**/work/tasks/42", route => route.fulfill({ json: {
    ...demoTask, task: { ...demoTask.task, state, finished_by: state === "done" ? "ana" : null },
  } }));
  await page.route("**/work/items/7", route => route.fulfill({ json: demoCase(state) }));
  await page.route("**/work/tasks/42/complete", route => {
    writes++; state = "done";
    return route.fulfill({ json: { process_state: "running" } });
  });
  await page.goto(`${url}/#/inbox/task/42?demo=workflow`);
  await page.getByRole("button", { name: "Complete", exact: true }).click();
  await page.getByRole("button", { name: "step completion", exact: true }).click();
  await page.getByRole("button", { name: "Confirm step completion", exact: true }).click();
  // the case reloads with no step open, so nothing is offered to complete again
  await page.locator(".case-next").getByText("Review recorded evidence", { exact: true }).waitFor({ state: "detached" });
  assert.equal(await page.getByRole("button", { name: "Complete", exact: true }).count(), 0);
  assert.equal(writes, 1);
});

test("Demo mobile route steps retain focus, history and non-overflowing layout", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/demo?step=evidence`);
  await page.getByRole("heading", { name: "Trace an issue", exact: true }).waitFor();
  await page.getByRole("link", { name: "Next: Meet the agents", exact: true }).click();
  await page.waitForFunction(() => document.activeElement?.id === "demo-step");
  await page.reload();
  await page.getByRole("heading", { name: "Meet the agents", exact: true }).waitFor();
  await page.goBack();
  await page.getByRole("heading", { name: "Trace an issue", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("Demo page mounts and global refresh stay below default authenticated admission limits", async () => {
  const responses = {
    "/stats": { facility: "OKAN", pack: "okan", records: 100, entities: {}, edges: 0, open_reviews: {}, rebuild: {} },
    "/demo/config": { enabled: true },
    "/ontology/declared": { groups: [], views: [], kinds: [], relations: [] },
    "/jobs/health": { available: false, level: "unknown", summary: "" },
    "/work/items": { items: [], total: 0, overdue: 0, due_soon: 0 },
    "/work/inbox": { person: "ana", roles: [], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } },
  };
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  let active = 0, maximum = 0, reads = 0;
  await page.route("**/*", async route => {
    const path = new URL(route.request().url()).pathname;
    if (!(path in responses)) return route.fallback();
    active++; maximum = Math.max(maximum, active); reads++;
    await new Promise(resolve => setTimeout(resolve, 25));
    active--;
    return route.fulfill({ json: responses[path] });
  });
  await page.goto(`${url}/#/demo?step=workflow`);
  await page.getByText("No workflow cases loaded", { exact: true }).waitFor();
  await page.getByText("No tasks are assigned or available in your queues.", { exact: false }).waitFor();
  const initial = reads;
  await page.evaluate(() => window.dispatchEvent(new Event("fuzer:changed")));
  await page.waitForFunction(() => !document.querySelector('[role="status"]'));
  await page.getByText("No workflow cases loaded", { exact: true }).waitFor();
  assert.ok(reads > initial, "Global refresh re-reads the active resources");
  assert.ok(maximum <= 4, `Browser queue maximum ${maximum}; server default is eight`);
});

test("Okan loading and transport errors keep recovery and navigation usable", async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/demo/investigation", async (route) => {
    await held;
    await route.abort("failed");
  });
  await page.goto(`${url}/#/investigate/okan`);
  await page.getByRole("status").filter({ hasText: "Loading" }).waitFor();
  await page.getByRole("heading", { name: "Guided investigation", exact: true }).waitFor();
  release();
  await page.getByRole("alert").waitFor();
  await page.getByRole("button", { name: "Try again", exact: true }).waitFor();
  await page.getByRole("link", { name: "Return home", exact: true }).click();
  await page.getByRole("heading", { name: "Tower", exact: true }).waitFor();
});

test("Appearance persists, overrides the OS and stays controlled when the effective color is unchanged", async () => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${url}/#/settings`);
  const select = page.getByLabel("Color theme");
  await select.selectOption("dark");
  assert.equal(await select.inputValue(), "dark");
  await select.selectOption("light");
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  const light = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.reload();
  assert.equal(await select.inputValue(), "light");
  await select.selectOption("dark");
  const dark = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  assert.notEqual(dark, light);
  await select.selectOption("system");
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  const second = await context.newPage();
  await second.goto(url);
  await second.evaluate(() => localStorage.setItem("fuzer.theme", "dark"));
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
});

test("mobile navigation traps focus, restores it on Escape and does not overlap the header", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  const menu = page.getByRole("button", { name: "Open menu", exact: true });
  await menu.click();
  await page.waitForFunction(() => document.body.style.overflow === "hidden");
  await page.waitForFunction(() => document.getElementById("sidebar").getBoundingClientRect().x === 0);
  // On a phone the Menu rises as a sheet: let it finish rising before checking what lies under its top.
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  assert.equal(await page.evaluate(() => document.getElementById("sidebar").contains(document.activeElement)), true);
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(() => document.getElementById("sidebar").contains(document.activeElement)), true);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.getElementById("sidebar").contains(document.activeElement)), true);
  assert.equal(await page.evaluate(() => {
    const drawer = document.getElementById("sidebar").getBoundingClientRect();
    return document.getElementById("sidebar").contains(document.elementFromPoint(drawer.x + drawer.width / 2, drawer.y + 60));
  }), true);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Open menu");
  assert.equal(await page.evaluate(() => document.body.style.overflow), "");
  await page.getByRole("link", { name: "Skip to content" }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "main-content");
});

test("identity changes clear the previous person's inbox while a new response is pending", async () => {
  await context.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/work/inbox?*", async (route) => {
    const person = new URL(route.request().url()).searchParams.get("person");
    if (person === "ben") await held;
    await route.fulfill({ json: { person, roles: [`${person}-role`], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } } });
  });
  await page.goto(`${url}/#/inbox?steps=1`);
  await page.getByText("ana-role", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Account: ana", exact: true }).click();
  await page.getByRole("button", { name: "ana", exact: true }).click();
  await page.getByLabel("You are", { exact: true }).fill("ben");
  await page.getByRole("button", { name: "Use this name" }).click();
  await page.getByText("ana-role", { exact: false }).waitFor({ state: "hidden" });
  release();
  await page.getByText("ben-role", { exact: false }).waitFor();
});

test("the page heading takes focus on load without drawing a focus ring (#391)", async () => {
  await page.goto(`${url}/#/`);
  await page.locator("#main-content h1").first().waitFor();
  await page.evaluate(() => { location.hash = "#/exceptions"; });  // as a pasted link or Back does
  const heading = page.getByRole("heading", { level: 1, name: "All work" });
  await heading.waitFor();
  await page.waitForFunction(() => document.activeElement?.tagName === "H1");
  assert.equal(await heading.evaluate((h) => getComputedStyle(h).outlineStyle), "none");
});

test("refreshing the same resource keeps its current data visible until the update arrives", async () => {
  await context.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  const inbox = (role) => ({ person: "ana", roles: [role], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } });
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox("current-role") }));
  await page.goto(`${url}/#/inbox?steps=1`);
  await page.getByText("current-role", { exact: false }).waitFor();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route("**/work/inbox?*", async (route) => {
    await held;
    await route.fulfill({ json: inbox("updated-role") });
  });
  const request = page.waitForRequest((request) => new URL(request.url()).pathname === "/work/inbox");
  await page.evaluate(() => window.dispatchEvent(new Event("fuzer:changed")));
  await request;
  assert.equal(await page.getByText("current-role", { exact: false }).isVisible(), true);
  release();
  await page.getByText("updated-role", { exact: false }).waitFor();
});

test("API failures remain visible and offer guided recovery rather than breaking the shell", async () => {
  await page.route("**/entities?*", (route) => route.fulfill({ status: 503, json: { detail: "Register unavailable" } }));
  await page.goto(`${url}/#/browse?q=pump`);
  await page.getByRole("alert").filter({ hasText: "Register unavailable" }).waitFor();
  await page.getByRole("heading", { name: "Explore", exact: true }).waitFor();
  await page.getByRole("link", { name: "Tower", exact: true }).first().click();
  await page.getByRole("heading", { name: "Tower", exact: true }).waitFor();
});

const draftFixture = { id: "d_abc123", title: "Review OK-J07-03 deferment", role: "production_engineer", summary: "Rate fell after the valve failure.",
  evidence: ["fz-well-0123456789ab"], subjects: [], item_id: null, item_state: null, confirmed_by: null, confirmed_at: null };
const savedDraftTurn = { id: "turn", conversation_id: "c", question: "Route this to the production engineer", answer: "Here is a draft.\n\n[[work-draft:d_abc123]]",
  error: null, seconds: 1, specialists: [], tools: [], created_at: "2026-11-06T12:00:00Z", usage: { model_calls: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, models: {} } };

async function askForDraft(routes = {}) {
  await page.route("**/assistant/ask", (route) => route.fulfill({ json: { job_id: "job", conversation_id: "c" } }));
  await page.route("**/assistant/jobs/job", (route) => route.fulfill({ json: { id: "job", conversation_id: "c", question: "q", status: "done",
    answer: savedDraftTurn.answer, error: null, seconds: 1, specialists: [], usage: savedDraftTurn.usage, steps: [], model_calls: 1 } }));
  let state = draftFixture, confirms = 0;
  await page.route("**/work/drafts/d_abc123", (route) => route.fulfill({ json: state }));
  await page.route("**/work/drafts/d_abc123/confirm", (route) => {
    confirms++;
    if (routes.fail) return route.fulfill({ status: 500, json: { detail: "Connection lost" } });
    state = { ...draftFixture, item_id: 41, item_state: "open", confirmed_by: "ana" };
    return route.fulfill({ json: { item_id: 41, created: true } });
  });
  await page.goto(`${url}/#/ask`);
  await page.getByRole("textbox").first().fill("Route this to the production engineer");
  return { count: () => confirms };
}

test("An assistant draft creates nothing until the person confirms, and then links to its case", async () => {
  const writes = [];
  page.on("request", (request) => { if (request.method() === "POST" && request.url().includes("/work/")) writes.push(request.url()); });
  const calls = await askForDraft();
  await page.getByRole("button", { name: /^Ask/ }).first().click();
  const confirmAsk = page.getByRole("button", { name: /Confirm|Send/ }).first();
  if (await confirmAsk.isVisible().catch(() => false)) await confirmAsk.click();
  const card = page.getByRole("region", { name: "Draft case" });
  await card.getByText("not created yet", { exact: false }).waitFor();
  await card.getByText("production engineer queue", { exact: false }).first().waitFor();
  assert.deepEqual(writes, [], "Showing a draft writes nothing");
  await card.getByRole("button", { name: "Open the case" }).click();
  await card.getByText("This adds shared work to the production engineer queue", { exact: false }).waitFor();
  assert.equal(calls.count(), 0, "Opening the confirmation creates nothing");
  await card.getByRole("group", { name: "Confirm Open the case" }).getByRole("button", { name: "Open the case" }).click();
  await card.getByText("Created by ana.", { exact: false }).waitFor();
  assert.equal(await card.getByRole("link", { name: "Open the case" }).getAttribute("href"), "#/cases/41");
  assert.equal(await card.getByRole("button", { name: "Open the case" }).count(), 0);
  assert.equal(calls.count(), 1);
});

test("An assistant draft reads as formatted text: bold, a list and its diagram, with evidence by name", async () => {
  await askForDraft();
  await page.route("**/work/drafts/d_abc123", (route) => route.fulfill({ json: { ...draftFixture,
    summary: "**Request:** start a PO.\n\n**Why:**\n- SAP shows **0 in stock**\n- reserved on three orders\n\n```mermaid\nflowchart LR\n  A[MAT] --> B[WO]\n```" } }));
  await page.route("**/entities/names**", (route) => route.fulfill({ json: { "fz-well-0123456789ab": { label: "OK-J07-03", description: null } } }));
  await page.getByRole("button", { name: /^Ask/ }).first().click();
  const confirmAsk = page.getByRole("button", { name: /Confirm|Send/ }).first();
  if (await confirmAsk.isVisible().catch(() => false)) await confirmAsk.click();
  const card = page.getByRole("region", { name: "Draft case" });
  await card.locator("strong", { hasText: "Request:" }).waitFor();
  assert.equal(await card.locator("li").count(), 2);
  const text = await card.innerText();
  assert.ok(!text.includes("**") && !text.includes("```"), `no raw Markdown in the draft: ${text}`);
  await card.getByRole("link", { name: "OK-J07-03" }).waitFor();
});

test("A failed draft confirmation is not replayed and shows the recorded state", async () => {
  const calls = await askForDraft({ fail: true });
  await page.getByRole("button", { name: /^Ask/ }).first().click();
  const confirmAsk = page.getByRole("button", { name: /Confirm|Send/ }).first();
  if (await confirmAsk.isVisible().catch(() => false)) await confirmAsk.click();
  const card = page.getByRole("region", { name: "Draft case" });
  await card.getByRole("button", { name: "Open the case" }).click();
  await card.getByRole("group", { name: "Confirm Open the case" }).getByRole("button", { name: "Open the case" }).click();
  await card.getByRole("alert").filter({ hasText: "Connection lost" }).waitFor();
  await card.getByText("Check what was saved before trying again", { exact: false }).waitFor();
  assert.equal(calls.count(), 1, "A failure is never retried automatically");
});

test("Cases creates a plain work item for a queue after confirmation", async () => {
  await page.route("**/work/roles", (route) => route.fulfill({ json: { person: ["engineer", "production_engineer"], agent: ["sre"] } }));
  let body;
  await page.route("**/work/items", (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { items: [], total: 0, overdue: 0, due_soon: 0 } });
    body = route.request().postDataJSON();
    return route.fulfill({ json: { id: 7 } });
  });
  await page.goto(`${url}/#/cases`);
  await page.getByText("New case", { exact: true }).click();
  const create = page.getByRole("button", { name: "Open the case" });
  assert.equal(await create.isDisabled(), true, "A title and queue come first");
  await page.getByLabel("Case title").fill("Check OK-J07-03 gas lift");
  await page.getByLabel("Queue").selectOption("production_engineer");
  await create.click();
  assert.equal(body, undefined);
  await page.getByRole("group", { name: "Confirm Open the case" }).getByRole("button", { name: "Open the case" }).click();
  await page.getByRole("link", { name: "Open the case" }).waitFor();
  assert.deepEqual({ title: body.title, role: body.role, type: body.type }, { title: "Check OK-J07-03 gas lift", role: "production_engineer", type: "task" });
});

async function askFor(answer) {
  await page.route("**/assistant/ask", (route) => route.fulfill({ json: { job_id: "job", conversation_id: "c" } }));
  await page.route("**/assistant/jobs/job", (route) => route.fulfill({ json: { id: "job", conversation_id: "c", question: "q", status: "done",
    answer, error: null, seconds: 1, specialists: [], usage: savedDraftTurn.usage, steps: [], model_calls: 1 } }));
  await page.goto(`${url}/#/ask`);
  await page.getByRole("textbox").first().fill("Show the flow");
  await page.getByRole("button", { name: /^Ask/ }).first().click();
  const confirmAsk = page.getByRole("button", { name: /Confirm|Send/ }).first();
  if (await confirmAsk.isVisible().catch(() => false)) await confirmAsk.click();
}

test("Ask draws Mermaid diagrams and shows fenced code as code", async () => {
  await askFor([
    "The route:", "", "```mermaid", "flowchart TD", '  W["OK-J09-04<br/>Oil well"] -->|current| HP["10-V-2001"]', "  HP --> KA & KB", "```", "",
    "After the diagram.", "```python", "print(\"**not bold** | fz-tag-0123456789ab\")", "```", "Done.",
  ].join("\n"));
  const diagram = page.locator(".md-diagram");
  await diagram.locator("svg").waitFor();
  assert.ok(await diagram.locator("svg").getByText("OK-J09-04").count() > 0, "Node labels are drawn");
  assert.equal(await page.getByText("```", { exact: false }).count(), 0, "No fence is left in the text");
  assert.equal(await page.locator(".md pre code").filter({ hasText: "print(" }).locator("strong, a").count(), 0, "Code stays literal");
  await page.locator(".md p", { hasText: "After the diagram." }).waitFor();
  await page.locator(".md p", { hasText: "Done." }).waitFor();
  assert.equal(await diagram.locator("pre").count(), 0, "A drawn diagram doesn't repeat its source");
});

test("A diagram Mermaid can't draw shows its source, and diagram text can't run script", async () => {
  await askFor(["```mermaid", "this is not a diagram", "```", "", "```mermaid", "flowchart TD", '  A["<img src=x onerror=window.pwned=1>"] -->|"<script>window.pwned=1</script>"| B', '  click A "javascript:window.pwned=1"', "```"].join("\n"));
  await page.getByText("This diagram could not be drawn", { exact: false }).waitFor();
  await page.locator(".md-diagram pre").getByText("this is not a diagram").first().waitFor();
  await page.locator(".md-diagram svg").waitFor();
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator('.md-diagram svg img[onerror], .md-diagram svg script, .md-diagram svg a[href^="javascript"]').count(), 0);
});

const GANTT = ["```mermaid", "gantt", "    title OK-TAR-2026 scoped work", "    dateFormat YYYY-MM-DD", "    section MECH crew",
  "    50000306 20-K-2200B overhaul :crit, t306, 2027-02-22, 5d", "    50000307 20-E-2350A retube :t307, 2027-02-22, 4d", "```"].join("\n");

test("Ask draws a Mermaid Gantt", async () => {
  await askFor(GANTT);
  await page.locator(".md-diagram svg").getByText("20-K-2200B overhaul", { exact: false }).first().waitFor();
});

test("A diagram whose drawing code went with an earlier deploy offers a reload, not a dead diagram (P5.18a)", async () => {
  await page.route("**/assets/ganttDiagram-*", (route) => route.fulfill({ status: 404, body: "Not Found" }));
  await askFor(GANTT);
  await page.getByText("Fuzer was updated since this page opened", { exact: false }).waitFor();
  await page.locator(".md-diagram").getByRole("button", { name: "Reload" }).waitFor();
  await page.locator(".md-diagram pre").getByText("20-K-2200B overhaul", { exact: false }).waitFor();
  assert.equal(await page.getByText("could not be drawn", { exact: false }).count(), 0, "It isn't blamed on the diagram");
});

test("Citations read as linked names, and raw ids never reach the page", async () => {
  const well = "fz-well-2526585e8224", term = "fz-allocation_node-b708d0477249", day = "fz-daily_report-82c067e8e550", unknown = "fz-tag-000000000000";
  await page.route("**/entities/names*", (route) => route.fulfill({ json: {
    [well]: { label: "OK-J09-04", description: "Gas-lifted oil well" },
    [term]: { label: "ESCRAVOS-TERM", description: "Escravos crude terminal" },
    [day]: { label: "Daily report 2025-12-30", description: null },
  } }));
  await askFor([`I picked **OK-J09-04** [${well}], and oil goes to the **Escravos crude terminal** [${term}].`, "", `- Output was 7,619 bbl [${day}]`, "", `| Well |`, `| --- |`, `| OK-J09-04 [${well}] |`, "", `A claim [${unknown}].`].join("\n"));
  const answer = page.locator(".md");
  const named = answer.locator("strong").getByRole("link", { name: "OK-J09-04", exact: true });
  await named.waitFor();
  assert.equal(await named.getAttribute("href"), `#/e/${well}`);
  assert.equal(await named.getAttribute("title"), well, "The id stays one hover away");
  await answer.locator("strong").getByRole("link", { name: "Escravos crude terminal", exact: true }).waitFor();
  await answer.getByRole("link", { name: "Daily report 2025-12-30", exact: true }).waitFor();
  await answer.getByRole("cell").getByRole("link", { name: "OK-J09-04", exact: true }).waitFor();
  const text = await answer.innerText();
  assert.equal(text.includes(well) || text.includes(term) || text.includes(day), false, `No known id in: ${text}`);
  assert.equal(text.includes("["), false, "No brackets remain");
  assert.ok(text.includes(unknown), "A citation of nothing stays visible");
});

test("If names can't load, citations fall back to their ids", async () => {
  const well = "fz-well-2526585e8224";
  await page.route("**/entities/names*", (route) => route.fulfill({ status: 500, json: { detail: "down" } }));
  await askFor(`See OK-J09-04 [${well}].`);
  await page.locator(".md").getByRole("link", { name: well, exact: true }).waitFor();
});

test("A diagram written without a fence still draws, keeping the sentence before it", async () => {
  await askFor(["Requested check: compare the link.", "", "Diagram (Mermaid; questioned link dashed):", "flowchart LR", '  IS["20-V-2001"] --> KA["20-K-2300A"] & KB["20-K-2300B"]', '  IS -.->|"EC link: verify?"| LGH["20-FT-3002"]', "", "A closing line about the graph TD layout."].join("\n"));
  await page.locator(".md-diagram svg").getByText("20-K-2300A").first().waitFor();
  await page.locator(".md p", { hasText: "Diagram (Mermaid; questioned link dashed):" }).waitFor();
  await page.locator(".md p", { hasText: "A closing line" }).waitFor();
  assert.equal(await page.locator(".md-diagram").count(), 1, "Prose naming a diagram stays prose");
});

test("A case names its subjects and evidence, with ids in the tooltip", async () => {
  const tag = "fz-tag-d60c41f05dfb", doc = "fz-document-dc4c6012c562";
  await page.route("**/entities/names*", (route) => route.fulfill({ json: { [tag]: { label: "20-V-2001", description: "GGCP Inlet Separator" }, [doc]: { label: "OKAN-20-PID-003", description: null } } }));
  await page.route("**/work/items/41", (route) => route.fulfill({ json: { id: 41, type: "task", title: "Verify EC lift-gas link", subjects: [tag], state: "open", outcome: null, priority: null, assignee: null, role: "production_engineer", due: null, source: "assistant",
    created_by: "ana", created_at: "2026-11-06T19:27:00Z", updated_at: "2026-11-06T19:27:00Z", closed_at: null, payload: { summary: "Compare the link with the P&ID.\n\nflowchart LR\n  A --> B", evidence: [tag, doc] }, processes: [], events: [] } }));
  await page.goto(`${url}/#/cases/41`);
  await page.getByRole("heading", { name: "Verify EC lift-gas link" }).waitFor();
  const about = page.getByRole("link", { name: "20-V-2001", exact: true }).first();
  await about.waitFor();
  assert.equal(await about.getAttribute("title"), tag);
  await page.getByRole("link", { name: "OKAN-20-PID-003", exact: true }).waitFor();
  await page.locator(".md-diagram svg").waitFor();
  assert.equal((await page.locator("main").innerText()).includes(doc), false, "Evidence shows names, not ids");
});

test("a multi-part ask shows its checklist where it is taken, ticks items off and counts them in the queue", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const ticked = [];
  const item = (state) => ({ id: 1, position: 1, text: "Confirm WO 50000292 status", subjects: [], state, note: null,
    done_by: state === "done" ? "ann" : null, done_at: state === "done" ? "2026-11-20T08:00:00Z" : null });
  let first = "open";
  await page.route("**/work/items/42", (route) => route.fulfill({ json: { id: 42, type: "task", title: "Okan PP look-ahead",
    subjects: [], state: "open", outcome: null, priority: null, assignee: null, role: "maintenance_planner", due: null,
    source: "assistant", created_by: "ann", created_at: "2026-11-20T07:00:00Z", closed_at: null,
    payload: { summary: "The week needs three decisions.", draft: "d_1", task_key: "draft:d_1", case_type: "task" },
    processes: [], events: [],
    checklist: [item(first), { ...item("open"), id: 2, position: 2, text: "Raise orders for PM-30000004" }] } }));
  await page.route("**/work/items/42/checklist/1", (route) => { ticked.push(route.request().postDataJSON()); first = "done";
    return route.fulfill({ json: item("done") }); });
  await page.goto(`${url}/#/cases/42`);
  await page.getByText("The week needs three decisions.").waitFor();
  await page.getByText("Checklist · 0 of 2 done").waitFor();
  await page.getByText("Confirm WO 50000292 status").click();
  await page.getByText("Checklist · 1 of 2 done").waitFor();
  assert.equal(ticked[0].state, "done");
  const text = await page.locator("main").innerText();
  assert.ok(!text.includes("d_1") && !text.includes("draft:d_1"), "the engine's keys are not shown");
});

test("a checklist item for another queue is sent as its own case, part of this one", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const sent = [];
  const base = { id: 7, position: 1, text: "Decide on spares MAT-100016", subjects: [], state: "open", note: null, done_by: null, done_at: null };
  let child = null;
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "maintenance_planner", kind: "person" }] }));
  await page.route("**/work/items/43", (route) => route.fulfill({ json: { id: 43, type: "task", title: "Look-ahead", subjects: [],
    state: "open", outcome: null, priority: null, assignee: "ann", role: "production_engineer", due: null, source: "assistant",
    created_by: "ann", created_at: "2026-11-20T07:00:00Z", closed_at: null, payload: { summary: "Three decisions." },
    processes: [], events: [], parent: null, checklist: [{ ...base, child }] } }));
  await page.route("**/work/items/43/checklist/7/send", (route) => { sent.push(route.request().postDataJSON());
    child = { id: 44, title: base.text, state: "open", closed_at: null, assignee: null, role: "maintenance_planner" };
    return route.fulfill({ json: { ...base, child } }); });
  await page.goto(`${url}/#/cases/43`);
  await page.getByRole("button", { name: "Send as a case" }).click();
  await page.getByLabel("Send to").selectOption("role:maintenance_planner");
  await page.getByLabel("What they should know").fill("Lead time 32 days");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("link", { name: "case 44" }).waitFor();
  await page.getByText("with maintenance planner queue").waitFor();
  assert.deepEqual({ to: sent[0].to, note: sent[0].note }, { to: "role:maintenance_planner", note: "Lead time 32 days" });
});

test("Mermaid loads only for an answer with a diagram", async () => {
  const chunks = [];
  page.on("request", (request) => { if (/mermaid/i.test(request.url())) chunks.push(request.url()); });
  await askFor("A plain answer with no diagram.");
  await page.locator(".md p", { hasText: "A plain answer" }).waitFor();
  assert.deepEqual(chunks, []);
});

test("Ask opens and can be left without DOM effect-cleanup crashes", async () => {
  await page.goto(`${url}/#/ask`);
  await page.getByRole("heading", { name: "Ops IQ", exact: true }).waitFor();
  await page.getByRole("link", { name: "Tower", exact: true }).first().click();
  await page.getByRole("heading", { name: "Tower", exact: true }).waitFor();
});

test("Ask names specialists from the catalog and lists what none of them can do", async () => {
  const agent = (id, label) => ({ id, label, description: `${label} evidence.`, personas: id === "orchestrator" ? [] : ["A persona"],
    skills: [], limits: [], human_decisions: ["Accountable people decide."] });
  await page.route("**/assistant/agents", (route) => route.fulfill({ json: {
    agents: [agent("orchestrator", "Orchestrator"), agent("wells-subsurface", "Wells & Subsurface"),
             agent("hse-incident-management", "HSE & Incident Management"),
             ...[1, 2, 3, 4, 5].map((n) => agent(`domain-${n}`, `Domain ${n}`))],
    unavailable: [{ agent: "hse-incident-management", capability: "Emergency response procedures", needed: "Approved plans." }],
  } }));
  await page.route("**/assistant/ask", (route) => route.fulfill({
    json: { job_id: "domain-job", conversation_id: "domain-conversation" },
  }));
  await page.route("**/assistant/jobs/domain-job", (route) => route.fulfill({ json: {
    id: "domain-job", conversation_id: "domain-conversation", question: "Summarize well evidence.",
    status: "done", answer: "Evidence summary.", error: null, seconds: 1,
    specialists: ["wells-subsurface", "troubleshooter"],
    usage: { model_calls: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, models: {} },
    steps: [{ agent: "wells-subsurface", tool: "well_performance", args: {} }], model_calls: 1,
  } }));
  await page.goto(`${url}/#/ask`);
  await page.getByText("Who answers: 7 specialists, and what they can't do").click();
  await page.getByText("HSE & Incident Management", { exact: true }).waitFor();
  await page.getByText("Emergency response procedures").waitFor();
  await page.getByLabel("Question for the operations assistant").fill("Summarize well evidence.");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await page.getByText("Specialists: Wells & Subsurface, Troubleshooter", { exact: true }).waitFor();
});

test("Ask still works when the specialist catalog can't load, and offers a retry", async () => {
  let attempts = 0;
  await page.route("**/assistant/agents", (route) => (++attempts === 1
    ? route.fulfill({ status: 500, json: { detail: "down" } })
    : route.fulfill({ json: { agents: [{ id: "wells-subsurface", label: "Wells & Subsurface", description: "Wells.",
                                         personas: ["A persona"], skills: [], limits: [], human_decisions: [] }],
                              unavailable: [] } })));
  await page.goto(`${url}/#/ask`);
  await page.getByText("The list of specialists could not be loaded. You can still ask a question.").waitFor();
  await page.getByLabel("Question for the operations assistant").waitFor();
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByText("Who answers: 1 specialist, and what they can't do").waitFor();
});

const homeStats = { facility: "Test facility", pack: "okan", records: 10, entities: {}, edges: 0, open_reviews: {}, rebuild: {} };
const panel = (kind, title, summary, data) => ({ kind, title, sources: [], spec: { data, layout: { height: 340, meta: kind === "flow-capacity" ? { horizontal_below: 560 } : undefined } },
  summary: { context: "Plant · 2026-10-14 · Fictional, historical data, not a live operating update.", headline: null, stats: [], notes: [], warnings: [], tables: [], source: "Daily reports", ...summary } });
const efficiency = panel("production-efficiency", "Production efficiency", {
  stats: [{ label: "Weighted efficiency", value: "80%" }, { label: "Allocated · paired days", value: "160", unit: "bbl" }],
  notes: ["Unknown values are gaps, never zero."], warnings: ["Coverage is not verified."],
  tables: [{ title: "Daily data", columns: ["Day", "Binding constraints"], rows: [["2026-10-04", "Compressor [equipment] + Export [export] (tied)"]] }],
}, [{ type: "scatter", name: "Dynamic maximum", x: ["2026-10-04", "2026-10-05"], y: [100, null] }]);
const capacity = panel("flow-capacity", "System capacity and bottleneck", {
  headline: "Bottleneck not established: no stage has a declared capacity, so available capacity is unknown.",
  tables: [{ title: "Metadata needed to establish the bottleneck · 3 of 3 stages incomplete", note: "For each stage: dated capacity.",
    columns: ["Stage", "Entities"], rows: [["Crude terminal", "ESCRAVOS-TERM"]] }],
}, [{ type: "bar", name: "Approved", x: ["Wells", "Separators"], y: [130, 110], offsetgroup: "stage" }, { type: "bar", name: "System limit", x: ["Wells", "Separators"], y: [100, 100], offsetgroup: "system" }]);

test("Home shows each server-built figure in its own card, with its tables on request", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.home.layers", JSON.stringify(["work", "charts"])));
  await page.route("**/stats", (route) => route.fulfill({ json: homeStats }));
  const calls = { efficiency: 0, capacity: 0 };
  await page.route("**/analytics/figures/production-efficiency*", (route) => { calls.efficiency++; return route.fulfill({ json: efficiency }); });
  await page.route("**/analytics/figures/flow-capacity*", (route) => { calls.capacity++; return route.fulfill({ json: capacity }); });
  await page.goto(`${url}/#/`);
  const charts = page.locator(".home-charts");
  const first = charts.locator(".home-card").filter({ has: page.getByRole("heading", { name: "Production efficiency", exact: true }) });
  await page.waitForFunction(() => document.querySelector(".home-charts .js-plotly-plot")?._fullLayout?.xaxis);
  await first.getByText("Coverage is not verified.").waitFor();
  // Notes and the source are one click away; data warnings stay on the card.
  await first.getByRole("button", { name: "Notes and source" }).click();
  await first.getByText("Unknown values are gaps, never zero.").waitFor();
  // No carousel: no slide controls, and both charts are on the page together.
  assert.equal(await page.getByRole("button", { name: /^(Previous|Next) chart$/ }).count(), 0);
  await first.getByRole("button", { name: "Daily data" }).click();
  await page.getByRole("cell", { name: "Compressor [equipment] + Export [export] (tied)", exact: true }).waitFor();

  const second = charts.locator(".home-card").filter({ has: page.getByRole("heading", { name: "System capacity and bottleneck", exact: true }) });
  await second.getByText("Bottleneck not established", { exact: false }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".home-charts .js-plotly-plot")[1]?._fullData?.length === 2);
  const colors = await second.locator(".js-plotly-plot").evaluate((node) => node._fullData.map((t) => t.marker.color));
  const theme = await page.evaluate(() => [1, 2].map((i) => getComputedStyle(document.documentElement).getPropertyValue(`--chart-${i}`).trim()));
  assert.deepEqual(colors, theme, "Series take the theme colorway by position");
  // Every chart opens on the whole screen from its own button, and comes back the height it was.
  const before = await second.locator(".js-plotly-plot").evaluate((node) => node._fullLayout.height);
  // Opened from part way down the page, it still covers the screen from its top with its close button in view (an
  // iPhone drew it shifted up by the page's scroll, close button off the top), and closing returns to the same place.
  await second.scrollIntoViewIfNeeded();
  const scrolled = await page.evaluate(() => {
    Object.defineProperty(document, "fullscreenEnabled", { value: false, configurable: true });  // as on an iPhone
    return scrollY;
  });
  // Pressed in place: a pointer click would first scroll the button into view and move the page.
  await second.getByRole("button", { name: "Full screen" }).evaluate((button) => button.click());
  await page.waitForFunction(() => document.querySelector(".chart-frame.ui-fullscreen .js-plotly-plot")?._fullLayout?.height > 500);
  const cover = await page.locator(".chart-frame.ui-fullscreen").boundingBox();
  const viewport = page.viewportSize();
  assert.ok(Math.abs(cover.y) < 1 && cover.height >= viewport.height - 1, `the cover fills the screen: ${JSON.stringify(cover)}`);
  const close = await page.getByRole("button", { name: "Close full screen" }).boundingBox();
  assert.ok(close.y >= 0 && close.y + close.height <= viewport.height, "the close button is on screen");
  await page.keyboard.press("Escape");
  await page.locator(".chart-frame:not(.ui-fullscreen)").first().waitFor();
  await page.waitForFunction((h) => document.querySelectorAll(".home-charts .js-plotly-plot")[1]?._fullLayout?.height === h, before);
  assert.equal(await page.evaluate(() => scrollY), scrolled, "closing returns to where the page was");
  await second.getByRole("button", { name: "Metadata needed to establish the bottleneck · 3 of 3 stages incomplete" }).click();
  await second.getByRole("cell", { name: "Crude terminal", exact: true }).waitFor();
  assert.equal(calls.capacity, 1);
  assert.equal(calls.efficiency, 1);
  assert.deepEqual(errors, []);
});

test("A failed home figure recovers by explicit retry, and Home leaves out a figure with nothing to plot (#1074)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.home.layers", JSON.stringify(["work", "charts"])));
  await page.route("**/stats", (route) => route.fulfill({ json: homeStats }));
  await page.route("**/analytics/figures/production-efficiency*", (route) => route.fulfill({ json: efficiency }));
  let fail = true;
  await page.route("**/analytics/figures/flow-capacity*", (route) => fail
    ? route.fulfill({ status: 500, json: { detail: "Capacity unavailable" } })
    : route.fulfill({ json: panel("flow-capacity", "System capacity and bottleneck", { headline: "No flow network reaches this facility on its latest report day." }, []) }));
  await page.goto(`${url}/#/`);
  const card = page.locator(".home-charts .home-card").nth(1);
  await card.getByText("Capacity unavailable").waitFor();
  fail = false;
  await card.getByRole("button", { name: "Try again" }).click();
  await page.locator(".home-charts .home-card").nth(1).waitFor({ state: "detached" });
  assert.equal(await page.locator(".home-charts .home-card").count(), 1);
  assert.equal(await page.getByText("No flow network reaches this facility on its latest report day.").count(), 0);
});

test("A malformed figure is contained to its card", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.home.layers", JSON.stringify(["work", "charts"])));
  await page.route("**/stats", (route) => route.fulfill({ json: homeStats }));
  await page.route("**/analytics/figures/production-efficiency*", (route) => route.fulfill({ json: { kind: "x", summary: {} } }));
  await page.route("**/analytics/figures/flow-capacity*", (route) => route.fulfill({ json: capacity }));
  await page.goto(`${url}/#/`);
  await page.locator(".home-charts .home-card").first().getByText("This chart could not be drawn from the data returned.", { exact: false }).waitFor();
  await page.getByRole("heading", { name: "Needs you", exact: true }).waitFor();
  await page.locator(".home-charts .home-card").nth(1).getByText("Bottleneck not established", { exact: false }).waitFor();
});

test("Home mounts both charts and refreshes below default admission limits", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.home.layers", JSON.stringify(["work", "charts"])));
  const responses = { "/stats": homeStats, "/analytics/figures/production-efficiency": efficiency, "/analytics/figures/flow-capacity": capacity };
  let active = 0, maximum = 0;
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || path.endsWith(".svg") || path.endsWith(".png")) return route.fallback();
    active++; maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 25));
    active--;
    return path in responses ? route.fulfill({ json: responses[path] }) : route.fallback();
  });
  await page.goto(`${url}/#/`);
  await page.getByText("Bottleneck not established", { exact: false }).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("fuzer:changed")));
  await page.waitForFunction(() => !document.querySelector('[role="status"][aria-live="polite"].status'));
  assert.ok(maximum <= 4, `Browser queue maximum ${maximum}; server default is four`);
});

test("Empty facilities show no charts, and old Analytics links land on Home", async () => {
  await page.goto(`${url}/#/analytics?ref=plant&end=2026-10-10`);
  await page.waitForURL(`${url}/#/`);
  await page.getByRole("heading", { name: "Tower", exact: true }).waitFor();
  assert.equal(await page.locator(".home-charts").count(), 0);
});

const homeRow = (i) => ({ task_id: i, item_id: 100 + i, element: "e", name: null, kind: "task", role: "operator", assignee: null,
  requires_human: true, due_at: null, escalated_at: null, error: null, created_at: "2026-10-01T00:00:00Z", overdue: false,
  title: `Check separator level ${i}`, type: "data_review" });
const homePopulated = {
  "/stats": { ...homeStats, open_reviews: { entity_match: 12, schema_mapping_field: 3, log_link: 0 } },
  "/work/inbox": { person: "Ada", roles: ["operator"], mine: [homeRow(1)], queue: [homeRow(2)], counts: { mine: { total: 1 }, queue: { total: 4 } } },
  "/board": { cards: [{ key: "k1", rank: 1, kind: "upset", title: "Train B vibration", text: null, unit_id: null, unit: null, area_id: null,
    area: null, owner: "ops", records: [], value_usd: 1000, effective_usd: 1000, item_id: 7 }], total: 1, page: 1, per_page: 50 },
  "/incidents": { items: [{ id: "fz-incident-1", description: "20-K-2200B tripped", unit: "B", start: "2025-03-11", end: "2025-03-11",
    signals: 1, events: 1, downtime_records: 1, notifications: 1, lost_oil_bbl: 1450.4 }], total: 1 },
  "/upsets": [
    { id: 1, kind: "process", status: "detected", start: "2025-12-21T03:00:00Z", end: null, detections: 4, work_item_id: 31,
      priority_usd: null, first_unit: "20-PT-3003", first_detector: "limits", first_key: "alarm:hi", first_point: null },
    { id: 2, kind: "process", status: "detected", start: "2025-12-22T03:00", end: null, detections: 8, work_item_id: null,
      priority_usd: null, first_unit: null, first_detector: "limits", first_key: null, first_point: "OKAN.20PT3003.PV" },
  ],
  "/reports/daily": [],
  "/sources/health": [],
  "/analytics/figures/production-efficiency": efficiency, "/analytics/figures/flow-capacity": capacity,
};
/** GET /work/counts: the headline figures every page reads (the List's own counts), here with work at the given stages. */
const workCounts = (stages = {}, waiting = { total: 0, overdue: 0, to_dispatch: 0 }) => {
  const all = { dispatch: 0, planned: 0, field: 0, back: 0, desk: 0, ...stages };
  return { open: Object.values(all).reduce((a, b) => a + b, 0), overdue: 0, stages: all, waiting_on_you: waiting };
};

async function homeFixture(fixtures, { fail = false } = {}) {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "Ada"));
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path in fixtures) return route.fulfill({ json: fixtures[path] });
    if (fail && ["/work/inbox", "/attention", "/incidents", "/sources/health", "/jobs"].includes(path)) {
      return route.fulfill({ status: 503, json: { detail: "Service unavailable" } });
    }
    return route.fallback();
  });
}

const located = { "fz-tag-1": { id: "fz-j7", label: "J7", name: "Jacket 07", kind: "area", lon: 4.94, lat: 5.4 } };
const homeMap = { type: "FeatureCollection", truncated: false, features: [
  { type: "Feature", id: "fz-j7", geometry: { type: "Point", coordinates: [4.94, 5.4] }, properties: { id: "fz-j7", kind: "area", label: "J7" } },
  { type: "Feature", id: "fz-s2", geometry: { type: "Point", coordinates: [4.99, 5.4] }, properties: { id: "fz-s2", kind: "area", label: "S2" } }] };

test("Home is the map, with the app search in the shell and no horizontal scroll", async () => {
  await homeFixture({ ...homePopulated, "/map": homeMap });
  for (const width of [1440, 834, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${url}/#/`);
    await page.locator(width > 900 ? ".sidebar" : ".topbar").getByRole("button", { name: "Search or ask Ops IQ", exact: true }).waitFor();
    await page.locator(".home-map .mapview").waitFor();
    // The map fills the page under the shell: no card grid, no second menu.
    const map = await page.locator(".home-map").boundingBox();
    assert.ok(map.height >= 500, `the map takes the page, got ${map.height}px`);
    assert.equal(await page.locator(".home-grid, .home-guide-links").count(), 0);
    await page.getByRole("complementary", { name: "Needs you" }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (width <= 900) {
      // On a phone the map is the screen: edge to edge, the page itself never scrolls, the sheet sits on the tab bar.
      assert.deepEqual([map.x, map.width, map.height], [0, width, 900]);
      await page.mouse.wheel(0, 800);
      assert.equal(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && scrollY === 0), true);
      const sheet = await page.getByRole("complementary", { name: "Needs you" }).boundingBox();
      const tabs = await page.locator(".bottombar").boundingBox();
      assert.ok(sheet.y + sheet.height <= tabs.y + 1, "the sheet sits above the tab bar");
    }
    await waveScreenshot(`home-map-${width}`);
  }
});

test("Home's figures link to the views that show the same numbers (#556)", async () => {
  const exception = (id, extra = {}) => ({ id, type: "upset", key: `k${id}`, title: `Exception ${id}`, source: "sre", state: "open",
    priority: null, value_usd: null, subjects: [], unmatched: [], item_id: null, case_state: null, assignee: null, role: null,
    raised_count: 1, first_seen: "2026-11-01T00:00:00Z", last_seen: "2026-11-01T00:00:00Z", ...extra });
  const open = [exception(1), exception(2), exception(3, { item_id: 30, role: "operator" }),
    exception(4, { item_id: 40, assignee: "ann", evidence: { field: [{ at: "2026-11-02T00:00:00Z", by: "bo", status: "done", note: null }] } })];
  await homeFixture({ ...homePopulated,
    "/work/inbox": { ...homePopulated["/work/inbox"], roles: ["ops_lead", "data_steward"] },
    "/attention": { places: [], open: 4, unplaced: 4, data_work: 0, truncated: false },
    "/exceptions": open, "/work/people": [], "/work/counts": workCounts({ dispatch: 2, field: 1, back: 1 }) });
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: open }));
  await page.goto(`${url}/#/`);
  for (const [name, to] of [["To dispatch 2", "#/list?stage=dispatch"], ["With the field 1", "#/list?stage=field"],
    ["Back from the field 1", "#/list?stage=back"], ["Open work 4", "#/list"]]) {
    assert.equal(await page.getByRole("link", { name, exact: true }).getAttribute("href"), to);
  }
  // A dispatcher's waiting work is in Needs you too, each opening dispatch.
  const feed = page.getByRole("complementary", { name: "Needs you" });
  assert.match(await feed.getByRole("link", { name: "Exception 1", exact: true }).getAttribute("href"), /^#\/list\?stage=dispatch&q=Exception/);
  await page.getByRole("link", { name: "To dispatch 2", exact: true }).click();
  // The figure opens the list filtered to the same stage, and the stage picker says how many.
  await page.getByRole("option", { name: "To dispatch (2)" }).waitFor({ state: "attached" });
  assert.equal(await page.getByRole("combobox", { name: "Stage", exact: true }).inputValue(), "dispatch");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/`);
  const target = await page.getByRole("link", { name: "To dispatch 2", exact: true }).boundingBox();
  assert.ok(target.height >= 44, `a figure is a 44 px target on a phone, got ${target.height}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // A steward's Home counts the register questions, as Master data does.
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { ...homePopulated["/work/inbox"], roles: ["data_steward"] } }));
  await page.reload();
  assert.equal(await page.getByRole("link", { name: "Records to review 15", exact: true }).getAttribute("href"), "#/masterdata?tab=questions");
});

test("Home's open work layer gathers work at places, and a marker opens its place's work", async () => {
  const item = (id, title, band, extra = {}) => ({ id, title, type: "upset", label: "Process upset", source: "sre",
    priority: band === "high" ? 0.9 : 0.6, band, value_usd: null, assignee: null, role: null, item_id: null, due: null,
    overdue: false, first_seen: "2026-11-01T00:00:00Z", crew: null, ...extra });
  const place = (id, name, lon, band, items, extra = {}) => ({ id, places: [id], label: id.toUpperCase(), name, kind: "area",
    lon, lat: 5.4, band, open: items.length, counts: { high: items.filter((i) => i.band === "high").length,
    medium: items.filter((i) => i.band === "medium").length, low: 0 }, overdue: items.filter((i) => i.overdue).length,
    unassigned: items.filter((i) => !i.assignee).length, top: items, exceptions: items.map((i) => i.id), crews: [], ...extra });
  const jacket = place("fz-j7", "Jacket 07", 4.94, "high", [
    item(1, "W-73 shut in, lift gas short", "high", { overdue: true, assignee: "fred", item_id: 11 }),
    item(2, "Wellhead seepage", "medium")]);
  const sat = place("fz-s2", "Satellite 2", 4.99, "medium", [item(3, "Dump valve passing", "medium")],
    { crews: [{ who: "instrument crew", status: "planned", at: null }] });
  await homeFixture({ ...homePopulated, "/map": homeMap,
    "/attention": { places: [jacket, sat], open: 3, unplaced: 1, data_work: 4, truncated: false } });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${url}/#/`);
    await page.reload();  // the same URL again would keep the last width's filter
    await page.locator(".hotspot").nth(1).waitFor();
    assert.equal(await page.locator(".hotspot-crew").count(), 1);
    // On a phone the top drawer starts folded to its figures; the layers are a tap away.
    if (width < 900) await page.getByRole("button", { name: "Open map layers" }).click();
    // Crews is a layer of its own.
    const crews = page.getByRole("group", { name: "Map layers" }).getByRole("button", { name: "Crews", exact: true });
    await crews.click();
    assert.equal(await crews.getAttribute("aria-pressed"), "false");
    await page.locator(".hotspot-crew").waitFor({ state: "detached" });
    await crews.click();
    await page.locator('.hotspot[title^="Satellite 2"]').click();
    await page.getByRole("region", { name: "Satellite 2" }).waitFor();
    await page.locator('.hotspot[title^="Jacket 07"]').click();
    const detail = page.getByRole("region", { name: "Jacket 07" });
    assert.equal(await detail.getByRole("link", { name: "W-73 shut in, lift gas short" }).getAttribute("href"), "#/cases/11");
    assert.equal(await detail.getByRole("link", { name: "Open 2 in All work" }).getAttribute("href"), "#/list?at=fz-j7");
    // The place closes from its X and from Escape.
    await detail.getByRole("button", { name: "Close" }).click();
    await detail.waitFor({ state: "detached" });
    await page.locator('.hotspot[title^="Jacket 07"]').click();
    await detail.waitFor();
    await page.keyboard.press("Escape");
    await detail.waitFor({ state: "detached" });
    await page.getByRole("group", { name: "Show places with" }).getByRole("button", { name: "Overdue", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll(".hotspot").length === 1);
    assert.match(await page.locator(".hotspot").getAttribute("title"), /^Jacket 07/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await waveScreenshot(`home-attention-${width}`);
  }
});

test("Needs you lists what waits on the person, opens each record, and rings its place on the map", async () => {
  const row = (i) => ({ ...homeRow(i), subjects: ["fz-tag-1"] });
  await homeFixture({ ...homePopulated, "/map": homeMap, "/attention/places": located,
    "/work/inbox": { ...homePopulated["/work/inbox"], mine: [row(1)], queue: [row(2)] } });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${url}/#/`);
    const feed = page.getByRole("complementary", { name: "Needs you" });
    if (width < 900) await feed.getByRole("button", { name: "Open Needs you" }).click();
    assert.equal(await feed.getByRole("link", { name: "Check separator level 1", exact: true }).getAttribute("href"), "#/cases/101");
    assert.equal(await page.getByRole("button", { name: "Claim", exact: true }).count(), 0);
    const show = feed.getByRole("button", { name: "Show Check separator level 1 on the map" });
    if (width > 900) {
      // Pointing at an item rings its place while the pointer is there.
      await feed.getByRole("link", { name: "Check separator level 1", exact: true }).hover();
      await page.locator(".map-highlight").waitFor();
      await page.mouse.move(700, 450);
      await page.locator(".map-highlight").waitFor({ state: "detached" });
    }
    // Show on the map keeps the ring; on a phone it closes the sheet so the map shows.
    await show.click();
    await page.locator(".map-highlight").waitFor();
    if (width < 900) assert.equal(await feed.getByRole("button", { name: "Open Needs you" }).getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
});

test("A new item in Needs you arrives marked new and rings its place for a few seconds", async () => {
  await page.clock.install();
  const inbox = { ...homePopulated["/work/inbox"], mine: [], queue: [homeRow(2)] };
  await homeFixture({ ...homePopulated, "/map": homeMap, "/attention/places": located, "/work/inbox": inbox });
  await page.goto(`${url}/#/`);
  const feed = page.getByRole("complementary", { name: "Needs you" });
  await feed.getByRole("link", { name: "Check separator level 2", exact: true }).waitFor();
  assert.equal(await feed.locator(".feed-item.fresh").count(), 0);  // the first read is not an arrival
  inbox.mine = [{ ...homeRow(5), title: "Gas lift short at J7", subjects: ["fz-tag-1"] }];
  await page.clock.fastForward(31_000);
  await feed.locator(".feed-item.fresh", { hasText: "Gas lift short at J7" }).waitFor();
  await page.locator(".map-highlight").waitFor();
  await page.clock.fastForward(9_000);
  await page.locator(".map-highlight").waitFor({ state: "detached" });
});

test("Home with no records says how to load data over the map, and readers see no administration", async () => {
  await homeFixture({ ...homePopulated, "/stats": { ...homeStats, records: 0, open_reviews: {} } });
  await page.goto(`${url}/#/`);
  await page.getByRole("heading", { name: "Connect data before exploring", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Needs you", exact: true }).waitFor();
  await waveScreenshot("home-empty-1440");

  const reader = await browser.newContext();
  const readerPage = await reader.newPage();
  const fixtures = { ...homePopulated, "/auth/me": { mode: "microsoft", configured: true, user: signedInUser }, "/demo/config": { enabled: true },
    "/attention": { places: [], open: 0, unplaced: 0, data_work: 0, truncated: false },
    "/map": { type: "FeatureCollection", features: [], truncated: false } };
  const administrative = [];
  await readerPage.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (["/sources/health", "/jobs", "/jobs/health"].includes(path) && route.request().frame() === readerPage.mainFrame()) administrative.push(path);
    if (path.startsWith("/assets/") || path === "/" || path.endsWith(".svg") || path.endsWith(".png")) return route.continue();
    return route.fulfill({ json: fixtures[path] ?? [] });
  });
  await readerPage.goto(`${url}/#/`);
  await readerPage.getByRole("heading", { name: "Needs you", exact: true }).waitFor();
  await readerPage.waitForTimeout(500);
  assert.equal(await readerPage.getByRole("link", { name: /Source readiness|Application settings/ }).count(), 0);
  assert.deepEqual(administrative.filter((p) => p !== "/jobs/health"), []);
  await reader.close();
});

test("Home shows a failed read with its own retry instead of an empty list", async () => {
  await homeFixture({ "/stats": homeStats, "/map": homeMap }, { fail: true });
  await page.goto(`${url}/#/`);
  const feed = page.getByRole("complementary", { name: "Needs you" });
  await feed.getByRole("alert").first().waitFor();
  assert.ok(await feed.getByRole("button", { name: "Try again", exact: true }).count() >= 1, "Needs you offers a retry");
  await page.locator(".home-over").getByRole("button", { name: "Try again", exact: true }).waitFor();  // the open work layer
  assert.equal(await feed.getByText("Nothing waiting for you.").count(), 0, "a failure is not shown as nothing waiting");
});

test("Home charts stack on a phone and redraw for the wider screen on rotation", async () => {
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const mobile = await phone.newPage();
  await mobile.addInitScript(() => localStorage.setItem("fuzer.home.layers", JSON.stringify(["work", "charts"])));
  for (const [path, json] of [["**/auth/me", { mode: "local", configured: true, user: null }], ["**/stats", homeStats], ["**/demo/config", { enabled: true }],
    ["**/analytics/figures/production-efficiency*", efficiency], ["**/analytics/figures/flow-capacity*", capacity]]) {
    await mobile.route(path, (route) => route.fulfill({ json }));
  }
  await mobile.goto(`${url}/#/`);
  await mobile.getByRole("heading", { name: "System capacity and bottleneck", exact: true }).waitFor();
  await mobile.waitForFunction(() => document.querySelectorAll(".home-charts .js-plotly-plot")[1]?._fullData?.[0]?.orientation === "h");
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  await mobile.setViewportSize({ width: 800, height: 844 });
  await mobile.waitForFunction(() => document.querySelectorAll(".home-charts .js-plotly-plot")[1]?._fullData?.[0]?.orientation === "v");
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  await phone.close();
});

test("a rendering failure has a usable recovery screen and Return home restores the shell", async () => {
  await page.route("**/entities?*", (route) => route.fulfill({ json: { length: 1 } }));
  await page.goto(`${url}/#/browse?q=pump`);
  await page.getByRole("heading", { name: "This page could not be displayed", exact: true }).waitFor();
  assert.ok(errors.length > 0, "Rendering failure was logged");
  assert.ok(errors.every((message) => message.includes("map is not a function")));
  errors.length = 0;
  await page.getByRole("button", { name: "Return home", exact: true }).click();
  await page.getByRole("heading", { name: "Tower", exact: true }).waitFor();
});

test("a field operator sees a dispatched job on a phone and reports back; the IOC dispatches from Exceptions", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const job = { id: 7, type: "leak", key: "walk-9", title: "Leak at P-101", source: "olga", state: "open", priority: null,
    value_usd: 1200, subjects: ["fz-equipment-0123456789ab"], unmatched: ["tag:SPARE-9"], item_id: 31, case_state: "open",
    assignee: "fred", role: null, raised_count: 2, first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z",
    label: "Leak", due: null, task_id: null, task_name: null,
    assets: [{ fuzer_id: "fz-equipment-0123456789ab", label: "P-101 export pump", kind: "equipment", lat: 52.1, lon: 4.1 }],
    finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null, end: null, confidence: null, items: [{ label: "Drips per min", value: 12, kind: "number" }], checks: [], subjects: [], value_usd: null }, history: [{ id: 3, title: "P-101 vibration high", state: "cleared", first_seen: "2026-11-01T06:00:00Z" }],
    field: [], queued: false, sent: { by: "ann", at: "2026-11-08T07:05:00Z", reason: "isolate and check the gland" } };
  const waiting = { ...job, id: 8, key: "scada-1", title: "Compressor trip on high discharge pressure", item_id: 32, assignee: null,
    role: "operator", queued: true, sent: null, history: [] };
  const reports = [];
  // Relative to now: the Coming up card offers Done for anything starting within a day, so a fixed date
  // stops being "later" once the clock reaches it.
  const soon = { id: 12, kind: "maintenance", title: "Replace P-101 seal", source: "sap", source_key: "4000001",
    subjects: ["fz-equipment-0123456789ab"], area_id: null, area_label: null, start_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    end_at: new Date(Date.now() + 3 * 86_400_000 + 8 * 3_600_000).toISOString(), status: "scheduled", crew: "fred", crew_hours: null, needs_shutdown: false,
    deferment_usd: null, exception_id: null, notes: "bring the seal kit", clashes: [],
    assets: [{ fuzer_id: "fz-equipment-0123456789ab", label: "P-101 export pump" }] };
  const today = { ...soon, id: 13, title: "Operator rounds", crew: "role:operator", notes: null,
    start_at: new Date().toISOString(), end_at: new Date(Date.now() + 3_600_000).toISOString() };
  const changed = [];
  await page.route("**/plan/13", (route) => { changed.push(route.request().postDataJSON()); return route.fulfill({ json: today }); });
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job, waiting], coming_up: [today, soon] } }));
  const taken = [];
  await page.route("**/exceptions/8/dispatch", (route) => { taken.push(route.request().postDataJSON()); return route.fulfill({ json: waiting }); });
  await page.route("**/exceptions/7/report", (route) => { reports.push(route.request().postDataJSON()); return route.fulfill({ json: job }); });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${url}/#/field`);  // the old My jobs link lands on My work (#503)
  await page.waitForURL(/#\/inbox/);
  await page.getByRole("heading", { name: /Leak at P-101/ }).waitFor();
  await page.getByText("isolate and check the gland").waitFor();  // what the IOC asked for, on the job
  const mine = page.locator(".field-job", { hasText: "Leak at P-101" });
  // the card is its title, the ask and the next button; where and what was found wait under Details (#1344)
  assert.equal(await mine.getByRole("link", { name: "directions" }).count(), 0);
  await mine.getByRole("button", { name: "Details" }).click();
  await mine.getByRole("link", { name: "directions" }).first().waitFor();
  await mine.getByText("Drips per min").first().waitFor();
  const queued = page.locator(".field-job", { hasText: "Compressor trip" });
  assert.equal(await queued.getByRole("button", { name: "Done" }).count(), 0);  // not theirs until taken
  await queued.getByRole("button", { name: "Take it" }).click();
  await expectReports(taken, 1);
  assert.deepEqual([taken[0].by, taken[0].to], ["fred", "fred"]);
  // the jobs read again still say it waits (as the live site did): the card is theirs in place all the same, so a
  // second tap can't take it again (#1344)
  await queued.getByRole("button", { name: "On site" }).waitFor();
  assert.equal(await queued.getByRole("button", { name: "Take it" }).count(), 0);
  await queued.getByRole("button", { name: "Could not do" }).waitFor();
  assert.equal(taken.length, 1);
  await page.getByRole("heading", { name: "Coming up" }).waitFor();
  await page.getByText("bring the seal kit").waitFor();
  await page.getByText("for operator").waitFor();
  const coming = page.locator(".field-coming");
  assert.equal(await coming.getByRole("button", { name: "Done" }).count(), 1);  // only today's job can be closed
  await coming.getByRole("button", { name: "Done" }).click();
  await expectReports(changed, 1);
  assert.deepEqual(changed[0], { by: "fred", status: "done" });
  // never greyed with its reason in a hover title, which a finger can't read (#1364): a tap with no note asks for
  // one at the note box and sends nothing
  await mine.getByRole("button", { name: "Could not do" }).click();
  await mine.getByText("Say why in the note, then select Could not do.").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), "note-7");
  assert.equal(reports.length, 0);
  await mine.getByRole("button", { name: "On site" }).click();
  await mine.getByLabel(/Note on this job/).fill("valve seized");
  await mine.getByRole("button", { name: "Could not do" }).click();
  await expectReports(reports, 2);
  assert.deepEqual(reports.map((r) => r.status), ["on_site", "could_not_do"]);
  assert.equal(reports[1].note, "valve seized");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await waveScreenshot("field-jobs");

  const dispatched = [];
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [{ ...job, item_id: null, assignee: null }] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "fred", roles: ["operator"] }] }));
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "operator", kind: "person", members: [] },
    { name: "engineer", kind: "person", members: [] }, { name: "maintenance-integrity", kind: "agent", members: [] }] }));
  await page.route("**/exceptions/refs", (route) => route.fulfill({ json: [{ form: "tag:<key>", example: "tag:20-K-2100B", entities: 812 }] }));
  await page.route("**/exceptions/7/dispatch", (route) => { dispatched.push(route.request().postDataJSON()); return route.fulfill({ json: job }); });
  await page.route("**/work/counts?*", (route) => route.fulfill({ json: workCounts({ dispatch: 1 }) }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/exceptions?list=dispatch`);
  await page.waitForURL(/#\/list\?stage=dispatch$/);  // an old view's link opens the list with its filter
  await page.getByRole("option", { name: "To dispatch (1)" }).waitFor({ state: "attached" });
  // Exception types are configuration, so they live on Settings > Routing, not under All work.
  await page.goto(`${url}/#/routing`);
  await page.getByText("tag:20-K-2100B").waitFor();  // what another system's refs should look like
  const queue = page.getByLabel("Queue");  // a new type routes to a known queue, picked, not typed
  await queue.getByRole("option", { name: "engineer queue" }).waitFor({ state: "attached" });
  assert.deepEqual(await queue.locator("option").allTextContents(), ["waits for the IOC to dispatch", "operator queue", "engineer queue"]);
  await page.goto(`${url}/#/list`);
  await page.getByRole("button", { name: "Send to", exact: true }).click();
  await page.getByLabel("Dispatch to").getByRole("option", { name: "fred (operator)" }).waitFor({ state: "attached" });
  await page.getByLabel("Dispatch to").selectOption("fred");
  await page.getByLabel("What to do").fill("isolate and check the gland");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expectReports(dispatched, 1);
  assert.equal(dispatched[0].to, "fred");
  assert.equal(dispatched[0].reason, "isolate and check the gland");
});

test("the field's report sits above the IOC's decision, and operators are only offered their own step (#452)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "erin"));
  const comment = (id, text, actor, at) => ({ id, kind: "commented", actor, element: null, data: { text }, at });
  await page.route("**/work/tasks/42", (route) => route.fulfill({ json: { ...demoTask,
    task: { ...demoTask.task, element: "triage", name: "Triage", requires_human: false, assignee: "erin" },
    data: { field_ask: "read the wellhead gauge", field_result: "done" },
    evidence: { ...demoTask.evidence, comments: [comment(5, "Field: Done: gauge reads 13 barg", "otto", "2026-11-09T09:00:00Z"),
      comment(4, "looks like a sticky valve", "erin", "2026-11-09T08:00:00Z")] } } }));
  await page.route("**/work/items/7", (route) => route.fulfill({ json: demoCase() }));
  await page.goto(`${url}/#/inbox/task/42`);
  const box = page.locator(".from-field");
  await box.getByRole("heading", { name: "From the field" }).waitFor();
  await box.getByText("You asked: read the wellhead gauge").waitFor();
  await box.getByText("Done: gauge reads 13 barg").waitFor();
  assert.equal(await box.getByText("sticky valve").count(), 0);  // the IOC's own notes stay in the history

  const base = { type: "upset", source: "sre", state: "open", priority: null, value_usd: null, subjects: [], unmatched: [],
    case_state: "open", role: null, raised_count: 1, first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z",
    label: "Upset", due: null, assets: [], finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null, end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null }, history: [], field: [], queued: false, evidence: {} };
  const theirs = { ...base, id: 1, key: "a", title: "Low pressure across 3 assets", item_id: 31, assignee: null, task_id: 51,
    task_name: "Field check", own_step: true, sent: { by: "erin", at: "2026-11-09T07:00:00Z", reason: "read the gauge" } };
  const handed = { ...base, id: 2, key: "b", title: "Gauge reads odd", item_id: 32, assignee: null, task_id: 52,
    task_name: "Triage", own_step: false, sent: { by: null, at: null, reason: "look at it" } };
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "otto", jobs: [theirs, handed], coming_up: [] } }));
  await page.goto(`${url}/#/inbox`);
  await page.locator(".field-job", { hasText: "Low pressure" }).getByRole("link", { name: "Open the case" }).waitFor();
  const other = page.locator(".field-job", { hasText: "Gauge reads odd" });
  await other.getByText("look at it").waitFor();
  assert.equal(await other.getByRole("link", { name: /Open step/ }).count(), 0);  // an engineer's form isn't theirs

  const back = { ...base, id: 3, key: "c", title: "Seal weeping on P-101", item_id: 33, assignee: "erin", back_from_field: true,
    evidence: { field: [{ at: "2026-11-09T09:00:00Z", by: "otto", status: "done", note: "seal replaced" }] } };
  const fresh = { ...base, id: 4, key: "d", title: "Compressor trip", item_id: null, assignee: null };
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [back, fresh] }));
  await page.route("**/work/counts?*", (route) => route.fulfill({ json: workCounts({ dispatch: 1, back: 1 }) }));
  await page.route("**/exceptions/types", (route) => route.fulfill({ json: [] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [] }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/list`);
  await page.getByRole("combobox", { name: "Stage", exact: true }).selectOption("back");
  await page.waitForURL(/stage=back/);
  await page.getByText("Seal weeping on P-101").waitFor();
  assert.equal(await page.getByText("Compressor trip").count(), 0);
});

test("the Board lays open work out by stage, splits it into lanes, and its cards dispatch or close out", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  const exc = (id, extra) => ({ id, type: "sap_notification", key: `k${id}`, source: "sap", state: "open", priority: null,
    value_usd: null, subjects: [], unmatched: [], case_state: "open", role: null, raised_count: 1, first_seen: ago(130),
    last_seen: ago(10), item_id: null, assignee: null, evidence: {}, ...extra });
  const open = [
    exc(1, { title: "3rd stage compressor tripped", value_usd: 120000, raised_count: 2 }),
    exc(2, { title: "Separator level high", type: "iow_breach", source: "historian", first_seen: ago(15) }),
    exc(3, { title: "Low output from export pump", item_id: 31, assignee: "riley", value_usd: 31000 }),
    exc(4, { title: "PSV recertification overdue", planned: { id: 1, start_at: new Date(Date.now() + 3 * 86_400_000).toISOString(), end_at: new Date(Date.now() + 3.2 * 86_400_000).toISOString(), crew: "crew B" } }),
    exc(5, { title: "Seal leak at export pump B", item_id: 32, assignee: "sam",
      evidence: { field: [{ at: ago(185), by: "sam", status: "on_site", note: null }] } }),
    exc(6, { title: "Drain valve weeping", type: "round_finding", source: "rounds", item_id: 33, role: "operator" }),
    exc(7, { title: "Strainer DP high", item_id: 34, assignee: "riley", back_from_field: true,
      evidence: { field: [{ at: ago(40), by: "sam", status: "done", note: "cleaned" }] } }),
    exc(8, { title: "Wellhead pressure high", source: "historian", item_id: 35, assignee: "riley", back_from_field: true,
      evidence: { field: [{ at: ago(70), by: "sam", status: "could_not_do", note: "no permit" }] } }),
  ];
  const closed = [exc(9, { title: "Cooler fan tripped", state: "cleared", closed_at: ago(200) })];
  const asked = [];
  await page.route("**/exceptions?*", (route) => {
    const q = new URL(route.request().url()).searchParams;
    asked.push(Object.fromEntries(q));
    return route.fulfill({ json: q.get("closed_since") ? [...closed, open[0]] : open });
  });
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ioc_lead"] }, { name: "sam", roles: ["operator"] }] }));
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "operator", kind: "person", members: [] }] }));
  await page.route("**/exceptions/types", (route) => route.fulfill({ json: [{ name: "sap_notification", label: "SAP notification",
    role: null, process: null, case_type: null, audience: ["ioc"], close_case_on_clear: false, description: "", defined_in: "code", open: 6 }] }));
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${url}/#/board`);
  const column = (name) => page.getByRole("region", { name, exact: true });
  await column("To dispatch").getByText("3rd stage compressor tripped").waitFor();
  const titles = async (name) => (await column(name).locator(".work-card-title").allTextContents()).sort();
  assert.deepEqual(await titles("To dispatch"), ["3rd stage compressor tripped", "Separator level high"]);
  assert.deepEqual(await titles("With a desk"), ["Low output from export pump"]);
  assert.deepEqual(await titles("On the plan"), ["PSV recertification overdue"]);
  assert.deepEqual(await titles("With the field"), ["Drain valve weeping", "Seal leak at export pump B"]);
  assert.deepEqual(await titles("Back from the field"), ["Strainer DP high", "Wellhead pressure high"]);
  assert.equal(await column("Closed").count(), 0, "the open work has no closed column");
  await column("To dispatch").getByText("$120,000", { exact: false }).waitFor();
  // Back from the field: done goes to its case to close out; could not do can go out again.
  const done = column("Back from the field").locator(".work-card", { hasText: "Strainer DP high" });
  assert.equal(await done.getByRole("link", { name: "Close out" }).getAttribute("href"), "#/cases/34?close=1");
  assert.equal(await done.getByRole("button", { name: "Send again" }).count(), 0);
  await column("Back from the field").locator(".work-card", { hasText: "Wellhead pressure high" }).getByRole("button", { name: "Send again" }).waitFor();
  assert.equal(await column("With the field").getByRole("button").count(), 0);  // only the field moves its own work
  // The columns can be any dimension, with the same filters as the List.
  await page.getByLabel("Columns by").selectOption("source");
  await page.waitForURL(/group=source/);
  await column("historian").getByText("Separator level high").waitFor();
  await page.getByLabel("Columns by").selectOption("");
  await waveScreenshot("work-board");

  const dispatched = [];
  await page.route("**/exceptions/1/dispatch", (route) => { dispatched.push(route.request().postDataJSON()); return route.fulfill({ json: open[0] }); });
  const card = column("To dispatch").locator(".work-card", { hasText: "3rd stage compressor tripped" });
  await card.getByRole("button", { name: "Send to" }).click();
  await card.getByLabel("Dispatch to").selectOption("sam");
  await card.getByLabel("What to do").fill("check the trip log");
  await card.locator(".dispatch-controls").getByRole("button", { name: "Send", exact: true }).click();
  await expectReports(dispatched, 1);
  assert.equal(dispatched[0].to, "sam");

  // A tablet narrower than every column needs scrolls the board sideways inside itself, never the page, and fades the
  // edge that has more.
  await page.setViewportSize({ width: 700, height: 1000 });
  await page.locator(".work-board-frame.more-right").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator(".work-board").evaluate((el) => { el.scrollLeft = el.scrollWidth; });
  await page.locator(".work-board-frame.more-left:not(.more-right)").waitFor();

  // A phone has no Board: the same link shows the List as cards, and Work's tabs are My work, List and Master data there.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".work-table").waitFor();
  assert.equal(await page.locator(".work-board").count(), 0);
  await page.getByRole("navigation", { name: "Work pages" }).getByRole("link", { name: "My work" }).waitFor();
  assert.deepEqual(await page.getByRole("navigation", { name: "Work pages" }).locator("a").allTextContents(), ["My work", "List", "Master data"]);
  const phoneCard = page.locator("tr.work-row", { hasText: "Wellhead pressure high" });
  const buttons = await phoneCard.locator(".work-row-actions > *").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
  assert.ok(buttons.length >= 2 && buttons.every((t) => Math.abs(t - buttons[0]) < 2), "a card's actions sit side by side in one row");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await waveScreenshot("work-list-phone");
});

test("All work is one list of every open event and case, filtered on any dimension, and old links land on the same work", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ivy"));  // the counts are read for the person
  const exc = (id, extra) => ({ id, type: "upset", key: `k${id}`, source: "sre", state: "open", priority: null, value_usd: null,
    subjects: [], unmatched: [], case_state: "open", role: null, raised_count: 1, first_seen: "2026-11-08T06:00:00Z",
    last_seen: "2026-11-08T07:00:00Z", item_id: null, assignee: null, evidence: {}, ...extra });
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [
    exc(1, { title: "Compressor trip" }),
    exc(2, { title: "Packing leak", item_id: 21, role: "operator" }),
    exc(3, { title: "Seal weeping", item_id: 22, assignee: "erin", back_from_field: true,
      evidence: { field: [{ at: "2026-11-09T09:00:00Z", by: "otto", status: "done", note: "seal replaced" }] } }),
  ] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "otto", roles: ["operator"] }] }));
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [] }));
  await page.route("**/exceptions/types", (route) => route.fulfill({ json: [] }));
  await page.route("**/work/counts?*", (route) => route.fulfill({ json: workCounts({ dispatch: 1, field: 1, back: 1 }) }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/exceptions`);
  await page.waitForURL(/#\/list$/);  // with no view an old link opens all the open work
  await page.getByText("Compressor trip").waitFor();
  await page.getByText("Packing leak").waitFor();
  await page.getByText("Seal weeping").waitFor();
  await waveScreenshot("all-work-list");
  assert.equal(await page.getByRole("navigation", { name: "All work views" }).count(), 0, "views are filters, not tabs");
  // The List is a table: a column for each thing the desk scans for, and a heading with a button sorts by it.
  assert.deepEqual((await page.getByRole("columnheader").allInnerTexts()).map((t) => t.trim()),
    ["Work", "Stage", "Priority", "Value ↓", "About", "Area", "With", "Due", "Age", ""]);
  const sealRow = page.getByRole("row").filter({ hasText: "Seal weeping" });
  assert.match(await sealRow.innerText(), /Back from the field/);
  await page.getByRole("columnheader", { name: "Due" }).getByRole("button").click();
  await page.waitForURL(/sort=due/);
  await page.getByRole("columnheader", { name: "Due ↓" }).waitFor();
  await page.goto(`${url}/#/list`);
  await page.getByText("Compressor trip").waitFor();
  // Each picker says how many match each value, given the other filters.
  const stage = page.getByRole("combobox", { name: "Stage", exact: true });
  assert.deepEqual(await stage.locator("option").allTextContents(),
    ["Every stage", "To dispatch (1)", "With the field (1)", "Back from the field (1)"]);
  await stage.selectOption("field");
  await page.waitForURL(/stage=field/);
  await page.getByText("Packing leak").waitFor();
  assert.equal(await page.getByText("Compressor trip").count(), 0);

  // One filter bar, kept in the URL, shared by the List and the Board.
  await page.goto(`${url}/#/list`);
  await page.getByText("Seal weeping").waitFor();
  await page.getByRole("searchbox", { name: "Search titles" }).fill("seal");
  await page.waitForURL(/q=seal$/);
  await page.getByText("Seal weeping").waitFor();
  assert.equal(await page.getByText("Compressor trip").count(), 0);
  await page.getByRole("combobox", { name: "Held by" }).selectOption("erin");
  await page.waitForURL(/holder=erin/);
  await page.getByText("Seal weeping").waitFor();
  assert.match(await page.getByRole("navigation", { name: "Work pages" }).getByRole("link", { name: "Board", exact: true }).getAttribute("href"), /^#\/board/);
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.waitForURL(/#\/list$/);
  await page.getByText("Compressor trip").waitFor();

  // A preset is only filters.
  await page.getByRole("combobox", { name: "Preset" }).selectOption("dispatch");
  await page.waitForURL(/#\/list\?stage=dispatch$/);
  await page.getByText("Compressor trip").waitFor();
  assert.equal(await page.getByText("Seal weeping").count(), 0);

  await page.goto(`${url}/#/cases?state=closed&type=upset`);
  await page.waitForURL(/#\/list\?state=closed&kind=upset$/);
  await page.goto(`${url}/#/exceptions?list=back&type=upset`);
  await page.waitForURL(/#\/list\?stage=back&kind=upset$/);
  await page.getByRole("heading", { level: 1, name: "All work", exact: true }).waitFor();
  assert.equal(await page.getByRole("heading", { level: 1 }).count(), 1);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("a field job taken from the queue is followed up to the operator's own jobs (#9)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  let taken = false;
  const finding = { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
    end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null };
  const base = { type: "upset", source: "scada", state: "open", priority: null, value_usd: null, subjects: [], unmatched: [],
    raised_count: 1, first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z", evidence: {}, assets: [], finding,
    history: [], field: [], label: "Upset" };
  const mineJobs = Array.from({ length: 4 }, (_, i) => ({ ...base, id: 20 + i, key: `m${i}`, title: `Gauge check ${i + 1}`,
    item_id: 40 + i, assignee: "fred", role: null, queued: false, sent: { by: "ann", at: "2026-11-08T07:05:00Z", reason: "look" } }));
  const waiting = () => ({ ...base, id: 8, key: "q8", title: "Compressor trip on high discharge pressure", item_id: 32,
    assignee: taken ? "fred" : null, role: "operator", queued: !taken, sent: taken ? { by: "fred", at: "2026-11-08T08:00:00Z", reason: "taken" } : null });
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", coming_up: [],
    jobs: taken ? [waiting(), ...mineJobs] : [...mineJobs, waiting()] } }));
  await page.route("**/exceptions/8/dispatch", (route) => { taken = true; return route.fulfill({ json: waiting() }); });
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job", { hasText: "Compressor trip" });
  await card.getByRole("button", { name: "Take it" }).click();
  await page.waitForFunction(() => document.activeElement?.id === "field-job-8");
  await card.getByRole("button", { name: "Done" }).waitFor();
  await page.waitForFunction(() => { const r = document.getElementById("field-job-8").getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight / 2; });
});

// P5.25a (#1344): one tap, one change. Take it turns the card into the job's own in place even while the jobs read again
// say it waits, a double tap takes it once, Done is said where the card was, and the card is the title, the ask and the
// next button, with no notice repeating its own escalation.
for (const [name, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  test(`a field card takes once, swaps in place and says Done where it was (P5.25a, ${name})`, async () => {
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
    const finding = { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
      end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null };
    const base = { type: "upset", source: "scada", state: "open", priority: null, value_usd: null, subjects: [], unmatched: [],
      raised_count: 1, first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z", evidence: {}, finding,
      history: [], field: [], label: "Upset", role: "operator", assignee: null,
      assets: [{ fuzer_id: "fz-k", label: "65-HCV-1002", kind: "tag", lat: null, lon: null, offshore: true, site: "Okan Jacket 05" }],
      permit: { needed: true, blocked: false, permit: null } };
    const above = { ...base, id: 20, key: "a", title: "Gauge check on the jacket", item_id: 40, queued: true,
      sent: { by: "riley", at: "2026-11-08T07:05:00Z", reason: "Read the local gauge" } };
    const job = { ...base, id: 21, key: "b", title: "Corroded flange bolting on 65-HCV-1002", item_id: 41, queued: true,
      sent: { by: "riley", at: "2026-11-08T07:05:00Z", reason: "Go and have a look, report what you find" } };
    let jobs = [above, job];
    await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", coming_up: [], jobs } }));
    const taken = [];
    let answer;
    await page.route("**/exceptions/21/dispatch", async (route) => {
      taken.push(route.request().postDataJSON());
      await new Promise((r) => { answer = r; });
      return route.fulfill({ json: job });
    });
    const reports = [];
    await page.route("**/exceptions/21/report", (route) => {
      reports.push(route.request().postDataJSON());
      jobs = [above];  // a job they reported done is the IOC's now: it leaves their list
      return route.fulfill({ json: job });
    });
    await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
    await page.route("**/work/notifications?*", (route) => route.fulfill({ json: { unread: 2, notifications: [
      { id: 5, kind: "escalated", item_id: 41, token_id: null, text: "'Corroded flange bolting' was escalated to the ops lead queue.",
        link: "#/cases/41", channel: "in_app", delivery: null, created_at: "2026-11-08T08:00:00Z", read_at: null },
      { id: 6, kind: "assigned", item_id: 77, token_id: null, text: "You were given 'Swap the filter'.",
        link: "#/cases/77", channel: "in_app", delivery: null, created_at: "2026-11-08T08:00:00Z", read_at: null }] } }));
    await page.setViewportSize({ width, height });
    await page.goto(`${url}/#/inbox`);
    const card = page.locator(".field-job", { hasText: "Corroded flange bolting" });
    await card.getByText("Go and have a look, report what you find").waitFor();
    // the notice about its own escalation is not repeated above the card that says it; other news still shows
    await page.getByText("You were given 'Swap the filter'.").waitFor();
    assert.equal(await page.getByText("was escalated to the ops lead queue").count(), 0);
    // title, ask and Take it: where and the permit wait under Details
    assert.equal(await card.getByText("Okan Jacket 05").count(), 0);
    assert.equal(await card.getByText("Permit to work").count(), 0);
    const take = card.getByRole("button", { name: "Take it" });
    await take.click();
    await take.click({ force: true, timeout: 1000 }).catch(() => undefined);  // a second tap while the first is in flight
    await expectReports(taken, 1);
    assert.equal(await take.isDisabled(), true);
    answer();
    // the jobs read again still say it waits: the card is theirs in place regardless, On site first
    await card.getByRole("button", { name: "On site" }).waitFor();
    assert.equal(await card.getByRole("button", { name: "Take it" }).count(), 0);
    assert.equal(taken.length, 1);
    await card.getByRole("button", { name: "Reading or photo" }).click();
    const fits = await card.evaluate((el) => {
      const box = el.getBoundingClientRect(), file = el.querySelector('input[type="file"]').getBoundingClientRect();
      return file.left >= box.left && file.right <= box.right;
    });
    assert.equal(fits, true, "the photo input stays inside its card");
    await card.getByLabel("Note on this job").fill("Bolts replaced");
    // scrolled down to the card's buttons, as a phone is by then: the short confirmation replacing a tall card must
    // not end up under the top bar (tour B, finding 15 of tour A)
    // a long My work below the jobs, as on the live site, so the page keeps its scroll when the card shrinks
    await page.evaluate(() => document.querySelector("#main, main")?.append(Object.assign(document.createElement("div"), { style: "height: 3000px" })));
    const done = await card.getByRole("button", { name: "Done", exact: true }).boundingBox();
    await page.evaluate((y) => window.scrollBy(0, y - 120), done.y);
    await card.getByRole("button", { name: "Done", exact: true }).click();
    await expectReports(reports, 1);
    assert.equal(reports[0].status, "done");
    const said = page.getByRole("status").filter({ hasText: "Done sent for" });
    await said.waitFor();
    await said.getByText("It goes back to the IOC.").waitFor();  // the IOC's queue, not the dispatcher in person (#1364)
    await card.waitFor({ state: "detached" });
    await page.waitForTimeout(300);
    // P5.26h: each list's count is of the job cards under it, never one counting the job just reported
    const counted = await page.evaluate(() => [...document.querySelectorAll("section.field-jobs")].map((s) =>
      [Number(s.querySelector("h2 .muted, h2 small, h2 span")?.textContent ?? 0) || 0, s.querySelectorAll(".field-job").length]));
    assert.ok(counted.length > 0 && counted.every(([n, cards]) => n === cards), JSON.stringify(counted));
    // said where the card was: taken, it had moved up into their own jobs (P5.27b, #1380), above the job still waiting in
    // the queue; in view and clear of the top bar
    const [prev, note] = await Promise.all([page.locator(".field-job", { hasText: "Gauge check" }).boundingBox(), said.boundingBox()]);
    const bar = await page.evaluate(() => { const b = document.querySelector(".topbar")?.getBoundingClientRect();
      return b && getComputedStyle(document.querySelector(".topbar")).position === "sticky" ? b.bottom : 0; });
    assert.equal(await page.locator("section[aria-labelledby=sent-to-you] #field-reported").count(), 1,
      "the confirmation sits where the card was, in their own jobs");
    assert.ok(note.y < prev.y, "above the job still waiting in the queue");
    assert.ok(note.y >= bar && note.y + note.height <= height, `the confirmation is in view (top ${note.y}, bar ${bar})`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await said.getByRole("button", { name: "OK" }).click();
    await said.waitFor({ state: "detached" });
  });
}

// P5.27b (#1380): the field's My work is the field's. The Note to the IOC is in the first screen, not under every job;
// Done is accepted after On site then a note (it asked for On site again); a job taken from the queue leaves the queue
// section at once, while the jobs read again still say it waits.
for (const [name, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  test(`the field's My work: note first, Done after On site and a note, a taken job moves up (P5.27b, ${name})`, async () => {
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
    const finding = { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
      end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null };
    const base = { type: "upset", source: "scada", state: "open", priority: null, value_usd: null, subjects: [], unmatched: [],
      raised_count: 1, first_seen: "2026-11-25T06:00:00Z", last_seen: "2026-11-25T06:00:00Z", evidence: {}, finding,
      history: [], label: "Upset", role: "operator", assets: [] };
    const sent = { by: "riley", at: "2026-11-25T07:00:00Z", reason: "Read the local gauge" };
    // on site, then a note: the last report is the note
    const mine = { ...base, id: 30, key: "m", title: "Outlet gauge reads high on 20-E-2150A", item_id: 50, assignee: "fred",
      queued: false, sent, field: [
        { at: "2026-11-25T06:00:00Z", by: "fred", status: "on_site", note: null },  // an earlier visit's
        { at: "2026-11-25T07:10:00Z", by: "fred", status: "on_site", note: null },
        { at: "2026-11-25T07:20:00Z", by: "fred", status: "note", note: "Gauge reads 146 °F" }] };
    const queued = Array.from({ length: 12 }, (_, i) => ({ ...base, id: 40 + i, key: `q${i}`, title: `Queue job ${i + 1}`,
      item_id: 60 + i, assignee: null, queued: true, sent: null, field: [] }));
    await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", coming_up: [], jobs: [mine, ...queued] } }));
    const reports = [];
    await page.route("**/exceptions/30/report", (route) => { reports.push(route.request().postDataJSON()); return route.fulfill({ json: mine }); });
    await page.route("**/exceptions/45/dispatch", (route) => route.fulfill({ json: queued[5] }));
    await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
    await page.setViewportSize({ width, height });
    await page.goto(`${url}/#/inbox`);
    const note = page.getByRole("textbox", { name: "Note to the IOC", exact: true });
    await note.waitFor();
    const box = await note.boundingBox();
    assert.ok(box.y + box.height <= height, `the Note to the IOC is in the first screen (top ${box.y})`);
    const firstJob = await page.locator(".field-job").first().boundingBox();
    assert.ok(box.y < firstJob.y, "the note box comes before the jobs");

    const card = page.locator(".field-job", { hasText: "Outlet gauge reads high" });
    await card.getByRole("button", { name: "On site ✓" }).waitFor();  // still on site after the note
    await card.getByRole("button", { name: "Done", exact: true }).click();
    await expectReports(reports, 1);
    assert.equal(reports[0].status, "done");
    assert.equal(await card.getByText("Say you are on site").count(), 0);

    const job = page.locator(".field-job", { hasText: "Queue job 6" });
    await job.getByRole("button", { name: "Take it" }).click();
    await page.locator("section[aria-labelledby=sent-to-you] .field-job", { hasText: "Queue job 6" }).waitFor();
    assert.equal(await page.locator("section[aria-labelledby=waiting-jobs] .field-job", { hasText: "Queue job 6" }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// P5.27b (#1380): acting as the ops lead, the demo account's My work doesn't open with an operator's field job; P5.27g
// (#1385): on a phone it has its chips, and what waits on them comes before any job sent to them.
test("an ops lead's phone My work has its chips and the waiting list first (P5.27g)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const inbox = { person: "ann", roles: ["ops_lead"], mine: [], queue: [{ ...homeRow(1), bulk: [], role: "ops_lead" }],
    counts: { mine: { total: 0 }, queue: { total: 1 } } };
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox }));
  await page.route("**/work/counts?*", (route) => route.fulfill({ json: workCounts({ dispatch: 2, desk: 1 },
    { total: 3, overdue: 0, to_dispatch: 2, my_work: 1 }) }));
  const job = { id: 9, type: "upset", key: "j", source: "scada", state: "open", priority: null, value_usd: null, subjects: [],
    unmatched: [], raised_count: 1, first_seen: "2026-11-25T06:00:00Z", last_seen: "2026-11-25T06:00:00Z", evidence: {},
    history: [], field: [], label: "Upset", role: "engineer", assets: [], item_id: 99, assignee: "ann", queued: false,
    title: "Check the meter run", sent: { by: "riley", at: "2026-11-25T07:00:00Z", reason: "Look at the meter" },
    finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
      end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null } };
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "ann", coming_up: [], jobs: [job] } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const chips = page.getByRole("navigation", { name: "Show in my work" });
  await chips.getByRole("button", { name: "All 1" }).waitFor();
  assert.ok(await chips.isVisible(), "the chips show on a phone");
  await chips.getByRole("link", { name: "To dispatch 2" }).waitFor();
  const waiting = await page.locator("main .work-title").first().boundingBox();
  const sent = await page.getByRole("heading", { name: "Your field jobs" }).boundingBox();
  assert.ok(waiting.y < sent.y, "what waits on the ops lead comes before the job sent to them");
  assert.ok(waiting.y < 844, `the first waiting row is in the first screen (top ${waiting.y})`);
  assert.equal(await page.getByRole("textbox", { name: "Note to the IOC", exact: true }).count(), 0, "the field's note box");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

// P5.27g (#1385): a Done whose reading came in a note before it showed a bare "Field: done" on its row.
for (const [name, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  test(`a back-from-field row shows what the field last said (P5.27g, ${name})`, async () => {
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ivy"));
    await page.route("**/exceptions?*", (route) => route.fulfill({ json: [{ id: 3, type: "upset", key: "k3", source: "sre",
      state: "open", priority: null, value_usd: null, subjects: [], unmatched: [], case_state: "open", role: "ops_lead",
      raised_count: 1, first_seen: "2026-11-25T06:00:00Z", last_seen: "2026-11-25T07:00:00Z", item_id: 22, assignee: null,
      title: "Level transmitter drifting", back_from_field: true, stage: "back", evidence: { field: [
        { at: "2026-11-25T09:00:00Z", by: "otto", status: "note", note: "gauge glass agrees", reading: { value: 41, unit: "%", what: "level" } },
        { at: "2026-11-25T09:05:00Z", by: "otto", status: "done", note: null }] } }] }));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "otto", roles: ["operator"] }] }));
    await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [] }));
    await page.route("**/exceptions/types", (route) => route.fulfill({ json: [] }));
    await page.route("**/work/counts?*", (route) => route.fulfill({ json: workCounts({ back: 1 }) }));
    await page.setViewportSize({ width, height });
    await page.goto(`${url}/#/list`);
    const row = page.locator("tr.work-row", { hasText: "Level transmitter drifting" });
    await row.getByText("Field: done").waitFor();
    await row.getByText("gauge glass agrees; level 41 %").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// P5.26b (#1364): on a touch screen nothing is greyed with its reason in a hover title. A tap on Could not do (or
// Done) with nothing said asks for the note at the note box; with the reason typed, the next tap sends it.
test("a field operator's tap on Could not do asks for why and then sends it (P5.26b, touch)", async () => {
  const phone = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const p = await phone.newPage();
  const job = { id: 31, type: "message_report", key: "m", source: "messages", state: "open", priority: null, value_usd: null,
    subjects: [], unmatched: [], raised_count: 1, first_seen: "2026-11-25T06:00:00Z", last_seen: "2026-11-25T06:00:00Z",
    evidence: {}, history: [], field: [], label: "Message report", role: "operator", assignee: "fred", item_id: 51,
    title: "Wellhead weeping at the wing valve flange, slight gas smell", queued: false, assets: [], checklist: [],
    finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
      end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null },
    sent: { by: "riley", at: "2026-11-25T06:05:00Z", reason: "Go and have a look, report what you find" } };
  const reports = [];
  let jobs = [job];
  await p.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  await p.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.startsWith("/assets/") || u.pathname === "/" || /\.(svg|png|webmanifest)$/.test(u.pathname)) return route.continue();
    const json = {
      "/auth/me": { mode: "local", configured: true, user: null },
      "/work/inbox": { person: "fred", roles: ["operator"], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } },
      "/work/counts": { open: 0, overdue: 0, stages: { dispatch: 0, planned: 0, field: 0, back: 0, desk: 0 }, waiting_on_you: null },
      "/exceptions/field": { person: "fred", coming_up: [], jobs },
      "/work/notifications": { unread: 0, notifications: [] },
      "/demo/config": { enabled: true },
      "/stats": { facility: "Test facility", pack: "okan", records: 0, entities: {}, edges: 0, open_reviews: {}, rebuild: {} },
      "/settings": { project: null, projects: [], settings: [] },
      "/jobs/health": { available: false, level: "unknown", summary: "" },
      "/jobs": { available: false, dagster: { url: "", reachable: false }, scheduler: { running: false, last_heartbeat: null },
        jobs: [], sensors: [], checks: [], health: { summary: "No jobs configured" }, claude: null },
    }[u.pathname];
    if (u.pathname === "/exceptions/31/report") {
      reports.push(route.request().postDataJSON());
      jobs = [];  // the field's part is over: the job leaves their list for the IOC's queue
      return route.fulfill({ json: job });
    }
    return route.fulfill({ json: json ?? [] });
  });
  await p.goto(`${url}/#/inbox`);
  const card = p.locator(".field-job", { hasText: "gas smell" });
  const couldNot = card.getByRole("button", { name: "Could not do" });
  await couldNot.waitFor();
  assert.equal(await couldNot.isDisabled(), false);
  assert.equal(await card.getByRole("button", { name: "Done", exact: true }).isDisabled(), false);
  await couldNot.tap();
  await card.getByText("Say why in the note, then select Could not do.").waitFor();
  assert.equal(await p.evaluate(() => document.activeElement?.id), "note-31");  // the note box, ready to type in
  assert.equal(reports.length, 0);
  await card.getByRole("button", { name: "Done", exact: true }).tap();
  await card.getByText("Say you are on site, or add a note, reading or photo, then select Done.").waitFor();
  assert.equal(reports.length, 0);
  await card.getByLabel("Note on this job").fill("Gas detector in alarm, area barriered; needs a gas test and permit");
  await couldNot.tap();
  await expectReports(reports, 1);
  assert.deepEqual([reports[0].status, reports[0].note], ["could_not_do", "Gas detector in alarm, area barriered; needs a gas test and permit"]);
  await p.getByRole("status").filter({ hasText: "Could not do sent for" }).waitFor();
  await card.waitFor({ state: "detached" });  // released: not still a live job with On site and Done
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await phone.close();
});

test("My work stays My work for a desk role, and a row waiting in your queue is taken from All work", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ivy"));
  let taken = false;
  const claims = [];
  const exc = { id: 4, type: "sap_notification", key: "k4", source: "sap", state: "open", priority: null, value_usd: null,
    subjects: [], unmatched: [], case_state: "open", role: "ops_lead", raised_count: 1, first_seen: "2026-11-08T06:00:00Z",
    last_seen: "2026-11-08T07:00:00Z", item_id: 12, assignee: null, evidence: {},
    title: "Approve PM order 4711: low alarm on OK-J01-06 (peak 190.5 psig) from 2026-11-21 00:40, across 3 assets",
    subjects: ["fz-tag-000000000001", "fz-tag-000000000002"] };
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [exc] }));
  await page.route("**/cases?*", (route) => route.fulfill({ json: { total: 2, labels: { "fz-area-000000000020": "OKAN-20" }, facets: { overdue: 1, kind: { sap_notification: 1, opportunity: 1 } },
    rows: [{ ...exc, uid: "e4", exception_id: 4, kind: "sap_notification", kind_label: "SAP notification", stage: "desk",
      holder: taken ? "ivy" : "role:ops_lead", queue: "ops_lead", due_at: "2026-11-13T00:00:00Z", overdue: true, opened: exc.first_seen,
      updated: exc.last_seen, facility: "none", area: "fz-area-000000000020", asset: "none", take: taken ? null : 55, priority: 0.9,
      value_usd: 33650,
      assignee: taken ? "ivy" : null },
    // a case of its own (no exception) shows its value in the Value column, as the sort says (#6)
    { ...exc, uid: "c9", id: null, exception_id: null, item_id: 9, type: "opportunity", kind: "opportunity",
      kind_label: "Opportunity", title: "Reallocate lift gas on 30-FT-3002", value_usd: 5611950, stage: "desk",
      holder: "role:ops_lead", queue: "ops_lead", due_at: null, overdue: false, opened: exc.first_seen,
      updated: exc.last_seen, facility: "none", area: "none", asset: "none", take: null }] } }));
  await page.route("**/entities/names?*", (route) => route.fulfill({ json: {
    "fz-tag-000000000001": { label: "OK-J01-06", description: "Well OK-J01-06 (GL oil producer)" },
    "fz-tag-000000000002": { label: "OK_J01_06.WHP", description: "Wellhead pressure" } } }));
  await page.route("**/work/tasks/55/claim*", (route) => { claims.push(route.request().postDataJSON()); taken = true; return route.fulfill({ json: {} }); });
  // a desk role with operator too (as the demo account holds): My work is its own page all the same (#1345)
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "ivy", roles: ["ops_lead", "operator"], mine: [],
    queue: [], counts: { mine: { total: 0 }, queue: { total: 1 } } } }));
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "ivy", coming_up: [], jobs: [
    { id: 30, item_id: 30, exception_id: 30, title: "Compressor trip", role: "operator", queued: true, sent: null, history: [], field: [],
      assets: [], unmatched: [], first_seen: "2026-11-08T06:00:00Z", raised_count: 1 }] } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/inbox`);
  await page.locator(".field-job", { hasText: "Compressor trip" }).waitFor();
  assert.match(page.url(), /#\/inbox$/);
  await page.goto(`${url}/#/list`);
  const row = page.locator("tr.work-row", { hasText: "Approve PM order 4711" });
  const valued = page.locator("tr", { hasText: "Reallocate lift gas on 30-FT-3002" });
  assert.match(await valued.locator("td").nth(3).innerText(), /\$5\.6M|\$5,611,950/);
  // #1358: at 1440 px the table fits its card, so Take it is not clipped behind a sideways scroll
  await row.getByRole("button", { name: "Take it" }).waitFor();
  if (process.env.FUZER_REVIEW_DIR) await page.screenshot({ path: `${process.env.FUZER_REVIEW_DIR}/list-1440.png` });
  assert.equal(await page.locator(".work-list-card .ui-table-wrap").evaluate((w) => w.scrollWidth <= w.clientWidth + 1), true);
  // one label for a kind of work (GET /work/kinds), on the row and in the Kind filter alike
  await row.getByRole("link", { name: "SAP notification", exact: true }).waitFor();
  assert.equal(await page.getByLabel("Kind of work").locator("option[value=sap_notification]").textContent(), "SAP notification (1)");
  await row.getByRole("button", { name: "Take it" }).click();
  await expectReports(claims, 1);
  assert.equal(claims[0].by, "ivy");
  await row.getByRole("button", { name: "Take it" }).waitFor({ state: "detached" });
});

// #1372 (tour B, N16): a row back from the field shows Close and More; Take it, Options and Send again are behind More.
for (const [name, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]]) {
  test(`a row back from the field offers Close and More, the rest behind More (#1372, ${name})`, async () => {
    const exc = { id: 6, type: "machine_health", key: "k6", source: "screen", state: "open", priority: 0.6, value_usd: null,
      subjects: [], unmatched: [], case_state: "open", role: "ops_lead", raised_count: 1, first_seen: "2026-11-25T06:00:00Z",
      last_seen: "2026-11-25T07:00:00Z", item_id: 16, assignee: null, title: "20-GT-2000C exhaust temperature spread widened",
      evidence: { field: [{ status: "done", by: "alex", at: "2026-11-25T17:45:00Z", note: "Checked with the IR gun" }] } };
    await page.route("**/exceptions?*", (route) => route.fulfill({ json: [exc] }));
    await page.route("**/cases?*", (route) => route.fulfill({ json: { total: 1, labels: {}, facets: {},
      rows: [{ ...exc, uid: "e6", exception_id: 6, kind: "machine_health", kind_label: "Machine health", stage: "back",
        holder: "role:ops_lead", queue: "ops_lead", due_at: null, overdue: false, opened: exc.first_seen, updated: exc.last_seen,
        facility: "none", area: "none", asset: "none", take: 61 }] } }));
    await page.setViewportSize({ width, height });
    await page.goto(`${url}/#/list?stage=back`);
    await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "ivy"));
    await page.reload();
    const row = page.locator("tr.work-row", { hasText: "exhaust temperature spread widened" });
    await row.getByRole("link", { name: "Close", exact: true }).waitFor();
    const buttons = await row.locator(".work-row-actions").getByRole("button").allInnerTexts();
    assert.deepEqual(buttons, ["More"]);
    await row.getByRole("button", { name: "More", exact: true }).click();
    const more = page.getByRole("group", { name: "More actions" });
    for (const label of ["Take it", "Options", "Send again", "Plan for a day", "Shelve until a date"])
      await more.getByRole("button", { name: label, exact: true }).waitFor();
    await more.getByRole("button", { name: "Send again", exact: true }).click();
    await page.getByLabel("Dispatch to").waitFor();
    assert.equal(await row.getByRole("button", { name: "More", exact: true }).getAttribute("aria-expanded"), "true");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.evaluate(() => localStorage.removeItem("fuzer.reviewer"));
  });
}

test("the List filters and lays out work by facility, area and asset, named, and an entity's Work here opens what is in it", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ivy"));
  const names = { "fz-okan": "OKAN", "fz-j7": "OKAN-67", "fz-pp": "OKAN-40", "fz-w73": "W-73" };
  const exc = (id, extra) => ({ id, type: "upset", key: `k${id}`, source: "sre", state: "open", priority: null, value_usd: null,
    subjects: [], unmatched: [], case_state: "open", role: null, raised_count: 1, first_seen: "2026-11-08T06:00:00Z",
    last_seen: "2026-11-08T07:00:00Z", item_id: null, assignee: null, evidence: {}, facility: "fz-okan", place_labels: names, ...extra });
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [
    exc(1, { title: "Lift gas short", area: "fz-j7", asset: "fz-w73" }),
    exc(2, { title: "Wellhead seepage", area: "fz-j7", asset: "fz-w73" }),
    exc(3, { title: "Pump vibration", area: "fz-pp" }),
  ] }));
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [] }));
  await page.route("**/exceptions/types", (route) => route.fulfill({ json: [] }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/list`);
  await page.getByText("Pump vibration").waitFor();
  // Team, source, place and state wait behind More filters on a desk; one that is chosen stays out.
  const area = page.locator('select[aria-label="Area"]');
  assert.equal(await area.isVisible(), false);
  await page.getByRole("button", { name: "More filters" }).click();
  assert.deepEqual(await area.locator("option").allTextContents(), ["Every area", "OKAN-67 (2)", "OKAN-40 (1)"]);
  assert.deepEqual(await page.getByRole("combobox", { name: "Facility", exact: true }).locator("option").allTextContents(),
    ["Every facility", "OKAN (3)"]);
  await area.selectOption("fz-j7");
  await page.waitForURL(/area=fz-j7/);
  await page.getByRole("button", { name: "Fewer filters" }).click();
  assert.equal(await area.isVisible(), true);
  await page.getByText("Lift gas short").waitFor();
  assert.equal(await page.getByText("Pump vibration").count(), 0);
  // The Board can lay the same work out in columns by area.
  await page.goto(`${url}/#/board?group=area`);
  await page.getByRole("region", { name: "OKAN-67" }).getByText("Wellhead seepage").waitFor();
  await page.getByRole("region", { name: "OKAN-40" }).getByText("Pump vibration").waitFor();
  // From an entity, Work here is the List of what is about it or in it.
  await page.goto(`${url}/#/list?within=fz-w73`);
  await page.getByText("Lift gas short").waitFor();
  assert.equal(await page.getByText("Pump vibration").count(), 0);
  await page.getByRole("button", { name: "Remove this filter" }).click();
  await page.getByText("Pump vibration").waitFor();
});


test("a fresh demo offers a sample IOC team, an agent step with no worker can be taken over, evidence reads as words", async () => {
  const added = [];
  let roster = [];
  await page.route("**/work/people", (route) => route.fulfill({ json: roster }));
  await page.route("**/work/people/*", (route) => {
    added.push({ name: decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop()), ...route.request().postDataJSON() });
    roster = [...roster, { name: added.at(-1).name, roles: added.at(-1).roles }];
    return route.fulfill({ json: { name: added.at(-1).name, roles: added.at(-1).roles } });
  });
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "riley", jobs: [], coming_up: [] } }));
  await page.goto(`${url}/#/inbox`);
  await page.getByText("Nobody is on the team yet.").waitFor();
  await page.getByRole("button", { name: "Add the sample team" }).click();
  await page.getByRole("button", { name: "Confirm Add the sample team" }).click();
  await expectReports(added, 5);
  assert.deepEqual(added.map((p) => [p.name, p.roles]), [["riley", ["ops_lead", "engineer"]], ["sam", ["operator"]],
    ["pat", ["maintenance_planner"]], ["jordan", ["production_engineer"]], ["casey", ["data_steward"]]]);
  await page.getByText("Nobody is on the team yet.").waitFor({ state: "detached" });

  // a demo that added the earlier three-person team gets the production engineer and data steward, and only them
  added.length = 0;
  roster = roster.slice(0, 3);
  await page.reload();
  await page.getByText("Some queues have nobody in them.").waitFor();
  await page.getByRole("button", { name: "Add the rest of the sample team" }).click();
  await page.getByRole("button", { name: "Confirm Add the rest of the sample team" }).click();
  await expectReports(added, 2);
  assert.deepEqual(added.map((p) => p.name), ["jordan", "casey"]);
  await page.getByText("Some queues have nobody in them.").waitFor({ state: "detached" });

  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
  const handed = [];
  const step = { id: 77, process_id: 9, element: "diagnose", name: "Diagnose", kind: "agent", state: "waiting", flow: null,
    role: "field-operations-facilities", assignee: null, requires_human: false, due_at: null, escalated_at: null, attempts: 0,
    error: null, created_at: new Date().toISOString(), finished_at: null, finished_by: null, unclaimed: true,
    fallback_at: new Date(Date.now() + 30 * 60_000).toISOString() };
  await page.route("**/work/items/7", (route) => route.fulfill({ json: { id: 7, title: "Upset case", type: "upset", state: "open",
    subjects: [], created_by: "agent:sre", created_at: "2026-11-09T09:00:00Z", events: [], agents_configured: false,
    payload: { start: "2025-12-30T00:00", first_detection: "excursions:alarm:lo" },
    processes: [{ id: 9, process_key: "upset", version: 1, definition_id: 1, parent_token: null, state: "running", outcome: null,
      data: {}, started_by: "agent:sre", started_at: "2026-11-09T09:00:00Z", path: [], open: [step] }] } }));
  await page.route("**/work/tasks/77/hand-off", (route) => { handed.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto(`${url}/#/cases/7`);
  await page.getByText("No AI provider is configured for agents").waitFor();  // straight away, not after 10 minutes
  // and it says when the step goes to a person if nobody picks it up (P0.3)
  await page.getByRole("note").filter({ hasText: "It goes to a person queue at" }).waitFor();
  await page.getByRole("button", { name: "Take it over" }).click();
  await expectReports(handed, 1);
  assert.equal(handed[0].to, "riley");
  await page.getByText("Details").click();
  await page.getByText(/Dec 30(, 2025)?, 12:00 AM plant time/).waitFor();
  await page.getByText("alarm low excursions").waitFor();
});

async function expectReports(list, n) {
  for (let i = 0; i < 50 && list.length < n; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(list.length, n);
}

test("the integrated plan shows clashes and bundling by area and reschedules an item", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const at = (d) => new Date(Date.now() + d * 86_400_000).toISOString();
  const base = { source: "sap", subjects: ["fz-equipment-0123456789ab"], area_id: "fz-area-0123456789ab", area_label: "North",
    crew: null, crew_hours: null, deferment_usd: null, exception_id: null, notes: null,
    assets: [{ fuzer_id: "fz-equipment-0123456789ab", label: "P-101" }] };
  const items = [
    { ...base, id: 1, kind: "maintenance", title: "Replace P-101 seal", source_key: "4000001", start_at: at(2), end_at: at(3),
      status: "scheduled", needs_shutdown: false,
      clashes: [{ kind: "bundle", with: 2, title: "North train overhaul", say: "could be done during “North train overhaul”" },
        { kind: "same_asset", with: 3, title: "Lube P-101", say: "at the same time as “Lube P-101” on the same asset" }],
      parts_short: [{ id: "fz-material-0123456789ab", label: "10001 seal kit", description: "Mechanical seal" }] },
    { ...base, id: 2, kind: "turnaround", title: "North train overhaul", source_key: "4000002", start_at: at(10), end_at: at(15),
      status: "proposed", needs_shutdown: true, clashes: [] },
  ];
  const changes = [];
  await page.route("**/plan?*", (route) => route.fulfill({ json: items }));
  await page.route("**/plan/1", (route) => { changes.push(route.request().postDataJSON()); return route.fulfill({ json: items[0] }); });
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "fred", roles: ["operator"] }] }));
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "operator", kind: "person" }] }));
  await page.goto(`${url}/#/plan`);
  await page.getByRole("heading", { name: "North", exact: true }).waitFor();
  await page.getByText("1 with a clash").waitFor();
  await page.getByText("1 could ride along with a shutdown").waitFor();
  await page.getByRole("button", { name: /Replace P-101 seal/ }).click();
  await page.getByText(/Clash: at the same time as “Lube P-101”/).waitFor();
  await page.getByText(/Bundle: could be done during/).waitFor();
  await page.getByText("1 waiting on parts").waitFor();
  // the parts are said once, by the Spares check on the job's own order (tour E, D3), not again from the BOM
  assert.equal(await page.getByText(/no stock on record/).count(), 0);
  await page.getByRole("combobox", { name: "Who" }).selectOption("fred");
  await page.getByRole("button", { name: "Reschedule" }).click();
  await expectReports(changes, 1);
  assert.equal(changes[0].crew, "fred");
  await page.setViewportSize({ width: 390, height: 900 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await waveScreenshot("plan");
  // A work item's "planned" link opens its bar on Plan, and a bar planned from work links back to it in All work.
  items[1] = { ...items[1], exception_id: 9, source: "exceptions", source_key: "9" };
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/plan?item=2&from=${at(3).slice(0, 10)}`);
  const back = page.getByRole("link", { name: "Open this work in All work" });
  await back.waitFor();
  assert.equal(await back.getAttribute("href"), "#/list?q=North+train+overhaul");
  assert.equal(await page.getByRole("button", { name: /North train overhaul/ }).getAttribute("aria-expanded"), "true");
  // a job made from work says so by its link, never as the row it came from: "Exceptions 1074" (P5.29e, tour C8)
  assert.doesNotMatch(await page.locator("main").innerText(), /Exceptions 9\b/);
  assert.equal(await page.getByLabel("From").inputValue(), at(3).slice(0, 10));
});

test("#25 Plan shows each crew's load day by day on the plan's own dates, overloads in red, linked to Resources", async () => {
  const from = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const days = (cap, at) => Array.from({ length: 56 }, (_, n) => ({ day: new Date(new Date(from).getTime() + n * 86_400_000).toISOString().slice(0, 10),
    capacity: cap, demand: at(n), by_source: {} }));
  const res = (code, name, kind, cap, at) => ({ code, name, kind, unit: "people", capacity: cap, work_center: null, sources: [], counts: [],
    routine: null, routine_load: null, days: days(cap, at), overloads: [], capacity_windows: [] });
  await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
  await page.route("**/plan/resources/load*", (route) => route.fulfill({ json: { start: from, end: from, days: 56, resources: [
    res("MECH", "Mechanical fitters", "crew", 6, (n) => (n === 9 ? 8 : n === 10 ? 4 : 0)),
    res("SCAF", "Scaffolders", "crew", 4, () => 0)] } }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/plan?from=${from}`);
  await page.getByRole("combobox", { name: "Showing" }).selectOption("56");
  const card = page.locator(".plan-load");
  await card.getByText("1 of 1 over capacity on some days.", { exact: false }).waitFor();
  const row = card.getByRole("link", { name: /Mechanical fitters/ });
  assert.equal(await row.getAttribute("href"), "#/plan?resources=1&resource=MECH");
  await row.getByText("over on 1 day").waitFor();
  assert.equal(await card.locator(".plan-load-day").count(), 2);
  assert.equal(await card.locator(".plan-load-day.over").count(), 1);
  await card.getByText("Not used on these dates: Scaffolders.").waitFor();
  // The day's column sits on the same dates as the rows: day 9 of a window that starts at From.
  const [track, over] = await Promise.all([card.locator(".plan-load-track").boundingBox(), card.locator(".plan-load-day.over").boundingBox()]);
  const expected = track.x + (9 / 56) * track.width;
  assert.ok(Math.abs(over.x - expected) < 2, `overloaded day at ${over.x}, expected ${expected}`);
  await page.setViewportSize({ width: 390, height: 900 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

// P5.18e (#1175): the constraint check. A job in an overload on any shared resource (beds, seats, a crane, production
// capacity) is flagged on Plan with the resource, the need against the capacity and the weather behind it; Resources
// names the job a crew flies out for.
test("P5.18e Plan flags a job over capacity on a shared resource with the weather behind it, and Resources names the job a crew flies for", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const today = new Date().toISOString().slice(0, 10);
  const hour = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
  const fog = { key: `SEATS@${today}T00:00:00+00:00`, resource: "SEATS", name: "Helicopter seats", kind: "seats", unit: "seats a day",
    from: hour(1), to: hour(20), peak: 6, capacity: 0, over_by: 6, limited_by: ["Weather: fog forecast, helideck closed"] };
  const base = { source: "schedule", area_id: "fz-area-0123456789ab", area_label: "GGCP", crew: null, crew_hours: null, deferment_usd: null,
    notes: null, status: "proposed", needs_shutdown: false, clashes: [], parts_short: [], exception_id: null, subjects: [], assets: [] };
  const items = [
    { ...base, id: 21, kind: "turnaround", source_key: "OK-TAR-2026:A0100", title: "Decouple and open the 20-K-2200B casing",
      start_at: hour(2), end_at: hour(38), over_capacity: [fog] },
    { ...base, id: 22, kind: "turnaround", source_key: "OK-TAR-2026:A0050", title: "Scaffold 20-K-2200B", start_at: hour(2), end_at: hour(20),
      over_capacity: [] },
  ];
  const asked = [];
  await page.route("**/plan?*", (route) => { asked.push(Object.fromEntries(new URL(route.request().url()).searchParams)); return route.fulfill({ json: items }); });
  const days = Array.from({ length: 42 }, (_, n) => ({ day: new Date(new Date(today).getTime() + n * 86_400_000).toISOString().slice(0, 10),
    capacity: n === 0 ? 0 : 12, demand: n === 0 ? 6 : 0, by_source: n === 0 ? { "OK-TAR-2026": 6 } : {} }));
  const seats = { code: "SEATS", name: "Helicopter seats", kind: "seats", unit: "seats a day", capacity: 12, work_center: null,
    sources: ["OK-TAR-2026"], counts: ["MECH"], routine: null, routine_load: null, days,
    overloads: [{ key: fog.key, from: fog.from, to: fog.to, peak: 6, capacity: 0, over_by: 6,
      limited_by: [{ id: 1, start: `${today}T00:00:00+00:00`, end: fog.to, capacity: 0, reason: "Weather: fog forecast, helideck closed" }],
      jobs: [{ item_id: null, title: "Mechanical fitters flies out", source: "OK-TAR-2026", code: null, quantity: 6,
        travels_for: { item_id: 21, code: "A0100", title: "Decouple and open the 20-K-2200B casing" } }], moves: [] }],
    capacity_windows: [{ id: 1, start: `${today}T00:00:00+00:00`, end: fog.to, capacity: 0, reason: "Weather: fog forecast, helideck closed" }] };
  await page.route("**/plan/resources/load*", (route) => route.fulfill({ json: { start: today, end: today, days: 42, resources: [seats] } }));
  await page.route("**/plan/resources", (route) => route.fulfill({ json: [{ code: "SEATS", name: "Helicopter seats", kind: "seats", capacity: 12, counts: ["MECH"] }] }));
  await page.route("**/plan/*/prerequisites", (route) => route.fulfill({ json: { item_id: 21, ready: true, released_at: null, released_by: null, prerequisites: [] } }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [] }));
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [] }));
  for (const [w, h] of [[390, 844], [1280, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`${url}/#/plan`);
    await page.getByRole("heading", { name: "GGCP", exact: true }).waitFor();
    assert.equal(asked.at(-1).over_capacity, "true", "Plan asks for the constraint check");
    await page.locator(".ui-badge", { hasText: "1 over capacity" }).first().waitFor();
    const job = page.getByRole("button", { name: /Decouple and open the 20-K-2200B casing/ });
    await job.getByText("over capacity", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: /Scaffold 20-K-2200B/ }).getByText("over capacity", { exact: true }).count(), 0);
    await job.click();
    const line = page.locator(".plan-detail").getByText(/Helicopter seats needs 6 against 0 seats a day, .* \(Weather: fog forecast, helideck closed\)\./);
    await line.waitFor();
    assert.equal(await page.locator(".plan-detail").getByRole("link", { name: "Resources" }).getAttribute("href"), "#/plan?resources=1&resource=SEATS");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `Plan fits ${w} px`);
    // Resources: the fog behind the overload and the job the fitters fly out for
    await page.goto(`${url}/#/plan?resources=1&resource=SEATS`);
    const card = page.locator(".load-card", { hasText: "Helicopter seats" });
    await card.getByText(/needs 6 against 0 seats a day \(Weather: fog forecast, helideck closed\)/).waitFor();
    await card.getByText("In use by Mechanical fitters flies out for A0100 (6).").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `Resources fits ${w} px`);
  }
});

// P5.28g (#1395): the planner's day. Plan opens on today with a day view, the longer ranges kept as choices; a machine's
// field exceptions are one row; a job has one crew field and lists a part once; the axis labels never run together.
test("P5.28g Plan opens on the planner's day, one row per machine's exceptions, one crew field, labels apart", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const hour = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
  const today = new Date().toISOString().slice(0, 10);
  const base = { source: "exceptions", area_id: "fz-area-0123456789ab", area_label: "North", crew: null, crew_hours: null,
    deferment_usd: null, notes: null, status: "scheduled", needs_shutdown: false, clashes: [], parts_short: [] };
  const machine = { subjects: ["fz-equipment-k101"], assets: [{ fuzer_id: "fz-equipment-k101", label: "K-101" }] };
  const items = [
    ...[1, 2, 3, 4].map((n) => ({ ...base, ...machine, id: n, kind: "exception", exception_id: 10 + n, source_key: String(10 + n),
      title: `K-101 needs action: flag ${n}`, start_at: hour(-2 + n * 0.1), end_at: hour(2 + n) })),
    { ...base, id: 5, kind: "maintenance", exception_id: null, source: "sap", source_key: "4000005", title: "Replace P-101 seal",
      subjects: ["fz-equipment-p101"], assets: [{ fuzer_id: "fz-equipment-p101", label: "P-101" }], start_at: hour(1), end_at: hour(5),
      parts_short: [{ id: "fz-material-1", label: "MAT-1", description: "Bearing set" }] },
  ];
  const asked = [];
  await page.route("**/plan?*", (route) => { asked.push(Object.fromEntries(new URL(route.request().url()).searchParams)); return route.fulfill({ json: items }); });
  await page.route("**/plan/resources/load*", (route) => route.fulfill({ json: { start: today, end: today, days: 1, resources: [] } }));
  await page.route("**/plan/resources", (route) => route.fulfill({ json: [{ code: "MECH", name: "Mechanical fitters", kind: "crew", capacity: 6 }] }));
  await page.route("**/plan/*/prerequisites", (route) => route.fulfill({ json: { item_id: 5, ready: false, released_at: null,
    released_by: null, prerequisites: [{ kind: "spares", label: "Spares", satisfied: false,
      detail: ["Bearing set: 0 in stock, 1 needed; nothing on order"] }] } }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "fred", roles: ["operator"] }] }));
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "operator", kind: "person" }] }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/plan`);
  await page.getByRole("heading", { name: "North", exact: true }).waitFor();
  // today, one day, the longer ranges still there
  assert.equal(await page.getByLabel("From").inputValue(), today);
  const showing = page.getByRole("combobox", { name: "Showing" });
  assert.equal(await showing.locator("option:checked").textContent(), "1 day");
  assert.deepEqual(await showing.locator("option").allTextContents(), ["1 day", "1 week", "2 weeks", "4 weeks", "8 weeks", "12 weeks", "26 weeks"]);
  assert.equal(asked.at(-1).start, today);
  assert.equal(asked.at(-1).end, new Date(new Date(today).getTime() + 86_400_000).toISOString().slice(0, 10));
  await page.locator(".plan-axis-today", { hasText: "Now" }).first().waitFor();
  // four exceptions on K-101 are one row that opens to each of them
  const group = page.getByRole("button", { name: /K-101.*4 exceptions/ });
  await group.waitFor();
  assert.equal(await page.getByRole("button", { name: /K-101 needs action/ }).count(), 0);
  await group.click();
  assert.equal(await page.getByRole("button", { name: /K-101 needs action/ }).count(), 4);
  // a job: one picker for who goes (a person, a queue or a crew, P5.29f), from the roster, a part once
  await page.getByRole("button", { name: /Replace P-101 seal/ }).click();
  await page.getByRole("combobox", { name: "Who" }).locator("optgroup[label=Crews] option", { hasText: "Mechanical fitters (6)" }).waitFor({ state: "attached" });
  assert.equal(await page.getByRole("combobox", { name: "Crew" }).count(), 0);
  assert.equal(await page.getByLabel("Book on").count(), 0);
  assert.equal(await page.getByPlaceholder(/person or role/).count(), 0);
  // the part once, in its Spares line from the job's own order (tour E, D3), not again from the BOM
  await page.getByText(/Spares: Bearing set: 0 in stock/).waitFor();
  assert.equal(await page.getByText(/Bearing set/).count(), 1);
  // the axis labels never touch each other or the Today mark, on iPad portrait, a phone and a desktop
  await showing.selectOption("56");
  await page.getByLabel("From").fill(new Date(Date.now() - 4 * 86_400_000).toISOString().slice(0, 10));
  for (const width of [834, 390, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.locator(".plan-axis-today", { hasText: "Today" }).first().waitFor();
    await page.waitForTimeout(100);
    const boxes = await page.locator(".plan-area").last().evaluate((card) => [...card.querySelectorAll(".plan-axis-week")]
      .filter((el) => el.textContent.trim()).map((el) => { const r = el.getBoundingClientRect(); return { text: el.textContent, left: r.left, right: r.right, top: r.top }; })
      .sort((a, b) => a.left - b.left));
    assert.ok(boxes.length >= 3, `at ${width}px: ${JSON.stringify(boxes)}`);
    for (let n = 1; n < boxes.length; n++)
      assert.ok(boxes[n].left >= boxes[n - 1].right, `at ${width}px "${boxes[n - 1].text}" runs into "${boxes[n].text}"`);
    // Today sits on its own line above the labels, so it never covers one (P5.29f)
    const mark = await page.locator(".plan-area").last().locator(".plan-axis-today").boundingBox();
    assert.ok(mark.y + mark.height <= boxes[0].top + 1, `at ${width}px Today overlaps the labels`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
});

// P5.29f (#1405, tour E: E3, E11, D12): the planner's day on a phone and a desk. The job panel's readiness lines wrap
// inside the card, the day asks for the work still to do, the hours before Now keep their labels, and one picker says
// who goes: a person, a queue, or a crew whose people it books.
for (const [size, viewport, ios] of [["phone", { width: 390, height: 844 }, "?ios=1"], ["desktop", { width: 1440, height: 900 }, ""]]) {
  test(`P5.29f Plan's day: the job panel fits, only work to do, hours before Now labelled, one picker for who goes (${size})`, async () => {
    await page.clock.setFixedTime(new Date("2026-11-26T04:30:00Z"));
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
    await page.setViewportSize(viewport);
    const item = { id: 5, kind: "maintenance", title: "Preventive maintenance crude cooler", source: "sap", source_key: "50000292",
      subjects: ["fz-equipment-e3001"], assets: [{ fuzer_id: "fz-equipment-e3001", label: "10-E-3001" }], area_id: "fz-area-10",
      area_label: "North", start_at: "2026-11-26T00:00:00Z", end_at: "2026-11-27T00:00:00Z", status: "scheduled", crew: null,
      crew_hours: null, needs_shutdown: false, deferment_usd: null, exception_id: null, notes: "SAP order 50000292", clashes: [], parts_short: [] };
    const asked = [], booked = [];
    await page.route("**/plan?*", (route) => { asked.push(Object.fromEntries(new URL(route.request().url()).searchParams)); return route.fulfill({ json: [item] }); });
    await page.route("**/plan/resources/load*", (route) => route.fulfill({ json: { start: "2026-11-26", end: "2026-11-26", days: 1, resources: [] } }));
    await page.route("**/plan/resources", (route) => route.fulfill({ json: [{ code: "MECH", name: "Mechanical maintenance crew", kind: "crew", capacity: 6 }] }));
    await page.route("**/plan/5/prerequisites", (route) => route.fulfill({ json: { item_id: 5, ready: false, released_at: null, released_by: null,
      prerequisites: [{ kind: "scheduled", label: "Scheduled", satisfied: true, detail: [] },
        { kind: "spares", label: "Spares", satisfied: false, detail: ["Bearing set, Kelvion KEL-600: 0 in stock, 1 needed; on order (4500000010), due 2026-12-09"] },
        { kind: "crew", label: "Crew", satisfied: false, detail: ["Mechanical maintenance crew (MECH): 8 of 6 booked today, with Unusual noise from 10-V-2002 (LP Production Separator)"] }] } }));
    await page.route("**/plan/5/book", (route) => { booked.push(route.request().postDataJSON()); return route.fulfill({ json: item }); });
    const every = ["ops_lead", "operator", "maintenance_planner", "production_engineer", "data_steward", "engineer", "planner"];
    await page.route("**/work/people", (route) => route.fulfill({ json: [
      { name: "sam", display_name: "Sam Okafor-Lindqvist", roles: ["operator", "maintenance_planner"], holding: 3 },
      { name: "user:adam", display_name: "Adam Owner", roles: every, owner: true, holding: 1 },
      { name: "kai", roles: ["operator", "engineer", "data_steward"], holding: 0 }] }));
    await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "operator", kind: "person" }] }));
    await page.goto(`${url}/${ios}#/plan`);
    await page.getByRole("heading", { name: "North", exact: true }).waitFor();
    assert.equal(asked.at(-1).active, "true", "the day asks for the work still to do");
    // the hours before Now keep their labels; Now sits above them
    const card = page.locator(".plan-area", { hasText: "North" });
    await card.locator(".plan-axis-today", { hasText: "Now" }).waitFor();
    await card.locator(".plan-axis-week", { hasText: /^3 AM$/ }).waitFor();
    // the job panel: every line inside the card, nothing wider than the screen
    await page.getByRole("button", { name: /Preventive maintenance crude cooler/ }).click();
    await page.getByText(/Crew: Mechanical maintenance crew \(MECH\): 8 of 6/).waitFor();
    const who = page.getByRole("combobox", { name: "Who" });
    await who.locator("option", { hasText: "Sam Okafor-Lindqvist" }).waitFor({ state: "attached" });
    // P5.30d (tour F, F17): roles in short form, never all seven in one option; the readiness lines carry only their
    // tick or cross, no list bullet before it ("○ ✓")
    const options = await who.locator("option").allInnerTexts();
    assert.ok(options.some((o) => /^Adam Owner \(every role\)/.test(o)), options.join(" | "));
    assert.ok(options.some((o) => /^kai \(operator \+2\)/.test(o)), options.join(" | "));
    assert.ok(options.some((o) => /^Sam Okafor-Lindqvist \(operator, maintenance planner\)/.test(o)), options.join(" | "));
    const ticks = page.locator(".plan-detail li", { hasText: "Scheduled" });
    assert.equal(await ticks.evaluate((li) => getComputedStyle(li).listStyleType), "none");
    const spill = await card.evaluate((c) => {
      const edge = c.getBoundingClientRect().right;
      return [...c.querySelectorAll(".plan-detail *, .plan-label *")].filter((el) => el.getBoundingClientRect().right > edge + 1)
        .map((el) => `${el.tagName} ${el.textContent.slice(0, 40)}`);
    });
    assert.deepEqual(spill, [], "nothing in the job panel runs past the card");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    // one picker: a crew in Who books that many of its people; there is no second crew field
    assert.equal(await page.getByRole("combobox", { name: "Crew" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Book" }).count(), 0);
    await who.selectOption("crew-resource:MECH");
    await page.getByLabel("People").fill("2");
    await page.getByRole("button", { name: "Book" }).click();
    await expectReports(booked, 1);
    assert.equal(booked[0].resource, "MECH");
    assert.equal(booked[0].quantity, 2);
    assert.equal(booked[0].person, undefined);
    await who.selectOption("sam");
    assert.equal(await page.getByRole("button", { name: "Book" }).count(), 0);
    assert.deepEqual(errors, []);
  });
}

// P5.29f (#1405, tour E: E8): a panel a phone leaves out isn't read on a phone, so the report's own rows (Plan lines)
// aren't held behind two whole-register analyses; on an iPad every panel reads.
test("P5.29f a report reads no phone: false panel on a phone, and shows Plan lines there; an iPad reads them all", async () => {
  const win = { key: "qtd", at: "2026-11-26", start: "2026-10-01", end: "2026-11-26", days: 57, label: "Quarter to 26 Nov 2026",
    previous: { start: "2026-07-01", end: "2026-09-30" } };
  const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
  const view = { scope, window: win, repeats: {}, scopes: [scope], unknown: [],
    definition: { schema: 1, key: "plan", title: "Plan against actual", version: 4, for: [], scope: { kinds: ["facility"] },
      window: { default: "qtd", options: ["qtd"] }, source: "platform", rows: [
        { id: "lines", panels: [{ id: "plan-lines", type: "table", size: 4, title: "Plan lines" }] },
        { id: "maintenance", panels: [{ id: "backlog-burn", type: "view", view: "backlog-burn", size: 4, phone: false }] }] } };
  const read = [];
  await page.route("**/reports/plan?*", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/plan", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/plan/panels/plan-lines*", (route) => route.fulfill({ json: { id: "plan-lines", type: "table", title: "Plan lines",
    scope, window: win, as_of: "2026-11-26", note: null, scoped: true, refs: [], href: "/plan?portfolio=1", total: 1,
    columns: [{ key: "program", label: "Program" }, { key: "hours", label: "Planned hours", align: "end" }],
    rows: [{ key: "a", cells: { program: "Maintenance", hours: 71.9 } }] } }));
  await page.route("**/plant/backlog-burn", (route) => { read.push("backlog-burn"); return route.fulfill({ json: { months: [] } }); });
  for (const [viewport, reads] of [[{ width: 390, height: 844 }, 0], [{ width: 834, height: 1194 }, 1]]) {
    read.length = 0;
    await page.setViewportSize(viewport);
    await page.goto(`${url}/#/reports/plan`);
    await page.getByRole("table", { name: "Plan lines" }).getByText("Maintenance").waitFor();
    await page.waitForTimeout(300);
    assert.equal(read.length, reads, `${viewport.width} px reads the phone: false analysis ${reads} times`);
  }
});

// P5.30e (#1412, tour F: E8): Plan against actual on a phone shows every section, the backlog and Notification to order
// included; an iPad reads the panels on its screen first, and the analyses at the foot only when they come near.
function planReport() {
  const win = { key: "qtd", at: "2026-11-26", start: "2026-10-01", end: "2026-11-26", days: 57, label: "Quarter to 26 Nov 2026",
    previous: { start: "2026-07-01", end: "2026-09-30" } };
  const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
  const stat = (id, measure) => ({ id, type: "stat", size: 1, measure });
  const view = { scope, window: win, repeats: {}, scopes: [scope], unknown: [],
    definition: { schema: 1, key: "plan", title: "Plan against actual", version: 4, for: [], scope: { kinds: ["facility"] },
      window: { default: "qtd", options: ["qtd"] }, source: "platform", rows: [
        { id: "headline", panels: [stat("est-hours", "plan.estimate_hours"), stat("act-hours", "plan.actual_hours"),
          stat("est-cost", "plan.estimate_cost"), stat("act-cost", "plan.actual_cost")] },
        { id: "execution", panels: [stat("backlog", "work.backlog"), stat("planned", "work.planned_share"),
          stat("compliance", "work.schedule_compliance"), stat("unplanned", "plan.unplanned_share")] },
        { id: "commentary", panels: [{ id: "summary", type: "summary", size: 2 }, { id: "notes", type: "note", size: 2 }] },
        { id: "per-program", title: "By program", panels: [{ id: "by-program", type: "table", size: 4, title: "Plan against actual by program" }] },
        { id: "lines", panels: [{ id: "plan-lines", type: "table", size: 4, title: "Plan lines" }] },
        { id: "work", panels: [{ id: "backlog-trend", type: "trend", size: 2, title: "Open cases" },
          { id: "planned-trend", type: "trend", size: 2, title: "Planned work and schedule compliance" }] },
        { id: "maintenance", panels: [{ id: "backlog-burn", type: "view", view: "backlog-burn", size: 4 }] },
        { id: "against-the-accounts", panels: [{ id: "accounts", type: "view", view: "accounts", size: 4 }] }] } };
  const answer = (id) => {
    const base = { id, title: id, scope, window: win, as_of: "2026-11-26", note: null, scoped: true, refs: [], href: "/metrics/x" };
    if (id === "summary") return { ...base, type: "summary", summary: null, can_write: false, due: false };
    if (id === "notes") return { ...base, type: "note", text: null, values: {}, notes: [] };
    if (id === "by-program" || id === "plan-lines") return { ...base, type: "table", total: 1,
      columns: [{ key: "program", label: "Program" }, { key: "hours", label: "Planned hours", align: "end" }],
      rows: [{ key: "a", cells: { program: "Maintenance", hours: 71.9 } }] };
    if (id.endsWith("-trend")) return { ...base, type: "trend", spec: { title: id, series: [], time: { start: win.start, end: win.end } } };
    return { ...base, type: "stat", measure: "plan.estimate_hours", value: 458.5, unknown: false, unit: "h", target: null,
      better: "none", previous: 441.3, source: "business plan lines", history: [] };
  };
  return { view, answer };
}
const BURN_SOME = { since: "2025-01-01", until: "2025-12-31", source: "SAP work orders", note: "Orders with no notification are left out.",
  months: [{ month: "2025-12", created: 6, closed: 3, open_at_end: 32, closed_without_finish: 0, by_type: {} }],
  summary: { created: 6, closed: 3, open_at_start: 29, open_at_end: 32, trend: "growing" },
  lag: { orders: 6, with_notification: 4, without_notification: 2, ordered_before_notified: 0, median_days: 1, p90_days: 7,
    max_days: 16, longest: [] } };

async function routePlan(reads, held = null) {
  const { view, answer } = planReport();
  await page.route("**/reports/plan?*", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/plan", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/plan/panels/**", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    reads.push(id);
    return held ? held.then(() => route.fulfill({ json: answer(id) })) : route.fulfill({ json: answer(id) });
  });
  await page.route("**/plant/backlog-burn", (route) => { reads.push("backlog-burn"); return route.fulfill({ json: BURN_SOME }); });
  await page.route("**/plant/accounting", (route) => { reads.push("accounts"); return route.fulfill({ json: ACCOUNTS_NONE }); });
}

async function scrollToFoot() {
  for (let i = 0; i < 20; i++) {
    const done = await page.evaluate(() => { scrollBy(0, innerHeight); return innerHeight + scrollY >= document.documentElement.scrollHeight - 2; });
    await page.waitForTimeout(150);
    if (done && await page.locator(".report-row-waiting").count() === 0) return;
  }
}

for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.30e Plan against actual shows every section, the backlog and Notification to order included (${size})`, async () => {
    const reads = [];
    await routePlan(reads);
    await page.setViewportSize(viewport);
    await page.goto(`${url}/#/reports/plan`);
    await page.getByText("458.5 h").first().waitFor();
    await scrollToFoot();
    await page.getByRole("table", { name: "Plan lines" }).waitFor();
    await page.getByText("Is the backlog under control?").waitFor();
    await page.getByRole("heading", { name: "Notification to order" }).waitFor();
    await page.getByText("Median 1 days, 90% within 7, longest 16", { exact: false }).waitFor();
    assert.ok(reads.includes("accounts"), "the accounts are read too");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

test("P5.30e an iPad reads the panels on its screen first, and the analyses at the foot only when they come near", async () => {
  // Every read waits, as on the live server: what is asked for before anything has drawn is what the first paint asked.
  const reads = [];
  let release;
  await routePlan(reads, new Promise((r) => { release = r; }));
  await page.setViewportSize({ width: 834, height: 1194 });
  await page.goto(`${url}/#/reports/plan`);
  await page.getByRole("heading", { level: 1, name: "Plan against actual" }).waitFor();
  await page.waitForTimeout(500);
  for (const id of ["est-hours", "act-hours", "est-cost", "act-cost"]) assert.ok(reads.includes(id), `${id} read at first paint`);
  // the rows at the foot wait until they come near, so their reads never queue beside the screen's (a row not asked
  // for yet stands as a placeholder; the browser's queue lets four reads out at a time, so the network can't say)
  const waiting = await page.locator(".report-row-block").evaluateAll((ns) => ns.map((n) => !!n.querySelector(".report-row-waiting")));
  assert.deepEqual(waiting, [false, false, false, true, true, true, true, true], "only the rows on and just below the screen are asked for");
  release();
  await page.getByText("458.5 h").first().waitFor();
  await page.waitForTimeout(500);
  // what is on the screen draws without scrolling; nothing on it still says Loading…
  const onScreen = await page.locator(".report-panel").evaluateAll((ns) => ns.filter((n) => n.getBoundingClientRect().top < innerHeight)
    .map((n) => n.textContent));
  assert.ok(onScreen.length >= 4, `${onScreen.length} panels on screen`);
  assert.equal(onScreen.filter((t) => t.includes("Loading")).length, 0);
  await scrollToFoot();
  await page.getByRole("heading", { name: "Notification to order" }).waitFor();
  assert.ok(reads.includes("accounts"));
  assert.deepEqual(errors, []);
});

test("a cold open shows the last answers at once, says how old they are, then swaps in the fresh ones", async () => {
  const res = (name) => ({ code: "MECH", name, kind: "crew", unit: "people", capacity: 6, work_center: null, sources: [], counts: [],
    routine: null, routine_load: null, days: [], overloads: [], capacity_windows: [] });
  let name = "Mechanical fitters", wait = 0;
  await page.route("**/plan/resources/load*", async (route) => {
    const json = { start: "2026-11-01", end: "2026-12-01", days: 42, resources: [res(name)] };
    if (wait) await new Promise((r) => setTimeout(r, wait));
    return route.fulfill({ json });
  });
  await page.route("**/plan/resources", (route) => route.fulfill({ json: [] }));
  await page.goto(`${url}/#/plan?resources=1`);
  await page.getByRole("heading", { name: /Mechanical fitters/ }).waitFor();
  await page.waitForTimeout(700);  // kept answers are written half a second after they come
  // Opened again two minutes later: the kept answer shows while the slow fresh one is on its way.
  name = "Fitters and riggers"; wait = 1500;
  await page.addInitScript(() => { const now = Date.now; Date.now = () => now() + 120_000; });
  await page.reload();
  await page.getByRole("heading", { name: /Mechanical fitters/ }).waitFor({ timeout: 1000 });
  await page.getByRole("status").filter({ hasText: /Showing what was here 2 min ago\. Refreshing/ }).waitFor({ timeout: 1000 });
  await page.getByRole("heading", { name: /Fitters and riggers/ }).waitFor();
  assert.equal(await page.locator(".kept-notice").count(), 0, "the notice goes with the fresh answers");
});

test("an asset's page shows the open exceptions about it and the work planned on it", async () => {
  const id = "fz-equipment-0123456789ab";
  await page.route(`**/entities/${id}/map`, (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "facility", label: "P-101 export pump",
    golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [{ id: 7, type: "leak", key: "w", title: "Leak at P-101",
    source: "olga", state: "open", priority: null, value_usd: null, subjects: [id], unmatched: [], item_id: null, case_state: null,
    assignee: null, role: null, raised_count: 1, first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z" }] }));
  await page.route("**/plan?*", (route) => route.fulfill({ json: [{ id: 12, kind: "maintenance", title: "Replace P-101 seal",
    source: "sap", source_key: "4000001", subjects: [id], area_id: null, area_label: null, start_at: "2026-11-12T08:00:00Z",
    end_at: "2026-11-13T16:00:00Z", status: "scheduled", crew: "fred", crew_hours: null, needs_shutdown: false, deferment_usd: null,
    exception_id: null, notes: null, assets: [], clashes: [] }] }));
  await page.goto(`${url}/#/e/${id}`);
  await page.getByRole("heading", { name: "Work here" }).waitFor();
  await page.getByRole("link", { name: "Leak at P-101" }).waitFor();
  await page.getByText("not dispatched").waitFor();
  await page.getByRole("link", { name: "Replace P-101 seal" }).waitFor();
});

test("Connections draws the piping from drawings and the allocation flow together, each one switchable", async () => {
  const id = "fz-tag-0123456789ab";
  const edge = (rel, other) => ({ rel, direction: "out", other, other_label: other, other_kind: "tag", sources: [], props: {} });
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "tag", label: "10-V-2002",
    golden: {}, values: {}, records: [], keys: [], edges: [edge("pipes_to", "fz-tag-next")], edge_counts: {} } }));
  const asked = [];
  await page.route(`**/entities/${id}/trace?*`, (route) => {
    const q = new URL(route.request().url()).searchParams;
    asked.push(q.get("rel"));
    const row = (fuzer_id, label) => [{ fuzer_id, label, kind: "tag", parent: null, depth: 1 }];
    route.fulfill({ json: q.get("direction") === "up" ? []
      : q.get("rel") === "pipes_to" ? row("fz-tag-next", "10-V-2003") : row("fz-tag-meter", "10-FT-3001") });
  });
  await page.goto(`${url}/#/e/${id}?tab=connections`);
  // A record with piping but no allocation flow still has the view.
  await page.getByRole("checkbox", { name: /Piping/ }).waitFor();
  await page.getByRole("checkbox", { name: /Allocation flow/ }).waitFor();
  assert.deepEqual([...new Set(asked)].sort(), ["flows_to", "pipes_to"]);
  await page.locator(".graph-canvas canvas, .ui-graph canvas, canvas").first().waitFor();
  await page.getByRole("checkbox", { name: /Allocation flow/ }).uncheck();
  assert.equal(await page.getByRole("checkbox", { name: /Piping/ }).isChecked(), true);
});

test("an asset's page opens with one line on how it is doing right now", async () => {
  const id = "fz-well-0123456789ab";
  await page.route(`**/entities/${id}/map`, (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "well", label: "OK-J07-03",
    golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  const status = { open_work: 2,
    downtime: { id: "fz-downtime-1", start: "2026-11-10T10:00", end: null, reason: "Gas lift valve failure", open: true },
    incident: { id: "fz-incident-1", start: "2026-10-02", description: "Trip", total: 3 },
    well_test: { at: "2026-11-01", values: [{ quantity: "water_cut", value: 53.7, unit: "%" },
      { quantity: "oil_rate", value: 40.2, unit: "bbl/d" }, { quantity: "wellhead_pressure", value: 23.6, unit: "barg" }] } };
  await page.route(`**/entities/${id}/status`, (route) => route.fulfill({ json: status }));
  await page.goto(`${url}/#/e/${id}`);
  const line = page.getByRole("status", { name: "Status now" });
  await line.getByText("Down", { exact: true }).waitFor();
  assert.match(await line.innerText(), /since Nov 10(, 2026)?: Gas lift valve failure/);
  assert.match(await line.innerText(), /2 open exceptions/);
  assert.match(await line.innerText(), /Last incident Oct 2(, 2026)? of 3/);
  assert.match(await line.innerText(), /Last test Nov 1(, 2026)?: oil rate 40.2 bbl\/d · water cut 53.7 %/);
  // With nothing open it says so, and claims nothing it has no record of.
  status.downtime.open = false; status.downtime.end = "2026-11-11T10:00"; status.open_work = 0;
  await page.reload();
  await line.getByText("No downtime open").waitFor();
  await line.getByText("No open exceptions").waitFor();
});

test("an entity page reads labels, PI AF paths and long relations as a person would (#392, #400, #401)", async () => {
  const id = "fz-well-0123456789ab";
  const edge = (i) => ({ direction: "in", rel: "tested", other: `fz-well_test-${String(i).padStart(12, "0")}`, other_kind: "well_test",
    other_label: `WT-${i}`, other_description: null, valid_from: null, valid_to: null, sources: ["ec"], confidence: 1, props: null });
  await page.route(`**/entities/${id}/map`, (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "well", label: "OK-J09-04",
    golden: { isa95_level: { value: "unit", source: "pi_af", rule: "priority" }, latitude: { value: 4.1, source: "gis", rule: "priority" },
      longitude: { value: 5.2, source: "gis", rule: "priority" }, geometry: { value: { type: "Point" }, source: "gis", rule: "priority" } },
    values: {}, keys: [], edge_counts: {}, edges: Array.from({ length: 24 }, (_, i) => edge(i + 1)),
    records: [{ source: "pi_af", record_type: "element", source_key: "OKAN\\20 OK_GGCP\\20-K-2300A", method: "singleton", confidence: 1 }] } }));
  await page.route(`**/entities/${id}/lineage`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "well", merged_into: null,
    systems: [{ source: "pi_af", chosen_fields: ["isa95_level"], records: [{ record: "pi_af:element:OKAN\\20 OK_GGCP\\20-K-2300A",
      record_type: "element", key: "OKAN\\20 OK_GGCP\\20-K-2300A", matched_by: "singleton", confidence: 1 }] }],
    rules: { priority: 4 }, reviewed: [{ field: "isa95_level", value: "unit", by: "steward-sam", at: "2026-11-12T10:00:00Z" }], fixes: [],
    pins: [], identity: [], work: { count: 0, recent: [] }, writebacks: [], note: "Each value's own records are under why? on Values." } }));
  await page.goto(`${url}/#/e/${id}`);
  // An asset opens on its work and process values; what the register holds about it is one view away.
  await page.getByRole("heading", { name: "OK-J09-04", exact: true }).waitFor();
  await entityTabsRead(["Overview", "Timeline", "Documents", "Sources"]);
  assert.equal(await page.getByRole("heading", { name: "Source records" }).count(), 0);
  await page.getByRole("navigation", { name: "Views of this entity" }).getByRole("link", { name: "Sources", exact: true }).click();
  await page.getByRole("rowheader", { name: "ISA-95 level", exact: true }).or(page.getByText("ISA-95 level", { exact: true })).first().waitFor();
  assert.equal(await page.getByText("geometry", { exact: false }).count(), 0);
  // where it came from (#875): the system behind it, how its record was matched, and the reviewer's choice
  await page.getByRole("heading", { name: /Where this came from/ }).waitFor();
  await page.getByText("chosen by steward-sam", { exact: false }).waitFor();
  await page.getByText("OKAN › 20 OK_GGCP › 20-K-2300A", { exact: true }).first().waitFor();
  await page.getByText(`Register ID ${id}`, { exact: true }).waitFor();
  // The links list sits with the graph on Data (#1076); Connections is the flow diagram, which a well off the flow network lacks.
  await page.getByRole("link", { name: "WT-1", exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: /^WT-/ }).count(), 5);
  await page.getByRole("button", { name: "Show all 24", exact: true }).click();
  assert.equal(await page.getByRole("link", { name: /^WT-/ }).count(), 24);
});

test("work board cards are dense rows and don't repeat 'unassigned' (#408)", async () => {
  const card = (rank, owner) => ({ key: `k${rank}`, kind: "sap_backlog", title: `Replace seal ${rank}`, text: null, unit_id: null,
    unit: null, area_id: null, area: "North", owner, records: [`r${rank}`], value_usd: 1000, effective_usd: 1000, reason: null,
    breakdown: {}, rank, prev_rank: rank, moved: null, pinned: false, pin_reason: null, pinned_by: null, item_id: null,
    first_seen: "2026-11-01T00:00:00Z" });
  await page.route("**/board?*", route => route.fulfill({ json: { total: 2, page: 1, per_page: 50,
    cards: [card(1, "unassigned"), card(2, "ana")], facets: { kind: {}, owner: {}, area: [] } } }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/ranked`);
  await page.getByText("Replace seal 1", { exact: true }).waitFor();
  const box = await page.locator(".board-card").first().boundingBox();
  assert.ok(box.height <= 60, `a card should be a dense row, got ${box.height}px`);
  assert.equal(await page.locator(".board-card").getByText("unassigned", { exact: true }).count(), 0);
  await page.locator(".board-card").getByText("ana", { exact: true }).waitFor();
});

test("a turnaround shows its scope on the plan and brings planned work into it", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const item = (id, title, extra = {}) => ({ id, kind: "inspection", title, source: "sap_plan", source_key: null, subjects: [],
    area_id: "fz-area-0123456789ab", area_label: "North", start_at: "2027-03-01T00:00:00Z", end_at: "2027-03-02T00:00:00Z",
    status: "proposed", crew: null, crew_hours: null, needs_shutdown: true, deferment_usd: null, exception_id: null, notes: null,
    assets: [], clashes: [], ...extra });
  const scope = { revision: "TA26", revisions: ["TA26"], as_of: "2026-11-09", planned_start: "2026-11-20",
    scoped_work: [{ id: "fz-wo-1", order: "4000002", tag: "P-101", tag_id: "fz-equipment-0123456789ab", priority: "2",
      text: "North train overhaul", planned_start: "2026-11-20", status: "CRTD" }],
    shutdown_plans_not_in_scope: [], bad_actors_not_in_scope: [{ id: "fz-equipment-1", tag: "K-201", failures: 4, lost_oil_bbl: 900 }],
    spares_out_of_stock: [{ for: "P-101", material: "Mech seal", id: "fz-material-1", description: "seal kit" }],
    window: { start: "2026-11-20T00:00:00Z", end: "2026-11-25T00:00:00Z" }, on_plan: [],
    ride_along: [item(5, "Repack P-102", { needs_shutdown: false, kind: "maintenance", start_at: "2026-11-10T00:00:00Z" })],
    shutdown_outside: [item(6, "PSV-101 statutory test")] };
  const brought = [];
  await page.route("**/turnarounds?*", (route) => route.fulfill({ json: scope }));
  await page.route("**/turnarounds", (route) => route.fulfill({ json: scope }));
  await page.route("**/turnarounds/bring-in", (route) => { brought.push(route.request().postDataJSON()); return route.fulfill({ json: scope.shutdown_outside[0] }); });
  await page.goto(`${url}/#/turnaround`);
  // Turnaround is a window on the Plan now (#554): the old link opens Plan with the revision beside the timeline.
  await page.waitForURL(/#\/plan\?revision=$/);
  await page.getByRole("heading", { level: 1, name: "Plan", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Turnaround TA26" }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Plan pages", exact: true })
    .getByRole("link", { name: "Plan", exact: true }).getAttribute("aria-current"), "page");
  await page.getByText("North train overhaul").waitFor();
  await page.getByText("1 spares out of stock").waitFor();
  await page.getByRole("heading", { name: "Needs the unit down, planned outside it" }).waitFor();
  await page.getByRole("button", { name: "Bring into TA26" }).first().click();
  await expectReports(brought, 1);
  assert.deepEqual(brought[0], { by: "ann", item_id: 6, revision: "TA26" });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole("link", { name: "Close the turnaround" }).click();
  await page.waitForURL(/#\/plan$/);
  await page.getByRole("heading", { name: "Turnaround TA26" }).waitFor({ state: "detached" });
});

// #1069: the handover banner, what is new and the counts sit above My work's lists. Drawn as each answered, each pushed
// a screen of rows down (CLS 1.1 live); the page waits for them, so the lists open where they stay.
test("My work opens in place: the banner, what is new and the counts don't push the lists down (#1069)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  await page.addInitScript(() => { window.__cls = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__cls += e.value; })
    .observe({ type: "layout-shift", buffered: true }); });
  const queue = Array.from({ length: 30 }, (_, i) => ({ ...homeRow(i + 1), bulk: [] }));
  const inbox = { person: "ann", roles: ["ops_lead"], mine: [], queue, counts: { mine: { total: 0 }, queue: { total: 30 } } };
  const late = (json, ms) => (route) => setTimeout(() => route.fulfill({ json }).catch(() => {}), ms);
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox }));
  await page.route("**/handovers", late([{ id: 7, shift_start: "2026-11-11T18:00:00Z", shift_end: "2026-11-12T06:00:00Z",
    state: "draft", status: "not acknowledged", notes_by: "bo", acknowledged_by: null, acknowledged_at: null, item_id: 40, lines: 6 }], 600));
  await page.route("**/work/notifications?*", late({ unread: 1, notifications: [{ id: 1, kind: "escalated", text: "Escalated to you",
    link: "#/cases/40", created_at: "2026-11-12T06:00:00Z", read_at: null }] }, 900));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/inbox?steps=1`);
  await page.getByText("Check separator level 1", { exact: true }).waitFor();
  await page.getByText("Read and acknowledge", { exact: true }).waitFor();
  await page.getByRole("navigation", { name: "Show in my work" }).waitFor();
  await page.waitForTimeout(500);
  const cls = await page.evaluate(() => window.__cls);
  assert.ok(cls < 0.05, `My work moved as it loaded: CLS ${cls.toFixed(3)}`);
});

test("My work reads the same counts as the Work badge and Home, never its own count of the rows (#1352)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const inbox = { person: "ann", roles: ["ops_lead"], mine: [{ ...homeRow(1), bulk: [] }], queue: [{ ...homeRow(2), bulk: [] }],
    counts: { mine: { total: 1, overdue: 0 }, queue: { total: 1, overdue: 1 } } };
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox }));
  await page.route("**/work/counts?*", (route) => route.fulfill({ json: { open: 9, overdue: 4,
    stages: { dispatch: 3, planned: 0, field: 0, back: 0, desk: 6 }, waiting_on_you: { total: 8, overdue: 2, to_dispatch: 3, my_work: 5 } } }));
  await page.goto(`${url}/#/inbox?steps=1`);
  const chips = page.getByRole("navigation", { name: "Show in my work" });
  await chips.waitFor();
  // All is Home's My work (waiting on you less what waits for dispatch); To dispatch and overdue are the server's too
  await chips.getByRole("button", { name: "All 5" }).waitFor();
  await chips.getByRole("link", { name: "To dispatch 3" }).waitFor();
  await page.getByText(". 2 overdue", { exact: false }).waitFor();
});

test("My work is one list, escalated first, and its chips pick what it holds", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const inbox = { person: "ann", roles: ["ops_lead"], mine: [{ ...homeRow(1), bulk: [] }],
    queue: [{ ...homeRow(2), bulk: [] }, { ...homeRow(3), bulk: [], escalated_at: "2026-11-12T06:00:00Z" }],
    counts: { mine: { total: 1 }, queue: { total: 2 } } };
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox }));
  await page.goto(`${url}/#/inbox?steps=1`);
  const chips = page.getByRole("navigation", { name: "Show in my work" });
  await chips.waitFor();
  assert.deepEqual((await chips.getByRole("button").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim()),
    ["All 3", "Assigned to you 1", "Unclaimed in your roles 2", "Escalated 1"]);
  const titles = () => page.locator("main .work-title").allInnerTexts();
  await page.locator("main .work-title").first().waitFor();
  const all = await titles();
  assert.equal(all.length, 3);
  assert.equal(all[0], "Check separator level 3", "the escalated row leads");
  await chips.getByRole("button", { name: /^Assigned to you/ }).click();
  await page.waitForURL(/show=mine/);
  assert.deepEqual(await titles(), ["Check separator level 1"]);
  await chips.getByRole("button", { name: /^Escalated/ }).click();
  assert.deepEqual(await titles(), ["Check separator level 3"]);
  assert.equal(await page.getByRole("heading", { name: "New for you", exact: false }).count(), 0, "what is new is Home's Needs you");
});

test("the incoming lead finds the shift handover from My work, not the nav (#504)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const inbox = { person: "ann", roles: ["ops_lead"], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } };
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox }));
  await page.route("**/work/inbox", (route) => route.fulfill({ json: inbox }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ann", roles: ["ops_lead"] }] }));
  let acked = false;
  const row = () => ({ id: 7, shift_start: "2026-11-11T18:00:00Z", shift_end: "2026-11-12T06:00:00Z",
    state: acked ? "acknowledged" : "draft", status: acked ? "acknowledged" : "not acknowledged", notes_by: "bo", acknowledged_by: acked ? "ann" : null,
    acknowledged_at: acked ? "2026-11-12T06:10:00Z" : null, item_id: 40, lines: 6 });
  await page.route("**/handovers", (route) => route.fulfill({ json: [row()] }));
  const lines = [
    { text: "Low alarm on OK-J08-03 (peak 10.78 barg) from 2025-12-30 21:20 (upset), with the ops lead queue", cites: ["case:113"] },
    { text: "PTW-30000 hot work on 10-E-3001, issued to 2026-11-16 18:00", cites: ["entity:fz-permit-65501ac23ccf"] },
  ];
  await page.route("**/handovers/7", (route) => route.fulfill({ json: { ...row(), facts: { sections: { "New exceptions": lines } },
    drafted_at: "2026-11-12T06:00:00Z", notes: "Watch K-201", notes_at: "2026-11-12T05:50:00Z", acknowledged_note: null } }));
  // My work is one page at every width (#1345): on an iPad too the banner waits for the incoming lead there
  await page.setViewportSize({ width: 834, height: 1194 });
  await page.goto(`${url}/#/inbox`);
  await page.getByText("Shift handover ready", { exact: false }).waitFor();
  assert.match(page.url(), /#\/inbox$/);
  await page.getByRole("link", { name: "Read and acknowledge" }).click();
  await page.waitForURL(/#\/handover\?id=7$/);
  await page.getByRole("button", { name: "I have read it: acknowledge" }).waitFor();
  // Citations read as words and link to what they cite; no raw `case:` or register ids (#1072)
  // the line itself opens its case (#11), rather than "open the case" after every line
  assert.equal(await page.getByRole("link", { name: /^Low alarm on OK-J08-03/ }).getAttribute("href"), "#/cases/113");
  assert.equal(await page.getByRole("link", { name: "open the case", exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "the permit", exact: true }).getAttribute("href"), "#/e/fz-permit-65501ac23ccf");
  assert.doesNotMatch(await page.locator("main").innerText(), /\[case:|\[entity:|fz-[a-z_]+-[0-9a-f]{6,}|role:|alarm:/);
  acked = true;
  await page.goto(`${url}/#/list?waiting_on=me`);  // the List's old Waiting on me is My work
  await page.waitForURL(/#\/inbox$/);
  await page.getByRole("link", { name: "Shift handover" }).waitFor();
  await page.getByText("Shift handover ready", { exact: false }).waitFor({ state: "detached" });
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("a handover reads in a minute on a phone: what needs the lead first, three lines a section, the rest linked or on ask", async () => {
  const row = { id: 8, shift_start: "2026-11-11T18:00:00Z", shift_end: "2026-11-12T06:00:00Z", state: "draft",
    status: "not acknowledged", acknowledged_by: null, acknowledged_at: null, item_id: 41, lines: 30 };
  await page.route("**/handovers", (route) => route.fulfill({ json: [row] }));
  const many = (word, n) => Array.from({ length: n }, (_, i) => ({ text: `${word} ${i + 1}`, cites: [`case:${i + 1}`] }));
  await page.route("**/handovers/8", (route) => route.fulfill({ json: { ...row, drafted_at: "2026-11-12T06:00:00Z",
    notes: null, acknowledged_note: null, facts: { sections: { "New exceptions": many("New case", 25), "In the field": [],
      "Back from the field": many("Back step", 5), "Active bypasses": [] }, more: { "New exceptions": 121 },
      unknown: { "Active bypasses": "no bypass register loaded" }, links: { "Back from the field": "/list?stage=back" } } } }));
  await page.goto(`${url}/#/handover?id=8`);
  await page.getByText("Back step 1").waitFor();
  const headings = await page.locator("main h3").allInnerTexts();
  assert.ok(headings[0].startsWith("Back from the field") && headings[1].startsWith("New exceptions"), headings.join(" | "));
  // P5.26i: three lines a section; the rest in the List filtered to them, where it can show them
  assert.equal(await page.locator("main li", { hasText: /^Back step/ }).count(), 3);
  assert.equal(await page.getByRole("link", { name: "2 more in All work" }).getAttribute("href"), "#/list?stage=back");
  assert.equal(await page.locator("main li", { hasText: /^New case/ }).count(), 3);
  assert.ok(await page.getByText("Nothing in in the field.").count());
  // no bypass register: the section is unknown and why, never "nothing in active bypasses"
  assert.ok(await page.getByText("Active bypasses unknown: no bypass register loaded.").count());
  assert.doesNotMatch(await page.locator("main").innerText(), /nothing in [^.]*active bypasses/i);
  await page.getByRole("button", { name: "143 more" }).click();
  assert.equal(await page.locator("main li", { hasText: /^New case/ }).count(), 25);
  await page.getByText("and 121 more").waitFor();
  // the standing backlog is not listed: one link to All work for the rest (#1351)
  assert.equal(await page.getByRole("link", { name: "The rest of the open work is in All work" }).getAttribute("href"), "#/list");
  // a past handover nobody acknowledged says so, never "draft" or "handed over"
  await page.getByRole("cell", { name: "not acknowledged" }).waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /\bdraft\b(?! the)|handed over/i);
});

// P5.26i (#1371): a normal shift read on a phone was nine screens, 162 lines, and its times had no day. Each section shows
// three lines, and every time says its day.
test("a normal shift's handover is under three phone screens and every time carries its date (P5.26i)", async () => {
  const row = { id: 10, shift_start: "2026-11-24T18:00:00Z", shift_end: "2026-11-25T06:00:00Z", state: "draft",
    status: "not acknowledged", acknowledged_by: null, acknowledged_at: null, item_id: 43, lines: 120, notes_by: "bo" };
  await page.route("**/handovers", (route) => route.fulfill({ json: [row] }));
  const many = (word, n, timed = false) => Array.from({ length: n }, (_, i) => ({
    text: `${word} ${i + 1} on 20-K-2300B, the lube oil skid, reported by the field` + (timed ? ": done {at}" : ""),
    cites: [`case:${i + 1}`], ...(timed ? { at: `2026-11-24T2${i % 4}:10:00Z` } : {}) }));
  await page.route("**/handovers/10", (route) => route.fulfill({ json: { ...row, drafted_at: "2026-11-25T06:00:00Z",
    notes: "Compressor B on recycle overnight", notes_at: "2026-11-25T05:40:00Z", acknowledged_note: null,
    facts: { sections: { "In the field": many("Gauge check", 17), "Open permits": many("PTW", 24), Rounds: many("Round", 6),
      "Back from the field": many("Back", 6), "Escalated or overdue": many("Escalated", 4), Dispatched: many("Sent", 8, true),
      "New exceptions": many("New", 30), Closed: many("Closed", 6, true), "Records to check": many("Gap", 2) },
      more: { "New exceptions": 40 }, links: { "In the field": "/list?stage=field", "Back from the field": "/list?stage=back" } } } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/handover?id=10`);
  await page.getByRole("button", { name: "I have read it: acknowledge" }).waitFor();
  // the handover's card, Notes and Acknowledge first, under three screens
  const card = page.locator("main .ui-card").first();
  const box = await card.boundingBox();
  assert.ok(box.y + box.height < 3 * 844, `the handover runs to ${Math.round(box.y + box.height)} px, more than three phone screens`);
  assert.ok(await page.locator("main li").count() <= 30);
  // a time says its day: never a bare "21:10" or "{at}"
  const text = await card.innerText();
  assert.doesNotMatch(text, /\{at\}/);
  assert.match(text, /Closed 1 on 20-K-2300B[^\n]*: done Nov 24, \d+:10 [AP]M/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await page.getByRole("button", { name: "I have read it: acknowledge" }).waitFor();
  const desk = await page.locator("main .ui-card").first().boundingBox();
  assert.ok(desk.y + desk.height < 3 * 900, `on a desk it runs to ${Math.round(desk.y + desk.height)} px`);
});

// #1351: the banner opens the handover at the top, so Notes and Acknowledge sit in the first screen, on a phone too, however
// long the handover; they were at the bottom, eight phone screens down.
test("a handover's notes and acknowledge are in the first screen on a phone and a desk (#1351)", async () => {
  const row = { id: 9, shift_start: "2026-11-11T18:00:00Z", shift_end: "2026-11-12T06:00:00Z", state: "draft",
    status: "not acknowledged", acknowledged_by: null, acknowledged_at: null, item_id: 42, lines: 60, notes_by: "bo" };
  await page.route("**/handovers", (route) => route.fulfill({ json: [row] }));
  const many = (word, n) => Array.from({ length: n }, (_, i) => ({ text: `${word} ${i + 1} on a long line about a valve and its pump`,
    cites: [`case:${i + 1}`] }));
  await page.route("**/handovers/9", (route) => route.fulfill({ json: { ...row, drafted_at: "2026-11-12T06:00:00Z",
    notes: "Compressor B on recycle overnight", notes_at: "2026-11-12T05:40:00Z", acknowledged_note: null,
    facts: { sections: { "Escalated or overdue": many("Escalated step", 12), "Back from the field": many("Back", 8),
      "In the field": many("On site", 15), "New exceptions": many("New", 17), Closed: many("Closed", 9) } } } }));
  for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    await page.goto(`${url}/#/handover?id=9`);
    const notes = page.getByRole("textbox", { name: "Outgoing notes" });
    const ack = page.getByRole("button", { name: "I have read it: acknowledge" });
    await ack.waitFor();
    assert.equal(await notes.inputValue(), "Compressor B on recycle overnight", "the saved notes are in the box, not said twice");
    for (const [what, el] of [["Outgoing notes", notes], ["Save notes", page.getByRole("button", { name: "Save notes" })], ["Acknowledge", ack]]) {
      const box = await el.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= viewport.height, `${what} below the first ${viewport.width} px screen: ${JSON.stringify(box)}`);
    }
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  }
});

// P5.29e (#1404, tour E12): a past handover offered "Draft the handover" and Save notes; it is read as it was. The
// running shift's lines are read live, so it says no "drafted" time and offers no redraft.
test("P5.29e a past handover is read only and the running one offers no redraft", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const running = { id: 21, shift_start: "2099-11-25T18:00:00Z", shift_end: "2099-11-26T06:00:00Z", state: "draft",
    status: "in progress", acknowledged_by: null, acknowledged_at: null, item_id: null, lines: 1, notes_by: null };
  const past = { id: 20, shift_start: "2026-11-20T06:00:00Z", shift_end: "2026-11-20T18:00:00Z", state: "draft",
    status: "not acknowledged", acknowledged_by: null, acknowledged_at: null, item_id: 44, lines: 1, notes_by: "bo" };
  await page.route("**/handovers", (route) => route.fulfill({ json: [running, past] }));
  const facts = { sections: { Closed: [{ text: "PT-2001 reading erratic: done {at}", cites: ["case:5"], at: "2026-11-20T08:00:00Z" }] } };
  await page.route("**/handovers/20", (route) => route.fulfill({ json: { ...past, facts, read_only: true,
    drafted_at: "2026-11-20T18:02:00Z", notes: "Watch K-201", notes_at: "2026-11-20T17:50:00Z", acknowledged_note: null } }));
  await page.route("**/handovers/21", (route) => route.fulfill({ json: { ...running, facts, read_only: false,
    drafted_at: "2099-11-26T03:00:00Z", notes: null, notes_at: null, acknowledged_note: null } }));
  for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    await page.goto(`${url}/#/handover?id=20`);
    await page.getByText("PT-2001 reading erratic", { exact: false }).waitFor();
    await page.getByText("Watch K-201", { exact: false }).waitFor();  // its notes are read, not edited
    for (const gone of ["Draft the handover", "Save notes", "I have read it: acknowledge"])
      assert.equal(await page.getByRole("button", { name: gone }).count(), 0, `${gone} on a past handover`);
    assert.equal(await page.getByRole("textbox", { name: "Outgoing notes" }).count(), 0);
    await page.getByText("drafted Nov 20", { exact: false }).waitFor();
    // P5.30d (tour F, F15): no acknowledge button, and the page says why
    await page.getByText("not acknowledged: a later shift's handover replaced it").waitFor();
    await page.goto(`${url}/#/handover`);  // the running shift: notes, but nothing to redraft
    await page.getByRole("textbox", { name: "Outgoing notes" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Draft the handover" }).count(), 0);
    assert.doesNotMatch(await page.locator("main .ui-card").first().innerText(), /drafted/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
});

// P5.29e (#1404, tour C8): "agent:maintenance-integrity wrote the specialist brief" and "opened by stewardship" on a case.
test("P5.29e a case names a hyphenated agent in words and says opened by only for a person", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ana", roles: ["data_steward"] }] }));
  await page.route("**/work/items/7", (route) => route.fulfill({ json: { ...demoCase(), created_by: "stewardship",
    created_at: "2026-11-26T04:16:00Z", events: [
      { id: 1, kind: "created", actor: "stewardship", element: null, at: "2026-11-26T04:16:00Z", data: {} },
      { id: 3, kind: "started", actor: "stewardship", element: null, at: "2026-11-26T04:16:00Z", data: { process_key: "queue_item" } },
      { id: 2, kind: "commented", actor: "agent:maintenance-integrity", element: null, at: "2026-11-26T04:20:00Z",
        data: { text: "Lube oil pressure trending down" } },
      { id: 4, kind: "completed_process", actor: "ana", element: null, at: "2026-11-26T04:30:00Z",
        data: { state: "completed", outcome: "no_work_needed" } }] } }));
  for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    await page.goto(`${url}/#/cases/7`);
    await page.getByText("Maintenance integrity agent").first().waitFor();
    assert.doesNotMatch(await page.locator("main").innerText(), /agent:|maintenance-integrity/);
    assert.doesNotMatch(await page.locator(".case-head").innerText(), /opened by|stewardship/, "a job's key is not who opened it");
    // P5.30d (tour F, C8): History says it plainly: no job key opening it, no engine process starting, no "workflow completed:"
    const history = await page.locator(".timeline").innerText();
    assert.doesNotMatch(history, /stewardship|started the|queue item process|workflow completed/, history);
    assert.match(history, /Case opened/);
    assert.match(history, /Done:\s+No work needed/i);
  }
});

test("a dispatched operator sees what they were sent on My work and lands on the job from it (#604)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "olav"));
  const inbox = { person: "olav", roles: ["operator"], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } };
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox }));
  // the case the notification opens: without it the case page renders an empty list as a case and fails
  await page.route("**/work/items/41", (route) => route.fulfill({ json: { ...demoTask.item, id: 41, processes: [], events: [] } }));
  const read = [];
  let notifications = [
    { id: 3, kind: "dispatched", item_id: 41, token_id: null, text: "ines sent you 'Check the pump seal'. seal weeping",
      link: "#/cases/41", channel: "in_app", delivery: null, created_at: "2026-11-12T06:05:00Z", read_at: null },
    { id: 2, kind: "due_soon", item_id: 40, token_id: 9, text: "'Swap the filter' is due in 20 min.",
      link: "#/cases/40", channel: "in_app", delivery: null, created_at: "2026-11-12T06:00:00Z", read_at: null },
  ];
  await page.route("**/work/notifications?*", (route) => route.fulfill({ json: { notifications,
    unread: notifications.filter((n) => !n.read_at).length } }));
  await page.route("**/work/notifications/read", (route) => {
    const body = route.request().postDataJSON();
    read.push(body);
    notifications = notifications.map((n) => (!body.ids || body.ids.includes(n.id) ? { ...n, read_at: "now" } : n));
    return route.fulfill({ json: { read: 1 } });
  });
  await page.goto(`${url}/#/inbox`);
  await page.getByRole("heading", { name: "New for you (2)" }).waitFor();
  await page.getByText("Due soon", { exact: true }).waitFor();
  await page.getByRole("link", { name: "ines sent you 'Check the pump seal'. seal weeping" }).click();
  await page.waitForURL(/#\/cases\/41$/);
  await expectReports(read, 1);
  assert.deepEqual(read[0], { person: "olav", ids: [3] });
  await page.goto(`${url}/#/inbox`);
  await page.getByRole("heading", { name: "New for you (1)" }).waitFor();
  await page.getByRole("button", { name: "Mark all read" }).click();
  await page.getByRole("heading", { name: /New for you/ }).waitFor({ state: "detached" });
  assert.deepEqual(read[1], { person: "olav", ids: null });
});

test("a person chooses Slack with quiet hours on My work (#606)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "olav"));
  const inbox = { person: "olav", roles: ["operator"], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } };
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox }));
  const saved = [];
  await page.route("**/work/people/olav/notify", (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      if (!body.address) return route.fulfill({ status: 400, json: { detail: "slack needs env:NAME, the environment variable holding the webhook URL" } });
      saved.push(body);
      return route.fulfill({ json: body });
    }
    return route.fulfill({ json: { channel: "in_app", address: null, quiet_from: null, quiet_to: null } });
  });
  await page.goto(`${url}/#/inbox`);
  await page.getByRole("heading", { name: "How you are told" }).waitFor();
  await page.getByLabel("Also send to").selectOption("slack");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("alert").filter({ hasText: "env:NAME" }).waitFor();
  await page.getByLabel("Webhook kept in").fill("env:OLAV_SLACK");
  await page.getByLabel("Quiet from").fill("22:00");
  await page.getByLabel("to", { exact: true }).fill("06:00");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("status").filter({ hasText: "Saved." }).waitFor();
  assert.deepEqual(saved[0], { channel: "slack", address: "env:OLAV_SLACK", quiet_from: "22:00", quiet_to: "06:00", by: "olav" });
});

test("Ontology header buttons stay on one line and All views explains its hidden link names (#399)", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] } } }));
  await page.route("**/ontology", (route) => route.fulfill({ json: {
    kinds: [{ kind: "tag", label: "Tag", count: 40 }, { kind: "well", label: "Well", count: 12 }],
    relations: [{ src_kind: "tag", rel: "measures", dst_kind: "well", n: 30 }],
    groups: [], views: [], model: { kinds: [], relations: [] },
    needs_definition: { kinds: [], relations: [], not_allowed: [] },
  } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/ontology`);
  const add = page.getByRole("button", { name: "Add link type", exact: true });
  await add.waitFor();
  // One line of text: the label's line boxes all share one top (the button itself may be a taller 44 px target).
  const lines = await add.evaluate((b) => { const r = document.createRange(); r.selectNodeContents(b);
    return new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top))).size; });
  assert.equal(lines, 1, `Add link type wraps (${lines} lines)`);
  await page.getByText("Link names show when you point at a link or a kind", { exact: false }).waitFor();
});

test("an asset's kind links to it in the ontology, which sits beside Sources and opens on that kind", async () => {
  const me = (permissions) => page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions } } }));
  await me(["read", "configure"]);
  await page.route("**/entities/fz-log-kind/map", (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/entities/fz-log-kind", (route) => route.fulfill({ json: { fuzer_id: "fz-log-kind", kind: "log_entry",
    label: "Shift log 14 Nov", golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.route("**/ontology", (route) => route.fulfill({ json: {
    kinds: [{ kind: "well", label: "Well", count: 12 }, { kind: "log_entry", label: "Log entry", count: 40,
      fields: [{ field: "text", count: 40 }], sources: [{ source: "shift_log", records: 40 }] }],
    relations: [{ src_kind: "log_entry", rel: "mentions", dst_kind: "well", n: 30 }],
    groups: [], views: [], model: { kinds: [], relations: [] },
    needs_definition: { kinds: [], relations: [], not_allowed: [] },
  } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/e/fz-log-kind`);
  const kind = page.locator(".entity-head").getByTitle("See this kind in the ontology");
  await kind.waitFor();
  assert.equal(await kind.getAttribute("href"), "#/ontology?kind=log_entry");
  await kind.click();
  await page.locator(".graph-panel h2", { hasText: "Log entry" }).waitFor();
  await page.getByRole("navigation", { name: "Main" }).locator('a[href="#/sources"][aria-current="page"]').waitFor();
  await page.getByRole("navigation", { name: "Sources pages", exact: true })
    .locator('a[aria-current="page"]', { hasText: "Ontology" }).waitFor();
  // Readers can't open the ontology, so the kind is plain text for them.
  await page.unroute("**/auth/me");
  await me(["read"]);
  await page.goto(`${url}/#/e/fz-log-kind`);
  await page.reload();
  await page.locator(".entity-head .ui-badge[data-kind]").waitFor();
  assert.equal(await page.locator(".entity-head").getByTitle("See this kind in the ontology").count(), 0);
});

test("sidebar and Jobs agree when the scheduler isn't running, and Jobs says how to start it (#325)", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] } } }));
  await page.goto(`${url}/#/jobs`);
  await page.locator("#sidebar .health").getByText("Scheduler history unavailable", { exact: true }).waitFor();
  await page.getByText("Scheduler history is unavailable in this deployment", { exact: false }).waitFor();
  await page.getByText("fuzer jobs", { exact: true }).waitFor();
});

test("a big flow network opens on its largest manifold, and can show the whole network (#300)", async () => {
  const nodes = [], edges = [];
  const add = (id, kind) => nodes.push({ id, kind, label: id });
  const link = (src, dst) => edges.push({ id: edges.length + 1, src, rel: "flows_to", dst, valid_from: null, valid_to: null, sources: [] });
  add("SEP-1", "separator"); add("SALES", "meter"); link("SEP-1", "SALES");
  for (const [m, n] of [["MAN-A", 40], ["MAN-B", 25]]) {
    add(m, "manifold"); link(m, "SEP-1");
    for (let i = 0; i < n; i++) { add(`${m}-W${i}`, "well"); link(`${m}-W${i}`, m); }
  }
  await page.route("**/network*", (route) => route.fulfill({ json: { nodes, edges, truncated: false } }));
  await page.goto(`${url}/#/network`);
  const show = page.getByRole("combobox", { name: "Show part of the network" });
  await show.waitFor();
  assert.equal(await show.inputValue(), "MAN-A");
  await show.selectOption("all");
  assert.equal(await show.inputValue(), "all");
  await show.selectOption("MAN-B");
  assert.equal(await show.inputValue(), "MAN-B");
});

test("on a phone the ontology graph takes the full width, its panel sits below, and the model reads as cards", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] } } }));
  const kinds = ["tag", "equipment", "well", "manifold"].map((kind, i) => ({ kind, label: kind, count: 10 + i, sources: [], fields: [] }));
  await page.route("**/ontology", (route) => route.fulfill({ json: {
    kinds, relations: [{ src_kind: "tag", rel: "measures", dst_kind: "well", n: 30, sources: [] }],
    groups: [], views: [],
    model: { kinds: kinds.map((k) => ({ name: k.kind, label: k.label, description: "A long description of what one of these is", status: "core", count: k.count })),
      relations: [{ name: "measures", label: "measures", from_kinds: ["tag"], to_kinds: ["well"], status: "core", count: 30 }] },
    needs_definition: { kinds: [], relations: [], not_allowed: [] },
  } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/ontology`);
  const canvas = page.locator(".graph-canvas");
  await canvas.waitFor();
  const graph = await canvas.boundingBox(), panel = await page.locator(".graph-panel").boundingBox();
  assert.ok(graph.width > 300, `graph is squeezed to ${graph.width}px`);
  assert.ok(graph.height < 844 * 0.7, `graph (${graph.height}px) leaves no room to scroll the page past it`);
  assert.ok(panel.y >= graph.y + graph.height, "panel sits below the graph");
  // Full screen from part way down the page covers the screen with a close button in view, and closes (#trap).
  await page.evaluate(() => {
    Object.defineProperty(document, "fullscreenEnabled", { value: false, configurable: true });  // as on an iPhone
    scrollTo(0, 200);
  });
  await canvas.getByRole("button", { name: "Full screen" }).click();
  const cover = await page.locator(".graph-canvas.ui-fullscreen").boundingBox();
  assert.ok(Math.abs(cover.y) < 1 && cover.height >= 843, `the graph covers the screen: ${JSON.stringify(cover)}`);
  const close = page.getByRole("button", { name: "Close full screen" });
  const shut = await close.boundingBox();
  assert.ok(shut.y >= 0 && shut.x + shut.width <= 390, "the close button is on screen");
  await close.click();
  await page.locator(".graph-canvas:not(.ui-fullscreen)").waitFor();
  await page.getByText("Kinds & link types", { exact: true }).click();
  const row = page.locator(".model-table tr").filter({ hasText: "A long description" }).first();
  const rowBox = await row.boundingBox();
  assert.ok(rowBox.width <= 390, `kind row is ${rowBox.width}px wide`);
  const scroll = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(scroll <= 390, `page scrolls sideways (${scroll}px)`);
});

test("P5.16a the Network page draws a facility in 3D: a shape opens its card and asset page, and only this view loads three", async () => {
  const shape = (solid, size, label) => ({ solid, size, label });
  const item = (id, shape, x, z, extra = {}) => ({ id, label: id, kind: "tag", description: `${id} description`, classes: ["VE"],
    shape, plate: "A1", placed: "flow order", x, y: 0, z, ...extra });
  const scene = {
    root: { id: "A1", kind: "area", label: "AREA-1" }, focus: null, rels: ["flows_to", "pipes_to"],
    plates: [{ id: "A1", label: "AREA-1", area: true, frame: "lattice", type: "wellhead jacket", x: 0, y: 0, z: 0, w: 28, d: 13, items: 3 }],
    items: [item("V-1", "separator", 6, 5.25), item("K-1", "compressor", 14, 5.25, { classes: ["CO.CE"], description: "Booster Compressor" }), item("E-1", "exchanger", 22, 5.25)],
    links: [{ id: 1, src: "V-1", dst: "K-1", rel: "pipes_to", product: null, path: [[6, 1, 5.25], [14, 1, 5.25]] },
      { id: 2, src: "V-1", dst: "E-1", rel: "flows_to", product: "gas", path: [[6, 1, 5.25], [6, 9, 5.25], [22, 9, 5.25], [22, 1, 5.25]] }],
    shapes: { separator: shape("capsule_h", [5.6, 2.2, 2.2], "Separator"), compressor: shape("box", [3.6, 2.4, 2.6], "Compressor"),
      exchanger: shape("cylinder_h", [4.6, 1.4, 1.4], "Heat exchanger") },
    counts: { items: 3, links: 2, not_drawn: 4, by_layout: 3, by_geometry: 0, no_shape: 0 }, truncated: false,
    places: [{ id: "F", kind: "facility", label: "FAC", parent: null }, { id: "A1", kind: "area", label: "AREA-1", parent: "F" },
      { id: "A2", kind: "area", label: "AREA-2", parent: "F" }],
  };
  const asked = [], scripts = [], layouts = [];
  page.on("request", (r) => { if (/\/assets\/.*\.js$/.test(r.url())) scripts.push(r.url()); });
  await page.route("**/scene*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    asked.push(params.get("at"));
    layouts.push(params.get("layout"));
    return route.fulfill({ json: params.get("layout") === "geo" ? { ...scene, layout: "geo" } : scene });
  });
  await page.route("**/network*", (route) => route.fulfill({ json: { rels: [], nodes: [], edges: [], truncated: false } }));

  // 3D is its own page: the Network diagram doesn't carry the 3D library.
  await page.goto(`${url}/#/network`);
  await page.getByRole("heading", { level: 1, name: "Network", exact: true }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Views of the network" }).count(), 0);
  assert.equal(scripts.some((u) => /Scene3D/.test(u)), false);

  await page.goto(`${url}/#/3d`);
  const canvas = page.locator("[data-scene-items]");
  await canvas.waitFor();
  assert.equal(await canvas.getAttribute("data-scene-items"), "3");
  assert.equal(scripts.some((u) => /Scene3D/.test(u)), true);
  assert.match(await page.getByTestId("scene-basis").textContent(), /not to scale: 3 items placed from 2 links, 4 valves and instruments/);
  assert.equal(await page.getByLabel("Facility or area to draw").inputValue(), "A1");

  // Lines take the colour of what they carry, else of their link type, and the legend says which is which.
  assert.deepEqual(await page.getByLabel("What the lines are").locator("span").allTextContents(), ["Gas", "pipes to"]);
  // Items are named as people know them; Labels switches to tags, kept in the link.
  const names = () => page.locator(".scene-tag:not([hidden])").allTextContents();
  await page.waitForFunction(() => [...document.querySelectorAll(".scene-tag")].some((t) => !t.hidden && t.textContent === "Booster Compressor"));
  await page.getByLabel("Label entities by").selectOption("tags");
  await page.waitForFunction(() => location.hash.includes("labels=tags"));
  await page.waitForFunction(() => [...document.querySelectorAll(".scene-tag")].some((t) => !t.hidden && t.textContent === "K-1"));
  assert.ok(!(await names()).includes("Booster Compressor"));
  await page.getByLabel("Label entities by").selectOption("names");
  // By location, compacted: asked of the server and kept in the link; the line under the controls says which it is.
  await page.getByLabel("Lay the drawing out").selectOption("geo");
  await page.waitForFunction(() => location.hash.includes("layout=geo"));
  await page.getByTestId("scene-basis").filter({ hasText: "Areas where they are, long distances shortened" }).waitFor();
  assert.equal(layouts.at(-1), "geo");
  await page.getByLabel("Lay the drawing out").selectOption("schematic");
  await page.getByTestId("scene-basis").filter({ hasText: "Schematic, not to scale" }).waitFor();

  // Full screen covers the page with the drawing, its controls and legend; Escape or the button leaves.
  await page.getByRole("button", { name: "Full screen" }).click();
  const frame = page.locator(".scene3d-frame.ui-fullscreen");
  await frame.waitFor();
  const viewport = page.viewportSize();
  const covered = await frame.boundingBox();
  assert.ok(covered.width >= viewport.width - 1 && covered.height >= viewport.height - 1);
  for (const name of ["Zoom in", "Zoom out", "View from above", "Fit"]) await frame.getByRole("button", { name }).click();
  // Pan mode: a drag moves the view instead of turning it, and the button says it's on.
  const pan = frame.getByRole("button", { name: "Pan mode" });
  await pan.click();
  assert.equal(await pan.getAttribute("aria-pressed"), "true");
  const before = await canvas.evaluate((el) => el.screenOf("K-1"));
  const area = await frame.locator(".graph-surface").boundingBox();
  await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width / 2 + 80, area.y + area.height / 2, { steps: 5 });
  await page.mouse.up();
  const after = await canvas.evaluate((el) => el.screenOf("K-1"));
  assert.ok(Math.abs(after.x - before.x - 80) < 25, `a pan moves the drawing with the drag (${before.x} -> ${after.x})`);
  await pan.click();
  assert.equal(await pan.getAttribute("aria-pressed"), "false");
  assert.equal(await frame.getByLabel("What the lines are").isVisible(), true);
  await frame.getByRole("button", { name: "Close full screen" }).click();
  await page.locator(".scene3d-frame:not(.ui-fullscreen)").waitFor();

  // A click on a shape opens its card, with the way to its asset page; the pick is kept in the link.
  const at = await canvas.evaluate((el) => el.screenOf("K-1"));
  await page.mouse.click(at.x, at.y);
  await page.waitForFunction(() => location.hash.includes("node=K-1"));
  const card = page.locator(".graph-panel");
  await card.getByRole("heading", { name: "K-1" }).waitFor();
  assert.match(await card.textContent(), /Compressor \(ISO 14224 CO\.CE\)\. Placed by: flow order/);
  assert.equal(await card.getByRole("link", { name: "Open" }).getAttribute("href"), "#/e/K-1");

  // Find picks an item by name, and Show asks for another area.
  await page.getByLabel("Find an entity in the drawing").selectOption("E-1");
  await card.getByRole("heading", { name: "E-1" }).waitFor();
  await page.getByLabel("Facility or area to draw").selectOption("A2");
  await page.waitForFunction(() => location.hash.includes("at=A2") && !location.hash.includes("node="));
  assert.equal(asked.at(-1), "A2");

  // On a phone the drawing takes the width and its controls are thumb-sized.
  await page.setViewportSize({ width: 390, height: 844 });
  // An old link to the Network page's 3D mode opens the 3D tab with the same view.
  await page.goto(`${url}/#/network?view=3d&at=A1&node=V-1`);
  await page.waitForFunction(() => location.hash === "#/3d?at=A1&node=V-1");
  await page.locator("[data-scene-items]").waitFor();
  await page.locator(".graph-panel").getByRole("heading", { name: "V-1" }).waitFor();
  const box = await page.locator(".scene3d").boundingBox();
  assert.ok(box.width > 330 && box.x + box.width <= 390);
  for (const control of [page.getByLabel("Facility or area to draw"), page.getByRole("button", { name: "Fit" })]) {
    assert.ok((await control.boundingBox()).height >= 44);
  }
});

test("P5.16b to f the 3D view shows status, lights a path, runs a trip and a reroute in the link, and draws flat without WebGL", async () => {
  const shape = (solid, size, label) => ({ solid, size, label });
  const item = (id, kind, shape, x, z) => ({ id, label: id, kind, description: null, classes: [], shape, plate: "A1", placed: "flow order", x, y: 0, z });
  const link = (id, src, dst, rel = "flows_to") => ({ id, src, dst, rel, product: rel === "flows_to" ? "multiphase" : null,
    path: [[0, 1, 0], [4, 1, 0]] });
  const scene = {
    root: { id: "A1", kind: "area", label: "AREA-1" }, focus: null, rels: ["flows_to", "pipes_to"],
    plates: [{ id: "A1", label: "AREA-1", area: true, frame: "slab", type: null, x: 0, y: 0, z: 0, w: 40, d: 20, items: 6 }],
    items: [item("W1", "well", "well", 4, 4), item("W2", "well", "well", 4, 14), item("M1", "tag", "box", 12, 4),
      item("M2", "tag", "box", 12, 14), item("K-1", "tag", "box", 22, 9), item("EXP", "tag", "box", 32, 9)],
    links: [link(1, "W1", "M1"), link(2, "W2", "M2"), link(3, "M1", "K-1", "pipes_to"), link(4, "M2", "K-1", "pipes_to"), link(5, "K-1", "EXP")],
    shapes: { well: shape("well", [1.4, 1.6, 1.4], "Well"), box: shape("box", [3, 2, 3], "Unit") },
    counts: { items: 6, links: 5, not_drawn: 0, by_layout: 6, by_geometry: 0, no_shape: 0 }, truncated: false,
    places: [{ id: "A1", kind: "area", label: "AREA-1", parent: null }],
  };
  const status = { status: { "K-1": { open_work: 2, work_band: "low", alarms: 1, down: null },
    W2: { open_work: 0, alarms: 0, down: { id: "D1", start: "2026-11-13T04:00", reason: "Trip" } } },
  totals: { open_work: 1, alarms: 1, down: 1 }, alarm_hours: 2 };
  const trip = { item: { id: "K-1", label: "K-1" }, hours: 24, units: [{ id: "K-1", label: "K-1" }],
    behind: [{ id: "M1", label: "M1" }, { id: "M2", label: "M2" }], starved: [{ id: "EXP", label: "EXP" }],
    wells: [{ id: "W1", label: "W1", rates: { oil_rate: { value: 800, unit: "bbl/d", at: "2026-11-01" } } }, { id: "W2", label: "W2", rates: {} }],
    untested: ["W2"], at_risk: [{ quantity: "oil_rate", value: 800, unit: "bbl" }], on_network: true,
    basis: "An estimate: the wells behind it on the flow network at their latest test rate, for the window. It assumes nothing is rerouted and claims no hydraulics." };
  const reads = [];
  await page.route(/\/scene(\/(status|trip))?(\?|$)/, (route) => {
    const u = new URL(route.request().url());
    reads.push(u.pathname);
    if (u.pathname.endsWith("/scene/status")) return route.fulfill({ json: status });
    if (u.pathname.endsWith("/scene/trip")) return route.fulfill({ json: trip });
    return route.fulfill({ json: scene });
  });
  await page.goto(`${url}/#/3d?at=A1`);
  const canvas = page.locator("[data-scene-items]");
  await canvas.waitFor();

  // Status: one read for the whole scene, as a colour and a badge, with a legend that counts each.
  await page.locator('.scene-badge[data-item="K-1"]').waitFor({ state: "attached" });
  assert.equal(await page.locator('.scene-badge[data-item="K-1"]').textContent(), "1! 2");
  assert.equal(await page.locator('.scene-badge[data-item="W2"]').textContent(), "Down");
  assert.equal(reads.filter((p) => p.endsWith("/scene/status")).length, 1);
  const colours = page.getByLabel("What the colours say");
  // One attention scale with Home's hotspots: down is high, an alarm over low-priority work is medium.
  for (const words of ["Down, or high-priority work (1)", "Alarm sounding, or medium-priority work (1)", "Low-priority work (0)",
    "Alarms over the last 2 h."]) {
    assert.ok((await colours.textContent()).includes(words), words);
  }
  const fill = (sel) => page.locator(sel).evaluate((el) => getComputedStyle(el).backgroundColor);
  const token = (name) => page.evaluate((n) => {
    const probe = document.createElement("i"); probe.style.background = `var(${n})`; document.body.append(probe);
    const c = getComputedStyle(probe).backgroundColor; probe.remove(); return c;
  }, name);
  assert.equal(await fill('.scene-badge[data-item="K-1"]'), await token("--attn-medium"));
  assert.equal(await fill('.scene-badge[data-item="W2"]'), await token("--attn-high"));
  // Only items with open work: the rest dim, kept in the link.
  const onlyWork = colours.getByRole("button", { name: "Only entities with open work" });
  await onlyWork.click();
  await page.waitForFunction(() => location.hash.includes("only=work"));
  assert.equal(await onlyWork.getAttribute("aria-pressed"), "true");
  await page.waitForFunction(() => document.querySelector("[data-scene-items]").dataset.sceneLit === "1");
  await onlyWork.click();
  await page.waitForFunction(() => !location.hash.includes("only=work"));

  // A picked item's card says its status as its asset page does; Upstream and Downstream light the path.
  await page.getByLabel("Find an entity in the drawing").selectOption("K-1");
  const card = page.locator(".graph-panel");
  await card.getByRole("heading", { name: "K-1" }).waitFor();
  assert.equal(await card.getByTestId("scene-item-status").textContent(), "No downtime open, 2 open exceptions, 1 alarm sounding.");
  await card.getByRole("button", { name: "Downstream" }).click();
  await page.waitForFunction(() => location.hash.includes("path=down"));
  assert.equal(await card.getByTestId("scene-path").textContent(), "Downstream of K-1: 1 item over 1 link, the rest dimmed.");
  await card.getByRole("button", { name: "Upstream" }).click();
  await page.waitForFunction(() => location.hash.includes("path=up"));
  assert.equal(await card.getByTestId("scene-path").textContent(), "Upstream of K-1: 4 items over 4 links, the rest dimmed.");
  assert.equal(await canvas.getAttribute("data-scene-lit"), "5");

  // If this trips: what goes down and the production at risk, labelled as an estimate.
  await card.getByRole("button", { name: "If this trips" }).click();
  await page.waitForFunction(() => location.hash.includes("trip=1") && !location.hash.includes("path="));
  const tripCard = card.getByTestId("scene-trip");
  await tripCard.waitFor();
  const said = await tripCard.textContent();
  for (const words of ["If K-1 trips: an estimate over 24 h", "Behind it, with nowhere to flow: M1, M2", "Downstream, with nothing else feeding it: EXP",
    "2 wells behind it", "Production at risk: oil 800 bbl", "No well test for W2", "claims no hydraulics"]) assert.ok(said.includes(words), words);
  await page.waitForFunction(() => document.querySelector("[data-scene-items]").dataset.sceneLit === "6");

  // A reroute moves a well to another header in the browser only; a shared link restores it.
  await page.getByLabel("Find an entity in the drawing").selectOption("W1");
  await card.getByRole("heading", { name: "W1" }).waitFor();
  await card.getByLabel("Move this well to another header").selectOption("M2");
  await page.waitForFunction(() => decodeURIComponent(location.hash).includes("move=W1~M2"));
  const moved = card.getByTestId("scene-reroute");
  await moved.waitFor();
  assert.deepEqual(await moved.locator("tbody tr").allTextContents(), ["M110", "M212"]);
  assert.match(await moved.textContent(), /nothing is saved or sent anywhere, and no hydraulics are claimed/);
  await page.reload();
  await page.locator('[data-testid="scene-reroute"]').waitFor();
  assert.equal(await canvas.getAttribute("data-scene-lit"), "3");
  await page.getByRole("button", { name: "Put it back" }).click();
  await page.waitForFunction(() => !location.hash.includes("move="));

  // Flat on request: the same scene, colours and card on the network canvas, kept in the link.
  await page.getByLabel("Draw in").selectOption("2d");
  await page.waitForFunction(() => location.hash.includes("draw=2d"));
  await page.locator('[data-testid="scene-flat"] canvas').first().waitFor();
  assert.ok((await page.getByLabel("What the colours say").textContent()).includes("Alarm sounding, or medium-priority work (1)"));
  await page.getByLabel("Find an entity in the drawing").selectOption("K-1");
  await card.getByRole("button", { name: "Upstream" }).click();
  await card.getByTestId("scene-path").waitFor();

  // Without WebGL the same view is drawn flat, and on a phone every control is thumb-sized and nothing scrolls sideways.
  await page.addInitScript(() => {
    const real = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return /webgl/.test(kind) ? null : real.call(this, kind, ...rest); };
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/3d?at=A1&node=K-1&path=down&as_of=2024-03-14T09:00`);
  await page.reload(); // a new hash alone doesn't load the page again, and the stub applies to a load
  await page.getByText("This device can't draw 3D, so the same scene is drawn flat.").waitFor();
  assert.match(await page.getByTestId("scene-basis").textContent(), /links as they were at 2024-03-14 09:00\./);
  assert.ok(reads.length > 0);
  await page.locator('[data-testid="scene-flat"] canvas').first().waitFor();
  assert.equal(await card.getByTestId("scene-path").textContent(), "Downstream of K-1: 1 item over 1 link, the rest dimmed.");
  for (const name of ["Upstream", "Downstream", "If this trips"]) {
    assert.ok((await card.getByRole("button", { name }).boundingBox()).height >= 44, name);
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
});

test("one network draws several link types together, filtered by link type and kind of thing", async () => {
  const nodes = [
    { id: "W1", kind: "well", label: "W1" }, { id: "MAN", kind: "allocation_node", label: "MAN" },
    { id: "V-1", kind: "tag", label: "V-1" }, { id: "LG", kind: "allocation_node", label: "LG" },
  ];
  const edge = (id, src, rel, dst) => ({ id, src, rel, dst, valid_from: null, valid_to: null, sources: [] });
  const asked = [];
  await page.route("**/ontology/declared", (route) => route.fulfill({ json: { groups: [], kinds: [],
    views: [{ id: "flow", label: "Flow / allocation" }, { id: "physical", label: "Physical" }],
    relations: [
      { name: "flows_to", label: "flows to", description: "Production and allocation flow.", view: "flow" },
      { name: "lift_gas_to", label: "lift gas to", description: "Gas lift.", view: "flow" },
      { name: "part_of", label: "part of", description: "", view: "physical" },
    ] } }));
  await page.route("**/network*", (route) => {
    const rels = new URL(route.request().url()).searchParams.get("rels");
    asked.push(rels);
    const on = rels ? rels.split(",") : ["flows_to", "lift_gas_to"];
    const edges = [edge(1, "W1", "flows_to", "MAN"), edge(2, "MAN", "flows_to", "V-1"), edge(3, "LG", "lift_gas_to", "W1"),
      edge(4, "V-1", "part_of", "MAN")].filter((e) => on.includes(e.rel));
    return route.fulfill({ json: { rels: on, nodes, edges, truncated: false } });
  });
  await page.goto(`${url}/#/network`);
  const links = page.getByRole("group", { name: "Link types" });
  const flows = links.getByRole("button", { name: /flows to/ });
  const lift = links.getByRole("button", { name: /lift gas to/ });
  // The buttons draw once the ontology loads and show as pressed once the network arrives: wait for that.
  await links.locator('[aria-pressed="true"]', { hasText: /flows to/ }).waitFor();
  // No tabs: the default draws the ontology's whole flow view at once.
  assert.equal(asked[0], null);
  assert.equal(await flows.getAttribute("aria-pressed"), "true");
  assert.equal(await lift.getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByRole("button", { name: "Allocation (EC)" }).count(), 0);

  await lift.click();
  await page.waitForFunction(() => location.hash.includes("rels=flows_to"));
  assert.equal(asked.at(-1), "flows_to");
  assert.equal(await lift.getAttribute("aria-pressed"), "false");

  // Any relation in the ontology can join the network.
  await page.getByText("More link types").click();
  await links.getByRole("button", { name: /part of/ }).click();
  await page.waitForFunction(() => location.hash.includes("rels=flows_to%2Cpart_of"));
  assert.equal(asked.at(-1), "flows_to,part_of");

  const kinds = page.getByRole("group", { name: "Kinds of thing" });
  const tags = kinds.getByRole("button", { name: /tag/ });
  await tags.click();
  await page.waitForFunction(() => location.hash.includes("hide=tag"));
  assert.equal(await tags.getAttribute("aria-pressed"), "false");

  for (const r of ["flows to", "part of"]) await links.getByRole("button", { name: new RegExp(r) }).click();
  await page.getByText("Pick at least one link type to draw.").waitFor();
});

test("a P&ID drawing in another project loads its image from that project", async () => {
  const id = "fz-document-0123456789ab";
  await page.addInitScript(() => localStorage.setItem("fuzer.project", "kestrel"));
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "local", configured: true, user: null,
    project: "okan", projects: ["okan", "kestrel"] } }));
  let imageQuery = null;
  await page.route(`**/documents/${id}/image*`, (route) => {
    imageQuery = new URL(route.request().url()).searchParams.get("fuzer_project");
    return route.fulfill({ status: 200, contentType: "image/png", body: Buffer.alloc(0) });
  });
  await page.route(`**/documents/${id}/drawing`, (route) => route.fulfill({ json: { sheet: "KRGP-E1-PID-001",
    format: "smart", title: "TRAIN E1", read_by: "smart file", image: `/documents/${id}/image`, width: 2200, height: 1500,
    marks: [], connections: [], findings: [] } }));
  await page.route(`**/entities/${id}/map`, (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "document",
    label: "KRGP-E1-PID-001", golden: {}, values: {}, keys: [], edges: [], edge_counts: {},
    records: [{ source: "pid", record_type: "sheet", source_key: "KRGP-E1-PID-001", method: "singleton", confidence: 1 }] } }));
  await page.goto(`${url}/#/e/${id}`);
  await page.getByAltText("P&ID KRGP-E1-PID-001").waitFor();
  await page.waitForFunction(() => document.querySelector("img[alt^='P&ID']")?.complete);
  assert.equal(imageQuery, "kestrel");  // an <img> can't send the project header, so the URL names it
});

test("an overarching person's Inbox lists their work in other fields and opens a field by switching to it (#497)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "vera"));
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "local", configured: true, user: null,
    project: "okan", projects: ["okan", "kestrel"] } }));
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "vera", roles: ["engineer"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
  const row = { task_id: 9, item_id: 3, title: "Sales gas compressor vibration", name: "Triage", type: "upset", assignee: null,
    role: "engineer", kind: "user", due_at: null, priority: null, bulk: [] };
  await page.route("**/work/inbox/fields?*", (route) => route.fulfill({ json: [
    { project: "okan", roles: ["engineer"], mine: [], queue: [] },
    { project: "kestrel", roles: ["engineer"], mine: [], queue: [row] },
  ] }));
  await page.goto(`${url}/#/inbox?steps=1`);
  await page.getByText("At your other sites", { exact: false }).waitFor();
  await page.getByText("Sales gas compressor vibration", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Work in okan" }).count(), 0);  // the field this tab is in
  await page.getByRole("button", { name: "Work in kestrel" }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem("fuzer.project")), "kestrel");
});

test("an upset's triage shows how it spread and merges a knock-on into one case", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "erin"));
  await page.route("**/work/tasks/42", (route) => route.fulfill({ json: { ...demoTask,
    task: { ...demoTask.task, element: "triage", name: "Triage", requires_human: false, assignee: "erin" },
    data: { upset_id: 13 } } }));
  await page.route("**/work/items/7", (route) => route.fulfill({ json: { ...demoCase() } }));
  const related = (over) => ({ id: 14, signature: "a step change on OK-J12-01", start: "2024-11-05T12:00:00", end: null,
    lag_minutes: 20, hops: 5, seen_together: 2, role: "likely_knock_on", why: "", score: 0.4, status: "detected",
    detections: 4, units: 4, work_item_id: 8, case_title: "Step change on OK-J12-01", case_state: "open",
    merged_into: null, same_case: false, ...over });
  let merged = false;
  await page.route("**/upsets/13/view", (route) => route.fulfill({ json: {
    upset: { id: 13, start: "2024-11-05T11:40:00", detections: 5 }, signature: "an excursion on 67-FT-3001",
    timeline: [{ id: 1, start: "2024-11-05T11:40:00", end: null, unit: "67-FT-3001", point: "67-FT-3001.PV",
      detector: "excursions", key: "alarm:hi", magnitude: 56, finding: "High alarm" }],
    detections_shown: 1, by_unit: {}, spread: { spec: null, summary: null, title: null, note: "It reached one unit." },
    related: { related: merged ? [related({ same_case: true, work_item_id: 7 })] : [related(),
      related({ id: 20, signature: "a stop on 10-P-1001C", role: "coincident", hops: null, work_item_id: null })],
      considered: 2, window_hours: 12, basis: "Time and links are leads, not causes." },
    merged: merged ? [{ id: 14, signature: "a step change on OK-J12-01", start: "2024-11-05T12:00:00" }] : [] } }));
  const posts = [];
  await page.route("**/upsets/14/merge", (route) => { posts.push(route.request().postDataJSON()); merged = true;
    return route.fulfill({ json: { upset: 14, into: 13, item_id: 7, cancelled_case: 8, reason: "" } }); });
  await page.goto(`${url}/#/inbox/task/42`);
  const panel = page.locator(".upset-panel");
  await panel.getByText("It reached one unit.").waitFor();
  await panel.getByText("High alarm").waitFor();
  const row = panel.locator("li", { hasText: "a step change on OK-J12-01" });
  await row.getByText("Likely knock-on").waitFor();
  await row.getByText("20 min later", { exact: false }).waitFor();
  await row.getByText("seen together 2× in 90 days", { exact: false }).waitFor();
  assert.equal(await panel.getByText("a stop on 10-P-1001C").count(), 0);  // coincident and caseless: not worth a look
  await row.getByRole("button", { name: "Bring into this case" }).click();
  await row.getByRole("button", { name: "Confirm Bring into this case" }).click();
  await panel.getByText("Merged: case #8 is now part of this one.").waitFor();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].into, 13);
  await panel.getByText("Merged into this case: a step change on OK-J12-01.").waitFor();
  await panel.getByText("Already on this case.").waitFor();
});

test("Routing lists each type of work, flags an empty lane and dry-runs a dispatch (#507)", async () => {
  const route = { type: "short_gas_day", label: "Short gas day", description: "Flow under 23 hours.", declared_in: "source pack",
    source_system: "measurement", joins: true, join_hours: 12, starts: "queue", process: "queue_item", role: "production_engineer",
    case_type: "short_gas_day", audience: ["ioc"], close_case_on_clear: true, due: null };
  const sap = { ...route, type: "sap_notification", label: "SAP notification", description: "", declared_in: "code",
    source_system: null, process: null, role: null, starts: "dispatch", case_type: "sap_notification",
    due: { by: "priority", hours: { "1": 24, "2": 72 }, setting: "intake.sap_notifications.due_hours", from: "raised", applies: "when dispatched" } };
  const step = { element: "work", step: "Work the case", kind: "person", role: "production_engineer", sla: "PT8H", sla_from: "role",
    escalation: ["ops_lead"], escalation_from: "role", assignment: null, form: null, requires_human: false, fallback_role: null, holders: [] };
  const asked = [];
  await page.route("**/routing", (r) => r.fulfill({ json: [sap, route] }));
  await page.route("**/routing/short_gas_day/explain*", (r) => {
    const q = new URL(r.request().url()).searchParams;
    asked.push({ refs: q.getAll("refs"), to: q.get("to") });
    return r.fulfill({ json: { type: "short_gas_day", route, outcome: q.get("to") ? "dispatched" : "queue",
      summary: q.get("to") ? "Opens a short gas day case in the production_engineer lane and hands it to riley." : "Opens a short gas day case in the production_engineer queue, which nobody holds.",
      matched: q.getAll("refs").length ? [{ id: "fz-meter-1", label: "Meter 7", kind: "meter" }] : [], unmatched: [], unmatched_note: null,
      updates: null, joins: null, due: null, queue: { role: "production_engineer", assignee: null, holders: [] },
      process: { key: "queue_item", published: false, steps: [step] } } });
  });
  await page.goto(`${url}/#/routing`);
  await page.getByRole("heading", { name: "Routing", exact: true }).waitFor();
  assert.equal(await page.getByRole("navigation", { name: "Settings pages" }).getByRole("link", { name: "Routing" }).getAttribute("aria-current"), "page");
  await page.getByText("1: 24 h, 2: 72 h").waitFor();  // SAP's due policy, from its setting
  await page.getByText("waits for the IOC to dispatch").waitFor();
  await page.getByRole("link", { name: "Short gas day" }).click();
  await page.waitForURL(/type=short_gas_day/);
  await page.getByText(/which nobody holds/).waitFor();
  await page.getByRole("alert").getByText(/Nobody holds production engineer/).waitFor();
  await page.getByLabel("Refs").fill("tag:FT-7");
  await page.getByLabel("Dispatch to").fill("riley");
  await page.getByRole("button", { name: "Try it" }).click();
  await page.getByText(/hands it to riley/).waitFor();
  await page.getByText("Matches Meter 7.").waitFor();
  assert.deepEqual(asked.at(-1), { refs: ["tag:FT-7"], to: "riley" });
});

// ---- P1.1: one finding contract, one evidence component --------------------------------------------------------

function finding(origin, method, items, more = {}) {
  return { detector: "test", origin, origin_label: "", method, standard: null, start: null, end: null, confidence: null,
    items, checks: [], subjects: [], value_usd: null, ...more };
}
const text = (label, value) => ({ label, value, kind: "text" });
const number = (label, value, unit) => ({ label, value, kind: "number", ...(unit ? { unit } : {}) });
const named = (label, text) => ({ label, value: "fz-equipment-0123456789ab", kind: "asset", text });

// One finding per work type, in the shape the API returns (core.findings.shown).
const FINDINGS = {
  upset: finding("deterministic", "Detections grouped into one upset by time and plant topology", [
    named("First seen on", "30-PT-2002 inlet pressure"), { label: "Started", value: "2025-12-24T00:00", kind: "time" },
    { label: "Still going", value: true, kind: "flag" }, number("Peak", 90, "barg"), number("Assets affected", 3),
    number("Detections", 6)], { start: "2025-12-24T00:00", value_usd: 42000 }),
  iow_breach: finding("deterministic", "Time outside an integrity operating window, past its allowed time", [
    text("Window", "IOW-7"), named("Measured on", "30-PT-2002 inlet pressure"), text("Level", "critical"),
    number("Limit", 85, "barg"), number("Peak", 91.2, "barg"), number("Time outside", 3.5, "h")],
    { standard: "API RP 584", start: "2025-12-30T04:00", end: "2025-12-30T07:30" }),
  machine_trip: finding("deterministic", "The first point to move before the trip names the cause family", [
    { label: "Tripped", value: "2024-03-14T03:20", kind: "time" }, named("Likely source", "20-K-2200B 2nd stage compressor"),
    text("Likely cause", "high vibration"), number("First out led the trip by", 42, "min")],
    { standard: "ISO 13379-1 symptom-to-cause", checks: ["Check the bearing temperatures", "Confirm lube oil pressure"] }),
  machine_health: finding("deterministic", "Rotating equipment fleet screen", [
    text("Status", "needs action"), text("Flagged for", "vibration in zone D"),
    text("Recommended first", "Plan a bearing inspection before the next start")],
    { standard: "ISO 20816-3 vibration zones; API 670 protection channels; ISO 14224 rotating classes" }),
  records_gap: finding("deterministic", "Downtime records compared with the operator log and notifications", [
    { label: "When", value: "2025-12-27T02:40", kind: "time" }, text("Missing", "log entry, notification"),
    number("Lost oil", 120, "Sm³")]),
  sap_notification: finding("external", "An open notification with no work order", [
    text("Notification", "10004711"), text("Notification type", "malfunction report (M2)"),
    text("Status", "outstanding (OSNO)"), text("Failure mode", "Vibration (VIB)")]),
  source_issue: finding("deterministic", "Source health checks", [
    text("Dataset", "orders"), text("System", "sap"), text("Problem", "failed to load")]),
  scada_alarm: finding("external", null, [text("Alarm priority", "high"), number("Drips per min", 12)]),
  agent_watch: finding("agentic", "Agentic watch", [text("Seen", "Suction pressure sagging while speed holds")],
    { confidence: 0.62 }),
};

for (const [type, found] of Object.entries(FINDINGS)) {
  test(`a ${type.replace(/_/g, " ")} finding reads the same on the phone, the task and the case, with no raw ids or keys (P1.1)`, async () => {
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
    const source = { id: 7, type, key: "k-1", title: `A ${type} title`, source: "test", state: "open", value_usd: found.value_usd,
      first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z", joined_to: null, subjects: [], label: type, finding: found };
    const job = { ...source, priority: null, unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null,
      raised_count: 1, due: null, task_id: null, task_name: null, assets: [], checklist: found.checks, sources: [],
      history: [], field: [], queued: false, sent: null };
    await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }));
    await page.route("**/work/tasks/42", (route) => route.fulfill({ json: { ...demoTask, sources: [source] } }));
    await page.route("**/work/items/7", (route) => route.fulfill({ json: { ...demoCase(), sources: [source] } }));
    const read = async (path, width) => {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${url}/#${path}`);
      // On the case, what was found reads as one sentence first and the fields are a tap away (#1082)
      const details = page.getByRole("button", { name: "How it was found and the values" });
      if (path.startsWith("/cases/") || path.startsWith("/inbox/task/")) {
        const sentence = await page.locator(".finding-sentence").innerText();
        assert.match(sentence, /^(A rule|An agent|Another system) found this/);
        assert.ok(sentence.includes(`A ${type} title`), sentence);
        if (await details.getAttribute("aria-expanded") !== "true") await details.click();
      } else await page.locator(".field-job").getByRole("button", { name: "Details" }).click();  // the job's card (#1344)
      const box = page.locator(".finding dl").first();
      await box.waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${path} fits ${width}px`);
      return (await box.innerText()).replace(/\s+/g, " ").trim();
    };
    const phone = await read("/inbox", 390);
    const task = await read("/inbox/task/42", 1280);
    const taskOnPhone = await read("/inbox/task/42", 390);
    const onCase = await read("/cases/7", 1280);
    assert.equal(task, phone);
    assert.equal(taskOnPhone, phone);
    assert.equal(onCase, phone);
    assert.match(phone, new RegExp(`^Found by ${{ deterministic: "Rule", agentic: "Agent", external: "Another system" }[found.origin]}`));
    for (const item of found.items) assert.ok(phone.includes(item.label), `${item.label} is shown`);
    assert.doesNotMatch(phone, /fz-[a-z_]+-[0-9a-f]{6,}|\b[a-z]+_[a-z_]+\b|\d{4}-\d{2}-\d{2}T\d{2}/);  // no ids, keys or raw timestamps
    if (found.standard) assert.ok(phone.includes(found.standard));
    if (found.checks.length) await page.getByText(found.checks[0]).waitFor();  // the checks before the work, on the case
  });
}

// The jobs the loop eval (P1.7) handed a field operator on each bundle, one per type the field sees, written by
// `FUZER_WRITE_FIXTURES=1 uv run pytest tests/evals/test_loop.py tests/evals/test_loop_kestrel.py
// tests/evals/test_loop_harrier.py` and checked against the API's shape there (#963).
const LOOP_FIXTURES = { okan: "loop-field-jobs.json", kestrel: "loop-field-jobs-kestrel.json", harrier: "loop-field-jobs-harrier.json" };
const LOOP_JOBS = Object.entries(LOOP_FIXTURES).flatMap(([bundle, file]) =>
  Object.entries(JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"))).map(([type, job]) => [bundle, type, job]));

for (const [bundle, type, job] of LOOP_JOBS) {
  test(`the loop's ${type.replace(/_/g, " ")} field job on ${bundle} is usable on a 390 px phone (P1.7)`, async () => {
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "loop-field"));
    await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "loop-field", jobs: [job], coming_up: [] } }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${url}/#/inbox`);
    const card = page.locator(".field-job").first();
    // the title in people's words, as the case shows it: "207 °F", not "207 degF"
    await card.getByRole("heading", { name: job.title.replace(/\bdegF\b/g, "°F").replace(/\bdegC\b/g, "°C") }).waitFor();
    await card.getByText(job.sent.reason).waitFor();  // what the IOC asked
    await card.getByRole("button", { name: "Details" }).click();  // where it is, under Details (#1344)
    for (const a of job.assets) await card.getByText(a.label ?? a.name, { exact: false }).first().waitFor();
    assert.doesNotMatch(await card.innerText(), /\bfz-[\w-]+/, "no raw ids on the job");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "fits 390 px");
    for (const name of ["On site", "Done"]) {
      const box = await card.getByRole("button", { name, exact: true }).boundingBox();
      assert.ok(box && box.height >= 44 && box.width >= 44, `${name} is a 44 px tap target, got ${box?.width}x${box?.height}`);
    }
  });
}

// P0.2c (#578): every page has its empty, loading and failed states. A page never goes blank or crashes: with empty data
// it shows its heading, while its reads are held it says it is loading, and when they fail it says so with a retry.
const EVERY_PAGE = ["#/", "#/browse", "#/network", "#/ontology", "#/downtime", "#/ask", "#/incidents", "#/reports",
  "#/lessons", "#/studies", "#/list", "#/board", "#/ranked", "#/list?state=closed", "#/inbox", "#/plan",
  "#/masterdata", "#/review", "#/handover", "#/teams", "#/processes", "#/sources", "#/sources?view=systems", "#/jobs",
  "#/settings", "#/users", "#/routing", "#/demo"];
const SHELL = new Set(["/auth/me"]);

for (const state of ["empty", "loading", "failed"]) {
  test(`every page shows its ${state} state (#578)`, async () => {
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
    if (state === "empty") {
      // what the server answers for a facility with nothing in it, where that is not a bare list
      const empties = {
        "/ontology": { kinds: [], relations: [], groups: [], views: [], model: { kinds: [], relations: [] },
          needs_definition: { kinds: [], relations: [], not_allowed: [] } },
        "/network": { nodes: [], edges: [], truncated: false, rels: [] },
        "/cases": { rows: [], total: 0, facets: { kind: {}, stage: {}, holder: {}, queue: {}, source: {}, overdue: 0 } },
        "/feedback/briefs": { incidents: 0, rated: 0, ratings: 0, useful_share: null, items: [] },
        "/work/workload": { people: [], roles: {}, agents: [], agent_failures: [] },
        "/sources/catalog": { systems: [], types: { connections: {}, load_modes: [], drift_policies: [], statuses: [] },
          check_kinds: {}, data_dir: "/data", rebuild: { built_at: null, needed: false, changes: [] } },
      };
      await page.route("**/*", (route) => {
        const path = new URL(route.request().url()).pathname;
        return path in empties ? route.fulfill({ json: empties[path] }) : route.fallback();
      });
    } else {
      await page.route("**/*", async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.startsWith("/assets/") || path === "/" || /\.(svg|png|woff2?)$/.test(path) || SHELL.has(path)) return route.fallback();
        if (state === "failed") return route.fulfill({ status: 503, json: { detail: "Service unavailable" } });
        // loading: hold the read; the page must say it is loading meanwhile
      });
    }
    const crashed = [];
    for (const to of EVERY_PAGE) {
      await page.goto(`${url}/${to}`);
      await page.reload();
      const main = page.locator("#main-content");
      if (state === "loading") {
        await main.getByText(/Loading|Checking/).first().waitFor({ timeout: 5000 }).catch(() => crashed.push(`${to}: no loading status`));
      } else if (state === "failed") {
        await main.getByRole("alert").first().waitFor({ timeout: 5000 }).catch(() => crashed.push(`${to}: no error shown`));
      } else {
        await page.getByRole("heading", { level: 1 }).first().waitFor({ timeout: 5000 }).catch(() => crashed.push(`${to}: no heading`));
      }
      if (await page.getByText("This page could not be displayed").count()) {
        crashed.push(`${to}: crashed: ${await page.locator("#main-content .error, main .error").first().textContent().catch(() => "")}`);
      }
    }
    errors.length = 0;
    assert.deepEqual(crashed, []);
  });
}

// P5.3a (#641): the field's pages on a 390 px phone are rows and single-column forms, with every control a 44 px
// tap target and nothing wider than the screen: My work, the job and the case, where its step is worked.
test("My work, the job and the case (where a step is worked) fit a 390 px phone with 44 px targets (#641)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const source = { id: 7, type: "sap_notification", key: "k-1", title: "Pump P-101 vibration", source: "sap", state: "open",
    first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z", joined_to: null, subjects: [], label: "SAP notification",
    finding: FINDINGS.sap_notification };
  const job = { ...source, priority: null, unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null,
    raised_count: 1, due: "2026-11-12T12:00:00Z", task_id: null, task_name: null,
    assets: [{ fuzer_id: "fz-p-101", label: "P-101 export pump", kind: "pump", lat: 1, lon: 2 }], checklist: [], sources: [],
    history: [], field: [{ at: "2026-11-12T06:00:00Z", by: "fred", status: "on_site", note: null }], queued: false,
    sent: { reason: "Check the drive-end bearing", by: "ines", at: "2026-11-12T05:50:00Z" } };
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }));
  const row = { ...demoTask.task, type: "upset", title: demoTask.item.title, subjects: [], bulk: [], priority: 2, escalated_at: null,
    error: null, created_at: "2026-11-12T05:00:00Z", overdue: false, claimed_by: null };
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["engineer"],
    mine: [{ ...row, item_id: 8, assignee: "fred", due_at: "2026-11-12T12:00:00Z" }],
    queue: [{ ...row, item_id: 9, task_id: 43, title: "Another case in the queue", due_at: null }],
    counts: { mine: { total: 1 }, queue: { total: 1 } } } }));
  await page.route("**/work/tasks/42", (route) => route.fulfill({ json: { ...demoTask, sources: [source] } }));
  await page.route("**/work/items/7", (route) => route.fulfill({ json: { ...demoCase(),
    sources: [source], due: null, closed_at: null, created_at: "2026-11-12T05:00:00Z" } }));
  await page.setViewportSize({ width: 390, height: 844 });
  const small = async (path, ready) => {
    await page.goto(`${url}/#${path}`);
    await page.getByRole("heading", { name: ready }).first().waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${path} fits 390 px`);
    return page.evaluate(() => [...document.querySelectorAll("#main-content button, #main-content input:not([type=hidden]), "
      + "#main-content select, #main-content textarea, #main-content a.ui-button")]
      .filter((el) => el.offsetParent !== null)
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.height < 44 || r.width < 44)
      .map(({ el, r }) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "").trim().slice(0, 30)}" ${Math.round(r.width)}x${Math.round(r.height)}`));
  };
  const found = {
    "My work": await small("/inbox", "Pump P-101 vibration"),
    case: await small("/cases/7", "Loaded shared case"),
  };
  assert.deepEqual(found, { "My work": [], case: [] });
});

// P5.3b (#642): Done with a reading and a photo from the phone; the IOC's "From the field" box shows both.
test("a reading and a photo taken on the phone reach the IOC's From the field box (#642)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const job = { id: 7, type: "leak", key: "k", title: "Leak at P-101", source: "walk", state: "open", first_seen: "2026-11-12T05:00:00Z",
    last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak", finding: FINDINGS.scada_alarm, priority: null,
    unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null, raised_count: 1, due: null, task_id: null,
    task_name: null, assets: [], checklist: [], sources: [], history: [], field: [], queued: false,
    sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } };
  const sent = [];
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }));
  await page.route("**/exceptions/7/report", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: job }); });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job").first();
  await card.getByRole("button", { name: "Reading or photo" }).click();
  await card.getByLabel("What was read").fill("Gland temperature");
  await card.getByLabel("Reading", { exact: true }).fill("72.5");
  await card.getByLabel("Unit").fill("°C");
  await card.locator('input[type="file"]').setInputFiles({ name: "gland.png", mimeType: "image/png", buffer: PNG });
  await card.getByRole("img", { name: "Photo 1 to send" }).waitFor();
  await card.getByRole("button", { name: "Done", exact: true }).click();
  for (let i = 0; i < 50 && !sent.length; i++) await page.waitForTimeout(50);
  assert.equal(sent[0].status, "done");
  assert.deepEqual(sent[0].reading, { value: 72.5, unit: "°C", what: "Gland temperature" });
  assert.equal(sent[0].photos.length, 1);
  assert.match(sent[0].photos[0], /^data:image\/jpeg;base64,/);  // shrunk on the phone

  const said = { id: 99, kind: "commented", actor: "fred", element: null, at: "2026-11-12T06:00:00Z",
    data: { text: "Field: Done: gland repacked (Gland temperature 72.5 °C; 1 photo)",
      attachments: [{ kind: "photo", exception_id: 7, photo_id: 3 }] } };
  await page.route("**/work/tasks/42", (route) => route.fulfill({ json: { ...demoTask,
    evidence: { ...demoTask.evidence, comments: [said] } } }));
  await page.route("**/work/items/7", (route) => route.fulfill({ json: { ...demoCase(), sources: [] } }));
  await page.route("**/exceptions/7/photos/3", (route) => route.fulfill({ body: PNG, contentType: "image/png" }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/inbox/task/42`);
  const box = page.locator(".from-field");
  await box.getByText("Done: gland repacked (Gland temperature 72.5 °C; 1 photo)").waitFor();
  await box.getByRole("img", { name: "Photo from the field" }).waitFor();
});

// P5.3c (#643): without signal the jobs still read from the phone, a report waits in the outbox, and it is sent
// once, with the time it was made, when the signal returns.
test("a report made without signal waits on the phone and is sent once with its time when signal returns (#643)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  let online = true;
  const posts = [];
  const job = { id: 7, type: "leak", key: "k", title: "Leak at P-101", source: "walk", state: "open", first_seen: "2026-11-12T05:00:00Z",
    last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak", finding: FINDINGS.scada_alarm, priority: null,
    unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null, raised_count: 1, due: null, task_id: null,
    task_name: null, assets: [{ fuzer_id: "fz-p-101", label: "P-101 export pump", kind: "pump" }], checklist: [], sources: [],
    history: [], field: [], queued: false, sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } };
  const live = (json) => (route) => (online ? route.fulfill({ json }) : route.abort("internetdisconnected"));
  await page.route("**/exceptions/field?*", live({ person: "fred", jobs: [job], coming_up: [] }));
  await page.route("**/work/inbox?*", live({ person: "fred", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } }));
  await page.route("**/exceptions/7/report", (route) => {
    if (!online) return route.abort("internetdisconnected");
    posts.push({ ...route.request().postDataJSON(), received: Date.now() });
    return route.fulfill({ json: job });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  await page.locator(".field-job").getByText("Look at the gland").waitFor();  // seen once with signal: kept

  online = false;
  await page.reload();
  await page.getByText("No signal: these are your jobs as kept on this phone", { exact: false }).waitFor();
  const card = page.locator(".field-job").first();
  await card.getByText("Look at the gland").waitFor();
  await card.getByRole("button", { name: "Details" }).click();
  await card.getByText("P-101 export pump").waitFor();
  const before = Date.now();
  await card.getByLabel(/Note on this job/).fill("Gland weeping, 12 drips a minute");
  await card.getByRole("button", { name: "Add note", exact: true }).click();
  await card.getByText("No signal: kept on this phone", { exact: false }).waitFor();
  await page.getByRole("heading", { name: "1 report waiting to send" }).waitFor();
  assert.equal(posts.length, 0);
  await page.waitForTimeout(1500);  // still no signal

  online = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByRole("heading", { name: "1 report waiting to send" }).waitFor({ state: "detached" });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));  // a second nudge sends nothing more
  await page.waitForTimeout(200);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].note, "Gland weeping, 12 drips a minute");
  assert.ok(posts[0].client_id, "carries its id, so a resend is applied once");
  const made = Date.parse(posts[0].at);
  assert.ok(made >= before - 1000 && made <= posts[0].received - 1000, "keeps the time it was made, not when it was sent");
});

// P5.17a (#1090): the outbox is IndexedDB, so a shift of reports with photos fits on the phone; what P5.3c kept in
// localStorage moves across; and the app's one sender sends from whichever page is open, once, even with two tabs.
test("P5.17a Ten reports with four photos each wait on the phone and are sent once from any page, old outbox included", async () => {
  await page.addInitScript(() => {
    localStorage.setItem("fuzer.reviewer", "fred");
    if (!sessionStorage.getItem("seeded")) {  // the outbox an earlier version kept, once
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("fuzer.field.outbox", JSON.stringify([{ client_id: "legacy-1", exception_id: 7, by: "fred",
        status: "note", note: "Kept by the old outbox", at: "2026-11-12T06:00:00.000Z" }]));
    }
  });
  let reachable = false;
  const posts = [];
  const job = { id: 7, type: "leak", key: "k", title: "Leak at P-101", source: "walk", state: "open", first_seen: "2026-11-12T05:00:00Z",
    last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak", finding: FINDINGS.scada_alarm, priority: null,
    unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null, raised_count: 1, due: null, task_id: null,
    task_name: null, assets: [{ fuzer_id: "fz-p-101", label: "P-101 export pump", kind: "pump" }], checklist: [], sources: [],
    history: [], field: [], queued: false, sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } };
  const serve = async (p) => {
    await p.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }));
    await p.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
    await p.route("**/exceptions/7/report", (route) => {
      if (!reachable) return route.abort("internetdisconnected");
      posts.push(route.request().postDataJSON());
      return route.fulfill({ json: job });
    });
  };
  await serve(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job").first();
  await card.getByText("Look at the gland").waitFor();
  // The old outbox moved into the store, and out of localStorage.
  await page.getByRole("heading", { name: "1 report waiting to send" }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("fuzer.field.outbox")), null);

  // A phone photo: noise, so it stays large after shrinking (several hundred kB each, far past localStorage's 5 MB).
  const photo = Buffer.from(await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 1600; c.height = 1200;
    const g = c.getContext("2d");
    const img = g.createImageData(c.width, c.height);
    for (let i = 0; i < img.data.length; i++) img.data[i] = (i % 4 === 3) ? 255 : Math.random() * 255;
    g.putImageData(img, 0, 0);
    return c.toDataURL("image/jpeg", 0.95).split(",")[1];
  }), "base64");
  const files = [1, 2, 3, 4].map((n) => ({ name: `gland-${n}.jpg`, mimeType: "image/jpeg", buffer: photo }));
  for (let n = 1; n <= 10; n++) {
    await card.getByRole("button", { name: "Reading or photo" }).click();
    await card.locator('input[type="file"]').setInputFiles(files);
    await card.getByText("Photos (4)").waitFor();
    await card.getByLabel(/Note on this job/).fill(`Report ${n}`);
    await card.getByRole("button", { name: "Add note", exact: true }).click();
    await page.getByRole("heading", { name: `${n + 1} reports waiting to send` }).waitFor();
  }
  assert.equal(posts.length, 0);

  // Away from My work, with a second tab open too: the signal returns and each report is sent once.
  await page.evaluate(() => { location.hash = "#/"; });
  const other = await context.newPage();
  other.on("pageerror", (error) => errors.push(error.message));
  await other.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.(svg|png)$/.test(path)) return route.continue();
    return route.fulfill({ json: path === "/auth/me" ? { mode: "local", configured: true, user: null } : [] });
  });
  await serve(other);
  await other.goto(`${url}/#/`);
  reachable = true;
  await Promise.all([page, other].map((p) => p.evaluate(() => window.dispatchEvent(new Event("online")))));
  for (let i = 0; posts.length < 11 && i < 200; i++) await page.waitForTimeout(100);
  await page.waitForTimeout(500);
  assert.equal(posts.length, 11);
  assert.equal(new Set(posts.map((p) => p.client_id)).size, 11, "each report once");
  assert.equal(posts[0].client_id, "legacy-1", "oldest first");
  assert.equal(posts[0].at, "2026-11-12T06:00:00.000Z", "keeps the time it was made");
  for (const p of posts.slice(1)) {
    assert.equal(p.photos.length, 4);
    assert.ok(p.photos.every((x) => x.startsWith("data:image/jpeg;base64,")), "photos go as the report API takes them");
  }
  assert.ok(posts.reduce((n, p) => n + (p.photos ?? []).join("").length, 0) > 5_000_000, "more than localStorage could hold");
  assert.deepEqual(posts.slice(1).map((p) => p.note), Array.from({ length: 10 }, (_, i) => `Report ${i + 1}`));
});

// P5.17b (#1091): the top bar says when there is no signal and since when, and what waits to send, on every page; a
// report on the phone shows on its job as waiting, and taking a job from a queue needs signal.
test("P5.17b The top bar shows no signal and what waits to send on every page, and Take it needs signal", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  let reachable = true;
  const posts = [];
  const base = { type: "leak", source: "walk", state: "open", first_seen: "2026-11-12T05:00:00Z", last_seen: "2026-11-12T05:00:00Z",
    joined_to: null, subjects: [], label: "Leak", finding: FINDINGS.scada_alarm, priority: null, unmatched: [], case_state: "open",
    raised_count: 1, due: null, task_id: null, task_name: null, assets: [], checklist: [], sources: [], history: [], field: [] };
  const mine = { ...base, id: 7, key: "a", title: "Leak at P-101", item_id: 7, assignee: "fred", role: null, queued: false,
    sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } };
  const queued = { ...base, id: 8, key: "b", title: "Drip at V-200", item_id: 8, assignee: null, role: "operator", queued: true, sent: null };
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (reachable || path.startsWith("/assets/") || path === "/" || /\.(svg|png)$/.test(path)) return route.fallback();
    return route.abort("internetdisconnected");
  });
  const live = (json) => (route) => (reachable ? route.fulfill({ json }) : route.abort("internetdisconnected"));
  await page.route("**/exceptions/field?*", live({ person: "fred", jobs: [mine, queued], coming_up: [] }));
  await page.route("**/work/inbox?*", live({ person: "fred", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } }));
  await page.route("**/exceptions/7/report", (route) => {
    if (!reachable) return route.abort("internetdisconnected");
    posts.push(route.request().postDataJSON());
    return route.fulfill({ json: mine });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const status = page.locator(".topbar .sync-status");
  const card = page.locator(".field-job").filter({ hasText: "Leak at P-101" });
  await card.getByText("Look at the gland").waitFor();
  assert.equal(await status.count(), 0, "quiet while live with nothing waiting");

  reachable = false;
  await page.reload();
  await card.getByText("Look at the gland").waitFor();
  await status.filter({ hasText: /^No signal since \d/ }).waitFor();
  const take = page.locator(".field-job").filter({ hasText: "Drip at V-200" });
  assert.equal(await take.getByRole("button", { name: "Take it" }).isDisabled(), true);
  await take.getByText("Needs signal", { exact: false }).waitFor();

  await card.getByLabel(/Note on this job/).fill("Gland weeping");
  await card.getByRole("button", { name: "Add note", exact: true }).click();
  await card.getByText("Note waiting to send").waitFor();
  await status.filter({ hasText: "· 1 waiting" }).waitFor();

  // Elsewhere in the app the top bar still says so, and opens My work.
  await page.evaluate(() => { location.hash = "#/"; });
  await status.filter({ hasText: "· 1 waiting" }).waitFor();

  reachable = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await status.waitFor({ state: "detached" });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].note, "Gland weeping");
});

// #1069: an asset's overview cards (status, work here, what it is) answered in any order and each drawn as it came,
// so a later one pushed the others down (CLS 0.09 to 0.12 live). The page reads them together and draws them at once.
test("an asset's overview opens in place: its cards draw together, not as each answers (#1069)", async () => {
  await page.addInitScript(() => { window.__cls = 0; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__cls += e.value; })
    .observe({ type: "layout-shift", buffered: true }); });
  const id = "fz-equipment-k2200";
  const ent = { fuzer_id: id, kind: "equipment", label: "20-K-2200B gas compressor", golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} };
  const row = (n) => ({ id: n, type: "machine_health", key: `k${n}`, title: `High vibration ${n}`, source: "screen", state: "open",
    first_seen: "2026-11-12T05:00:00Z", last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [id], item_id: null, planned: false,
    assignee: null, role: null });
  const profile = { location: [{ id: "fz-area-1", label: "OKAN-20", description: "Gas compression" }], manufacturer: "Siemens",
    model: "SGT-400", serial: "S-1", installed: null, position: null, equipment_class: null, equipment_model: null, criticality: "A", manuals: [] };
  const late = (json, ms) => (route) => setTimeout(() => route.fulfill({ json }).catch(() => {}), ms);
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/entities/${id}`) return route.fulfill({ json: ent });
    if (path === `/entities/${id}/profile`) return late(profile, 200)(route);
    if (path === `/entities/${id}/drawings`) return late({ highlight: [], drawings: [] }, 200)(route);
    if (path === `/entities/${id}/map`) return route.fulfill({ json: { type: "FeatureCollection", features: [], focus: id } });
    if (path === "/exceptions") return late([row(1), row(2), row(3)], 900)(route);
    if (path === "/plan") return late([], 900)(route);
    return route.fallback();
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/e/${id}`);
  await page.getByText("High vibration 3", { exact: true }).waitFor();
  await page.getByText("SGT-400", { exact: false }).waitFor();
  await page.waitForTimeout(500);
  const cls = await page.evaluate(() => window.__cls);
  assert.ok(cls < 0.01, `the overview moved as it loaded: CLS ${cls.toFixed(3)}`);
});

// P5.17c (#1092): with signal, the jobs' assets, their drawings and documents are kept on the phone; without it the
// asset's page, its document list and its drawing open from the phone, labelled, and a page not kept says so.
test("P5.17c A job's asset page, documents and drawing open without signal, and an unkept page says so", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  let reachable = true;
  const id = "fz-equipment-p101", pid = "fz-doc-pid1", manual = "fz-doc-man1";
  const job = { id: 7, type: "leak", key: "a", title: "Leak at P-101", source: "walk", state: "open", first_seen: "2026-11-12T05:00:00Z",
    last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak", finding: FINDINGS.scada_alarm, priority: null,
    unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null, raised_count: 1, due: null, task_id: null,
    task_name: null, assets: [{ fuzer_id: id, label: "P-101 export pump", kind: "equipment" }], checklist: [], sources: [],
    history: [], field: [], queued: false, sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } };
  const ent = (fuzer_id, kind, label) => ({ fuzer_id, kind, label, golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} });
  const answers = {
    "/exceptions/field": { person: "fred", jobs: [job], coming_up: [] },
    "/work/inbox": { person: "fred", roles: ["operator"], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } },
    [`/entities/${id}`]: ent(id, "equipment", "P-101 export pump"),
    [`/entities/${id}/drawings`]: { highlight: [id], drawings: [{ id: pid, label: "OKAN-10-PID-001", title: "Export pumps" }] },
    [`/entities/${id}/documents`]: [{ id: manual, label: "P-101 pump manual", title: "Pump manual", doc_type: "manual", revision: null, why: "names P-101" }],
    [`/documents/${pid}/drawing`]: { sheet: "OKAN-10-PID-001", title: "Export pumps", image: `/documents/${pid}/image`, width: 40, height: 30,
      marks: [], offpage: [], tables: [] },
    [`/entities/${manual}`]: ent(manual, "document", "P-101 pump manual"),
  };
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.svg$/.test(path) || path === "/favicon.png") return route.fallback();
    if (!reachable) return route.abort("internetdisconnected");
    if (path === `/documents/${pid}/image`) return route.fulfill({ body: PNG, contentType: "image/png" });
    if (path in answers) return route.fulfill({ json: answers[path] });
    return route.fallback();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  await page.locator(".field-job").getByText("Look at the gland").waitFor();
  // The pack is read in the background: wait until the drawing's sheet is kept.
  const keptKeys = () => page.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open("fuzer-field"); r.onsuccess = () => ok(r.result); });
    return new Promise((ok) => { const r = db.transaction("kept").objectStore("kept").getAllKeys(); r.onsuccess = () => ok(r.result.map(String)); });
  });
  for (let i = 0; !(await keptKeys()).some((k) => k.startsWith("warm:")) && i < 150; i++) await page.waitForTimeout(100);
  const kept = await keptKeys();
  for (const path of [`/entities/${id}`, `/entities/${id}/status`, `/documents/${pid}/drawing`, `/documents/${pid}/image`,
    `/entities/${id}/trend-spec?hours_before=48&hours_after=24`]) assert.ok(kept.some((k) => k.endsWith(path)), `kept ${path}`);

  reachable = false;
  await page.locator(".field-job").getByRole("button", { name: "Details" }).click();
  await page.locator(".field-job").getByRole("link", { name: "P-101 export pump" }).click();
  await page.locator("h1", { hasText: "P-101 export pump" }).waitFor();
  await page.getByText("No signal: kept on this phone", { exact: false }).waitFor();
  await page.evaluate((id) => { location.hash = `#/e/${id}?tab=documents`; }, id);
  await page.getByRole("link", { name: "Pump manual" }).waitFor();
  const sheet = page.locator(".sheet-thumb img").first();
  await sheet.waitFor();
  await page.waitForFunction(() => { const img = document.querySelector(".sheet-thumb img"); return img?.complete && img.naturalWidth > 0; });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll at 390 px");

  // An asset no job points at was never kept: the page says so and goes back to the jobs.
  await page.evaluate(() => { location.hash = "#/e/fz-equipment-elsewhere"; });
  await page.getByText("This page isn't kept on this phone", { exact: false }).waitFor();
  await page.getByRole("link", { name: "Back to My work" }).waitFor();
});

// #1069: the pack is the person's own jobs, at most ten assets, read after the page has drawn. A person holding every
// queue (the demo's accounts) read drawings and documents for 113 assets on each visit, and My work never went idle.
test("the field pack keeps only the person's own jobs, at most ten assets, after My work has drawn (#1069)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const job = (n, queued) => ({ id: n, type: "leak", key: `k${n}`, title: `Job ${n}`, source: "walk", state: "open",
    first_seen: "2026-11-12T05:00:00Z", last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak",
    finding: FINDINGS.scada_alarm, priority: null, unmatched: [], item_id: n, case_state: "open", assignee: queued ? null : "fred",
    role: queued ? "operator" : null, raised_count: 1, due: null, task_id: null, task_name: null,
    assets: [{ fuzer_id: `fz-equipment-${n}`, label: `Asset ${n}`, kind: "equipment" }], checklist: [], sources: [], history: [],
    field: [], queued, sent: null });
  const jobs = [...Array.from({ length: 14 }, (_, i) => job(i + 1, false)), ...Array.from({ length: 20 }, (_, i) => job(i + 101, true))];
  const asked = [];
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.svg$/.test(path) || path === "/favicon.png") return route.fallback();
    const m = path.match(/^\/entities\/([^/]+)\/drawings$/);
    if (m) asked.push({ id: m[1], at: Date.now() });
    if (path === "/exceptions/field") return route.fulfill({ json: { person: "fred", jobs, coming_up: [] } });
    if (path === "/work/inbox") return route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } });
    if (m) return route.fulfill({ json: { highlight: [], drawings: [] } });
    return route.fallback();
  });
  await page.goto(`${url}/#/inbox`);
  await page.locator(".field-job").first().waitFor();
  const drawn = Date.now();
  const keptKeys = () => page.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open("fuzer-field"); r.onsuccess = () => ok(r.result); });
    return new Promise((ok) => { const r = db.transaction("kept").objectStore("kept").getAllKeys(); r.onsuccess = () => ok(r.result.map(String)); });
  });
  for (let i = 0; !(await keptKeys()).some((k) => k.startsWith("warm:")) && i < 150; i++) await page.waitForTimeout(100);
  const ids = asked.map((a) => a.id);
  assert.equal(new Set(ids).size, 10, `ten assets read ahead, got ${ids.length}`);
  assert.ok(ids.every((id) => !/-1\d\d$/.test(id)), "no asset of a job waiting unclaimed in a queue");
  assert.ok(asked.every((a) => a.at - drawn >= 1000), "read after the page has drawn");
});

// P5.17d (#1093): this shift's rounds are kept on the phone, every point can be taken without signal, a reading
// outside its limits says so at once, and each take reaches the server once, with its time, when signal returns.
test("P5.17d A round is walked without signal and each take arrives once with its time", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "olu"));
  let reachable = true;
  const posts = [];
  const run = { id: 3, round: "Compression rounds", area: "B1", shift_start: "2026-11-14T06:00:00Z", shift_end: "2099-11-14T18:00:00Z",
    role: "operator", points: 2, taken: 0, found: 0, state: "open" };
  const point = (id, what, kind, over = {}) => ({ id, point_id: id, asset: "fz-k1", asset_label: "B1-K-2001", round: run.round,
    area: "B1", what, kind, unit: null, low: null, high: null, taken: null, ...over });
  const detail = { ...run, points: [point("R-1", "Lube oil pressure", "reading", { unit: "barg", low: 3, high: 5.5 }),
    point("R-2", "Seal gas panel", "check")] };
  const answers = {
    "/exceptions/field": { person: "olu", jobs: [], coming_up: [] },
    "/work/inbox": { person: "olu", roles: ["operator"], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } },
    "/rounds": [run], "/rounds/3": detail,
  };
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.(svg|png)$/.test(path)) return route.fallback();
    if (!reachable) return route.abort("internetdisconnected");
    if (path === "/rounds/3/readings") {
      posts.push(route.request().postDataJSON());
      return route.fulfill({ json: { ...detail.points[0], exception: null } });
    }
    if (path in answers) return route.fulfill({ json: answers[path] });
    return route.fallback();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  await page.getByRole("heading", { name: /Rounds this shift/ }).waitFor();
  const keptKeys = () => page.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open("fuzer-field"); r.onsuccess = () => ok(r.result); });
    return new Promise((ok) => { const r = db.transaction("kept").objectStore("kept").getAllKeys(); r.onsuccess = () => ok(r.result.map(String)); });
  });
  for (let i = 0; !(await keptKeys()).some((k) => k.endsWith("/rounds/3")) && i < 100; i++) await page.waitForTimeout(100);

  reachable = false;
  await page.reload();
  await page.getByText("No signal: these are your jobs as kept on this phone", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Compression rounds (B1)" }).click();
  const before = Date.now();
  await page.getByLabel("Reading for Lube oil pressure on B1-K-2001").fill("2.1");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("2.1 barg · on this phone").waitFor();
  await page.getByText("outside 3 to 5.5 barg, goes to the IOC when sent", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Passed", exact: true }).click();
  await page.getByText("Passed · on this phone").waitFor();
  await page.getByText("2 of 2 taken").waitFor();
  await page.getByText("2 on this phone").waitFor();
  assert.equal(posts.length, 0);

  reachable = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  for (let i = 0; posts.length < 2 && i < 100; i++) await page.waitForTimeout(100);
  await page.waitForTimeout(300);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts.map((p) => [p.point, p.value ?? null, p.passed ?? null]), [["R-1", 2.1, null], ["R-2", null, true]]);
  assert.ok(posts.every((p) => p.client_id && Date.parse(p.at) >= before - 1000), "each with its id and the time it was taken");
  const rounds = page.locator('section[aria-labelledby="rounds-this-shift"]');
  await rounds.getByText("on this phone", { exact: false }).first().waitFor({ state: "detached" });
});

// P5.17e (#1094): a task step opened with signal is kept; closed out without it, it waits on the phone (shown as
// waiting, not done) and reaches the server once, with its id and time, when the signal returns.
test("P5.17e A task step closed out without signal waits on the phone and is completed once when signal returns", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  let reachable = true;
  const posts = [];
  const view = { ...demoTask, task: { ...demoTask.task, assignee: "fred", role: "operator", name: "Check the gland" } };
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.(svg|png)$/.test(path)) return route.fallback();
    if (!reachable) return route.abort("internetdisconnected");
    if (path === "/work/tasks/42/complete") {
      posts.push(route.request().postDataJSON());
      return route.fulfill({ json: { process_state: "running" } });
    }
    if (path === "/work/tasks/42") return route.fulfill({ json: view });
    if (path === "/work/items/7") return route.fulfill({ json: { ...demoCase() } });
    return route.fallback();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox/task/42`);  // the step's old address opens its case, where the step is worked
  await page.waitForURL(/#\/cases\/7$/);
  await page.getByPlaceholder("Note").waitFor();
  await page.waitForTimeout(300);  // kept as it was answered

  reachable = false;
  await page.reload();
  await page.getByRole("heading", { name: "Loaded shared case", exact: true }).waitFor();
  const before = Date.now();
  await page.getByPlaceholder("Note").fill("Gland repacked, no weep");
  await page.getByRole("button", { name: "Complete", exact: true }).click();
  await page.getByText("Done on this phone, waiting to send", { exact: false }).waitFor();
  assert.equal(posts.length, 0);

  reachable = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  for (let i = 0; !posts.length && i < 100; i++) await page.waitForTimeout(100);
  await page.waitForTimeout(300);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].data, { review_note: "Gland repacked, no weep" });
  assert.ok(posts[0].client_id && Date.parse(posts[0].at) >= before - 1000, "with its id and the time it was done");
});

// P5.17f (#1095): a report the server refuses when the signal returns is never lost: it stays on the phone with the
// reason and can go on as a note; a lapsed session holds the outbox, and it sends after signing in again.
test("P5.17f A refused report stays on the phone and goes as a note; a lapsed session holds the outbox", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  let reachable = true, answer = "ok";
  const posts = [];
  const job = { id: 7, type: "leak", key: "a", title: "Leak at P-101", source: "walk", state: "open", first_seen: "2026-11-12T05:00:00Z",
    last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak", finding: FINDINGS.scada_alarm, priority: null,
    unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null, raised_count: 1, due: null, task_id: null,
    task_name: null, assets: [], checklist: [], sources: [], history: [], field: [], queued: false,
    sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } };
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.(svg|png)$/.test(path)) return route.fallback();
    if (!reachable) return route.abort("internetdisconnected");
    if (path === "/exceptions/7/report") {
      const body = route.request().postDataJSON();
      posts.push({ ...body, answer });
      if (answer === "refuse" && body.status === "on_site") return route.fulfill({ status: 400, json: { detail: "This job needs a valid permit. Say why it starts anyway." } });
      if (answer === "expired") return route.fulfill({ status: 401, json: { detail: "Sign in again" } });
      return route.fulfill({ json: job });
    }
    if (path === "/exceptions/field") return route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } });
    if (path === "/work/inbox") return route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } });
    return route.fallback();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job").first();
  await card.getByText("Look at the gland").waitFor();

  // Without signal: On site with a note. Back in signal, the server refuses it.
  reachable = false;
  await card.getByLabel(/Note on this job/).fill("Gland weeping, 12 drips a minute");
  await card.getByRole("button", { name: "On site", exact: true }).click();
  await page.getByRole("heading", { name: "1 report waiting to send" }).waitFor();
  answer = "refuse";
  reachable = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const outbox = page.locator(".field-outbox");
  await outbox.getByText("Not accepted: This job needs a valid permit", { exact: false }).waitFor();
  await outbox.getByText("On site: Gland weeping, 12 drips a minute", { exact: false }).waitFor();
  await page.locator(".topbar .sync-status").filter({ hasText: "1 not accepted" }).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(300);
  assert.equal(posts.length, 1, "a refused report is not sent again by itself");

  // The operator sends it on as a note: the IOC gets what was seen, and the card clears.
  await outbox.getByRole("button", { name: "Send as a note" }).click();
  await outbox.waitFor({ state: "detached" });
  assert.equal(posts.length, 2);
  assert.equal(posts[1].status, "note");
  assert.match(posts[1].note, /Gland weeping, 12 drips a minute.*not accepted: This job needs a valid permit/);

  // A report made offline meets a lapsed session: nothing is dropped, and it goes once signed in again.
  reachable = false;
  await card.getByLabel(/Note on this job/).fill("Gland still weeping");
  await card.getByRole("button", { name: "Add note", exact: true }).click();
  await page.getByRole("heading", { name: "1 report waiting to send" }).waitFor();
  answer = "expired";
  reachable = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  for (let i = 0; posts.length < 3 && i < 100; i++) await page.waitForTimeout(100);
  await page.getByRole("heading", { name: "Your session has ended" }).waitFor();
  answer = "ok";
  await page.reload();  // signed in again
  for (let i = 0; posts.length < 4 && i < 100; i++) await page.waitForTimeout(100);
  assert.equal(posts.length, 4);
  assert.equal(posts[3].note, "Gland still weeping");
  assert.equal(posts[3].client_id, posts[2].client_id, "the same report, held and sent once signed in");
});

// P5.17g (#1096): field mode, chosen on the phone, makes every target at least 56 px with room between, text 7:1 or
// better in light and dark, a job's report buttons in reach at the bottom, and it is remembered on a cold launch.
test("P5.17g Field mode: 56 px targets, 7:1 text, a job's actions in thumb reach, remembered on the phone", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const job = { id: 7, type: "leak", key: "a", title: "Leak at P-101", source: "walk", state: "open", first_seen: "2026-11-12T05:00:00Z",
    last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak", finding: FINDINGS.scada_alarm, priority: null,
    unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null, raised_count: 1, due: null, task_id: null,
    task_name: null, assets: [{ fuzer_id: "fz-p-101", label: "P-101 export pump", kind: "pump" }], checklist: [], sources: [],
    history: [], field: [], queued: false, sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } };
  const run = { id: 3, round: "Compression rounds", area: "B1", shift_start: "2026-11-14T06:00:00Z", shift_end: "2099-11-14T18:00:00Z",
    role: "operator", points: 1, taken: 0, found: 0, state: "open" };
  const detail = { ...run, points: [{ id: "R-2", point_id: "R-2", asset: null, asset_label: "B1-K-2001", round: run.round, area: "B1",
    what: "Seal gas panel", kind: "check", unit: null, low: null, high: null, taken: null }] };
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }));
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
  await page.route("**/rounds", (route) => route.fulfill({ json: [run] }));
  await page.route("**/rounds/3", (route) => route.fulfill({ json: detail }));
  await page.route("**/work/tasks/42", (route) => route.fulfill({ json: { ...demoTask, task: { ...demoTask.task, assignee: "fred" } } }));
  await page.route("**/work/items/7", (route) => route.fulfill({ json: { ...demoCase() } }));
  await page.route("**/entities/fz-p-101/map", (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/entities/fz-p-101", (route) => route.fulfill({ json: { fuzer_id: "fz-p-101", kind: "equipment",
    label: "P-101 export pump", golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.setViewportSize({ width: 390, height: 844 });

  // Chosen once in Settings, on this device.
  await page.goto(`${url}/#/settings`);
  await page.getByLabel(/Field mode/).check();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("field-mode")), true);

  const small = () => page.evaluate(() => [...document.querySelectorAll(
    "main .ui-button, main .ui-input, main textarea, .bottombar > a, .bottombar > .menu-button")]
    .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden")
    .map((el) => [el.textContent.trim().slice(0, 30) || el.getAttribute("aria-label"), Math.round(el.getBoundingClientRect().height)])
    .filter(([, h]) => h < 56));
  await page.goto(`${url}/#/inbox`);  // a cold launch: still on
  await page.locator(".field-job").getByText("Look at the gland").waitFor();
  await page.getByRole("button", { name: "Compression rounds (B1)" }).click();
  await page.getByRole("button", { name: "Passed", exact: true }).waitFor();
  assert.deepEqual(await small(), [], "My work, a job and a round: every target 56 px or more");
  const gaps = await page.evaluate(() => [...document.querySelectorAll(".field-actions")].flatMap((row) => {
    const b = [...row.querySelectorAll(".ui-button")].map((x) => x.getBoundingClientRect());
    return b.slice(1).map((r, i) => (Math.abs(r.top - b[i].top) < 2 ? r.left - b[i].right : r.top - b[i].bottom));
  }));
  assert.ok(gaps.length && gaps.every((g) => g >= 8), `8 px between targets: ${gaps}`);

  // The job's Done is in the bottom third of the screen, above the bottom bar, with the job's top on screen, however
  // long the card (its Details and a reading open).
  await page.locator(".field-job").getByRole("button", { name: "Details" }).click();
  await page.locator(".field-job").getByRole("button", { name: "Reading or photo" }).click();
  await page.locator(".field-job").evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 60));
  const done = await page.locator(".field-job").getByRole("button", { name: "Done", exact: true }).boundingBox();
  const bar = await page.locator(".bottombar").boundingBox();
  assert.ok(done.y >= 844 * 2 / 3 && done.y + done.height <= bar.y, `Done at ${done.y}, bar at ${bar.y}`);

  // Text against its background: 7:1 or better, light and dark.
  const contrast = () => page.evaluate(() => {
    const rgb = (c) => c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);
    const lum = (c) => { const [r, g, b] = rgb(c).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const pair = (fg, bg) => { const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x); return (a + 0.05) / (b + 0.05); };
    const card = document.querySelector(".field-job");
    const muted = card.querySelector(".muted");
    const bg = getComputedStyle(card).backgroundColor;
    return Math.min(pair(getComputedStyle(card).color, bg), pair(getComputedStyle(muted).color, bg));
  });
  assert.ok(await contrast() >= 7, `light: ${await contrast()}`);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  assert.ok(await contrast() >= 7, `dark: ${await contrast()}`);
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });

  for (const path of ["/#/inbox/task/42", "/#/e/fz-p-101"]) {
    await page.goto(`${url}${path}`);
    await page.locator("main h1").first().waitFor();
    await page.waitForTimeout(300);
    assert.deepEqual(await small(), [], `${path}: every target 56 px or more`);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
});

// P5.17h (#1097): the field's networks. A job for the tests below: Fred's, with nothing kept yet.
const hJob = () => ({ id: 7, type: "leak", key: "a", title: "Leak at P-101", source: "walk", state: "open",
  first_seen: "2026-11-12T05:00:00Z", last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak",
  finding: FINDINGS.scada_alarm, priority: null, unmatched: [], item_id: 7, case_state: "open", assignee: "fred", role: null,
  raised_count: 1, due: null, task_id: null, task_name: null, assets: [], checklist: [], sources: [], history: [], field: [],
  queued: false, sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } });

// Throttled to a 3G profile (400 ms round trip, 400 kbps down, 100 kbps up), with the connection cut after a report
// left the phone and before its answer came back: the report is sent again and the server applies it once.
test("P5.17h On throttled 3G, a report whose answer was cut off is sent again and applied once", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const job = hJob();
  const applied = new Set(), posts = [];
  let cut = true, inFlight = 0, most = 0;
  // The API is answered here, so it is slowed here to the same profile: a round trip, then the bytes each way.
  const slow = async (route, json) => {
    inFlight += 1; most = Math.max(most, inFlight);
    const up = route.request().postData()?.length ?? 0;
    await new Promise((r) => setTimeout(r, 400 + up / (100_000 / 8) * 1000 + JSON.stringify(json).length / (400_000 / 8) * 1000));
    inFlight -= 1;
  };
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.(svg|png)$/.test(path)) return route.fallback();
    if (path === "/exceptions/7/report") {
      const body = route.request().postDataJSON();
      posts.push(body);
      applied.add(body.client_id);  // the server has it...
      await slow(route, job);
      if (cut) { cut = false; return route.abort("connectionreset"); }  // ...and the answer never arrives
      return route.fulfill({ json: job });
    }
    const json = path === "/exceptions/field" ? { person: "fred", jobs: [job], coming_up: [] }
      : path === "/work/inbox" ? { person: "fred", roles: ["operator"], mine: [], queue: [], counts: { mine: { total: 0 }, queue: { total: 0 } } }
      : null;
    if (!json) return route.fallback();
    await slow(route, json);
    return route.fulfill({ json });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 400, downloadThroughput: 400_000 / 8,
    uploadThroughput: 100_000 / 8 });
  const card = page.locator(".field-job").first();
  await card.getByText("Look at the gland").waitFor({ timeout: 15_000 });

  const photo = Buffer.from(await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 400; c.height = 300;
    const g = c.getContext("2d");
    g.fillStyle = "#357"; g.fillRect(0, 0, 400, 300); g.fillStyle = "#eee"; g.fillRect(50, 50, 120, 80);
    return c.toDataURL("image/jpeg", 0.8).split(",")[1];
  }), "base64");
  await card.getByRole("button", { name: "Reading or photo" }).click();
  await card.locator('input[type="file"]').setInputFiles([{ name: "gland.jpg", mimeType: "image/jpeg", buffer: photo }]);
  await card.getByText("Photos (1)").waitFor();
  await card.getByLabel(/Note on this job/).fill("Gland weeping");
  await card.getByRole("button", { name: "Add note", exact: true }).click();
  // The answer was cut off: the report stays on the phone, then goes again when the app next sends.
  await card.getByText("Note waiting to send").waitFor({ timeout: 15_000 });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await card.getByText("Note waiting to send").waitFor({ state: "detached", timeout: 20_000 });
  assert.equal(posts.length, 2, "sent again after the cut");
  assert.equal(posts[0].client_id, posts[1].client_id, "the same report both times");
  assert.equal(applied.size, 1, "applied once");
  assert.equal(posts[1].photos.length, 1);
  assert.ok(most <= 6, `requests are admitted a few at a time, not all at once (${most} at most)`);
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
});

// Lie-fi: the phone says it is online, but nothing answers. A report waits no more than a minute for an answer, then
// is kept on the phone as made without signal, and the top bar says there is no signal.
test("P5.17h On lie-fi, with the phone online but nothing answering, the report is kept and the top bar says no signal", async () => {
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const job = hJob();
  let liefi = false;
  const posts = [];
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.(svg|png)$/.test(path)) return route.fallback();
    if (liefi) return undefined;  // never answered
    if (path === "/exceptions/7/report") { posts.push(route.request().postDataJSON()); return route.fulfill({ json: job }); }
    if (path === "/exceptions/field") return route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } });
    if (path === "/work/inbox") return route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } });
    return route.fallback();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job").first();
  await card.getByText("Look at the gland").waitFor();

  liefi = true;
  assert.equal(await page.evaluate(() => navigator.onLine), true);
  await card.getByLabel(/Note on this job/).fill("Gland weeping");
  await card.getByRole("button", { name: "Add note", exact: true }).click();
  await page.waitForTimeout(200);
  await page.clock.fastForward(61_000);
  await card.getByText("Note waiting to send").waitFor();
  await page.locator(".topbar .sync-status").filter({ hasText: /^No signal/ }).waitFor();
  assert.equal(posts.length, 0);

  // Answers come back. What was still waiting on the silent connection gives up (a read within 90 s), so the queue
  // is free again, and the next send delivers the report.
  liefi = false;
  await page.clock.fastForward(91_000);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  for (let i = 0; !posts.length && i < 100; i++) await page.waitForTimeout(100);
  await card.getByText("Note waiting to send").waitFor({ state: "detached" });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].note, "Gland weeping");
  await page.locator(".topbar .sync-status").waitFor({ state: "detached" });
});

// iOS can clear an installed app's store. On the next launch the operator is told, the day's work is fetched again,
// and reports that were waiting to send are said to be lost, never silently gone.
test("P5.17h When the phone has cleared the app's store, the operator is told, with the reports lost", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const job = hJob();
  let reachable = true, fetched = 0;
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || path === "/sw.js" || /\.(svg|png)$/.test(path)) return route.fallback();
    if (!reachable) return route.abort("internetdisconnected");
    if (path === "/exceptions/field") { fetched += 1; return route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }); }
    if (path === "/work/inbox") return route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } });
    return route.fallback();
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job").first();
  await card.getByText("Look at the gland").waitFor();
  reachable = false;
  for (const [n, note] of ["Gland weeping", "Gland still weeping"].entries()) {
    await card.getByLabel(/Note on this job/).fill(note);
    await card.getByRole("button", { name: "Add note", exact: true }).click();
    await page.getByRole("heading", { name: n ? "2 reports waiting to send" : "1 report waiting to send" }).waitFor();
  }
  assert.equal(await page.locator(".field-cleared").count(), 0);

  // The phone clears the store while the app is closed (the note of what it held is all that is left).
  await page.goto(`${url}/sw.js`);  // a page of the app's origin where the app isn't running
  await page.evaluate(() => new Promise((ok) => {
    const req = indexedDB.deleteDatabase("fuzer-field");
    req.onsuccess = req.onerror = req.onblocked = () => ok();
  }));
  reachable = true;
  const before = fetched;
  await page.goto(`${url}/#/inbox`);
  const notice = page.locator(".field-cleared");
  // in plain words, only for what was lost (tour F, F11): never "Your offline copy was cleared by the phone"
  await notice.getByText("2 reports made without signal were lost from this phone before they sent: tell the IOC what they said.",
                         { exact: false }).waitFor();
  assert.doesNotMatch(await notice.innerText(), /offline copy/);
  await card.getByText("Look at the gland").waitFor();
  assert.ok(fetched > before, "the day's work is fetched again");
  await notice.getByRole("button", { name: "Got it" }).click();
  await notice.waitFor({ state: "detached" });
  await page.reload();
  await card.getByText("Look at the gland").waitFor();
  await page.waitForTimeout(300);
  assert.equal(await notice.count(), 0, "said once");
});

// A new release arrives while the signal is failing: its page names a script the phone couldn't fetch. The app worker
// doesn't keep that page in place of the one it has every file for, so the next launch without signal still opens.
test("P5.17h A release fetched as the signal drops doesn't strand the installed app without signal", async () => {
  await context.close();
  context = await browser.newContext();
  page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  let offline = false, next = false;
  const job = hJob();
  const fixtures = {
    "/auth/me": { mode: "local", configured: true, user: null },
    "/work/inbox": { person: "fred", roles: ["operator"], mine: [], queue: [], counts: { mine: { total: 1 }, queue: { total: 0 } } },
    "/exceptions/field": { person: "fred", jobs: [job], coming_up: [] },
    "/stats": { facility: "Test facility", pack: "okan", records: 0, entities: {}, edges: 0, open_reviews: {}, rebuild: {} },
    "/demo/config": { enabled: true }, "/jobs/health": { available: false, level: "unknown", summary: "" },
  };
  await context.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (offline) return route.abort("internetdisconnected");
    if (next && path === "/") {  // the new release's page, naming a script the dropping signal never delivers
      const page = await route.fetch();
      return route.fulfill({ response: page, body: (await page.text()).replace(/\/assets\/index-[^"]+\.js/, "/assets/index-next.js") });
    }
    if (path === "/assets/index-next.js") return route.abort("connectionreset");
    if (next && path === "/sw.js") {
      const worker = await route.fetch();
      return route.fulfill({ response: worker, body: `${await worker.text()}\n// the next release\n` });
    }
    if (path.startsWith("/assets/") || path === "/" || path === "/sw.js" || /\.(svg|png|webmanifest)$/.test(path)) return route.continue();
    await route.fulfill({ json: fixtures[path] ?? [] });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
    localStorage.setItem("fuzer.reviewer", "fred");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  await page.getByRole("heading", { name: /Leak at P-101/ }).waitFor();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10_000 });

  // The release: the page is opened again while its new script can't be fetched.
  next = true;
  let asked = false;
  page.on("request", (request) => { if (request.url().endsWith("/assets/index-next.js")) asked = true; });
  await page.reload();
  for (let i = 0; !asked && i < 50; i++) await page.waitForTimeout(100);
  assert.ok(asked, "the new page was served");
  await page.waitForTimeout(500);

  // No signal, and the phone discarded the app: the launch opens the copy kept before, with the kept job.
  offline = true;
  await context.setOffline(true);
  await page.goto(`${url}/`, { waitUntil: "commit" });
  await page.waitForFunction(() => location.hash === "#/inbox");
  await page.getByRole("heading", { name: /Leak at P-101/ }).waitFor();
  await page.getByRole("status").filter({ hasText: "No signal" }).first().waitFor();
});

// P5.1a (#649): an ops lead covering two fields sees one ranked list on Home, overdue first whichever field it is in,
// with what changed since they last looked, and reaches an item in another field in one click from Home.
test("Home ranks an ops lead's work across both fields and opens one in the other field in one click (#649)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ines"));
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "local", configured: true, user: null,
    project: "okan", projects: ["okan", "kestrel"] } }));
  const row = (over) => ({ task_id: 9, item_id: 3, element: "triage", title: "Okan separator level", name: "Triage", type: "upset",
    assignee: null, role: "ops_lead", kind: "user", requires_human: true, due_at: "2099-01-01T00:00:00Z", escalated_at: null,
    error: null, created_at: "2026-11-12T05:00:00Z", overdue: false, claimed_by: null, priority: null, subjects: [],
    process_id: 1, process_key: "upset", bulk: [], ...over });
  const okan = row({});
  const kestrel = row({ task_id: 77, item_id: 21, title: "Kestrel compressor trip", overdue: true, due_at: "2026-11-11T00:00:00Z" });
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "ines", roles: ["ops_lead"], mine: [], queue: [okan],
    counts: { mine: { total: 0 }, queue: { total: 1 } } } }));
  await page.route("**/work/inbox/fields?*", (route) => route.fulfill({ json: [
    { project: "okan", roles: ["ops_lead"], mine: [], queue: [okan] },
    { project: "kestrel", roles: ["ops_lead"], mine: [], queue: [kestrel] },
  ] }));
  const marked = [];
  await page.route("**/work/home?*", (route) => {
    marked.push(new URL(route.request().url()).searchParams.get("mark"));
    return route.fulfill({ json: { person: "ines", seen_at: "2026-11-12T04:00:00Z", since: "2026-11-11T05:00:00Z", changes: [
      { id: 5, item_id: 3, kind: "commented", actor: "fred", at: "2026-11-12T05:30:00Z", data: { text: "gland weeping" },
        title: "Okan separator level", type: "upset", state: "open" }] } });
  });
  await page.route("**/work/tasks/77", (route) => route.fulfill({ json: demoTask }));
  await page.goto(`${url}/#/`);
  const shift = page.getByRole("complementary", { name: "Needs you" });
  await shift.getByRole("button", { name: "Kestrel compressor trip" }).waitFor();
  const titles = await shift.getByRole("list", { name: "My work" }).locator(".feed-title").allInnerTexts();
  assert.deepEqual(titles, ["Kestrel compressor trip", "Okan separator level"]);  // overdue first, whichever field
  await shift.getByText("gland weeping", { exact: false }).waitFor();
  assert.ok(marked.includes("true"));  // this look is the new last look
  // #1358: the changes stay a day (or back to the last look), said so, not "since you last looked"
  await shift.getByRole("heading", { name: /^Changes on your work/ }).getByText("since", { exact: false }).waitFor();
  await shift.getByRole("button", { name: "Kestrel compressor trip" }).click();
  await page.waitForURL(/#\/cases\/21$/);
  assert.equal(await page.evaluate(() => localStorage.getItem("fuzer.project")), "kestrel");
});

// P5.1b (#650): a person watches a case from its page, and changes on what they watch show on Home under Watching,
// apart from their own work and never assigned to them.
test("watching a case shows its changes on Home under Watching, not as assigned work (#650)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  await page.route("**/work/items/7", (route) => route.fulfill({ json: { ...demoCase() } }));
  let watched = [];
  const posts = [];
  await page.route("**/work/watch*", (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      posts.push(body);
      watched = body.on ? [...watched, body.ref] : watched.filter((r) => r !== body.ref);
      return route.fulfill({ json: { person: "fred", ref: body.ref, watching: body.on } });
    }
    return route.fulfill({ json: watched });
  });
  await page.goto(`${url}/#/cases/7`);
  await page.getByRole("button", { name: "Watch", exact: true }).click();
  await page.getByRole("button", { name: "Watching", exact: true }).waitFor();
  assert.deepEqual(posts, [{ person: "fred", ref: "case:7", on: true }]);
  assert.equal(await page.getByRole("button", { name: "Watching", exact: true }).getAttribute("aria-pressed"), "true");

  await page.route("**/work/home?*", (route) => route.fulfill({ json: { person: "fred", seen_at: "2026-11-12T04:00:00Z",
    watching: ["case:7"], changes: [
      { id: 6, item_id: 7, kind: "commented", actor: "pat", at: "2026-11-12T05:30:00Z", data: { text: "parts ordered" },
        title: "Train B vibration", type: "upset", state: "open", watching: true }] } }));
  await page.goto(`${url}/#/`);
  const shift = page.getByRole("complementary", { name: "Needs you" });
  await shift.getByRole("heading", { name: /^Watching/ }).waitFor();
  await shift.getByText("parts ordered", { exact: false }).waitFor();
  await shift.getByText("Nothing new on your work.").waitFor();  // watching is not her own work
});

// P5.1c (#651): an ops lead saves All work's filters as a view for their role, and another ops lead opens it from
// the picker with the same view and filters.
test("a view saved on All work for a role opens for everyone in that role with its filters (#651)", async () => {
  await page.addInitScript(() => { if (!localStorage.getItem("fuzer.reviewer")) localStorage.setItem("fuzer.reviewer", "ines"); });
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ines", roles: ["ops_lead"] },
    { name: "olu", roles: ["ops_lead"] }] }));
  const saved = [];
  const asked = [];
  await page.route("**/work/views*", (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      const v = { id: saved.length + 1, role: body.role, name: body.name, list: body.list, filters: body.filters,
        created_by: body.person, created_at: "2026-11-12T06:00:00Z" };
      saved.push(v);
      return route.fulfill({ json: v });
    }
    asked.push(new URL(route.request().url()).searchParams.get("person"));
    return route.fulfill({ json: saved });
  });
  await page.goto(`${url}/#/list?stage=back&kind=upset`);
  await page.getByRole("button", { name: "Save this view for a role", exact: true }).waitFor();
  // #1358: the box says what was chosen: a preset with a filter on top is still that preset, and no preset is Filtered
  assert.equal(await page.getByLabel("Preset").evaluate((s) => s.selectedOptions[0].text), "Back from the field");
  await page.goto(`${url}/#/list?kind=upset`);
  await page.waitForFunction(() => document.querySelector("select[aria-label='Preset']")?.selectedOptions[0]?.text === "Filtered");
  await page.goto(`${url}/#/list?stage=back&kind=upset`);
  await page.getByRole("button", { name: "Save this view for a role", exact: true }).click();
  await page.getByLabel("View name").fill("Upsets back from the field");
  await page.getByRole("button", { name: "Save for every ops lead", exact: true }).click();
  const picker = page.getByLabel("Preset");
  await picker.getByRole("option", { name: "Upsets back from the field (ops lead)" }).waitFor({ state: "attached" });
  assert.deepEqual(saved.map((v) => [v.role, v.list, v.filters, v.created_by]),
    [["ops_lead", "list", { stage: "back", kind: "upset" }, "ines"]]);
  // A view saved before the list had filters opens the same work.
  saved.push({ id: 2, role: "ops_lead", name: "Old upsets view", list: "back", filters: { type: "upset" }, created_by: "ines",
    created_at: "2026-11-01T06:00:00Z" });

  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "olu"));
  await page.goto(`${url}/#/list`);
  await page.reload();  // a fresh load as the other ops lead
  await page.getByLabel("Preset").selectOption({ label: "Upsets back from the field (ops lead)" });
  await page.waitForURL(/stage=back/);
  assert.match(page.url(), /kind=upset/);
  await page.getByLabel("Preset").selectOption({ label: "Old upsets view (ops lead)" });
  await page.waitForURL(/#\/list\?stage=back&kind=upset$/);
  assert.equal(asked.at(-1), "olu");  // the other ops lead's own picker
});

test("an uncertain measurement role is confirmed or corrected from Review, and stays after rebuilds (P1.4b)", async () => {
  const item = (id, proposed, label) => ({ id, kind: "role", subject: `fz-ts-${id}`, status: "open", label: null, payload: {
    point_id: `fz-ts-${id}`, point: `KRGP:D1.TT400${id}.PV`, description: "Amine Reboiler Temperature", uom: "degC",
    letters: "TT", asset: "fz-tag-1", asset_label: "D1-E-4006", proposed, proposed_label: label, confidence: 0.7,
    basis: ["letters TT: temperature", "units degC: temperature", "on HE: usually outlet temperature"],
    choices: [{ key: "outlet_temperature", label: "Outlet temperature" }, { key: "temperature", label: "Process temperature" },
      { key: "pressure", label: "Process pressure" }] } });
  await page.route("**/review?*", (route) => route.fulfill({ json: [item(6, "outlet_temperature", "Outlet temperature"),
    item(7, "outlet_temperature", "Outlet temperature")] }));
  const sent = {};
  await page.route("**/review/*", (route) => {
    const id = route.request().url().split("/").pop();
    sent[id] = route.request().postDataJSON();
    return route.fulfill({ json: { decided: Number(id) } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/masterdata?tab=questions&kind=role`);
  const first = page.locator(".review", { hasText: "KRGP:D1.TT4006.PV" });
  await first.getByText("on HE: usually outlet temperature").waitFor();
  await first.getByText("70% sure").waitFor();
  assert.equal(await first.getByRole("link", { name: "D1-E-4006" }).count(), 1);
  assert.equal(await first.getByRole("button", { name: "Use this role" }).isDisabled(), true);  // nothing new picked
  await first.getByLabel("Role").selectOption("temperature");
  await first.getByRole("button", { name: "Use this role" }).click();
  await page.getByRole("button", { name: "Confirm decision", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "is process temperature from now on" }).waitFor();
  assert.deepEqual([sent["6"].decision, sent["6"].value], ["choose", "temperature"]);
  const second = page.locator(".review", { hasText: "KRGP:D1.TT4007.PV" });
  await second.getByRole("button", { name: "Confirm outlet temperature" }).click();
  await page.getByRole("button", { name: "Confirm decision", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "is outlet temperature from now on" }).waitFor();
  assert.equal(sent["7"].decision, "accept");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

// P6.1a (#655): closing a case on a phone says what it was in the ISO 14224 terms, pre-filled from the case's words.
test("a case closes out on a phone with what it was, its failure mode, cause and action pre-filled (#655)", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  let item = { ...demoTask.item, state: "open", closed_at: null, processes: [], events: [] };
  await page.route("**/work/items/7", (route) => route.fulfill({ json: item }));
  const vocabulary = {
    dispositions: { real: "A real problem", false_alarm: "False alarm", duplicate: "Duplicate", data_problem: "Data problem" },
    outcomes: { fixed: "Fixed", monitoring: "Being monitored" },
    failure_modes: { VIB: "Vibration", ELP: "External leakage - process medium" },
    mechanisms: { "2.4": "Wear" }, causes: { "1": "Design-related causes", "3": "Failure related to operation / maintenance" },
    activities: { "1": "Replace", "2": "Repair" },
  };
  let record = null;
  const posts = [];
  await page.route("**/work/items/7/closeout", (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON();
      posts.push(body);
      record = { item_id: 7, ...body, mechanism: null, duplicate_of: null, at: "2026-11-12T06:00:00Z" };
      item = { ...item, state: "done", closed_at: "2026-11-12T06:00:00Z" };
      return route.fulfill({ json: record });
    }
    return route.fulfill({ json: { item_id: 7, record, vocabulary, repeats: [],
      suggestion: { from: "words", disposition: "real", failure_mode: "VIB", activity: "1" } } });
  });
  await page.goto(`${url}/#/cases/7`);
  const started = Date.now();
  await page.getByRole("button", { name: "Close out", exact: true }).click();
  // said beside each field it filled, not over the form (#1366): what it was, the failure mode and the action
  await page.getByText("Filled in from what the case says").first().waitFor();
  assert.equal(await page.getByText("Filled in from what the case says").count(), 3);
  assert.equal(await page.getByLabel("Failure mode").inputValue(), "VIB");
  assert.equal(await page.getByLabel("Action taken").inputValue(), "1");
  assert.equal(await page.getByRole("button", { name: "Close the case" }).isDisabled(), true);  // the cause is still to say
  await page.getByLabel("Cause").selectOption("3");
  await page.getByLabel("Outcome").selectOption("fixed");
  const box = await page.getByLabel("Cause").boundingBox();
  assert.ok(box.height >= 44, `a 44 px target, got ${box.height}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole("button", { name: "Close the case" }).click();
  await page.getByText("A real problem: Vibration, cause failure related to operation / maintenance, replace; fixed").waitFor();
  assert.ok(Date.now() - started < 60_000);
  assert.equal(posts.length, 1);
  assert.deepEqual([posts[0].by, posts[0].disposition, posts[0].failure_mode, posts[0].cause, posts[0].activity, posts[0].outcome],
    ["fred", "real", "VIB", "3", "1", "fixed"]);
  assert.deepEqual(posts[0].suggested, { from: "words", disposition: "real", failure_mode: "VIB", activity: "1" });
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P5.26d (#1366): a stuck level control valve was closed as "A real problem: Noise", the failure mode taken silently
// from the folded "Equipment failure details (optional)" nobody opened. Off equipment, the folded fields are blank and
// sent only when the person opens and sets them; "Filled in" is said only beside a field it filled that shows.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`a close-out saves only what a person chose, never a folded optional field (P5.26d, ${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const item = { ...demoTask.item, title: "Glycol contactor level high, gauge glass agrees", state: "open", closed_at: null,
      processes: [], events: [] };
    await page.route("**/work/items/7", (route) => route.fulfill({ json: item }));
    const vocabulary = {
      dispositions: { real: "A real problem", false_alarm: "False alarm", duplicate: "Duplicate", data_problem: "Data problem" },
      outcomes: { fixed: "Fixed", contained: "Contained, follow-up planned" },
      failure_modes: { NOI: "Noise", STD: "Structural deficiency" }, mechanisms: {}, causes: { "3": "Operation / maintenance" },
      activities: { "1": "Replace", "4": "Adjust" },
    };
    const posts = [];
    await page.route("**/work/items/7/closeout", (route) => {
      if (route.request().method() === "POST") {
        posts.push(route.request().postDataJSON());
        return route.fulfill({ status: 400, json: { detail: "kept here" } });  // nothing to draw after: the body is the test
      }
      // even were a failure mode suggested, the form doesn't fill the folded section with it
      return route.fulfill({ json: { item_id: 7, record: null, vocabulary, repeats: [], equipment: false, asked: false,
        suggestion: { from: "words", disposition: "real", failure_mode: "NOI", activity: "4" } } });
    });
    await page.goto(`${url}/#/cases/7`);
    await page.getByRole("button", { name: "Close out", exact: true }).click();
    const form = page.locator(".closeout-form");
    await form.getByLabel("What it was").waitFor();
    assert.equal(await form.getByLabel("What it was").inputValue(), "real");
    assert.equal(await form.getByText("Filled in from what the case says").count(), 1);  // beside What it was only
    assert.equal(await form.getByLabel("Failure mode").count(), 0);  // folded away
    await form.getByLabel("Outcome").selectOption("fixed");
    await form.getByRole("button", { name: "Close the case" }).click();
    await form.getByText("kept here").waitFor();
    assert.equal(posts.length, 1);
    assert.deepEqual([posts[0].disposition, posts[0].outcome, posts[0].failure_mode, posts[0].activity, posts[0].cause],
      ["real", "fixed", undefined, undefined, undefined]);
    // opened, the folded fields are blank and claim nothing; what the person sets there is sent
    await form.getByRole("button", { name: "Equipment failure details (optional)" }).click();
    assert.equal(await form.getByLabel("Failure mode").inputValue(), "");
    assert.equal(await form.getByLabel("Action taken").inputValue(), "");
    assert.equal(await form.getByText("Filled in from what the case says").count(), 1);
    await form.getByLabel("Failure mode").selectOption("STD");
    await form.getByRole("button", { name: "Close the case" }).click();
    await expectReports(posts, 2);
    assert.deepEqual([posts[1].failure_mode, posts[1].activity], ["STD", undefined]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// P5.27g (#1385): "Contained, follow-up planned" made no follow-up, and the case's Send form stayed open with no word
// that it had gone. Contained offers sending the follow-up; a send says where it went and folds the form.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`a contained close-out sends the follow-up and Send confirms and closes (P5.27g, ${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const item = { ...demoTask.item, title: "Seal weep on the booster pump", state: "open", closed_at: null, processes: [], events: [] };
    await page.route("**/work/items/7", (route) => route.fulfill({ json: item }));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "pat", roles: ["maintenance_planner"] }] }));
    await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "maintenance_planner", kind: "person" }] }));
    const vocabulary = { dispositions: { real: "A real problem", false_alarm: "False alarm" },
      outcomes: { fixed: "Fixed", contained: "Contained, follow-up planned" }, failure_modes: {}, mechanisms: {}, causes: {},
      activities: {} };
    const sends = [];
    await page.route("**/work/items/7/reassign", (route) => { sends.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
    const posts = [];
    await page.route("**/work/items/7/closeout", (route) => {
      if (route.request().method() === "POST") {
        posts.push(route.request().postDataJSON());
        return route.fulfill({ status: 400, json: { detail: "kept here" } });
      }
      return route.fulfill({ json: { item_id: 7, record: null, vocabulary, repeats: [], equipment: false, asked: false,
        suggestion: { from: "words", disposition: "real" } } });
    });
    await page.goto(`${url}/#/cases/7`);

    await page.getByRole("button", { name: "Send to someone else" }).click();
    await page.getByLabel("Why (kept in its history)").fill("Planner to book the seal change");
    await page.locator(".case-actions select").selectOption("role:maintenance_planner");
    await page.locator(".case-actions").getByRole("button", { name: "Send", exact: true }).click();
    await expectReports(sends, 1);
    assert.deepEqual([sends[0].to, sends[0].reason], ["role:maintenance_planner", "Planner to book the seal change"]);
    await page.locator(".case-actions").getByRole("status").filter({ hasText: "Sent to maintenance planner queue." }).waitFor();
    assert.equal(await page.getByLabel("Why (kept in its history)").count(), 0, "the form folds once sent");

    await page.getByRole("button", { name: "Close out", exact: true }).click();
    const form = page.locator(".closeout-form");
    assert.equal(await form.getByLabel("Send the follow-up to").count(), 0);
    await form.getByLabel("Outcome").selectOption("contained");
    // #1400 (E4): contained names who the follow-up goes to before it closes
    assert.equal(await form.getByRole("button", { name: "Close the case" }).isDisabled(), true);
    await form.getByText("Say who the follow-up goes to.").waitFor();
    await form.getByLabel("Send the follow-up to").selectOption("role:maintenance_planner");
    await form.getByRole("button", { name: "Close the case" }).click();
    await expectReports(posts, 1);
    assert.deepEqual([posts[0].outcome, posts[0].follow_up_to], ["contained", "role:maintenance_planner"]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// P5.30b (#1409, tour F, F9, F10): "Not fixed" names who the follow-up goes to, as Contained does; Duplicate comes
// with the case it most likely duplicates in the field, its title beside it.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.30b not fixed sends a follow-up and Duplicate suggests the case (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const item = { ...demoTask.item, title: "Grinding noise at the 10-P-1001B coupling", state: "open", closed_at: null,
      processes: [], events: [] };
    await page.route("**/work/items/7", (route) => route.fulfill({ json: item }));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "pat", roles: ["maintenance_planner"] }] }));
    await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "maintenance_planner", kind: "person" }] }));
    const vocabulary = { dispositions: { real: "A real problem", duplicate: "Duplicate" },
      outcomes: { fixed: "Fixed", contained: "Contained, follow-up planned", not_fixed: "Not fixed" }, failure_modes: {},
      mechanisms: {}, causes: {}, activities: {} };
    const posts = [];
    await page.route("**/work/items/7/closeout", (route) => {
      if (route.request().method() === "POST") {
        posts.push(route.request().postDataJSON());
        return route.fulfill({ status: 400, json: { detail: "kept here" } });
      }
      return route.fulfill({ json: { item_id: 7, record: null, vocabulary, repeats: [], equipment: false, asked: false,
        suggestion: { from: "words", disposition: "real" },
        duplicate_of: { item_id: 210, title: "10-P-1001B bearing temperature high" } } });
    });
    await page.goto(`${url}/#/cases/7`);
    await page.getByRole("button", { name: "Close out", exact: true }).click();
    const form = page.locator(".closeout-form");
    await form.getByLabel("Outcome").selectOption("not_fixed");
    assert.equal(await form.getByRole("button", { name: "Close the case" }).isDisabled(), true);
    await form.getByText("Say who the follow-up goes to.").waitFor();
    await form.getByLabel("Send the follow-up to").selectOption("role:maintenance_planner");
    await form.getByRole("button", { name: "Close the case" }).click();
    await expectReports(posts, 1);
    assert.deepEqual([posts[0].outcome, posts[0].follow_up_to, posts[0].duplicate_of],
      ["not_fixed", "role:maintenance_planner", undefined]);
    await form.getByLabel("What it was").selectOption("duplicate");
    assert.equal(await form.getByLabel("Duplicate of case").inputValue(), "210");
    await form.getByText("10-P-1001B bearing temperature high").waitFor();
    await form.getByRole("button", { name: "Close the case" }).click();
    await expectReports(posts, 2);
    assert.deepEqual([posts[1].disposition, posts[1].duplicate_of], ["duplicate", 210]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// P5.29a (#1400, E1): 1155 closed False alarm but saved "False alarm: fixed": Outcome, hidden once False alarm was
// chosen, was still sent. A shelved case said "Open · overdue 8 d" (437): it says "Shelved until …".
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`a false alarm saves no outcome, and a shelved case says until when (P5.29a, ${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const item = { ...demoTask.item, title: "PT-2001 reading erratic", state: "open", closed_at: null, processes: [], events: [],
      due: "2026-01-01T00:00:00Z",
      sources: [{ id: 5, type: "drawing_disagreement", key: "k", title: "PT-2001 reading erratic", source: "test", state: "open",
        value_usd: null, first_seen: "2026-11-20T00:00:00Z", last_seen: "2026-11-20T00:00:00Z", joined_to: null, subjects: [],
        label: "Drawing disagreement", shelved_until: "2099-12-26T12:00:00Z",
        finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
          end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null } }] };
    await page.route("**/work/items/7", (route) => route.fulfill({ json: item }));
    const vocabulary = { dispositions: { real: "A real problem", false_alarm: "False alarm" },
      outcomes: { fixed: "Fixed", contained: "Contained, follow-up planned" }, failure_modes: {}, mechanisms: {}, causes: {},
      activities: {} };
    const posts = [];
    await page.route("**/work/items/7/closeout", (route) => {
      if (route.request().method() === "POST") {
        posts.push(route.request().postDataJSON());
        return route.fulfill({ status: 400, json: { detail: "kept here" } });
      }
      return route.fulfill({ json: { item_id: 7, record: null, vocabulary, repeats: [], equipment: false, asked: false,
        suggestion: { from: "words", disposition: "real", outcome: "fixed" } } });
    });
    await page.goto(`${url}/#/cases/7`);
    const head = page.locator(".case-head");
    await head.getByText("Shelved until", { exact: false }).waitFor();
    assert.equal(await head.getByText("overdue", { exact: false }).count(), 0);
    assert.equal(await head.getByText("Open", { exact: true }).count(), 0);

    await page.getByRole("button", { name: "Close out", exact: true }).click();
    const form = page.locator(".closeout-form");
    assert.equal(await form.getByLabel("Outcome").inputValue(), "fixed");
    await form.getByLabel("What it was").selectOption("false_alarm");
    assert.equal(await form.getByLabel("Outcome").count(), 0);
    await form.getByRole("button", { name: "Close the case" }).click();
    await expectReports(posts, 1);
    assert.deepEqual([posts[0].disposition, posts[0].outcome], ["false_alarm", undefined]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// P6.1b (#656): when the re-check is due, whoever closed the problem out answers "did the fix hold?" on its case.
test("whoever closed a problem out answers whether the fix held, and a no reopens the case (#656)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  let item = { ...demoTask.item, id: 7, type: "recheck", title: "Did the fix hold? P-301 leaking at the seal", state: "open",
    closed_at: null, processes: [], events: [], payload: { recheck_of: 3 } };
  await page.route("**/work/items/7", (route) => route.fulfill({ json: item }));
  const answers = [];
  await page.route("**/work/items/3/recheck", (route) => {
    answers.push(route.request().postDataJSON());
    item = { ...item, state: "done", closed_at: "2026-12-12T06:00:00Z" };
    return route.fulfill({ json: { item_id: 3, held: false } });
  });
  await page.goto(`${url}/#/cases/7`);
  const card = page.locator(".recheck");
  await card.getByRole("link", { name: "case 3" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Close out", exact: true }).count(), 0);  // a re-check isn't closed out itself
  await card.getByLabel("Note").fill("weeping again");
  await card.getByRole("button", { name: "No, it came back" }).click();
  await card.getByRole("button", { name: "No, it came back" }).waitFor({ state: "detached" });
  assert.deepEqual(answers, [{ by: "fred", held: false, note: "weeping again" }]);
});

// P7.2b (#661): from All work, an ops lead sees per queue whether it keeps up this week against the last four, and
// opens the cases behind a number.
test("Work performance shows per queue whether it keeps up and opens the cases behind a number (#661)", async () => {
  const cell = (over = {}) => ({ arrivals: { n: 1, ids: [1] }, closed: { n: 1, ids: [1] }, backlog: { n: 0, ids: [] },
    sla_misses: { n: 0, ids: [] }, escalations: { n: 0, ids: [] }, hand_backs: { n: 0, ids: [] }, repeats: { n: 0, ids: [] },
    triage_h: 1.5, dispatch_h: 3, close_h: 48, ...over });
  await page.route("**/work/performance", (route) => route.fulfill({ json: {
    weeks: [0, 1, 2, 3, 4].map((k) => ({ start: `2026-10-${12 + 7 * k}T00:00:00Z`, end: "" })),
    queues: [
      { queue: "operator", keeping_up: "falling_behind", backlog_avg4: 0, arrivals_avg4: 1, closed_avg4: 0.8,
        weeks: [cell(), cell(), cell(), cell(), cell({ arrivals: { n: 3, ids: [11, 12, 13] }, closed: { n: 0, ids: [] },
          backlog: { n: 3, ids: [11, 12, 13] }, hand_backs: { n: 1, ids: [11] } })] },
      { queue: "maintenance_planner", keeping_up: "keeping_up", backlog_avg4: 0, arrivals_avg4: 1, closed_avg4: 1, weeks: [cell(), cell(), cell(), cell(), cell()] },
    ],
    types: [], compliance: { as_of: "2026-11-12", summary: { PM: { plans: 10, overdue: 2, on_time_pct: 80 } } },
  } }));
  await page.goto(`${url}/#/list`);
  // The pages beside the list are in its preset picker, so the top of the page is the work itself.
  await page.getByLabel("Preset").selectOption({ label: "How the work is running" });
  await page.getByRole("heading", { name: "Work performance" }).waitFor();
  const row = page.getByRole("row").filter({ hasText: "operator" });
  await row.getByText("falling behind").waitFor();
  await row.getByText("avg 0.8").waitFor();  // the server's four-week mean, not one worked out on the page
  await page.getByRole("row").filter({ hasText: "maintenance planner" }).getByText("keeping up").waitFor();
  await row.getByRole("button", { name: "3" }).first().click();
  const cases = page.locator(".perf-cases");
  await cases.getByText("operator: arrived this week").waitFor();
  assert.deepEqual(await cases.getByRole("link").allInnerTexts(), ["case 11", "case 12", "case 13"]);
  assert.equal(await cases.getByRole("link", { name: "case 11" }).getAttribute("href"), "#/cases/11");
  await page.getByText("80% on time", { exact: false }).waitFor();
  // List stays the highlighted area while the view is open
  assert.equal(await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Work", exact: true }).getAttribute("aria-current"), "page");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P5.5 (#684): the dispatch card says whether the job is ready, names each blocker, and a blocked job goes only
// with a reason.
test("the dispatch card shows what blocks a job and sends a blocked one only with a reason (#684)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ines"));
  const job = { id: 7, type: "leak", key: "walk-9", title: "Compressor B1-K-2001 valve noise", state: "open", source: "olga",
    priority: 2, value_usd: null, subjects: ["fz-k2001"], unmatched: [], evidence: {}, item_id: null, assignee: null, role: null,
    raised_count: 1, last_seen: "2026-11-12T05:00:00Z", first_seen: "2026-11-12T05:00:00Z", joined: [], planned: null };
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [job] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "fred", roles: ["operator"] }, { name: "ines", roles: ["ops_lead"] }] }));
  await page.route("**/exceptions/7/readiness*", (route) => route.fulfill({ json: { ready: false,
    blockers: ["Spares: Compressor valve assembly: 2 in stock, 4 needed; on order (4500007101), due 2026-11-15",
      "Spares: Rod packing set: 0 in stock, 2 needed; nothing on order"],
    checks: [{ check: "spares", label: "Spares", ready: false, checked: true, note: null, blockers: [] }] } }));
  const sent = [];
  await page.route("**/exceptions/7/dispatch", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: job }); });
  await page.goto(`${url}/#/list`);
  await page.getByRole("button", { name: "Send to", exact: true }).click();
  await page.getByLabel("Dispatch to").selectOption("fred");
  await page.getByText("Rod packing set: 0 in stock, 2 needed; nothing on order", { exact: false }).waitFor();
  await page.getByText("not ready", { exact: true }).waitFor();
  await page.getByLabel("What to do").fill("check the discharge valves");
  const send = page.getByRole("button", { name: "Send", exact: true });
  // blocked: a reason first, asked for when Send is pressed rather than by a greyed button (P5.28f)
  await send.click();
  await page.getByText("Not ready: say why it should go anyway.").waitFor();
  assert.equal(sent.length, 0);
  await page.getByLabel("Why send it anyway").fill("valves can be changed on the 15th, inspect now");
  await send.click();
  await expectReports(sent, 1);
  assert.deepEqual([sent[0].to, sent[0].override], ["fred", "valves can be changed on the 15th, inspect now"]);
});

// P5.28c (#1391): a send to the planner is never held on parts or crew: planning them is the planner's work. The tour
// sent a PM to pat (maintenance planner) and had to type why it should go anyway.
test("a send to the planner goes without a reason, whatever readiness says (P5.28c, #1391)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ines"));
  const job = { id: 7, type: "routine_due", key: "pm-st2", title: "365-day preventive maintenance, ST2 test separator",
    state: "open", source: "sap", priority: 2, value_usd: null, subjects: ["fz-v2001"], unmatched: [], evidence: {},
    item_id: null, assignee: null, role: null, raised_count: 1, last_seen: "2026-11-12T05:00:00Z",
    first_seen: "2026-11-12T05:00:00Z", joined: [], planned: null };
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [job] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "mo", roles: ["maintenance"] },
    { name: "pat", roles: ["maintenance_planner"] }] }));
  // the server says whether the checks hold this send (#1401): a send to the planner is not held, so nothing shows
  const asked = [];
  await page.route("**/exceptions/7/readiness*", (route) => {
    const to = new URL(route.request().url()).searchParams.get("to");
    asked.push(to);
    return route.fulfill({ json: to === "pat" ? { ready: true, holds: false, blockers: [], checks: [] } : { ready: false, holds: true,
      blockers: ["Crew: Mechanical maintenance crew (MECH): 9 of 6 booked today"],
      checks: [{ check: "crew", label: "Crew", ready: false, checked: true, note: null, blockers: [] }] } });
  });
  const sent = [];
  await page.route("**/exceptions/7/dispatch", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: job }); });
  for (const width of [390, 1280]) {
    sent.length = 0;
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${url}/#/list`);
    await page.getByRole("button", { name: "Send to", exact: true }).click();
    await page.getByLabel("Dispatch to").selectOption("mo");
    await page.getByText("9 of 6 booked today", { exact: false }).waitFor();  // a fitter still sees what holds it
    await page.getByLabel("Dispatch to").selectOption("pat");
    await page.getByText("9 of 6 booked today", { exact: false }).waitFor({ state: "detached" });
    assert.equal(asked.at(-1), "pat");
    await page.getByLabel("What to do").fill("Plan and schedule the 365-day PM");
    assert.equal(await page.getByText("not ready", { exact: true }).count(), 0);
    assert.equal(await page.getByLabel("Why send it anyway").count(), 0);
    const send = page.getByRole("button", { name: "Send", exact: true });
    assert.equal(await send.isDisabled(), false);
    await send.click();
    await expectReports(sent, 1);
    assert.deepEqual([sent[0].to, sent[0].override ?? null], ["pat", null]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P5.5b, P5.5c (#682, #683): the dispatch card says how busy the job's crew is and which permit covers it, and a full
// crew is a blocker naming its jobs.
test("the dispatch card shows the crew's load, its permit, and a full crew blocks the job (#682, #683)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ines"));
  const job = (id, title) => ({ id, type: "leak", key: `k${id}`, title, state: "open", source: "olga", priority: 2,
    value_usd: null, subjects: ["fz-g7006"], unmatched: [], evidence: {}, item_id: null, assignee: null, role: null,
    raised_count: 1, last_seen: "2026-11-12T05:00:00Z", first_seen: "2026-11-12T05:00:00Z", joined: [], planned: null });
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [job(8, "Generator load test"), job(9, "Generator batteries")] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "fred", roles: ["operator"] }] }));
  const elec = { id: "fz-elec", label: "ELEC", description: "Electrical technicians", crew: 1, busy: 0, full: false, jobs: [] };
  await page.route("**/exceptions/8/readiness*", (route) => route.fulfill({ json: { ready: true, blockers: [],
    checks: [{ check: "spares", label: "Spares", ready: true, checked: false, note: "No BOM for this equipment, so no parts to check.", blockers: [] },
      { check: "crew", label: "Crew", ready: true, checked: true, note: null, blockers: [], centers: [elec] },
      { check: "permits", label: "Permit", ready: true, checked: true, note: null, blockers: [], needed: true,
        permits: [{ id: "fz-p", label: "PTW-24103", type: "electrical", state: "issued", valid_to: "2026-11-13 18:00",
          location_label: "G1-G-7006", valid: true, why_not: null }] }] } }));
  await page.route("**/exceptions/9/readiness*", (route) => route.fulfill({ json: { ready: false,
    blockers: ["Crew: Electrical technicians (ELEC): all 1 busy on open jobs: #3 Look at the standby generator"],
    checks: [{ check: "crew", label: "Crew", ready: false, checked: true, note: null, blockers: [],
      centers: [{ ...elec, busy: 1, full: true, jobs: [{ id: 3, title: "Look at the standby generator", assignee: "fred" }] }] }] } }));
  await page.goto(`${url}/#/list`);
  await page.getByText("Generator batteries").waitFor();
  for (const open of await page.getByRole("button", { name: "Send to", exact: true }).all()) await open.click();
  for (const sel of await page.getByLabel("Dispatch to").all()) await sel.selectOption("fred");
  await page.getByText("Electrical technicians: 0 of 1 busy.", { exact: false }).waitFor();
  await page.getByText("Permit PTW-24103 (electrical) valid to 2026-11-13 18:00.", { exact: false }).waitFor();
  await page.getByText("all 1 busy on open jobs: #3 Look at the standby generator", { exact: false }).waitFor();
});

// P5.11a (#708): on the phone, a job whose work type needs a permit shows "blocked: no valid permit" with the permit
// and its isolations, and On site needs a reason before it starts anyway.
test("a job with no valid permit shows blocked on the phone and starts only with a reason (#708)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const job = { id: 21, type: "upset", key: "k-2001", title: "Compressor B1-K-2001 discharge valve", source: "olga", state: "open",
    priority: null, value_usd: null, subjects: ["fz-k"], unmatched: [], item_id: 51, case_state: "open", assignee: "fred", role: null,
    raised_count: 1, first_seen: "2026-11-12T06:00:00Z", last_seen: "2026-11-12T06:00:00Z", label: "Process upset", due: null,
    task_id: null, task_name: null, assets: [{ fuzer_id: "fz-k", label: "B1-K-2001", kind: "equipment", lat: null, lon: null }],
    finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null, end: null,
      confidence: null, items: [], checks: [], subjects: [], value_usd: null }, history: [], field: [], queued: false,
    sent: { by: "ann", at: "2026-11-12T06:05:00Z", reason: "change the valve" }, sources: [],
    permit: { needed: true, blocked: true,
      blocker: "blocked: no valid permit (upset work on B1-K-2001): PTW-24101 isolations not in place: ISO-24101-3 B1-K-2001 cylinders (planned)",
      permit: { label: "PTW-24101", type: "cold work", state: "issued", valid_from: "2026-11-11 06:00", valid_to: "2026-11-14 18:00",
        work: "Change discharge valves on cylinder 3", location_label: "B1-K-2001", valid: false, why_not: "isolations not in place",
        isolations: [{ isolation: "ISO-24101-1", point: "B1-XV-2001", method: "closed and locked", state: "applied" },
          { isolation: "ISO-24101-3", point: "B1-K-2001 cylinders", method: "blown down and vented", state: "planned" }] } } };
  const reports = [];
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }));
  await page.route("**/exceptions/21/report", (route) => { reports.push(route.request().postDataJSON()); return route.fulfill({ json: job }); });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job", { hasText: "B1-K-2001 discharge valve" });
  await card.getByText("blocked: no valid permit", { exact: true }).waitFor();
  await card.getByText("Change discharge valves on cylinder 3").waitFor();
  await card.getByText("planned", { exact: true }).waitFor();
  const start = card.getByRole("button", { name: "On site" });
  assert.equal(await start.isDisabled(), true);
  await card.getByLabel("Why start without a valid permit").fill("walk round only, nothing opened");
  await start.click();
  await expectReports(reports, 1);
  assert.deepEqual([reports[0].status, reports[0].override], ["on_site", "walk round only, nothing opened"]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

// An open MOC on the job's equipment (Adam, on #742): the dispatch card and the phone say so, and it holds nothing.
test("an open MOC on the equipment is a warning at dispatch and on the phone, never a blocker (MOC)", async () => {
  const warn = "Open MOC MOC-2025-031 on 10-V-2001: Proposed re-rate with new internals. Not approved; no change to operating limits";
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ines"));
  const job = { id: 31, type: "upset", key: "k31", title: "HP separator level control", state: "open", source: "olga", priority: 2,
    value_usd: null, subjects: ["fz-sep"], unmatched: [], evidence: {}, item_id: null, assignee: null, role: null,
    raised_count: 1, last_seen: "2026-11-12T05:00:00Z", first_seen: "2026-11-12T05:00:00Z", joined: [], planned: null };
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: [job] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "fred", roles: ["operator"] }] }));
  await page.route("**/exceptions/31/readiness*", (route) => route.fulfill({ json: { ready: true, blockers: [], warnings: [warn],
    checks: [{ check: "moc", label: "MOC", ready: true, checked: true, note: null, blockers: [], warnings: [warn] }] } }));
  await page.goto(`${url}/#/list`);
  await page.getByText("HP separator level control").waitFor();
  await page.getByRole("button", { name: "Send to", exact: true }).first().click();
  await page.getByLabel("Dispatch to").first().selectOption("fred");
  await page.getByText(warn).waitFor();
  await page.getByText("ready", { exact: true }).waitFor();

  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const field = { ...job, item_id: 61, case_state: "open", assignee: "fred", label: "Process upset", due: null, task_id: null, task_name: null,
    assets: [{ fuzer_id: "fz-sep", label: "10-V-2001", kind: "tag", lat: null, lon: null }],
    finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null, end: null,
      confidence: null, items: [], checks: [], subjects: [], value_usd: null }, history: [], field: [], queued: false, own_step: false,
    sent: { by: "ines", at: "2026-11-12T06:05:00Z", reason: "check the level bridle" }, sources: [], permit: null, warnings: [warn] };
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [field], coming_up: [] } }));
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job", { hasText: "HP separator level control" });
  await card.getByText(warn).waitFor();
  assert.equal(await card.getByRole("button", { name: "On site" }).isDisabled(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P5.11b (#709): two jobs in one area at once whose permits clash are flagged on Plan in plain words, and the same
// conflict blocks the dispatch card.
test("hot work beside a line break is flagged on Plan and at dispatch (#709)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
  const at = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
  const base = { source: "fuzer", source_key: null, area_id: "fz-area-c1", area_label: "TEG dehydration", crew: null, crew_hours: null,
    deferment_usd: null, exception_id: null, notes: null, status: "scheduled", needs_shutdown: false, kind: "maintenance", parts_short: [] };
  const say = "Hot work near a line break in TEG dehydration: hot work (PTW-24105) for this job and line break (PTW-24106) for “Open contactor manway”";
  const items = [
    { ...base, id: 1, title: "Weld reboiler fire tube support", subjects: ["fz-h"], assets: [{ fuzer_id: "fz-h", label: "C1-H-3008" }],
      start_at: at(-2), end_at: at(6), clashes: [{ kind: "simops", with: 2, title: "Open contactor manway", say }] },
    { ...base, id: 2, title: "Open contactor manway", subjects: ["fz-v"], assets: [{ fuzer_id: "fz-v", label: "C1-V-3001" }],
      start_at: at(-1), end_at: at(5), clashes: [{ kind: "simops", with: 1, title: "Weld reboiler fire tube support", say: "Hot work near a line break" }] },
  ];
  await page.route("**/plan?*", (route) => route.fulfill({ json: items }));
  await page.goto(`${url}/#/plan`);
  await page.getByText("2 with a clash").waitFor();
  await page.getByRole("button", { name: /Weld reboiler fire tube support/ }).click();
  await page.getByText("Simultaneous operations: Hot work near a line break in TEG dehydration: hot work (PTW-24105)", { exact: false }).waitFor();
});

// P5.11c (#710): at shift change the outgoing operator hands a job in progress over; the incoming one sees the note
// at the top and accepts it.
test("a job in progress is handed over at shift change and the incoming operator accepts it (#710)", async () => {
  const base = { id: 31, type: "leak", key: "k31", title: "Compressor B1-K-2001 valve change", source: "olga", state: "open",
    priority: null, value_usd: null, subjects: ["fz-k"], unmatched: [], item_id: 61, case_state: "open", assignee: "fred", role: null,
    raised_count: 1, first_seen: "2026-11-12T06:00:00Z", last_seen: "2026-11-12T06:00:00Z", label: "Leak", due: null,
    task_id: null, task_name: null, assets: [{ fuzer_id: "fz-k", label: "B1-K-2001", kind: "equipment", lat: null, lon: null }],
    finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null, end: null,
      confidence: null, items: [], checks: [], subjects: [], value_usd: null }, history: [], queued: false, sources: [],
    field: [{ at: "2026-11-12T15:00:00Z", by: "fred", status: "on_site", note: null }],
    sent: { by: "ann", at: "2026-11-12T14:00:00Z", reason: "change the valve" }, permit: null, handover: null };
  const sent = [];
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [base], coming_up: [] } }));
  await page.route("**/exceptions/31/handover", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: base }); });
  // who can take it comes from the roster, in the job's role (an operator by default), not free text
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "fred", roles: ["operator"] },
    { name: "gina", roles: ["operator"] }, { name: "ann", roles: ["ops_lead"] }] }));
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${url}/#/inbox`);
  const card = page.locator(".field-job", { hasText: "valve change" });
  await card.getByRole("button", { name: "Hand over at shift change" }).click();
  const go = card.getByRole("button", { name: "Hand over", exact: true });
  assert.equal(await go.isDisabled(), true);
  // the roster loads on its own: wait for it before reading the choices
  await card.getByLabel("Hand over to").locator("option", { hasText: "gina" }).waitFor({ state: "attached" });
  assert.deepEqual(await card.getByLabel("Hand over to").locator("option").allTextContents(), ["who takes it", "gina"]);
  await card.getByLabel("Hand over to").selectOption("gina");
  await card.getByLabel("What was done").fill("isolated and blown down");
  await card.getByLabel("What is left").fill("fit the new discharge valve");
  await card.getByLabel("Unsafe to leave").fill("cylinder 3 cover is off");
  await go.click();
  await expectReports(sent, 1);
  assert.deepEqual(sent[0], { by: "fred", to: "gina", done: "isolated and blown down", left: "fit the new discharge valve",
    unsafe: "cylinder 3 cover is off" });

  const handed = { ...base, queued: true, handover: { from: "fred", to: "gina", at: "2026-11-12T17:55:00Z", done: "isolated and blown down",
    left: "fit the new discharge valve", unsafe: "cylinder 3 cover is off", permit: null, mine_to_accept: true, waiting_on: null } };
  const accepted = [];
  await page.evaluate(() => localStorage.setItem("fuzer.reviewer", "gina"));
  await page.unroute("**/exceptions/field?*");
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "gina", jobs: [handed], coming_up: [] } }));
  await page.route("**/exceptions/31/handover/accept", (route) => { accepted.push(route.request().postDataJSON()); return route.fulfill({ json: base }); });
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "gina"));
  await page.reload();
  const theirs = page.locator(".field-job", { hasText: "valve change" });
  await theirs.getByText("Handed over to you by fred").waitFor();
  await theirs.getByText("Unsafe to leave: cylinder 3 cover is off").waitFor();
  assert.equal(await theirs.getByRole("button", { name: "Take it" }).count(), 0);
  await theirs.getByRole("button", { name: "Accept the handover" }).click();
  await expectReports(accepted, 1);
  // P5.17e (#1094): the accept carries a client id, so one resent after a dropped answer is applied once
  const { client_id: acceptId, ...accept } = accepted[0];
  assert.deepEqual(accept, { by: "gina" });
  assert.match(acceptId, /^[0-9a-f-]{36}$/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

// P5.4a (#717): an operator's My work shows this shift's rounds, each with how far it has got, and opens one to its
// points in order with their limits.
test("an operator sees this shift's rounds and takes a round's readings and checks (#717, #718)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "olu"));
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "olu", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
  const run = { id: 4, round: "Compression", area: "Compression", shift_start: "2026-11-12T06:00:00Z", shift_end: "2026-11-12T18:00:00Z",
    role: "operator", points: 2, taken: 1, found: 0, state: "open" };
  await page.route("**/rounds", (route) => route.fulfill({ json: [run] }));
  await page.route("**/rounds/4", (route) => route.fulfill({ json: { ...run, points: [
    { id: "fz-rp1", point_id: "RP-B1-01", asset: "fz-k", asset_label: "B1-K-2001", round: "Compression", area: "Compression",
      what: "Discharge pressure", kind: "reading", unit: "barg", low: 40, high: 62, taken: null },
    { id: "fz-rp2", point_id: "RP-B1-02", asset: "fz-k", asset_label: "B1-K-2001", round: "Compression", area: "Compression",
      what: "No oil on the skid", kind: "check", unit: null, low: null, high: null, taken: null }] } }));
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(`${url}/#/inbox`);
  const rounds = page.locator(`section[aria-labelledby="rounds-this-shift"]`);
  await rounds.getByText("1 of 2 taken").waitFor();
  await rounds.getByRole("button", { name: "Compression", exact: true }).click();
  await rounds.getByText("40 to 62 barg").waitFor();
  await rounds.getByText("No oil on the skid").waitFor();
  // P5.4b (#718): readings and checks are taken on the phone; a failed check needs what was found
  const sent = [];
  await page.route("**/rounds/4/readings", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  const save = rounds.getByRole("button", { name: "Save" });
  assert.equal(await save.isDisabled(), true);
  await rounds.getByLabel("Reading for Discharge pressure on B1-K-2001").fill("65.5");
  await save.click();
  await expectReports(sent, 1);
  // P5.17d (#1093): each reading carries its client id and when it was taken, so a resend is applied once
  const { client_id, at, ...reading } = sent[0];
  assert.deepEqual(reading, { point: "fz-rp1", by: "olu", value: 65.5 });
  assert.match(client_id, /^[0-9a-f-]{36}$/);
  assert.ok(!Number.isNaN(Date.parse(at)));
  await rounds.getByRole("button", { name: "Found something" }).click();
  const go = rounds.getByRole("button", { name: "Send to the IOC" });
  assert.equal(await go.isDisabled(), true);
  await rounds.getByLabel("What you found at No oil on the skid on B1-K-2001").fill("oil weeping at the drain");
  await go.click();
  await expectReports(sent, 2);
  const { client_id: _c, at: _a, ...check } = sent[1];
  assert.deepEqual(check, { point: "fz-rp2", by: "olu", passed: false, note: "oil weeping at the drain" });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

// P5.4c (#719): Work performance counts each shift's operator rounds: done, partly done, missed and the checks not
// taken.
test("Work performance counts rounds done, partly done and missed per shift (#719)", async () => {
  await page.route("**/work/performance", (route) => route.fulfill({ json: { weeks: [], queues: [], types: [], compliance: null,
    rounds: [{ shift_start: "2026-11-12T06:00:00Z", shift_end: "2026-11-12T18:00:00Z", rounds: 3, done: 0, partly_done: 0,
      missed: 0, open: 3, not_taken: 0, found: 0 },
    { shift_start: "2026-11-11T18:00:00Z", shift_end: "2026-11-12T06:00:00Z", rounds: 3, done: 1, partly_done: 1, missed: 1,
      open: 0, not_taken: 5, found: 1 }] } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/performance`);
  const card = page.locator(".ui-card", { hasText: "Operator rounds per shift" });
  await card.getByText("3 under way").waitFor();
  const last = card.getByRole("row").nth(2);
  await last.getByText("1 of 3").waitFor();
  assert.equal(await last.locator('[data-label="Checks not taken"]').innerText(), "5");
  assert.equal(await last.locator('[data-label="Missed"]').innerText(), "1");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P5.6a (#317): the Processes catalog recovers from a failed read, says who can publish and where routing lives,
// labels and checks the new-process key, and an import that fails says why and can be tried again.
test("the Processes catalog recovers, explains who publishes, and validates new processes (#317)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "alice"));
  let failing = true;
  const imports = [];
  await page.route("**/work/definitions", (route) => route.request().method() === "POST"
    ? (imports.push(route.request().postDataJSON()), route.fulfill({ status: 400, json: { detail: "line 3: a person's task needs an SLA" } }))
    : route.fulfill(failing ? { status: 503, json: { detail: "Database restarting" } }
    : { json: [{ id: 1, process_key: "upset", version: 2, name: "Upset", state: "published", published_at: "2026-11-01T00:00:00Z", running: 3 },
      { id: 2, process_key: "upset", version: 3, name: "Upset", state: "draft", published_at: null, running: 0 }] }));
  await page.route("**/work/stats?*", (route) => route.fulfill({ json: [{ process_key: "upset", waiting: 2, overdue: 1, median_h: 5, p90_h: 30, sla_breach_pct: 12 }] }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "alice", roles: ["engineer"] }] }));
  await page.route("**/work/forms", (route) => route.fulfill({ json: [] }));
  await page.goto(`${url}/#/processes`);
  await page.getByRole("alert").filter({ hasText: "Database restarting" }).waitFor();
  failing = false;
  await page.getByRole("button", { name: "Try again" }).first().click();
  const row = page.getByRole("row").filter({ hasText: "Upset" });
  await row.getByText("v3").waitFor();
  await page.getByText("which you don't have", { exact: false }).waitFor();
  assert.equal(await page.locator("#who-edits").getByRole("link", { name: "Routing" }).getAttribute("href"), "#/routing");
  await page.getByText("No forms yet.", { exact: false }).waitFor();

  const key = page.getByLabel("Key");
  const create = page.getByRole("button", { name: "Create draft" });
  await key.fill("upset");
  await page.getByRole("alert").filter({ hasText: "That key is taken" }).waitFor();
  assert.equal(await create.isDisabled(), true);
  assert.equal(await key.getAttribute("aria-invalid"), "true");
  await key.fill("Lesson Review");
  await page.getByRole("alert").filter({ hasText: "lower case letters" }).waitFor();
  await key.fill("lesson_review");
  assert.equal(await create.isDisabled(), false);
  assert.equal(await page.getByRole("alert").filter({ hasText: "lower case letters" }).count(), 0);
  await page.getByLabel("BPMN file to import").setInputFiles({ name: "broken.bpmn", mimeType: "application/xml",
    buffer: Buffer.from("<definitions/>") });
  await page.getByRole("alert").filter({ hasText: "Couldn't import broken.bpmn: line 3: a person's task needs an SLA" }).waitFor();
  assert.deepEqual(imports, [{ xml: "<definitions/>", by: "alice" }]);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P5.6b (#318): a process page says which version you are on and how it relates to what runs, its views are
// labelled tabs, a draft shows what draft, check and publish each do, and the monitor, running and routing views
// recover from a failed read.
test("a process page says where you are, what each step of a change does, and recovers each view (#318)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "alice"));
  const xml = readFileSync(new URL("../../src/fuzer/workflow/definitions/shift_handover.bpmn", import.meta.url), "utf8");
  await page.route("**/work/definitions?*", (route) => route.fulfill({ json: [
    { id: 1, process_key: "shift_handover", version: 2, name: "Shift handover", state: "published", published_at: "2026-11-01T00:00:00Z", running: 4,
      created_by: "olga", created_at: "2026-11-01T00:00:00Z", problems: [] },
    { id: 2, process_key: "shift_handover", version: 3, name: "Shift handover", state: "draft", published_at: null, running: 0,
      created_by: "alice", created_at: "2026-11-11T00:00:00Z", problems: [] }] }));
  await page.route("**/work/definitions/*/bpmn", (route) => route.fulfill({ body: xml, contentType: "application/xml" }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "alice", roles: ["engineer"] }] }));
  await page.route("**/work/roles", (route) => route.fulfill({ json: { person: ["ops_lead"], agent: [] } }));
  let failing = true;
  const flaky = (json) => (route) => route.fulfill(failing ? { status: 503, json: { detail: "Read timed out" } } : { json });
  await page.route("**/work/monitor/**", flaky({ steps: [], days: 30, version: null }));
  await page.route("**/work/instances*", flaky([]));
  await page.route("**/work/definitions/1/routing", flaky([]));
  await page.goto(`${url}/#/processes/shift_handover?tab=model`);
  await page.getByTestId("where-you-are").filter({ hasText: "You're looking at draft v3 (not checked yet); v2 is published, with 4 running." }).waitFor();
  const tabs = page.getByRole("navigation", { name: "Workflow views" });
  assert.equal(await tabs.getByRole("link", { name: "Model" }).getAttribute("aria-current"), "page");
  const steps = page.getByRole("list", { name: "How a change goes live" });
  assert.match(await steps.locator('[aria-current="step"]').innerText(), /^Draft/);
  await steps.getByText("Cases already running stay on their version.", { exact: false }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Publish", exact: true }).isDisabled(), true);

  for (const [tab, after] of [["Monitor", null], ["Running", "None."], ["SLAs & routing", null]]) {
    failing = true;
    await tabs.getByRole("link", { name: tab }).click();
    const alert = page.getByRole("alert").filter({ hasText: "Read timed out" });
    await alert.waitFor();
    failing = false;
    await alert.getByRole("button", { name: "Try again" }).click();
    await alert.waitFor({ state: "detached" });
    if (after) await page.getByText(after, { exact: true }).waitFor();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P5.6c (#319): the task form editor opens a valid form without runtime errors, previews it as a person sees it,
// keeps changes after a failed save, checks the bulk actions and the new key, and turns a missing form into a way
// to create it.
test("the task form editor previews, survives a failed save, and recovers a missing form (#319)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "alice"));
  const schema = { type: "default", id: "lesson-review", schemaVersion: 16,
    components: [{ type: "textfield", key: "lesson", label: "What was learned", id: "f1" }] };
  await page.route("**/work/forms/lesson-review", (route) => route.fulfill({ json: { key: "lesson-review", version: 2, schema } }));
  await page.route("**/work/forms/gone", (route) => route.fulfill({ status: 404, json: { detail: "no form gone" } }));
  const saves = [];
  await page.route("**/work/forms?*", (route) => { saves.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { detail: "Database restarting" } }); });
  await page.goto(`${url}/#/processes/forms/lesson-review`);
  await page.getByText("v2", { exact: true }).waitFor();
  await page.locator(".form-editor .fjs-editor-container").waitFor();
  await page.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.locator(".form-preview");
  await preview.getByLabel("What was learned").waitFor();
  await page.getByRole("button", { name: "Back to editing" }).click();

  await page.getByText("Bulk actions", { exact: false }).first().click();
  const bulk = page.getByLabel("Bulk actions (JSON)", { exact: false });
  await bulk.fill("{ not json");
  await page.getByRole("alert").filter({ hasText: "Bulk actions aren't valid JSON" }).waitFor();
  const save = page.getByRole("button", { name: "Save new version" });
  assert.equal(await save.isDisabled(), true);
  await bulk.fill('[{ "label": "Accept all", "data": { "accepted": true } }]');
  await save.click();
  await page.getByRole("alert").filter({ hasText: "Couldn't save: Database restarting. Your changes are still here" }).waitFor();
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].fuzer.bulk, [{ label: "Accept all", data: { accepted: true } }]);
  await page.getByText("unsaved changes").waitFor();

  await page.goto(`${url}/#/processes/forms/gone`);
  const missing = page.getByRole("alert").filter({ hasText: "There is no form “gone”." });
  await missing.waitFor();
  assert.equal(await missing.getByRole("link", { name: "Create it" }).getAttribute("href"), "#/workflows/forms/new?key=gone");
  await missing.getByRole("link", { name: "Create it" }).click();
  const key = page.getByLabel("Form key");
  assert.equal(await key.inputValue(), "gone");
  await key.fill("Bad Key");
  await page.getByRole("alert").filter({ hasText: "Use lower case letters" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Create form" }).isDisabled(), true);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P5.9a (#337): Plan shows production at risk per shutdown window, with the hours each job is down and any assumed
// duration said beside the number.
test("an asset shows how people worked its problems in Teams, with a link back (#745)", async () => {
  await page.route("**/entities/tag-k2001/map", (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/entities/tag-k2001", (route) => route.fulfill({ json: { fuzer_id: "tag-k2001", kind: "tag",
    label: "B1-K-2001", golden: { description: { value: "Sales gas compressor" } }, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.route("**/entities/tag-k2001/conversations*", (route) => route.fulfill({ json: [
    { id: "c1", subject: "B1-K-2001 high vibration after restart", channel: "KRGP Operations", state: "resolved",
      started_at: "2026-10-31T06:40:00", last_post_at: "2026-10-31T10:45:00", participants: ["Field Operator", "Rotating Equipment Engineer"],
      problem: "2nd stage reading 6.8 mm/s on the cooler end.", tried: ["Alignment within spec, lube oil 3.1 barg."],
      fix: "Found a loose mounting bolt on the 2nd stage cooler fan. That did it.",
      web_url: "https://teams.microsoft.com/l/message/19:kr-ops@thread.tacv2/1731000000001" },
    { id: "c2", subject: "B1-K-2001 seal gas pressure low", channel: "KRGP Reliability", state: "open", started_at: "2026-11-11T21:15:00",
      last_post_at: null, participants: ["Field Operator"], problem: "Seal gas low.", tried: [], fix: null, web_url: null }] }));
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/#/e/tag-k2001`);
    const card = page.locator("section.conversations");
    await card.getByText("Fix: Found a loose mounting bolt on the 2nd stage cooler fan. That did it.").waitFor();
    await card.getByText("still open").waitFor();
    assert.equal(await card.getByRole("link", { name: "Open in Teams" }).getAttribute("href"),
      "https://teams.microsoft.com/l/message/19:kr-ops@thread.tacv2/1731000000001");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("Plan shows production at risk per shutdown window with the durations used (#337)", async () => {
  await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
  await page.route("**/plan/at-risk?*", (route) => route.fulfill({ json: { start: "2026-11-12T00:00:00Z", end: "2027-02-10T00:00:00Z", days: 90,
    basis: "Wells behind each unit on the flow network, at their latest test rate, for the time the unit is down; a well is counted once however many overlapping jobs take it down.",
    windows: [{ start: "2026-11-22T00:00:00Z", end: "2026-11-25T00:00:00Z", untested: ["KR 14-01H"],
      assumptions: ["SAP maintenance plans give a due date, not an outage length: one day is assumed"],
      items: [{ id: 1, title: "Compressor valve change", kind: "shutdown", hours: 48, assumed: null, start: "2026-11-22T00:00:00Z",
        end: "2026-11-24T00:00:00Z", units: [{ id: "fz-k", label: "B1-K-2001" }], wells: 2 },
      { id: 2, title: "Compressor 4000-hour service", kind: "maintenance", hours: 24, assumed: "SAP maintenance plans give a due date, not an outage length: one day is assumed",
        start: "2026-11-24T00:00:00Z", end: "2026-11-25T00:00:00Z", units: [{ id: "fz-k", label: "B1-K-2001" }], wells: 2 }],
      wells: [{ id: "w1", label: "KR 12-03H", hours: 72, rates: { gas_rate: { value: 841, unit: "kbbl/d", at: "2026-11-01" } } },
        { id: "w2", label: "KR 14-01H", hours: 72, rates: {} }],
      at_risk: [{ quantity: "gas_rate", value: 2523, unit: "Mscf" }] }] } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/plan`);
  const card = page.locator(".plan-at-risk");
  await card.getByText("Gas about 2,500 Mscf").waitFor();  // an estimate, to two figures (#14)
  await card.getByText("counted once", { exact: false }).waitFor();
  await card.getByRole("button", { name: /Gas about 2,500 Mscf/ }).click();
  await card.getByText("Compressor valve change: 48 h down (B1-K-2001)").waitFor();
  await card.getByText("Assumption: SAP maintenance plans give a due date, not an outage length: one day is assumed.").waitFor();
  await card.getByText("No test on record, so not counted: KR 14-01H.").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("a turnaround with a schedule shows its progress against the baseline and the slip (#360)", async () => {
  const scope = { revision: "TA26", revisions: ["TA26"], as_of: "2026-03-01", planned_start: null, scoped_work: [],
    shutdown_plans_not_in_scope: [], bad_actors_not_in_scope: [], spares_out_of_stock: [], window: null, on_plan: [],
    ride_along: [], shutdown_outside: [], schedule: { project: "TA26", as_of: "2026-03-01", late: [], slipped: ["A0100"] } };
  const asked = [];
  await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
  await page.route("**/turnarounds?*", (route) => route.fulfill({ json: scope }));
  await page.route("**/analytics/figures/turnaround-progress*", (route) => { asked.push(route.request().url()); return route.fulfill({ json: {
    kind: "turnaround-progress", title: "Turnaround TA26 progress", sources: [],
    spec: { data: [{ type: "scatter", mode: "lines", name: "Planned (baseline)", x: ["2026-02-01", "2026-03-01"], y: [0, 40] }], layout: {} },
    summary: { context: "Schedule as of 1 Mar 2026 · 8 activities counted", headline: "30% earned against 40% planned: 10 points behind the plan, forecast to finish 14 days after its baseline.",
      stats: [{ label: "Earned", value: "30", unit: "%" }], notes: [], source: "the planning system's schedule (activities)",
      warnings: ["Not counted: A0010, a percent complete of 112, outside 0 to 100."],
      tables: [{ title: "Slipped activities · 1", note: null, columns: ["Activity", "Days slipped"], rows: [["A0100", "14"]] }] } } }); });
  await page.goto(`${url}/#/plan?revision=TA26`);
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Progress against the baseline" }) });
  await card.getByText("10 points behind the plan", { exact: false }).waitFor();
  await card.getByText("Not counted: A0010, a percent complete of 112, outside 0 to 100.").waitFor();
  await card.getByRole("button", { name: "Slipped activities · 1" }).waitFor();
  assert.ok(asked.some((u) => u.includes("revision=TA26")));
});

const QUALITY_NONE = { since: "", until: "", source: "", note: "", limits: null, limit_basis: "", gap_factor: 2.5,
  series: [], summary: { series: 0, sample_points: 0, drifting: 0, with_gaps: 0, limits_loaded: 0 } };
const GL_NONE = { window: ["", ""], days: 3, source: "", note: "", wells: [], summary: { heading: 0, unstable: 0, steady: 0,
  too_little_data: 0, wells: 0 } };
const AF_NONE = { since: "", until: "", note: "", verdict: "no_daily_report", flags: [], months: [], summary: { months: 0 } };
const WELLS_NONE = { wells_screened: 0, patterns: [], source: "", note: "", thresholds: { water_cut_step_points: 15,
  gor_rise: 1.3, stale_days: 90 }, staleness: null };
const LDAR_NONE = { since: "", until: "", note: "No LDAR survey recorded in the window: leaks on every tag are unknown, not absent.",
  leak_ppm: 500, repeat_surveys: 2, coverage_days: 365, verdict: "no_surveys", surveys: [], repeat_leakers: [],
  coverage: { in_scope: 0, covered: 0, unknown: [] } };
const RP_NONE = { productivity: { verdict: "no_surveys", unit: "", threshold: 0.75, note: "", assumptions: [], wells: [] },
  material_balance: { since: "", until: "", verdict: "unknown", note: "", assumptions: [] } };
const GB_NONE = { since: "", until: "", note: "", source: "", threshold_pct: 2, verdict: "no_daily_report", missing_terms: [],
  days: [], episodes: [], summary: { days: 0 } };
const WI_NONE = {
  voidage: { since: "", until: "", note: "No water injection recorded in the window.", missing_pvt: [], verdict: "no_injection",
    months: [], summary: { months: 0 }, thresholds: { vrr_low: 0.9, vrr_high: 1.1, months: 3, test_days: 120 } },
  hall: { since: "", until: "", note: "", verdict: "no_injection", thresholds: { months: 3, rise: 1.25, fall: 0.8 }, injectors: [] } };
const WE_NONE = { since: "", until: "", by: "quarter", source: "", note: "", periods: [],
  thresholds: { repeat_days: 30, min_orders: 5 }, summary: {} };
const BURN_NONE = { since: "", until: "", source: "", note: "", months: [], summary: { created: 0, closed: 0,
  open_at_start: 0, open_at_end: null, trend: "steady" }, lag: { orders: 0, with_notification: 0, without_notification: 0,
  ordered_before_notified: 0, median_days: null, p90_days: null, max_days: null, longest: [] } };
const ACCOUNTS_NONE = { reconciliation: { since: "", until: "", tolerance_pct: 1, months: [], summary: { agrees: 0,
  differs: 0, preliminary: 0, incomplete: 0, no_accounting: 0, no_operational: 0, not_compared: 0 }, sources: { operational: "", accounting: "" },
  note: "" }, unit_cost: { since: "", until: "", currencies: [], months: [], window: {}, sources: { cost: "", volume: "" }, note: "" } };

// The plant's own analyses moved from the retired Scorecard into the reports they belong to (`view` panels). Each test
// below opens a report drawing every one of them, its own reads mocked by the test.
const VIEW_NAMES = ["across-assets", "wells-forecast", "well-screen", "allocation-factor", "intervention-gains", "gas-balance",
  "gas-lift-heading", "water-injection", "reservoir-pressure", "quality", "cost-of-unreliability", "leak-surveys",
  "alarm-performance", "backlog-burn", "work-execution", "accounts"];
async function openViews(page, path = "#/reports/production") {
  const win = { key: "30d", at: "2025-12-30", start: "2025-12-01", end: "2025-12-30", days: 30, label: "30 days to 30 Dec 2025",
    previous: { start: "2025-11-01", end: "2025-11-30" } };
  const scope = { id: "fz-f1", label: "OKAN", kind: "facility" };
  const view = { scope, window: win, repeats: {}, scopes: [scope], definition: { schema: 1, key: "production",
    title: "Production and deferment", version: 1, for: [], scope: { kinds: ["facility"] },
    window: { default: "30d", options: ["30d"] }, source: "platform",
    rows: [{ id: "views", panels: VIEW_NAMES.map((v) => ({ id: v, type: "view", view: v, size: 2 })) }] } };
  await page.route("**/reports/production?*", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/production", (route) => route.fulfill({ json: view }));
  await page.route("**/reports/production/panels/**", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    return route.fulfill({ json: { id, type: "view", view: id, title: id, scope, window: win, as_of: null, note: null,
      scoped: true, refs: [], href: null } });
  });
  await page.goto(`${url}/${path}`);
}

test("Scorecard's old links open Production and deferment for the same window and day", async () => {
  await openViews(page, "#/scorecard?days=90&until=2025-12-30");
  await page.waitForURL(/#\/reports\/production\?window=90d&at=2025-12-30$/);
});

// P7.3b (#336): on How the plant is running, wells under their own forecast stand apart from natural decline, with the
// field line, the test the loss started from and the downtime beside it; wells with too few tests are listed, not fitted.
test("Wells under their own forecast are listed with the field line, and thin wells aren't fitted (#336)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: {
    since: "2024-12-31", until: "2025-12-31", unit: "bbl/d oil", source: "well tests (the actual)",
    note: "A gap is a lead for review; the reservoir cause stays unknown.",
    field: { wells_compared: 2, forecast_bbld: 170, actual_bbld: 135, gap_bbld: -35, below_forecast: ["OK-J03-02"], above_forecast: [] },
    wells: [
      { id: "fz-well-1", well: "OK-J03-02", verdict: "below_forecast", gap_bbld: -33.7, below_since: "2025-06-08",
        latest: { at: "2025-12-21", actual_bbld: 50.5, forecast_bbld: 84.2, low_bbld: 84.0, high_bbld: 84.4 },
        downtime: [{ id: "fz-downtime-1", start: "2025-07-13T08:00", reason: "Well intervention", lost_oil_bbl: 76 }] },
      { id: "fz-well-2", well: "OK-J07-05", verdict: "on_forecast", gap_bbld: 5.5, downtime: [] },
    ],
    not_fitted: [{ id: "fz-well-3", well: "OK-J01-01", tests_before: 3, reason: "3 readings, fewer than the 6 it needs" }],
  } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await openViews(page);
  const card = page.locator(".wells-forecast");
  await card.getByText("Across 2 wells the latest tests make 135 bbl/d against a forecast of 170 bbl/d", { exact: false }).waitFor();
  const row = card.locator('tr[data-well="OK-J03-02"]');
  await row.getByText("-33.7 bbl/d").waitFor();
  await row.getByText("2025-06-08").waitFor();
  await row.getByText("Well intervention").waitFor();
  assert.equal(await card.locator('tr[data-well="OK-J07-05"]').count(), 0);  // on its decline: not a lead
  await card.getByRole("button", { name: "1 wells with too few tests to forecast" }).click();
  await card.getByText("OK-J01-01: 3 readings, fewer than the 6 it needs", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P7.3c (#352): the cost of unreliability by unit shows the price and currency with every number, adds the parts only
// when they share a currency, and says why not otherwise.
test("Cost of unreliability shows each part with its currency and never adds an unknown one (#352)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: {
    since: "2024-12-31", until: "2025-12-31", price: { oil_bbl: 470, currency: "USD", source: "pack okan" },
    order_currencies: ["USD", "unknown"], units_total: 2, source: "downtime and corrective orders",
    note: "An operational estimate, not a financial figure.",
    units: [
      { id: "fz-tag-1", unit: "40-V-2002", description: "ST2 Production Separator", lost_oil_bbl: 300, lost_oil_value: 141000,
        order_cost: { unknown: 55936 }, orders: 1, orders_without_cost: 0, total: null, total_currency: null,
        why_no_total: "its order cost has no currency in the source, not USD, so the parts aren't added" },
      { id: "fz-tag-2", unit: "20-K-2300A", description: null, lost_oil_bbl: 200, lost_oil_value: 94000,
        order_cost: { USD: 6000 }, orders: 2, orders_without_cost: 1, total: 100000, total_currency: "USD", why_no_total: null },
    ] } }));
  await openViews(page);
  const card = page.locator(".cost-unreliability");
  await card.getByText("Lost oil at 470 USD per bbl (pack okan)", { exact: false }).waitFor();
  const sep = card.locator('tr[data-unit="40-V-2002"]');
  await sep.getByText("$141,000").waitFor();
  await sep.getByText("55,936 (currency unknown)").waitFor();
  await sep.getByText("no currency in the source", { exact: false }).waitFor();
  const k = card.locator('tr[data-unit="20-K-2300A"]');
  await k.getByText("$100,000").waitFor();
  await k.getByText("2 orders, 1 without a cost").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P7.5a (#340): did the well work pay off? Each intervention's oil after against the decline before it; a side with no
// test is unknown, not zero.
test("Interventions show their gain net of decline, and unknown where a side has no test (#340)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: {
    since: "2024-01-01", until: "2025-12-31", source: "downtime records and well tests",
    note: "Attribution is not proof.",
    summary: { interventions: 2, said: 1, unknown: 1, gained: 0, lost: 0, no_clear_change: 1, net_gain_bbld: 20.7 },
    interventions: [
      { id: "fz-downtime-1", well_id: "fz-well-1", well: "OK-J20-01", start: "2024-04-04T08:00", reason: "Well intervention",
        verdict: "no_clear_change", tests_before: 3, tests_after: 3, oil_before_bbld: 59.6, oil_after_bbld: 65.6,
        oil_expected_bbld: 45, oil_range_bbld: [29.2, 69.7], gain_bbld: 20.7, water_cut_change_pct: 2.2, gor_change: 3 },
      { id: "fz-downtime-2", well_id: "fz-well-2", well: "OK-J14-05", start: "2024-01-07T08:00", reason: "Well intervention",
        verdict: "unknown", why: "too few tests before it to net out decline: 1 reading, fewer than the 3 it needs",
        tests_before: 1, tests_after: 4, water_cut_change_pct: 1.4, gor_change: null },
    ] } }));
  await openViews(page);
  const card = page.locator(".intervention-gains");
  await card.getByText("2 interventions, 0 gained, 0 lost, 1 no clear change, 1 unknown", { exact: false }).waitFor();
  const one = card.locator('tr[data-intervention="OK-J20-01 2024-04-04"]');
  await one.getByText("+20.7 bbl/d net of decline").waitFor();
  await one.getByText("90% range 29.2 to 69.7").waitFor();
  const unk = card.locator('tr[data-intervention="OK-J14-05 2024-01-07"]');
  await unk.locator(".ui-badge").getByText("unknown").waitFor();
  await unk.getByText("too few tests before it", { exact: false }).waitFor();
  assert.equal(await unk.locator('td[data-label="Oil after"]').innerText().then((t) => t.startsWith("unknown")), true);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P7.5b: across assets, the same KPIs for every field the person may open; a field they aren't granted is named as
// left out, never read (D6), and an empty field reads unknown.
test("Across assets compares granted fields on the same KPIs and names the ones left out (P7.5b)", async () => {
  const side = (value) => ({ since: "2025-12-01", through: "2025-12-30", value, records: 0, refs: [], note: null });
  const card = (through, pe, verdict) => ({ days: 30, now: { since: "2025-12-01", through }, before: { since: "", through: "" },
    unknown: [], note: "", kpis: [{ key: "production_efficiency", label: "Production efficiency", unit: "%", better: "higher",
      source: "daily reports", definition: "", now: side(pe), before: side(99), change: null, verdict }] });
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: card("2025-12-30", 99.5, "better") }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: {
    days: 30, left_out: ["delta"], note: "Only the projects you are granted are shown.",
    kpis: [{ key: "production_efficiency", label: "Production efficiency", unit: "%", better: "higher" }],
    projects: [{ project: "okan", scorecard: card("2025-12-30", 99.5, "better") },
               { project: "ridge", scorecard: card("2026-11-11", null, "unknown") }] } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await openViews(page);
  const fleet = page.locator(".across-assets");
  await fleet.getByRole("columnheader", { name: /ridge/ }).waitFor();
  const row = fleet.locator('tr[data-kpi="production_efficiency"]');
  await row.locator('td[data-project="okan"]').getByText("99.5%").waitFor();
  assert.equal(await row.locator('td[data-project="ridge"] .kpi-unknown').innerText(), "unknown");  // not 0
  await fleet.getByText("Not shown, because you aren't granted them: delta.").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P7.5c (#372): against the accounts. A month's daily reports against what production accounting closed, both
// sources and both periods cited; a month accounting hasn't closed concludes nothing; cost per bbl stays per currency.
test("Against the accounts cites both sources and periods, and keeps currencies apart (#372)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  const op = (since, through, days, value) => ({ value, days, days_expected: 31, since, through,
    refs: ["fz-production_day-1", "fz-production_day-2"], source: "daily allocated production" });
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: {
    reconciliation: { since: "2024-12-31", until: "2025-12-31", tolerance_pct: 1, sources: {
      operational: "daily allocated production (EC DAY001 daily reports)", accounting: "production accounting" },
      note: "The accounted volume is the authority.",
      summary: { agrees: 1, differs: 1, preliminary: 1, incomplete: 0, no_accounting: 0, no_operational: 0, not_compared: 0 },
      months: [
        { period: "2025-12", product: "oil", unit: "bbl", difference: 1300, difference_pct: 0.59, verdict: "preliminary",
          why: "accounting hasn't closed 2025-12 (preliminary); daily reports cover 30 of its 31 days",
          operational: op("2025-12-01", "2025-12-30", 30, 222000), accounting: { value: 220700, status: "preliminary",
            since: "2025-12-01", through: "2025-12-31", comment: null, record: "fz-accounting_volume-12", source: "" } },
        { period: "2025-08", product: "oil", unit: "bbl", difference: 7400, difference_pct: 3.3, verdict: "differs",
          why: "the daily reports sum +3.3 % against the accounted volume; for production accounting to resolve",
          operational: op("2025-08-01", "2025-08-31", 31, 231400), accounting: { value: 224000, status: "final",
            since: "2025-08-01", through: "2025-08-31", comment: "Export meter proved 2025-08-14; new factor applied to the month.",
            record: "fz-accounting_volume-8", source: "" } },
        { period: "2025-07", product: "oil", unit: "bbl", difference: 900, difference_pct: 0.4, verdict: "agrees",
          why: "within 1 % of the accounted volume", operational: op("2025-07-01", "2025-07-31", 31, 230000),
          accounting: { value: 229100, status: "final", since: "2025-07-01", through: "2025-07-31", comment: null,
            record: "fz-accounting_volume-7", source: "" } },
      ] },
    unit_cost: { since: "2024-12-31", until: "2025-12-31", currencies: ["NGN", "USD"], sources: { cost: "cost ledger",
      volume: "production accounting" }, note: "Each currency apart.",
      window: { USD: { cost: 4762829, oil_bbl: 226142, per_bbl: 21.06 }, NGN: { cost: 382107919, oil_bbl: 226142, per_bbl: 1689.68 } },
      months: [
        { period: "2025-11", currency: "USD", cost: 4762829, by_element: { Maintenance: 1635550 }, oil_bbl: 226142,
          oil_status: "final", per_bbl: 21.06, why_unknown: null, refs: [] },
        { period: "2025-11", currency: "NGN", cost: 382107919, by_element: { Logistics: 382107919 }, oil_bbl: 226142,
          oil_status: "final", per_bbl: 1689.68, why_unknown: null, refs: [] },
      ] } } }));
  await openViews(page);
  const card = page.locator(".against-accounts");
  await card.getByText("oil and gas by month: 1 agree within 1%, 1 differ, 1 preliminary, 0 can't be compared", { exact: false }).waitFor();
  const aug = card.locator('tr[data-month="2025-08 oil"]');
  await aug.locator(".ui-badge").getByText("differs").waitFor();
  await aug.getByText("2025-08-01 to 2025-08-31, 31 days").waitFor();
  await aug.getByText("2025-08-01 to 2025-08-31, final").waitFor();
  await aug.getByText("Export meter proved", { exact: false }).waitFor();
  const dec = card.locator('tr[data-month="2025-12 oil"]');
  await dec.locator(".ui-badge").getByText("preliminary").waitFor();
  await dec.getByText("30 of its 31 days", { exact: false }).waitFor();
  await card.locator('[data-currency="USD"]').getByText("21.06 USD/bbl").waitFor();
  await card.locator('[data-currency="NGN"]').getByText("1,689.68 NGN/bbl").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// #350: do problems come back on the same unit, and does the work raised for them close? Linked work is a proxy.
test("Incidents show repeats per unit, work that closed before a repeat, and open linked work by age (#350)", async () => {
  await page.route("**/incidents?*", (route) => route.fulfill({ json: { total: 0, items: [] } }));
  await page.route("**/feedback/briefs", (route) => route.fulfill({ json: { incidents: 0, rated: 0, ratings: 0, items: [] } }));
  await page.route("**/incidents/repeats", (route) => route.fulfill({ json: {
    since: "2024-01-01", until: "2025-12-31", as_of: "2025-12-30", follow_days: 30, source: "incidents and work orders",
    note: "Linked work is a proxy, not an action register.",
    units: [
      { unit_id: "fz-tag-1", unit: "20-K-2300A", incidents: 3, repeat: true, days_between: [21, 335], lost_oil_bbl: 300,
        came_back_after_closed_work: [{ incident: "fz-incident-3", start: "2025-06-24", after: "fz-incident-2", closed_orders: ["fz-work_order-1"] }],
        items: [
          { id: "fz-incident-1", start: "2024-06-11", description: "tripped on high discharge temp", linked_orders: 0, open_orders: 0 },
          { id: "fz-incident-2", start: "2024-07-02", description: "tripped again", linked_orders: 1, open_orders: 0 },
          { id: "fz-incident-3", start: "2025-06-24", description: "tripped", linked_orders: 1, open_orders: 1 }] },
      { unit_id: "fz-tag-2", unit: "20-V-2001", incidents: 1, repeat: false, days_between: [], lost_oil_bbl: 20,
        came_back_after_closed_work: [], items: [{ id: "fz-incident-4", start: "2024-11-05", description: "level trip", linked_orders: 0, open_orders: 0 }] },
    ],
    open_work: [{ id: "fz-work_order-2", order: "50000300", type: "PM01", status: "REL", open: true, start: "2025-07-01",
      finish: null, age_days: 182, age_band: "over 180 days", incident: "fz-incident-3", link: "on_unit_after",
      notification: null, description: "Replace discharge temperature switch" }],
    closed_work: [],
    summary: { incidents: 4, units: 2, repeat_units: 1, came_back_after_closed_work: 1, linked_orders: 2, open_orders: 1,
      incidents_without_linked_work: 2, open_by_age: { "under 30 days": 0, "30 to 90 days": 0, "90 to 180 days": 0, "over 180 days": 1 } } } }));
  await page.goto(`${url}/#/incidents`);
  const card = page.locator(".incident-repeats");
  await card.getByText("4 incidents on 2 units, 1 with more than one", { exact: false }).waitFor();
  const unit = card.locator('tr[data-unit="20-K-2300A"]');
  await unit.locator(".ui-badge").waitFor();
  await unit.getByText("21, 335").waitFor();
  await unit.getByText("Came back on", { exact: false }).waitFor();
  await card.locator('[data-band="over 180 days"]').getByText("over 180 days: 1").waitFor();
  await card.getByText("182 days old, corrective order on the unit soon after", { exact: false }).waitFor();
  await card.getByText("Linked work is a proxy, not an action register.", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// #348: is the backlog under control? Created against closed each month, open at month end, and the notification-to-
// order lag with the orders that had no notification counted and left out.
test("The backlog burn shows created against closed and the lag, leaving out orders with no notification (#348)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  const m = (month, created, closed, open) => ({ month, since: `${month}-01`, until: "", created, closed, net: created - closed,
    open_at_end: open, closed_without_finish: 0, by_type: {} });
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: {
    since: "2025-01-01", until: "2025-12-31", source: "SAP work orders", note: "The lag covers only orders raised for a notification.",
    months: [m("2025-11", 11, 5, 29), m("2025-12", 6, 3, 32)],
    summary: { created: 17, closed: 8, open_at_start: 23, open_at_end: 32, trend: "growing" },
    lag: { orders: 17, with_notification: 7, without_notification: 10, ordered_before_notified: 0, median_days: 1,
      p90_days: 7, max_days: 16, longest: [{ order: "fz-work_order-1", label: "50000271", notification: "fz-notification-1",
        notified: "2025-09-29", ordered: "2025-10-15", lag_days: 16, type: "PM01", priority: "2" }] } } }));
  await openViews(page);
  const card = page.locator(".backlog-burn");
  await card.getByText("17 orders created, 8 closed; open went from 23 to 32", { exact: false }).waitFor();
  await card.locator(".ui-badge").getByText("growing").waitFor();
  await card.locator('tr[data-month="2025-12"] td[data-label="Open at month end"]').getByText("32").waitFor();
  // the table starts where the sentence does (#1386): the open orders on its first day, then each month's end
  await card.locator('tr[data-month="start"] td[data-label="Open at month end"]').getByText("23").waitFor();
  assert.equal(await card.locator("tbody tr").first().getAttribute("data-month"), "start");
  await card.getByText("Median 1 days, 90% within 7, longest 16", { exact: false }).waitFor();
  await card.getByText("10 of 17 orders had no notification and are left out.", { exact: false }).waitFor();
  await card.getByText("16 days, notified 2025-09-29, ordered 2025-10-15", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});


// #339: which wells' water cut stepped up or GOR climbed, and is each well's latest test recent enough to trust.
test("The well screen shows water cut steps, GOR climbs and stale tests, with cumulative labelled estimated (#339)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: {
    wells_screened: 3, source: "well tests", note: "Patterns are suggestions for the engineer, not mechanisms.",
    thresholds: { water_cut_step_points: 15, gor_rise: 1.3, stale_days: 90 },
    patterns: [
      { well_id: "fz-well-1", well: "OK-J03-02", verdict: "water_cut_step", tests: 40, gor_climb: null,
        water_cut_step: { at: "2025-06-08", record: "t1", cum_oil_bbl: 46195, water_cut_before_pct: 25.2,
          water_cut_after_pct: 72, oil_before_bbld: 180, oil_after_bbld: 70 } },
      { well_id: "fz-well-2", well: "OK-J05-01", verdict: "gor_climb", tests: 40, water_cut_step: null,
        gor_climb: { first_gor: 110, latest_gor: 160, ratio: 1.45 } }],
    staleness: { as_of: "2025-12-30", max_days: 90, note: "A test older than 90 days is stale.",
      summary: { current: 1, stale: 1, no_test_on_file: 1, wells: 3, stale_share_pct: 33.3, median_age_days: 60,
        oldest_days: 120 },
      wells: [
        { id: "fz-well-3", well: "OK-J07-04", tests: 12, latest_test: "2025-09-01", age_days: 120, status: "stale" },
        { id: "fz-well-4", well: "OK-NWP-G1", tests: 0, latest_test: null, age_days: null, status: "no_test_on_file" },
        { id: "fz-well-1", well: "OK-J03-02", tests: 40, latest_test: "2025-12-01", age_days: 29, status: "current" }] } } }));
  await openViews(page);
  const card = page.locator(".well-screen");
  await card.getByText("1 of 3 wells tested within 90 days at 2025-12-30", { exact: false }).waitFor();
  await card.getByText("latest test 2025-09-01, 120 days old", { exact: false }).waitFor();
  await card.getByText("OK-NWP-G1").waitFor();
  await card.locator('tr[data-well="OK-J03-02"] .ui-badge').getByText("water cut step").waitFor();
  await card.locator('tr[data-well="OK-J03-02"]').getByText("Water cut 25.2% to 72% on 2025-06-08", { exact: false }).waitFor();
  await card.locator('tr[data-well="OK-J03-02"]').getByText("(estimated from tests)", { exact: false }).waitFor();
  await card.locator('tr[data-well="OK-J05-01"]').getByText("GOR 110 to 160 scf/bbl (x1.45)", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// #338: are the well tests still good? Allocated oil over the wells' tested offer each month, shut-in wells out.
test("Allocated oil against well tests shows the monthly factor, its flags and the test age (#338)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  const m = (month, factor, raw, days, out, age) => ({ month, days, days_left_out: out,
    left_out: { facility_or_tag_downtime: out, field_trip: 0 }, allocated_bbl: 0, offered_bbl: 0, factor,
    factor_ignoring_downtime: raw, wells_offering: 174, well_days_shut_in: 1, wells_without_a_live_test: 0,
    median_test_age_days: age, max_test_age_days: 40 });
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: {
    since: "2025-01-01", until: "2025-12-31", note: "Well status history isn't loaded.", verdict: "low",
    flags: ["low", "drifting"], months: [m("2025-11", 0.795, 0.79, 30, 0, 16), m("2025-12", 0.789, 0.785, 29, 1, 17)],
    summary: { months: 12, factor: 0.766, first_months_factor: 0.727, latest_months_factor: 0.795, drift: 0.068,
      days_used: 352, days_left_out: 12, band: [0.9, 1.1], drift_threshold: 0.05, drift_months: 3, test_days: 120 } } }));
  await openViews(page);
  const card = page.locator(".allocation-factor");
  await card.getByText("allocated over tested oil 0.766 (band 0.9 to 1.1)", { exact: false }).waitFor();
  await card.getByText("first 3 months 0.727, latest 0.795", { exact: false }).waitFor();
  await card.locator(".ui-badge").getByText("drifting").waitFor();
  await card.locator('tr[data-month="2025-12"] td[data-label="Days used"]').getByText("(1 left out)", { exact: false }).waitFor();
  await card.locator('tr[data-month="2025-12"] td[data-label="Median test age"]').getByText("17 days").waitFor();
  await card.getByText("Well status history isn't loaded.", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// #341: which gas lifted wells head, with the cycle's period and swing and which signals cycle together.
test("Gas lift heading lists the heading wells with their cycle and the signals cycling together (#341)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: {
    window: ["2025-12-28T00:00", "2025-12-31T00:00"], days: 3, source: "historian", note: "Candidates for the engineer.",
    thresholds: { swing_pct: 2, same_period: 0.25, step_minutes: 5, min_readings: 288 },
    summary: { heading: 1, unstable: 0, steady: 141, too_little_data: 0, wells: 142 },
    wells: [
      { well_id: "fz-well-1", well: "OK-J12-08", verdict: "heading", period_min: 75, casing_swing_psi: 2.6,
        casing_swing_pct: 4.2, r: 99, cycling_together: ["casing_pressure", "wellhead_pressure"] },
      { well_id: "fz-well-2", well: "OK-J19-04", verdict: "steady", period_min: null, casing_swing_psi: 0.26,
        casing_swing_pct: 0.4, r: 2.3, cycling_together: [] }] } }));
  await openViews(page);
  const card = page.locator(".gas-lift-heading");
  await card.getByText("1 of 142 gas lifted wells heading, 0 unstable", { exact: false }).waitFor();
  const row = card.locator('tr[data-well="OK-J12-08"]');
  await row.locator(".ui-badge").getByText("heading").waitFor();
  await row.getByText("every 75 min, casing swings 2.6 (4.2% of level)", { exact: false }).waitFor();
  await row.getByText("casing, wellhead").waitFor();
  assert.equal(await card.locator('tr[data-well="OK-J19-04"]').count(), 0);  // steady wells aren't listed
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// #342: separator and export quality, each analyte against itself, gaps in sampling shown, no specification claimed.
test("Separator and export quality shows each analyte against itself, gaps and drifts, with no limit claimed (#342)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  const s = (point, analyte, a, b, pct, gaps, drift) => ({ subject: "fz-tag-1", label: "10-V-2001", sample_point: point,
    analyte, unit: "mg/L", samples: 27, first: "2025-01-03", last: "2025-12-29", latest: b, low: 10, high: 60,
    first_half_median: a, latest_3_median: b, change_pct: pct, below_detection: 0, usual_interval_days: 13, gaps, drift });
  await page.route("**/plant/quality", (route) => route.fulfill({ json: {
    since: "2025-01-01", until: "2025-12-31", source: "lab", limits: null, limit_basis: "", gap_factor: 2.5,
    note: "No export specification or discharge limit is loaded: trend only, no on or off specification claim.",
    summary: { series: 2, sample_points: 2, drifting: 1, with_gaps: 1, limits_loaded: 0 },
    series: [
      s("HP separator water outlet", "oil_in_water", 20.7, 43.3, 109.2, [],
        { direction: "up", level: 43.3, baseline: 20.7, change: 1.09, since: "2025-11-20T09:00" }),
      s("Export oil", "bsw", 0.35, 0.36, 4.6, [{ from: "2025-07-01", to: "2025-08-20", days: 50 }], null)] } }));
  await openViews(page);
  const card = page.locator(".quality-trend");
  await card.getByText("2 analytes at 2 sample points, 1 drifting off their own level, 1 with gaps",
    { exact: false }).waitFor();
  await card.locator('tr[data-series="HP separator water outlet|oil_in_water"] .ui-badge').getByText("drifting up").waitFor();
  await card.locator('tr[data-series="HP separator water outlet|oil_in_water"]').getByText("(+109.2%)", { exact: false }).waitFor();
  await card.locator('tr[data-series="Export oil|bsw"]').getByText("no sample 2025-07-01 to 2025-08-20 (50 days)").waitFor();
  await card.getByText("no on or off specification claim", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// #351: what explains the flare? Each episode above the baseline with the records around it, or its cause unknown.
test("Incidents show flare episodes with the records around them, or the cause unknown (#351)", async () => {
  await page.route("**/incidents?*", (route) => route.fulfill({ json: { total: 0, items: [] } }));
  await page.route("**/feedback/briefs", (route) => route.fulfill({ json: { incidents: 0, rated: 0, ratings: 0, items: [] } }));
  await page.route("**/incidents/repeats", (route) => route.fulfill({ json: { units: [] } }));
  const ep = (start, volume, causes) => ({ source: "daily_report", subject: "fz-production_day-1", label: start, point: null,
    start: `${start}T00:00`, end: "", peak: volume + 40, baseline: 40, uom: "kbbl/d", volume, volume_unit: "Mscf",
    attributed: causes.length > 0, causes });
  await page.route("**/incidents/flare", (route) => route.fulfill({ json: {
    since: "2025-01-01", until: "2025-12-31", source: "daily report", thresholds: { day_spike: 1.5, day_base: 30, spike: 3 },
    note: "Evidence for the flaring report, not an emissions inventory or a compliance finding.",
    days: [{ day: "2025-12-30", flare_mscf: 40, baseline_mscf: 40 }],
    episodes: [
      ep("2025-11-08", 170, []),
      ep("2025-02-10", 1100, [{ kind: "downtime", id: "fz-downtime-1", at: "2025-02-10T08:00",
        text: "EXT-EGP Escravos Gas Plant curtailed export" }])],
    summary: { days: 365, flare_mscf: 16383, episodes: 2, attributed: 1, unknown: 1, over_baseline_mscf: 1270,
      explained_mscf: 1100, explained_share_pct: 86.6, by_reason_mscf: { "EXT-EGP": 1100, unknown: 170 } },
    systems: [{ subject: "fz-tag-flr", label: "25-FT-4003", point: "fz-timeseries-flr", devices: 13, sources: [
      { area: "fz-area-10", area_label: "OKAN-10", area_name: "OKA_PP Okan Production Platform", devices: ["10-PSV-2001"], items: ["10-V-2001"] },
      { area: "fz-area-20", area_label: "OKAN-20", area_name: "OK_GGCP Okan Gas Gathering and Compression Platform", devices: ["20-PSV-2001"], items: ["20-V-2001"] }] }],
    allocation: { mscf: 16343, unit: "Mscf", source: "production accounting's daily flare allocation", sources: [
      { source: "fz-area-20", label: "OKAN-20", name: "OK_GGCP Okan Gas Gathering and Compression Platform", mscf: 11924,
        share_pct: 73, by_kind: { routine: 10192, "non-routine: export curtailment": 1613 }, by_basis: { estimated: 9005, metered: 2919 } }] } } }));
  await page.goto(`${url}/#/incidents`);
  const card = page.locator(".flare-attribution");
  await card.getByText("2 episodes above the baseline (1 with records around them, 1 cause unknown)",
    { exact: false }).waitFor();
  await card.getByText("the records explain 86.6% of the", { exact: false }).waitFor();
  await card.locator('li[data-start="2025-11-08"] .ui-badge').getByText("cause unknown").waitFor();
  await card.locator('li[data-start="2025-02-10"]').getByText("Downtime 2025-02-10 08:00:", { exact: false }).waitFor();
  await card.getByText("not an emissions inventory", { exact: false }).waitFor();
  await card.getByText("13 relief, blowdown and control", { exact: false }).waitFor();
  await card.getByRole("link", { name: "OK_GGCP Okan Gas Gathering and Compression Platform" }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// P3.10b (#840): the alarm system's rate, its floods with their top contributors and its bad actors, each with its case;
// nothing to acknowledge.
test("Alarm performance shows the rate, floods and bad actors with their cases, and nothing to acknowledge (P3.10b)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/alarm-performance", (route) => route.fulfill({ json: {
    window: ["2025-06-23T00:00", "2025-06-25T00:00"], days: 2, alarms: 258, per_hour: 5.38, target_per_hour: 6,
    flood_per_10min: 10, standing_hours: 24, repeats: 12, synthetic: true, note: "Not alarms to acknowledge.",
    floods: [{ start: "2025-06-24T14:00", end: "2025-06-24T14:40", alarms: 223, peak_10_min: 173,
      top: [{ point: "20-FT-2100A", alarms: 2 }, { point: "20-PT-2300A", alarms: 2 }], case: 41 }],
    bad_actors: [{ point: "OK_J07_05.CASP", point_id: "p1", kinds: ["standing"], limits: ["lo 62.3"],
      since: "2025-06-05T09:00", alarms: 0, case: null },
      { point: "10LT2004", point_id: "p2", kinds: ["repeating"], limits: [], since: "2025-06-23T01:00", alarms: 15,
        case: 42 }],
    open_cases: [] } }));
  await openViews(page);
  const card = page.locator(".alarm-performance");
  await card.getByText("258 alarms, 5.38 an hour against a target of 6", { exact: false }).waitFor();
  assert.equal(await card.getByText("over target").count(), 0);  // under target
  const flood = card.locator('tr[data-flood="2025-06-24T14:00"]');
  await flood.getByText("223, 173 in 10 minutes").waitFor();
  await flood.getByText("20-FT-2100A (2), 20-PT-2300A (2)").waitFor();
  assert.equal(await flood.locator('a[href="#/cases/41"]').count(), 1);
  const standing = card.locator('tr[data-point="OK_J07_05.CASP"]');
  await standing.locator(".ui-badge").getByText("standing").waitFor();
  await standing.getByText("lo 62.3 on since 2025-06-05 09:00").waitFor();
  await standing.getByText("none yet").waitFor();
  await card.locator('tr[data-point="10LT2004"]').getByText("15 alarms in the window").waitFor();
  assert.equal(await card.getByRole("button", { name: /acknowledge/i }).count(), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

// #373: does work finish when planned, and do repairs hold? Per quarter, a small quarter says too little data.
test("Schedule compliance and repeat repairs per quarter, with too little data said, not zero (#373)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: {
    since: "2024-01-01", until: "2025-12-31", by: "quarter", source: "SAP work orders", note: "Measures the records, not people or crews.",
    thresholds: { repeat_days: 30, min_orders: 5 },
    summary: { finished_with_due_date: 28, on_time: 24, late: 4, schedule_compliance_pct: 85.7, corrective: 13, repeats: 3,
      repeat_rate_pct: 23.1, no_due_date: 0 },
    periods: [
      { period: "2025-Q3", finished: 15, on_time: 13, no_due_date: 0, corrective: 10, schedule_compliance_pct: 86.7,
        repeat_rate_pct: 30, late: [], repeats: [{ id: "fz-work_order-9", order: "50000400", start: "2025-08-20",
          after: "fz-work_order-8", previous_finish: "2025-08-02", text: "Repeat repair: replace seal" }] },
      { period: "2025-Q4", finished: 13, on_time: 11, no_due_date: 0, corrective: 3, schedule_compliance_pct: 84.6,
        repeat_rate_pct: null, late: [], repeats: [] }] } }));
  await openViews(page);
  const card = page.locator(".work-execution");
  await card.getByText("24 of 28 closed orders finished by their basic finish (85.7%)", { exact: false }).waitFor();
  await card.locator('tr[data-period="2025-Q4"] td[data-label="Repeat repairs"]').getByText("too little data", { exact: false }).waitFor();
  await card.locator('tr[data-period="2025-Q3"] td[data-label="Repeat repairs"]').getByText("30%", { exact: false }).waitFor();
  await card.getByText("started 2025-08-20, after", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("Water injection: voidage replacement and the Hall slope per injector, and no injection said, not zero (#365)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  let none = false;
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: none ? WI_NONE : {
    voidage: { since: "2024-01-01", until: "2025-12-31", note: "Injection over produced reservoir volume.", missing_pvt: [],
      verdict: "under_replacing", thresholds: { vrr_low: 0.9, vrr_high: 1.1, months: 3, test_days: 120 },
      summary: { months: 3, months_injecting: 2, latest_vrr: 0.62, cumulative_vrr: 0.5, injectors: ["OK-NWP-W1", "OK-NWP-W2"] },
      months: [
        { month: "2024-06", oil_bbl: 230000, injected_bbl: 0, voidage_rb: 440000, injected_rb: 0, vrr: null, cumulative_vrr: null,
          injectors: [], status: "no_injection" },
        { month: "2025-11", oil_bbl: 227000, injected_bbl: 307851, voidage_rb: 503049, injected_rb: 314008, vrr: 0.624,
          cumulative_vrr: 0.499, injectors: ["OK-NWP-W1", "OK-NWP-W2"], status: "injecting" },
        { month: "2025-12", oil_bbl: 224000, injected_bbl: 303031, voidage_rb: 503819, injected_rb: 309092, vrr: 0.613,
          cumulative_vrr: 0.504, injectors: ["OK-NWP-W1", "OK-NWP-W2"], status: "injecting" }] },
    hall: { since: "2024-01-01", until: "2025-12-31", note: "Wellhead pressure.", verdict: "flagged",
      thresholds: { months: 3, rise: 1.25, fall: 0.8 },
      injectors: [
        { well: "OK-NWP-W1", months: 18, early_slope: 0.0246, late_slope: 0.0246, slope_ratio: 1, verdict: "steady", reads: "taking water as it did" },
        { well: "OK-NWP-W2", months: 16, early_slope: 0.0218, late_slope: 0.0337, slope_ratio: 1.55, verdict: "rising",
          reads: "harder to inject: plugging or skin build-up near the well" }] } } }));
  await openViews(page);
  const card = page.locator(".water-injection");
  await card.getByText("0.62 over the latest 3 months, 0.5 since injection started", { exact: false }).waitFor();
  await card.locator(".ui-badge").getByText("under-replacing").waitFor();
  await card.locator('tr[data-well="OK-NWP-W2"]').getByText("rising").waitFor();
  await card.locator('tr[data-well="OK-NWP-W2"]').getByText("plugging", { exact: false }).waitFor();
  assert.equal(await card.locator('tr[data-month="2024-06"]').count(), 0);  // a month with no injection has no ratio row
  await card.locator('tr[data-month="2025-12"] td[data-label="Ratio"]').getByText("0.613").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
  none = true;
  await page.reload();
  await page.locator(".water-injection").getByText("No water injection recorded", { exact: false }).waitFor();
  assert.equal(await page.locator(".water-injection").getByText("over the latest", { exact: false }).count(), 0);
});

test("Gas balance: the closure gap always shown, the open stretch with its zero meter, and a missing term named (#369)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  const day = (date, fuel, gap, open) => ({ date, gas_in_mscf: 3100, export: 1700, "lift gas": 1170, flare: 40, fuel, vent: 5,
    gap_mscf: gap, gap_pct: Math.round(gap / 31 * 100) / 100, open });
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  let missing = false;
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: missing ? {
    ...GB_NONE, verdict: "open", missing_terms: ["fuel", "vent"], days: [day("2025-12-30", null, 190, true)],
    summary: { days: 1, days_said: 1, days_open: 1, median_gap_pct: 6.13, episodes: 0 } } : {
    since: "2025-01-01", until: "2025-12-31", note: "Evidence only, not an emissions inventory.", source: "", threshold_pct: 2,
    verdict: "closes_with_episodes", missing_terms: [],
    days: [day("2025-10-07", 0, 186, true), day("2025-10-08", 0, 190, true), day("2025-12-30", 186, 4, false)],
    episodes: [{ start: "2025-09-15", end: "2025-10-08", days: 24, median_gap_pct: 6.05, gap_mscf: 4500,
      direction: "unaccounted", terms_reading_zero: ["fuel"] }],
    summary: { days: 365, days_said: 365, days_open: 25, median_gap_pct: 0.1, episodes: 1, gas_in_mscf: 1131500, gap_mscf: 5000 } } }));
  await openViews(page);
  const card = page.locator(".gas-balance");
  await card.getByText("median closure gap 0.1% of the gas handled, 25 of 365 days open past ±2%", { exact: false }).waitFor();
  await card.locator(".ui-badge").getByText("closes, with open stretches").waitFor();
  await card.locator('tr[data-start="2025-09-15"] td[data-label="Reading zero"]').getByText("fuel").waitFor();
  await card.locator('tr[data-start="2025-09-15"] td[data-label="Gap"]').getByText("6.05% (gas unaccounted for)").waitFor();
  await card.locator('tr[data-date="2025-12-30"] td[data-label="Gap"]').getByText("4 Mscf", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
  missing = true;
  await page.reload();
  await page.locator(".gas-balance").getByText("carries no fuel or vent, so the gap includes it").waitFor();
  await page.locator('.gas-balance tr[data-date="2025-12-30"] td[data-label="Fuel"]').getByText("not reported").waitFor();
  await page.locator('.gas-balance tr[data-date="2025-12-30"] td[data-label="Gap"]').getByText("190 Mscf", { exact: false }).waitFor();
});

test("Reservoir pressure: the material balance and each well’s productivity index, with their assumptions shown (#364)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: LDAR_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: {
    productivity: { verdict: "flagged", unit: "bbl/d per bar", threshold: 0.75, note: "", assumptions: ["Straight-line inflow above the bubble point."],
      wells: [{ well: "OK-J01-04", first_pi: 2.5, latest_pi: 2.6, ratio: 1.04, verdict: "holding" },
        { well: "OK-J05-02", first_pi: 3.9, latest_pi: 2.4, ratio: 0.61, verdict: "fallen" }] },
    material_balance: { since: "2024-01-01", until: "2025-12-31", verdict: "fitted", note: "", assumptions: ["One tank: every surveyed well sees the same reservoir."],
      psi_per_million_rb: 2.56, compressible_volume_rb_per_psi: 390649, r2: 0.991, wells: 12, decline_psi_per_year: 5.9 } } }));
  await openViews(page);
  const card = page.locator(".reservoir-pressure");
  await card.getByText("2.56 psi per million reservoir barrels taken out net of injection (r² 0.991, 12 wells): about 5.9 psi a year", { exact: false }).waitFor();
  await card.locator('tr[data-well="OK-J05-02"]').getByText("fallen").waitFor();
  await card.locator('tr[data-well="OK-J05-02"]').getByText("0.61 times the first", { exact: false }).waitFor();
  await card.getByText("One tank", { exact: false }).waitFor();
  await card.getByText("Straight-line inflow", { exact: false }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("Leak surveys: the repeat leaker, the surveys and what they missed, and unsurveyed equipment named unknown (#371)", async () => {
  await page.route("**/plant/scorecard?*", (route) => route.fulfill({ json: {
    days: 30, now: { since: "2025-12-01", through: "2025-12-30" }, before: { since: "2025-11-01", through: "2025-11-30" },
    kpis: [], unknown: [], note: "" } }));
  await page.route("**/plant/forecast-vs-actual", (route) => route.fulfill({ json: { since: "", until: "", unit: "",
    source: "", note: "", wells: [], not_fitted: [], field: { wells_compared: 0, forecast_bbld: 0, actual_bbld: 0,
      gap_bbld: 0, below_forecast: [], above_forecast: [] } } }));
  await page.route("**/plant/cost-of-unreliability", (route) => route.fulfill({ json: { since: "", until: "",
    price: { oil_bbl: 470, currency: "USD", source: "" }, order_currencies: [], units: [], units_total: 0, source: "", note: "" } }));
  await page.route("**/plant/scorecard/fleet?*", (route) => route.fulfill({ json: { days: 30, projects: [{ project: "okan" }],
    left_out: [], kpis: [], note: "" } }));
  await page.route("**/plant/intervention-gains", (route) => route.fulfill({ json: { since: "", until: "", source: "",
    note: "", interventions: [], summary: { interventions: 0, said: 0, unknown: 0, gained: 0, lost: 0, no_clear_change: 0,
      net_gain_bbld: null } } }));
  await page.route("**/plant/accounting", (route) => route.fulfill({ json: ACCOUNTS_NONE }));
  await page.route("**/plant/backlog-burn", (route) => route.fulfill({ json: BURN_NONE }));
  await page.route("**/plant/well-screen", (route) => route.fulfill({ json: WELLS_NONE }));
  await page.route("**/plant/allocation-factor", (route) => route.fulfill({ json: AF_NONE }));
  await page.route("**/plant/gas-lift-stability", (route) => route.fulfill({ json: GL_NONE }));
  await page.route("**/plant/quality", (route) => route.fulfill({ json: QUALITY_NONE }));
  await page.route("**/plant/work-execution", (route) => route.fulfill({ json: WE_NONE }));
  await page.route("**/plant/water-injection", (route) => route.fulfill({ json: WI_NONE }));
  await page.route("**/plant/gas-balance", (route) => route.fulfill({ json: GB_NONE }));
  await page.route("**/plant/reservoir-pressure", (route) => route.fulfill({ json: RP_NONE }));
  let none = false;
  await page.route("**/plant/ldar", (route) => route.fulfill({ json: none ? LDAR_NONE : {
    since: "2024-01-01", until: "2025-12-31", note: "Equipment no survey reached is unknown, not clean.", leak_ppm: 500,
    repeat_surveys: 2, coverage_days: 365, verdict: "repeat_leakers",
    surveys: [{ date: "2025-08-13", components: 70, tags: 22, leaks: 2, leak_rate_pct: 2.86, missed: ["20-K-2100B", "20-K-2100C"] },
      { date: "2025-11-12", components: 140, tags: 39, leaks: 1, leak_rate_pct: 0.71, missed: [] }],
    repeat_leakers: [{ tag: "20-K-2300A", component: "dry gas seal vent", surveys: ["2025-05-14", "2025-08-13", "2025-11-12"],
      max_ppm: 8800, consecutive: 3 }],
    coverage: { in_scope: 45, covered: 39, covered_pct: 86.7, unknown: [{ tag: "30-V-2001", class: "Vessel" }, { tag: "50-V-2002", class: "Vessel" }],
      not_recent: [] } } }));
  await openViews(page);
  const card = page.locator(".leak-surveys");
  await card.getByText("2 surveys 2024-01-01 to 2025-12-31; 39 of 45 tags screened in the last 365 days", { exact: false }).waitFor();
  await card.locator(".ui-badge").getByText("1 repeat leaker").waitFor();
  await card.locator('tr[data-tag="20-K-2300A"]').getByText("2025-05-14, 2025-08-13, 2025-11-12", { exact: false }).waitFor();
  await card.getByText("Unknown, never surveyed: 30-V-2001, 50-V-2002.").waitFor();
  await card.locator('tr[data-date="2025-08-13"] td[data-label="Missed"]').getByText("2 tags usually screened").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1280, height: 800 });
  none = true;
  await page.reload();
  await page.locator(".leak-surveys").getByText("unknown, not absent", { exact: false }).waitFor();
});

test("R.7 an owner narrows an account to areas of this project, confirmed, and can give the whole project back", async () => {
  await usersFixture();
  const operator = { id: "op", actor: "user:op", display_name: "North operator", enabled: true, owner: false,
    roles: ["operator"], areas: {} };
  const writes = [];
  await page.route("**/auth/me", route => route.fulfill({ json: { mode: "microsoft", configured: true, project: "okan",
    user: { ...signedInUser, owner: true } } }));
  await page.route("**/auth/access", route => route.fulfill({ json: { accounts: [operator], roles: [
    { name: "operator", description: "Review and act", permissions: ["read", "operate"] }], permissions: { read: "Browse evidence", operate: "Operate shared work" } } }));
  await page.route("**/entities?*", route => route.fulfill({ json: [
    { fuzer_id: "fz-area-north", kind: "area", label: "North train", description: null },
    { fuzer_id: "fz-area-south", kind: "area", label: "South train", description: null }] }));
  await page.route("**/auth/accounts/op/projects/okan/areas", route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    operator.areas = body.areas.length ? { okan: body.areas } : {};
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`${url}/#/users`);
  const card = page.locator(".access-account").filter({ has: page.getByRole("heading", { name: /North operator/ }) });
  await card.getByRole("button", { name: "Areas in okan (all)", exact: true }).click();
  await card.getByText("Acts on work anywhere in this project.", { exact: false }).waitFor();
  await card.getByRole("checkbox", { name: "North train", exact: true }).check();
  await card.getByRole("button", { name: "Save areas", exact: true }).click();
  assert.equal(writes.length, 0);  // nothing changes before the confirmation
  await card.getByRole("button", { name: "Confirm Save areas", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "North operator now acts only on work in 1 area of okan." }).waitFor();
  assert.deepEqual(writes, [{ areas: ["fz-area-north"] }]);
  await card.getByRole("button", { name: "Areas in okan (1)", exact: true }).waitFor();  // still open, now saved
  await card.getByText("Acts only on work in 1 area.", { exact: false }).waitFor();
  await card.getByRole("checkbox", { name: "North train", exact: true }).uncheck();
  await card.getByRole("button", { name: "Save areas", exact: true }).click();
  await card.getByRole("button", { name: "Confirm Save areas", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "North operator acts on work across all of okan again." }).waitFor();
  assert.deepEqual(writes.at(-1), { areas: [] });
});

test("R.5 an owner restricts licensed manuals to a group, confirmed, and puts a person in it", async () => {
  await usersFixture();
  const operator = { id: "op", actor: "user:op", display_name: "North operator", enabled: true, owner: false,
    roles: ["operator"], areas: {}, groups: {} };
  let restricted = {};
  const writes = [];
  await page.route("**/auth/me", route => route.fulfill({ json: { mode: "microsoft", configured: true, project: "okan",
    user: { ...signedInUser, owner: true } } }));
  await page.route("**/auth/access", route => route.fulfill({ json: { accounts: [operator], roles: [
    { name: "operator", description: "Review and act", permissions: ["read", "operate"] }], permissions: { read: "Browse evidence", operate: "Operate shared work" } } }));
  await page.route("**/auth/projects/okan/document-groups", route => {
    if (route.request().method() === "PUT") {
      restricted = route.request().postDataJSON().restricted;
      writes.push({ restricted });
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { restricted, classes: [{ doc_type: "oem_manual", documents: 22 }, { doc_type: "procedure", documents: 3 }] } });
  });
  await page.route("**/auth/accounts/op/projects/okan/groups", route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    operator.groups = body.groups.length ? { okan: body.groups } : {};
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`${url}/#/users`);
  const card = page.locator(".access-account").filter({ has: page.getByRole("heading", { name: /North operator/ }) });
  await card.getByRole("button", { name: "Areas in okan (all)", exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name: /Document groups/ }).count(), 0);  // no groups yet: nothing to grant
  await page.getByLabel("oem manual (22)").fill("licensed");
  await page.getByRole("button", { name: "Save restrictions", exact: true }).click();
  assert.equal(writes.length, 0);  // nothing changes before the confirmation
  await page.getByRole("button", { name: "Confirm Save restrictions", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "1 document class is now restricted in okan." }).waitFor();
  assert.deepEqual(writes, [{ restricted: { oem_manual: "licensed" } }]);
  await card.getByRole("button", { name: "Document groups in okan (0)", exact: true }).click();
  await card.getByText("Sees no restricted documents.").waitFor();
  await card.getByRole("checkbox", { name: "licensed", exact: true }).check();
  await card.getByRole("button", { name: "Save groups", exact: true }).click();
  await card.getByRole("button", { name: "Confirm Save groups", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "North operator is now in licensed in okan." }).waitFor();
  assert.deepEqual(writes.at(-1), { groups: ["licensed"] });
  await card.getByText("Sees documents restricted to licensed.").waitFor();
});

test("R.5b an owner downloads one project's audit record for a window from Settings, and sees what it covers", async () => {
  await usersFixture();
  const asked = [];
  await page.route("**/auth/me", route => route.fulfill({ json: { mode: "microsoft", configured: true, project: "okan",
    user: { ...signedInUser, owner: true } } }));
  await page.route("**/auth/access", route => route.fulfill({ json: { accounts: [], roles: [], permissions: {} } }));
  await page.route("**/auth/projects/okan/document-groups", route => route.fulfill({ json: { restricted: {}, classes: [] } }));
  await page.route(u => u.pathname === "/auth/audit/coverage", route => route.fulfill({ json: {
    included: [{ source: "work_event.actor", time: "at", history: true }, { source: "work_item.created_by", time: "created_at", history: false }],
    excluded: [{ source: "assistant_conversation.by_user", reason: "account-private assistant conversation, never shared" }],
    retention: { audit: "access events are kept indefinitely", sessions: "a session ends 8 h after sign-in and is deleted once ended" } } }));
  await page.route(u => u.pathname === "/auth/audit", route => {
    asked.push(Object.fromEntries(new URL(route.request().url()).searchParams));
    return route.fulfill({ contentType: "text/csv", body: "at,project,actor\n2026-11-01T00:00:00Z,okan,user:a\n2026-11-02T00:00:00Z,okan,user:b\n" });
  });
  await page.goto(`${url}/#/users`);
  const card = page.locator(".card").filter({ has: page.getByRole("heading", { name: "Audit record for okan" }) });
  await card.getByText("access events are kept indefinitely").waitFor();
  await card.getByLabel("From").fill("2026-11-01");
  await card.getByLabel("To").fill("2026-11-10");
  const [file] = await Promise.all([page.waitForEvent("download"), card.getByRole("button", { name: "Download audit record" }).click()]);
  assert.equal(file.suggestedFilename(), "fuzer-audit-okan-20261101-20261110.csv");
  await card.getByText("Downloaded 2 events from okan, 2026-11-01 to 2026-11-10.", { exact: false }).waitFor();
  assert.deepEqual(asked, [{ project: "okan", since: "2026-11-01T00:00:00Z", until: "2026-11-11T00:00:00.000Z", format: "csv", limit: "100000" }]);
  await card.getByRole("button", { name: /What the record covers \(2 records, 1 left out\)/ }).click();
  await card.getByText("assistant_conversation.by_user: account-private assistant conversation, never shared").waitFor();
});

test("P5.13b The entity's Measurements tab is one trend: template panels, event lanes, chips that switch them", async () => {
  const vals = [["2024-03-13T00:00", 17], ["2024-03-14T00:00", 17], ["2024-03-14T04:00", 1], ["2024-03-15T00:00", 17]];
  const trace = (id, role_label, uom, extra = {}) => ({ id, point: `OK:${id}.PV`, description: `Compressor ${role_label}`, uom,
    axis: uom.toLowerCase(), show: true, values: vals, min: 1, max: 17, mean: 15, last: 17, role_label,
    on: { id: "k1", label: "K-1", relation: "self" }, limits: [], ...extra });
  const view = { provider: "synthetic", centre: "2024-03-14T03:20", start: "2024-03-12T03:20", end: "2024-03-15T03:20",
    step_minutes: 30, upsets: ["2024-03-14T03:20"], unit: "k1", unit_label: "K-1", classes: ["CO"],
    template: { key: "CO", title: "Compressor" }, missing: [{ role: "interstage_pressure", role_label: "Interstage pressure", relation: "self" }],
    groups: [
      { key: "pressures", label: "Pressures", show: true, traces: [trace("pt1", "Suction pressure", "barg"), trace("pt2", "Discharge pressure", "barg")] },
      { key: "driver", label: "Driver", show: true, traces: [trace("st1", "Speed", "rpm", { on: { id: "gt", label: "GT-1", relation: "driver" } })] },
      { key: "lube", label: "Lube oil, seals and thrust", show: false, traces: [trace("pt3", "Lube oil pressure", "barg", { show: false })] },
    ], other: [] };
  const timeline = { unit: "k1", start: view.start, end: view.end, lanes: [
    { key: "alarms", label: "Alarms", events: [{ id: "pt2", kind: "alarm", label: "OK:pt2.PV", start: "2024-03-14T03:00", end: "2024-03-14T03:30", text: "lo 5", detail: null }] },
    { key: "log", label: "Operator log", events: [{ id: "log1", kind: "log_entry", label: "op", start: "2024-03-14T03:25", end: null, text: "K-1 tripped", detail: null }] },
    { key: "cases", label: "Cases", events: [{ id: null, item_id: 7, kind: "case", label: "Compressor trip", start: "2024-03-14T03:20", end: "2024-03-14T09:00", text: "Compressor trip", detail: "machine_trip", status: "open" }] },
    { key: "maintenance", label: "Notifications and work orders", events: [] },
    { key: "downtime", label: "Downtime and incidents", events: [] },
  ] };
  let windows = [];
  await page.route("**/entities/k1", route => route.fulfill({ json: { fuzer_id: "k1", kind: "tag", label: "K-1",
    golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.route("**/entities/k1/trend-spec*", route => route.fulfill({ json: specOf(view) }));
  await page.route("**/entities/k1/timeline*", route => {
    const q = new URL(route.request().url()).searchParams;
    windows.push([q.get("start"), q.get("end")]);
    return route.fulfill({ json: timeline });
  });
  await page.route("**/entities/k1/measurements*", route => route.fulfill({ json: { id: "k1", series: [], truncated: false } }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/e/k1?tab=trends`);
  const card = page.locator(".trend-view");
  await card.getByRole("heading", { name: /Compressor/ }).waitFor();
  await card.locator(".main-svg").first().waitFor();
  assert.deepEqual(windows, [[view.start, view.end]], "the lanes are read for the trend's own window");
  // what the template shows is on; the group it switches off is one chip
  assert.equal(await card.getByRole("button", { name: "Suction pressure", exact: true }).getAttribute("aria-pressed"), "true");
  assert.equal(await card.getByRole("button", { name: "Speed · GT-1", exact: true }).getAttribute("aria-pressed"), "true");
  assert.equal(await card.getByRole("button", { name: "Lube oil pressure" }).count(), 0);
  await card.getByText("Not on this unit: interstage pressure.").waitFor();
  // empty lanes have no chip; every other lane names its count
  await card.getByRole("button", { name: "Alarms 1" }).waitFor();
  assert.equal(await card.getByRole("button", { name: /Work orders/ }).count(), 0);
  const panels = () => card.locator('text[class$="titletext"]').allTextContents();
  assert.deepEqual(await panels(), ["Pressures", "Driver"]);
  // P5.15a/b: the unit is named, every trace is named on the chart with its last value, and no toolbar floats over it
  await card.getByRole("heading", { name: /^K-1 · Compressor/ }).waitFor();
  const keys = await card.locator('text[class^="legend"][class$="text"]:not([class$="titletext"])').allTextContents();
  assert.ok(keys.some((k) => k.startsWith("Suction pressure") && k.includes("17 barg")), keys.join(" | "));
  assert.equal(await card.locator(".modebar").count(), 0);
  assert.equal(await card.getByRole("button", { name: "Reset zoom" }).count(), 0);
  const plot = await card.locator(".nsewdrag").first().boundingBox();
  await page.mouse.move(plot.x + plot.width * 0.3, plot.y + plot.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(plot.x + plot.width * 0.6, plot.y + plot.height * 0.5, { steps: 5 });
  await page.mouse.up();
  await card.getByRole("button", { name: "Reset zoom" }).click();
  await card.getByRole("button", { name: "Reset zoom" }).waitFor({ state: "detached" });
  await card.getByRole("button", { name: /^Lube oil, seals and thrust/ }).click();
  await card.getByRole("button", { name: "Lube oil pressure", exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.trend-view text[class$="titletext"]').length === 3);
  await card.getByRole("button", { name: "Pressures", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.trend-view text[class$="titletext"]').length === 2);
  assert.deepEqual(await panels(), ["Driver", "Lube oil, seals and thrust"]);
  await waveScreenshot("p5-13b-trend-desktop");
  // P5.13c: the toggles are in the link, so the same link opens the same chart
  await page.waitForFunction(() => location.hash.includes("show=pt3") && location.hash.includes("hide=pt1"));
  const link = await page.evaluate(() => location.hash);
  assert.ok(link.startsWith("#/e/k1?tab=trends&"), link);
  await page.goto(`${url}/about:blank`);
  await page.goto(`${url}/${link}`);
  await card.locator(".main-svg").first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.trend-view text[class$="titletext"]').length === 2);
  assert.deepEqual(await panels(), ["Driver", "Lube oil, seals and thrust"]);
  // on a phone a group switches as a whole and the chart fits the screen
  await page.setViewportSize({ width: 390, height: 900 });
  await card.getByRole("button", { name: "Driver", exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name: "Speed · GT-1", exact: true }).isVisible(), false);
  // The chart redraws to the new width a moment after the resize, so wait for it rather than measuring at once.
  await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth + 1, null, { timeout: 10_000 })
    .catch(() => assert.fail("no sideways scroll"));
});

test("P5.13c A case page draws the trend of the unit its event is on, over the event's window", async () => {
  const view = { provider: "synthetic", centre: "2024-03-14T06:00", start: "2024-03-13T23:00", end: "2024-03-14T09:00",
    step_minutes: 5, upsets: [], unit: "k1", unit_label: "K-1", classes: ["CO"], template: { key: "CO", title: "Compressor" },
    missing: [], other: [], groups: [{ key: "pressures", label: "Pressures", show: true, traces: [{ id: "pt1", point: "OK:pt1.PV",
      description: "Suction", uom: "barg", axis: "barg", show: true, values: [["2024-03-14T00:00", 17], ["2024-03-14T08:00", 3]],
      min: 3, max: 17, mean: 10, last: 3, role_label: "Suction pressure", on: null, limits: [] }] }] };
  const asked = [];
  await page.route("**/work/items/31", route => route.fulfill({ json: { id: 31, title: "K-1 tripped", type: "machine_trip",
    state: "open", subjects: ["k1"], created_by: "agent:trips", created_at: "2024-03-14T03:20:00Z", events: [], processes: [] } }));
  await page.route("**/work/items/31/around", route => route.fulfill({ json: {
    window: { start: "2024-03-13T23:00", end: "2024-03-14T09:00" }, units: [{ id: "k1", label: "K-1" }],
    alarms: [], log: [], basis: "" } }));
  await page.route("**/entities/k1/trend-spec*", route => {
    const q = new URL(route.request().url()).searchParams;
    asked.push([q.get("at"), q.get("hours_before"), q.get("hours_after")]);
    return route.fulfill({ json: specOf(view) });
  });
  await page.route("**/entities/k1/timeline*", route => route.fulfill({ json: { unit: "k1", start: view.start, end: view.end, lanes: [] } }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/cases/31`);
  const card = page.locator(".trend-view");
  await card.locator(".main-svg").first().waitFor();
  // ten hours: two thirds before the centre and one third after, so the chart spans the event's window exactly
  assert.deepEqual(asked[0], ["2024-03-14T06:00", "7", "3"]);
  await card.getByRole("button", { name: "Suction pressure", exact: true }).waitFor();
  // P5.16c: the case opens the affected path in 3D, downstream of the unit it is on.
  assert.equal(await page.getByRole("link", { name: "See what K-1 feeds in 3D" }).getAttribute("href"), "#/3d?at=k1&node=k1&path=down&as_of=2024-03-14T09%3A00");
});

test("a case's trend opens on the reading its title names, with every value a tap away", async () => {
  const trace = (id, label) => ({ id, point: `OK:${id}.PV`, description: label, uom: "degF", axis: "degF", show: true,
    values: [["2024-03-14T00:00", 140], ["2024-03-14T08:00", 150]], min: 140, max: 150, mean: 145, last: 150, role_label: label,
    on: null, limits: [] });
  const view = { provider: "synthetic", centre: "2024-03-14T06:00", start: "2024-03-13T23:00", end: "2024-03-14T09:00",
    step_minutes: 5, upsets: [], unit: "p1", unit_label: "P-1", classes: ["PU"], template: { key: "PU", title: "Pump" },
    missing: [], other: [], groups: [
      { key: "pressures", label: "Pressures", show: true, traces: [trace("pt1", "Suction pressure"), trace("pt2", "Discharge pressure")] },
      { key: "bearings", label: "Vibration and bearings", show: true, traces: [trace("vt1", "Casing vibration"), trace("tt1", "Bearing temperature")] }] };
  await page.route("**/work/items/32", route => route.fulfill({ json: { id: 32, title: "P-1 bearing temperature on P-1: 190 degF",
    type: "round_finding", state: "open", subjects: ["p1"], created_by: "alex", created_at: "2024-03-14T03:20:00Z", events: [], processes: [] } }));
  await page.route("**/work/items/32/around", route => route.fulfill({ json: {
    window: { start: "2024-03-13T23:00", end: "2024-03-14T09:00" }, units: [{ id: "p1", label: "P-1" }], alarms: [], log: [], basis: "" } }));
  await page.route("**/entities/p1/trend-spec*", route => route.fulfill({ json: specOf(view) }));
  await page.route("**/entities/p1/timeline*", route => route.fulfill({ json: { unit: "p1", start: view.start, end: view.end, lanes: [] } }));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/#/cases/32`);
  const card = page.locator(".trend-view");
  await card.locator(".main-svg").first().waitFor();
  // only the bearing temperature is drawn, and the chips wait behind Show all
  assert.match(await card.locator("[aria-label*=' series and ']").first().getAttribute("aria-label"), /: 1 series/);
  assert.equal(await card.getByRole("button", { name: "Suction pressure", exact: true }).count(), 0);
  await card.getByRole("button", { name: "Show all 4 values" }).click();
  await card.getByRole("button", { name: "Suction pressure", exact: true }).waitFor();
  assert.match(await card.locator("[aria-label*=' series and ']").first().getAttribute("aria-label"), /: 4 series/);
});

// #1384: a case's trend that was slow to answer held a chart's height of blank space under "Loading…" (about 500 px on
// the tour's desktop). On a case it is one line until it has drawn.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`a case's trend takes one line while it loads, then draws (#1384, ${size})`, async () => {
    const view = { provider: "synthetic", centre: "2024-03-14T06:00", start: "2024-03-13T23:00", end: "2024-03-14T09:00",
      step_minutes: 5, upsets: [], unit: "p2", unit_label: "P-2", classes: ["PU"], template: { key: "PU", title: "Pump" },
      missing: [], other: [], groups: [{ key: "bearings", label: "Bearings", show: true, traces: [{ id: "tt2", point: "OK:tt2.PV",
        description: "Bearing temperature", uom: "degF", axis: "degF", show: true, values: [["2024-03-14T00:00", 180], ["2024-03-14T08:00", 193]],
        min: 180, max: 193, mean: 186, last: 193, role_label: "Bearing temperature", on: null, limits: [] }] }] };
    let answer;
    const answered = new Promise((resolve) => { answer = resolve; });
    await page.route("**/work/items/33", route => route.fulfill({ json: { id: 33, title: "P-2 bearing temperature on P-2: 193 degF",
      type: "round_finding", state: "open", subjects: ["p2"], created_by: "alex", created_at: "2024-03-14T03:20:00Z", events: [], processes: [] } }));
    await page.route("**/work/items/33/around", route => route.fulfill({ json: {
      window: { start: "2024-03-13T23:00", end: "2024-03-14T09:00" }, units: [{ id: "p2", label: "P-2" }], alarms: [], log: [], basis: "" } }));
    await page.route("**/entities/p2/trend-spec*", async route => { await answered; return route.fulfill({ json: specOf(view) }); });
    await page.route("**/entities/p2/timeline*", route => route.fulfill({ json: { unit: "p2", start: view.start, end: view.end, lanes: [] } }));
    await page.setViewportSize(viewport);
    await page.goto(`${url}/#/cases/33`);
    const card = page.locator(".trend-view");
    await card.getByText("Loading…").waitFor();
    assert.ok((await card.boundingBox()).height < 160, "a loading trend is one line, not a chart's blank height");
    assert.equal(await card.getByRole("button", { name: "Earlier" }).count(), 0);
    answer();
    await card.locator(".main-svg").first().waitFor();
    assert.equal(await card.getByText("Loading…").count(), 0);
    await card.getByRole("button", { name: "Earlier" }).waitFor();
  });
}

test("P5.14a The installed app has its own Back, never leaves the app, and resumes the last page", async () => {
  // Opened from the home screen: standalone display, no browser back button.
  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await page.route("**/entities/fz-pump/map", route => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/entities/fz-pump", route => route.fulfill({ json: { fuzer_id: "fz-pump", kind: "equipment",
    label: "Export pump P-101", golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.setViewportSize({ width: 390, height: 844 });
  const manifest = await (await fetch(`${url}/assets/manifest.webmanifest`)).json();
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.icons.some(i => i.purpose === "maskable"));
  assert.ok((await page.goto(`${url}/#/e/fz-pump`).then(() => page.locator("html").getAttribute("class"))).split(" ").includes("installed"));

  // Opened from a link, nothing is behind it: Back goes up to the page that owns it, then Home, not out of the app.
  await page.getByRole("heading", { name: "Export pump P-101" }).waitFor();
  const back = page.locator(".topbar").getByRole("button", { name: /^Back/ });
  // The bar redraws a moment after the route changes, so wait for the label rather than read it at once.
  const backReads = (label) => page.locator(".topbar").getByRole("button", { name: label, exact: true }).waitFor();
  await backReads("Back to Explore");
  const box = await back.boundingBox();
  assert.ok(box.height >= 44 && box.width >= 44, "Back is big enough for a gloved thumb");
  const entries = await page.evaluate(() => history.length);
  await back.click();
  await page.waitForURL(/#\/browse$/);
  assert.equal(await page.evaluate(() => history.length), entries, "going up replaces, so there's no loop");
  await backReads("Back to Tower");

  // Pages opened inside the app go back the way they came, and a redirect is not a step of its own.
  await page.evaluate(() => { location.hash = "#/e/fz-pump"; });
  await page.getByRole("heading", { name: "Export pump P-101" }).waitFor();
  await page.evaluate(() => { location.hash = "#/field"; });  // My jobs redirects to My work
  await page.waitForURL(/#\/inbox$/);
  await backReads("Back");
  await back.click();
  await page.waitForURL(/#\/e\/fz-pump$/);
  await back.click();
  await page.waitForURL(/#\/browse$/);
  await backReads("Back to Tower");
  await back.click();
  await page.waitForURL(/#\/$/);
  await back.waitFor({ state: "detached" });  // Home has nothing to go back to
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // A cold launch (iOS discards the app in the background) opens the last page from the last 12 hours.
  await page.evaluate(() => localStorage.setItem("fuzer.lastRoute", JSON.stringify({ hash: "#/e/fz-pump", at: Date.now() - 60_000 })));
  await page.goto(`${url}/`);
  await page.getByRole("heading", { name: "Export pump P-101" }).waitFor();
  assert.match(page.url(), /#\/e\/fz-pump$/);
  await page.evaluate(() => localStorage.setItem("fuzer.lastRoute", JSON.stringify({ hash: "#/e/fz-pump", at: Date.now() - 13 * 3600_000 })));
  await page.goto(`${url}/`);
  await page.waitForTimeout(300);
  assert.doesNotMatch(page.url(), /#\/e\//, "yesterday's page is not resumed");
});

test("P5.14a In a browser tab on a desktop the shell is unchanged: no in-app Back beside the browser's own", async () => {
  await page.goto(`${url}/#/browse`);
  await page.getByRole("navigation", { name: "Main" }).waitFor();
  assert.equal(await page.locator(".back-button").evaluateAll(els => els.filter(e => e.getClientRects().length).length), 0);
});

test("P3.4b a watch proposal on Detection is confirmed, its pattern drafted and the draft published with a reason", async () => {
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true,
    user: { ...signedInUser, roles: ["administrator"], permissions: ["read", "configure"] } } }));
  await page.route("**/settings?*", (route) => route.fulfill({ json: setupSettings }));
  await page.route("**/settings", (route) => route.fulfill({ json: setupSettings }));
  await page.route("**/settings/detectors**", (route) => route.fulfill({ json:
    { project: "okan", classes: [{ code: "CO", name: "Compressors", units: 4 }], trust_levels: {}, detectors: [], providers: [] } }));
  const rule = { id: 7, pattern: "CO:discharge_temperature:high", status: "draft",
    spec: { role: "discharge_temperature", class: "CO", direction: "high", z: 5.2, minutes: 50, baseline_days: 7 },
    examples: [{ id: 1 }, { id: 2 }, { id: 3 }], drafted_by: "agent:watch", drafted_at: "2026-11-13T10:00:00",
    score: { recall: 1, precision: 0.5, false_alarms_per_week: 0.4, events: 1, detected: 1, since: "2025-07-16T00:00",
      until: "2025-07-17T00:00", kinds: [] },
    published_by: null, published_at: null, retired_by: null, retired_at: null, reason: null };
  const proposal = { id: 4, subject: "20-TT-2301", start: "2024-06-11T12:00:00", end: "2024-06-11T15:00:00",
    since: "2024-06-11T00:00:00", until: "2024-06-12T00:00:00", why: "discharge temperature climbing with no change in load",
    ruled_out: "load change", cited: true, model: "scripted", run_at: "2026-11-13T09:00:00", area_name: "Compression",
    verdict: null, verdict_by: null, verdict_at: null, pattern: null, event_kind: null };
  const writes = [];
  await page.route("**/settings/detection/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") {
      writes.push({ path, body: route.request().postDataJSON() });
      return route.fulfill({ json: {} });
    }
    return route.fulfill({ json: { unreviewed: 1, proposals: [proposal], rules: [rule], patterns: [{
      pattern: rule.pattern, role: "discharge_temperature", class: "CO", direction: "high", confirmed: 3, needed: 3,
      ready: true, smallest_z: 6.5, shortest_minutes: 100, rule }] } });
  });
  await page.goto(`${url}/#/settings?view=detection`);
  await page.getByText("discharge temperature climbing with no change in load", { exact: false }).waitFor();
  await page.getByText("Ruled out: load change", { exact: true }).waitFor();
  await page.getByText("Compressors: discharge temperature rising", { exact: false }).first().waitFor();
  await page.getByText("Replay: recall 100% (1 of 1 events)", { exact: false }).waitFor();
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await page.getByText("Confirmed. It counts towards its pattern's rule.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Publish" }).click();
  await page.getByText("Give a short reason", { exact: false }).waitFor();  // a reason first
  await page.getByLabel("Reason for the rule on Compressors: discharge temperature rising").fill("precedes every trip");
  await page.getByRole("button", { name: "Publish" }).click();
  await page.getByText("Published. It runs with the other detectors from the next scan.", { exact: true }).waitFor();
  assert.deepEqual(writes.map((w) => w.path), ["/settings/detection/proposals/4/verdict", "/settings/detection/rules/7/publish"]);
  assert.equal(writes[0].body.real, true);
  assert.equal(writes[1].body.reason, "precedes every trip");
});

test("P7.4 Work performance shows by detector and by skill which earn their keep, with the tuning or change to open", async () => {
  await page.route("**/work/performance", (route) => route.fulfill({ json: { weeks: [], queues: [], types: [], compliance: null, rounds: [] } }));
  await page.route("**/work/performance/detectors", (route) => route.fulfill({ json: { confirmed: 5, min_closed: 5, noisy: 0.5,
    by_origin: { deterministic: { cases: 4, share: 0.8 }, agentic: { cases: 1, share: 0.2 }, external: { cases: 0, share: 0 },
      unknown: { cases: 0, share: 0 } },
    detectors: [{ detector: "drifts", title: "A slow climb in what wears and fouls", kind: "statistical", kind_label: "Statistical",
      cases: 6, closed: 6, real: 1, false_alarm: 3, duplicate: 2, data_problem: 0, noise: 5, confirmed_rate: 1 / 6,
      false_alarm_rate: 0.5, noise_rate: 5 / 6, hours_to_case: 2.5, value_confirmed_usd: 120000, valued: 1,
      by_origin: { deterministic: 1, agentic: 0, external: 0, unknown: 0 }, verdict: "needs_tuning", item_ids: [11, 12],
      tuning_case: 91 }] } }));
  await page.route("**/work/performance/skills", (route) => route.fulfill({ json: { min_rated: 5, specialists: [
    { specialist: "maintenance-integrity", steps: 9, cases: 5, cost_usd: 2, cost_per_case: 0.4 }],
    skills: [{ skill: "maintenance-integrity/compression", name: "compression", owner: "maintenance-integrity", briefs: 5,
      brief_cases: 5, brief_usd: 2, brief_cost_per_case: 0.4, followed: { yes: 1, partly: 1, no: 2 },
      rated: { useful: 1, not_useful: 2 }, followed_rate: 0.25, useful_rate: 0.333, verdicts: 7, short: 5,
      verdict: "needs_change", edits: { published: 1, live_version: 1, live_since: "2026-11-01T00:00:00", waiting: 2,
        review_case: 77 } }] } }));
  await page.goto(`${url}/#/performance?by=detector`);
  await page.getByText("A slow climb in what wears and fouls", { exact: true }).waitFor();
  await page.getByText("Needs tuning", { exact: true }).waitFor();
  await page.getByText("rule 80%, agent 20%", { exact: false }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Tuning proposed" }).getAttribute("href"), "#/cases/91");
  await page.goto(`${url}/#/performance?by=skill`);
  await page.getByText("Needs a change", { exact: true }).waitFor();
  await page.getByText("5 of 7 fell short", { exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Review change v2" }).getAttribute("href"), "#/cases/77");
  await page.getByText("Agent spend per specialist", { exact: true }).waitFor();
  // What Fuzer couldn't determine, beside the shortfalls (P6.6): by what would answer it, linking its cases.
  await page.route("**/work/undetermined", (route) => route.fulfill({ json: [
    { needs: { kind: "source", name: "stock levels" }, count: 2, value_usd: 48000, reasons: { no_data: 2 }, why: "no data 2",
      asked: ["Are the parts for this job in stock?"], sources: ["readiness"], answers: 0, last_at: "2026-11-20T10:00:00Z",
      cases: [{ id: 41, title: "20-K-2300B trip", type: "machine_trip", value_usd: 48000, detail: null },
        { id: 42, title: "P-101 seal", type: "machine_health", value_usd: null, detail: null }],
      draft: { title: "Add the stock levels source", body: "Fuzer couldn't determine 2 times for want of the stock levels source.\n\nCases:\n- case 41: 20-K-2300B trip ($48,000)" } }] }));
  await page.goto(`${url}/#/performance?by=detector`);
  await page.goto(`${url}/#/performance?by=skill`);
  const unknown = page.getByRole("region", { name: "What Fuzer couldn't determine" });
  await unknown.getByText("stock levels", { exact: true }).waitFor();
  assert.equal(await unknown.getByRole("link", { name: "20-K-2300B trip" }).getAttribute("href"), "#/cases/41");
  await unknown.getByText("no data 2", { exact: true }).waitFor();
  // the item drafts an issue, with its cases, for a person to file
  await unknown.getByRole("button", { name: "Draft an issue" }).click();
  const issue = await unknown.getByRole("textbox", { name: "Issue: Add the stock levels source" }).inputValue();
  assert.ok(issue.startsWith("Add the stock levels source\n\nFuzer couldn't determine 2 times") && issue.includes("- case 41: 20-K-2300B trip"));
});

test("App search at the top left finds pages, tabs and entities, and sends a question to Ops IQ", async () => {
  let asked = null;
  await page.route("**/entities*", (route) => route.fulfill({ json: new URL(route.request().url()).searchParams.get("q") === "P-101"
    ? [{ fuzer_id: "equipment:P-101", kind: "equipment", label: "P-101", description: "Export pump" }] : [] }));
  await page.route("**/assistant/ask", (route) => { asked = route.request().postDataJSON(); return route.fulfill({ json: { conversation_id: "c1", job_id: "j1" } }); });
  await page.route("**/assistant/jobs/j1", (route) => route.fulfill({ json: { id: "j1", status: "running", steps: [] } }));
  for (const [width, bar] of [[390, ".topbar"], [1440, ".sidebar"]]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${url}/#/`);
    if (width === 390) {
      // Search at the left, the mark in the middle, the account at the right.
      const [glass, logo, account] = await Promise.all([".topbar .search-button", ".topbar .brand", ".topbar .account-button"]
        .map((s) => page.locator(s).boundingBox()));
      assert.ok(glass.x < logo.x && logo.x + logo.width < account.x);
      assert.ok(Math.abs(logo.x + logo.width / 2 - 195) < 4);
    }
    // Search is Ops IQ's way in too: the glass on Ops IQ's gradient, with its spark.
    assert.equal(await page.locator(`${bar} .search-button.iq-search .spark`).count(), 1);
    await page.locator(bar).getByRole("button", { name: "Search or ask Ops IQ", exact: true }).click();
    const box = page.getByRole("combobox", { name: "Search pages and entities, or ask Ops IQ" });
    // Before anything is typed, Ops IQ is the first row.
    await box.fill("");
    assert.equal(await page.locator(".app-search-results [role=option]").first().getAttribute("href"), "#/ask");
    await box.fill("dispatch");
    const results = page.getByRole("listbox", { name: "Results" });
    await results.getByRole("option", { name: /To dispatch/ }).waitFor();
    await box.fill("regulatory");
    await results.getByRole("group", { name: "Pages" }).getByRole("option", { name: /Regulatory/ }).waitFor();
    await box.fill("P-101");
    const record = results.getByRole("group", { name: "Entities" }).getByRole("option", { name: /P-101/ });
    assert.equal(await record.getAttribute("href"), "#/e/equipment%3AP-101");
    // A name lists what it finds first, and Ops IQ waits, in view, at the foot.
    const last = page.locator(".app-search-results [role=option]").last();
    assert.equal(await last.getAttribute("href"), "#/ask?q=P-101&send=1");
    await last.getByText("Ask Ops IQ", { exact: true }).waitFor();
    assert.ok(await last.isVisible());
    await box.press("Escape");
    assert.equal(await page.locator(".app-search").count(), 0);
  }
  // A question puts Ops IQ first, with or without a question word; Enter asks it on Ops IQ's page, once.
  await page.keyboard.press("/");
  const box = page.getByRole("combobox", { name: "Search pages and entities, or ask Ops IQ" });
  await box.fill("P-101 trips after the restart");
  assert.equal(await page.locator(".app-search-results [role=option]").first().getAttribute("href"),
    "#/ask?q=P-101+trips+after+the+restart&send=1");
  await box.fill("why did P-101 trip?");
  assert.equal(await page.locator(".app-search-results [role=option]").first().getAttribute("href"), "#/ask?q=why+did+P-101+trip%3F&send=1");
  await box.press("Enter");
  await page.getByRole("heading", { name: "Ops IQ", exact: true }).waitFor();
  await page.waitForFunction(() => location.hash === "#/ask");
  await page.getByText("why did P-101 trip?", { exact: true }).first().waitFor();
  assert.equal(asked?.question, "why did P-101 trip?");
});

test("A field operator finds their jobs, with the report buttons, from the List", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "fred", roles: ["operator"] }] }));
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/list`);
  // A phone shows the List as cards with no Board tab; My work is a tab and in the preset picker.
  await page.getByRole("navigation", { name: "Work pages" }).getByRole("link", { name: "My work" }).waitFor();
  await page.getByRole("navigation", { name: "Work pages" }).getByRole("link", { name: "Master data" }).waitFor({ state: "hidden" });
  assert.deepEqual(await page.getByRole("navigation", { name: "Work pages" }).locator("a:visible").allTextContents(), ["My work", "List"]);
  await page.getByLabel("Preset").selectOption({ label: "My work" });
  await page.waitForFunction(() => location.hash === "#/inbox");
  await page.goto(`${url}/#/masterdata`);
  // Master data is Work's desk tab (P5.26f): a field operator's phone leaves it out of the row, and its link still lights Work.
  await page.locator('#sidebar nav[aria-label="Main"] a[href="#/inbox"][aria-current="page"]').waitFor({ state: "attached" });
});

test("P5.14b On a phone, Home, Work, Explore and Reports are one tap away at the bottom", async () => {
  await context.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  await page.route("**/work/inbox?*", route => route.fulfill({ json: { person: "ana", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 2 }, queue: { total: 0 } } } }));
  await page.route("**/work/counts?*", route => route.fulfill({ json: { open: 2, overdue: 0,
    stages: { dispatch: 0, planned: 0, field: 2, back: 0, desk: 0 }, waiting_on_you: { total: 2, overdue: 0, to_dispatch: 0 } } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/browse`);
  const bar = page.getByRole("navigation", { name: "Quick", exact: true });
  await bar.waitFor();
  const targets = bar.locator(":scope > a, :scope > button");
  assert.deepEqual(await targets.evaluateAll(els => els.map(e => e.lastElementChild.textContent.trim())), ["Tower", "Work", "Explore", "Reports", "Menu"]);
  for (const box of await targets.evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON())))
    assert.ok(box.height >= 44 && box.width >= 44, "every tab is big enough for a gloved thumb");
  const barBox = await bar.boundingBox();
  // iOS floats the tab bar just above the bottom edge.
  assert.ok(Math.round(barBox.y + barBox.height) >= 824 && barBox.y + barBox.height <= 844, "the bar sits on the bottom edge");
  assert.equal(await bar.locator('a[aria-current="page"]').innerText(), "Explore");

  // Work says how much is waiting on you and opens My work (#1345).
  const list = bar.getByRole("link", { name: "Work, 2 items waiting on you", exact: true });
  await list.click();
  await page.waitForURL(/#\/inbox$/);
  await page.getByRole("heading", { name: "My work", exact: true }).waitFor();
  await bar.locator('a[aria-current="page"]', { hasText: "Work" }).waitFor();
  // On All work the Work slot stays lit, so the bar always shows where you are (#1131): Work owns it.
  await page.evaluate(() => { location.hash = "#/list"; });
  await page.getByRole("heading", { name: "All work", exact: true }).waitFor();
  assert.equal(await bar.locator("a.on").evaluate((a) => a.lastElementChild.textContent.trim()), "Work");

  // Menu opens the drawer with everything else, and the page's foot clears the bar.
  await bar.getByRole("button", { name: "Open menu", exact: true }).click();
  await page.waitForFunction(() => document.getElementById("sidebar").getBoundingClientRect().x === 0);
  await page.keyboard.press("Escape");
  assert.ok(await page.locator("main").evaluate(m => parseFloat(getComputedStyle(m).paddingBottom)) >= barBox.height);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await page.setViewportSize({ width: 1280, height: 844 });
  await bar.waitFor({ state: "hidden" });  // the sidebar does this job on a wide screen
});

test("P5.14c Back returns to where the list was left, with its filter, and the installed app can refresh", async () => {
  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  // A long page, as a real list on a phone is.
  await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => { document.body.style.minHeight = "5000px"; }));
  await context.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  await page.route("**/work/inbox?*", route => route.fulfill({ json: { person: "ana", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
  await page.route("**/entities/fz-pump/map", route => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/entities/fz-pump", route => route.fulfill({ json: { fuzer_id: "fz-pump", kind: "equipment",
    label: "Export pump P-101", golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/inbox`);
  const filter = page.getByRole("textbox", { name: "Filter my work by case or step" });
  await filter.waitFor();
  const entries = await page.evaluate(() => history.length);
  await filter.fill("pump");
  await page.waitForFunction(() => location.hash === "#/inbox?q=pump", null, { timeout: 3000 }).catch(() => assert.fail("the filter is in the link"));
  assert.equal(await page.evaluate(() => history.length), entries, "typing doesn't add history steps");
  await page.evaluate(() => window.scrollTo(0, 1500));
  await page.waitForFunction(() => window.scrollY === 1500);

  // A new page opens at its top; Back returns to the list where it was left, filtered as it was.
  await page.evaluate(() => { location.hash = "#/e/fz-pump"; });
  await page.getByRole("heading", { name: "Export pump P-101" }).waitFor();
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.locator(".topbar").getByRole("button", { name: "Back", exact: true }).click();
  await page.waitForURL(/#\/inbox\?q=pump$/);
  assert.equal(await filter.inputValue(), "pump");
  await page.waitForFunction(() => window.scrollY === 1500, null, { timeout: 3000 }).catch(() => assert.fail("scroll restored"));

  // No reload button in the installed app, so the bar has one: the page reads again in place, without reloading.
  const refresh = page.locator(".topbar").getByRole("button", { name: "Refresh this page", exact: true });
  assert.ok((await refresh.boundingBox()).height >= 44);
  let reloaded = false;
  page.once("load", () => { reloaded = true; });
  // Pressed in place (a pointer click would first scroll the button into view and move the page).
  await Promise.all([page.waitForRequest("**/work/inbox?*"), refresh.evaluate((button) => button.click())]);
  await page.waitForFunction(() => document.querySelector(".refresh-button")?.getAttribute("aria-busy") !== "true", null, { timeout: 5000 });
  assert.equal(reloaded, false, "Refresh reads again without reloading the page");
  assert.match(page.url(), /#\/inbox\?q=pump$/);
  assert.equal(await filter.inputValue(), "pump");
  await page.waitForFunction(() => window.scrollY === 1500, null, { timeout: 3000 }).catch(() => assert.fail("scroll kept over a refresh"));
});

test("A reload shows each page's last answers at once, and the fresh answers replace them together", async () => {
  let label = "Export pump P-101", holdRelated = null, holdEntity = null;
  await page.route("**/entities/fz-pump/map", route => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/related?*", async (route) => {
    if (holdRelated) await holdRelated;
    await route.fulfill({ json: { subjects: [], incidents: [], studies: [], lessons: [] } });
  });
  await page.route("**/entities/fz-pump", async (route) => {
    const answer = { fuzer_id: "fz-pump", kind: "equipment", label, golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} };
    if (holdEntity) await holdEntity;
    await route.fulfill({ json: answer });
  });
  await page.goto(`${url}/#/e/fz-pump`);
  await page.getByRole("heading", { name: "Export pump P-101" }).waitFor();
  await page.waitForTimeout(700);  // the answers are written down shortly after they arrive

  // The server now names it differently and is slow to say so: the page still opens at once with what it showed.
  label = "Export pump P-101A";
  let releaseRelated, releaseEntity;
  holdRelated = new Promise((r) => { releaseRelated = r; });
  holdEntity = new Promise((r) => { releaseEntity = r; });
  await page.reload();
  await page.getByRole("heading", { name: "Export pump P-101", exact: true }).waitFor({ timeout: 3000 });
  // One fresh answer in, one still out: nothing changes yet, so the page never mixes old and new.
  releaseEntity();
  await page.waitForTimeout(400);
  assert.equal(await page.getByRole("heading", { name: "Export pump P-101", exact: true }).count(), 1);
  releaseRelated();
  await page.getByRole("heading", { name: "Export pump P-101A", exact: true }).waitFor({ timeout: 3000 });
});

test("P5.14c In a browser tab the browser's own reload is there, so the bar draws none", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/browse`);
  await page.locator(".topbar").waitFor();
  assert.equal(await page.locator(".topbar .refresh-button").isVisible(), false);
});

test("P5.14d With no signal the installed app opens to My work with the kept jobs, and a page's link can be shared", async () => {
  // A context of its own, with the offline worker allowed and the clipboard readable.
  await context.close();
  context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  let offline = false;
  const job = { id: 7, type: "leak", key: "walk-9", title: "Leak at P-101", source: "olga", state: "open", priority: null,
    value_usd: null, subjects: [], unmatched: [], item_id: 31, case_state: "open", assignee: "fred", role: null, raised_count: 1,
    first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z", label: "Leak", due: null, task_id: null, task_name: null,
    assets: [], finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
      end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null }, history: [], field: [], queued: false, sent: { by: "ann", at: "2026-11-08T07:05:00Z", reason: "check the gland" } };
  const fixtures = {
    "/auth/me": { mode: "local", configured: true, user: null },
    "/work/inbox": { person: "fred", roles: ["operator"], mine: [], queue: [], counts: { mine: { total: 1 }, queue: { total: 0 } } },
    "/exceptions/field": { person: "fred", jobs: [job], coming_up: [] },
    "/stats": { facility: "Test facility", pack: "okan", records: 0, entities: {}, edges: 0, open_reviews: {}, rebuild: {} },
    "/demo/config": { enabled: true }, "/jobs/health": { available: false, level: "unknown", summary: "" },
  };
  // On the context, so requests the worker passes on are answered by the fixtures too.
  await context.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || path === "/sw.js" || /\.(svg|png|webmanifest)$/.test(path)) {
      return offline ? route.abort("internetdisconnected") : route.continue();
    }
    if (offline) return route.abort("internetdisconnected");
    await route.fulfill({ json: fixtures[path] ?? [] });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
    Object.defineProperty(navigator, "share", { value: undefined });  // a phone that can't share: the link is copied
    localStorage.setItem("fuzer.reviewer", "fred");
  });
  await page.setViewportSize({ width: 390, height: 844 });

  // With signal: the job loads and is kept, and the worker keeps the app itself.
  await page.goto(`${url}/#/inbox`);
  await page.getByRole("heading", { name: /Leak at P-101/ }).waitFor();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10_000 });

  // The share button copies this page's link, since there's no address bar to copy it from.
  await page.locator(".topbar").getByRole("button", { name: "Share a link to this page", exact: true }).click();
  await page.locator(".share-status").filter({ hasText: "Link copied" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${url}/#/inbox`);

  // No signal, and the phone discarded the app: a cold launch still opens, to My work and the kept job.
  offline = true;
  await context.setOffline(true);
  await page.goto(`${url}/`, { waitUntil: "commit" });
  await page.waitForFunction(() => location.hash === "#/inbox");
  await page.getByRole("status").filter({ hasText: "No signal" }).waitFor();
  await page.getByRole("heading", { name: /Leak at P-101/ }).waitFor();
  assert.equal(await page.getByRole("heading", { name: "Sign-in could not be checked" }).count(), 0);

  // The signal returns: the session is checked with the server again and the notice goes.
  offline = false;
  await context.setOffline(false);
  // A phone says so with an `online` event. Chromium in a sandbox with no network interface (only loopback) never
  // does, nor sets navigator.onLine back: say it for the phone there.
  await page.evaluate(() => { if (!navigator.onLine) window.dispatchEvent(new Event("online")); });
  await page.getByRole("status").filter({ hasText: "No signal" }).waitFor({ state: "detached", timeout: 10_000 });
});

test("P5.14 quirks from a real phone: a tap on the map opens one label, the layer chips leave room for the map, a long select stays on screen", async () => {
  await context.close();
  // A phone: touch, no hover.
  context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  const pt = (id, kind, lon, lat) => ({ type: "Feature", id, geometry: { type: "Point", coordinates: [lon, lat] }, properties: { kind, label: id } });
  const services = ["oil export", "gas export", "gas lift", "production flowline", "production trunkline", "gas"];
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.(svg|png|webmanifest)$/.test(path)) return route.continue();
    if (/^https:\/\/mt\d\.google\.com\/vt\//.test(route.request().url())) return route.fulfill({ status: 503, body: "" });
    if (path === "/map") return route.fulfill({ json: { type: "FeatureCollection", features: [
      pt("OKAN-40", "area", 5.005, 4.005), pt("W1", "well", 5.000, 4.000), pt("W2", "well", 5.010, 4.010),
      ...services.map((service, i) => ({ type: "Feature", id: `L${i}`, geometry: { type: "LineString",
        coordinates: [[5.005, 4.005], [5.01 + i / 1000, 4.01]] }, properties: { kind: "pipeline", service, label: `Line ${i}` } }))] } });
    const fixtures = { "/auth/me": { mode: "local", configured: true, user: null }, "/demo/config": { enabled: true },
      "/stats": { facility: "Test facility", pack: "okan", records: 0, entities: {}, edges: 0, open_reviews: {}, rebuild: {} },
      "/jobs/health": { available: false, level: "unknown", summary: "" } };
    await route.fulfill({ json: fixtures[path] ?? [] });
  });
  await page.goto(`${url}/#/map`);
  const legend = page.getByLabel("Show or hide map layers");
  await legend.waitFor();
  // The chips are one row that scrolls sideways, so the map starts in the first screen.
  assert.ok((await legend.boundingBox()).height < 60, "the layer chips are one row");
  const map = page.locator(".leaflet-container");
  assert.ok((await map.boundingBox()).y < 844 / 2, "the map starts in the top half of the screen");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  // A tap opens the popup, and no hover label sticks beside it.
  // The map is drawn on a canvas and fitted to the field, so the platform in the middle of it sits at its centre.
  const box = await map.boundingBox();
  await page.waitForTimeout(500);  // the fit animation
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await page.locator(".leaflet-popup").waitFor();
  assert.equal(await page.locator(".leaflet-tooltip").count(), 0);
  // P5.16e: a site on the map opens in 3D.
  assert.equal(await page.locator(".leaflet-popup .map-popup-3d").getAttribute("href"), "#/3d?at=OKAN-40");

  // A select as wide as its longest option (a P&ID sheet's title) stays within the screen.
  await page.evaluate(() => {
    const select = document.createElement("select");
    select.innerHTML = `<option>${"OKAN-20-PFD-002 · AREA 20 - OK_GGCP GAS COMPRESSION AND DEHYDRATION ".repeat(2)}</option>`;
    document.querySelector("main h1")?.after(select);
  });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
});

test("P5.14 a P&ID on the whole screen: zoom, pan, a tap opens a tag, connected sheets go through, Back and Close", async () => {
  await context.close();
  context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  const doc = (n) => `fz-document-00000000000${n}`;
  const drawing = (n, extra) => ({ sheet: `OKAN-20-PID-00${n}`, format: "image",
    title: "AREA 20 - OK_GGCP INLET SEPARATION AND LIFT GAS COMPRESSION AND DEHYDRATION", read_by: "claude",
    image: `/documents/${doc(n)}/image`, width: 2000, height: 1400, connections: [], findings: [], ...extra });
  const sheets = {
    [doc(3)]: drawing(3, {
      marks: [{ text: "20-V-2001", key: "20-V-2001", status: "linked", x: 500, y: 600, id: "fz-tag-000000000001" },
              { text: "TO OKAN-20-PID-004", status: "not_a_tag", x: 1880, y: 300, sheet: "OKAN-20-PID-004", sheet_id: doc(4) }],
      offpage: [{ direction: "to", sheet: "OKAN-20-PID-004", tag: "20-V-2001", other: "20-K-2200A", line: '12"-P-2001',
                  status: "confirmed", sheet_id: doc(4), x: 1880, y: 340 }] }),
    [doc(4)]: drawing(4, { marks: [], offpage: [{ direction: "from", sheet: "OKAN-20-PID-003", tag: "20-K-2200A",
      other: "20-V-2001", line: '12"-P-2001', status: "confirmed", sheet_id: doc(3) }] }),
  };
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || /\.(svg|png|webmanifest)$/.test(path)) return route.continue();
    const m = path.match(/^\/documents\/([^/]+)\/(drawing|image)$/);
    if (m && m[2] === "image") return route.fulfill({ status: 200, contentType: "image/png", body: Buffer.alloc(0) });
    if (m) return route.fulfill({ json: sheets[m[1]] });
    if (path === `/entities/${doc(3)}`) return route.fulfill({ json: { fuzer_id: doc(3), kind: "document",
      label: "OKAN-20-PID-003", golden: {}, values: {}, keys: [], edges: [], edge_counts: {},
      records: [{ source: "pid", record_type: "sheet", source_key: "OKAN-20-PID-003", method: "singleton", confidence: 1 }] } });
    if (path.endsWith("/map")) return route.fulfill({ json: { features: [], focus: null } });
    const fixtures = { "/auth/me": { mode: "local", configured: true, user: null }, "/demo/config": { enabled: true },
      "/stats": { facility: "Test facility", pack: "okan", records: 0, entities: {}, edges: 0, open_reviews: {}, rebuild: {} },
      "/jobs/health": { available: false, level: "unknown", summary: "" } };
    await route.fulfill({ json: fixtures[path] ?? [] });
  });
  await page.goto(`${url}/#/e/${doc(3)}`);
  await page.getByAltText("P&ID OKAN-20-PID-003").waitFor();
  // the card's long title and source wrap inside the screen, and its connected sheet is a link
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
  assert.equal(await page.locator(".drawing-links a").first().getAttribute("href"), `#/e/${doc(4)}`);

  await page.getByRole("button", { name: "Full screen" }).click();
  const full = page.getByRole("dialog", { name: "P&ID OKAN-20-PID-003" });
  await full.waitFor();
  assert.match(page.url(), new RegExp(`drawing=${doc(3)}`));
  const sheet = full.locator(".drawing-full-sheet");
  const scale = () => sheet.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
  const fit = await scale();
  assert.ok(Math.abs(fit - 390 / 2000) < 0.01, `fitted to the screen width: ${fit}`);
  assert.equal(await full.getByRole("button", { name: "Fit" }).getAttribute("aria-pressed"), "true");

  // a pinch (two pointers moving apart) zooms in; Fit comes back to the whole sheet
  const stage = full.locator(".drawing-full-stage");
  await stage.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cy = r.top + r.height / 2, cx = r.left + r.width / 2;
    const fire = (type, id, x) => el.dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: cy, bubbles: true, pointerType: "touch" }));
    fire("pointerdown", 1, cx - 20); fire("pointerdown", 2, cx + 20);
    for (let d = 20; d <= 80; d += 10) { fire("pointermove", 1, cx - d); fire("pointermove", 2, cx + d); }
    fire("pointerup", 1, cx - 80); fire("pointerup", 2, cx + 80);
  });
  assert.ok(await scale() > fit * 3, "pinched in");
  assert.equal(await full.getByRole("button", { name: "Fit" }).getAttribute("aria-pressed"), "false");
  await full.getByRole("button", { name: "Fit" }).click();
  assert.ok(Math.abs(await scale() - fit) < 0.001);
  await full.getByRole("button", { name: "Zoom in" }).click();
  assert.ok(await scale() > fit * 1.3);
  await full.getByRole("button", { name: "Fit" }).click();

  // a tap on a tag says what it is and opens it
  await full.locator("[data-mark='0']").tap();
  await full.getByRole("link", { name: "Open 20-V-2001" }).waitFor();
  assert.equal(await full.getByRole("link", { name: "Open 20-V-2001" }).getAttribute("href"), "#/e/fz-tag-000000000001");
  await full.getByRole("button", { name: "Dismiss" }).click();

  // the off-page connector goes through to the next sheet, here
  await full.locator("[data-off='0']").tap();
  await full.getByRole("button", { name: "Go to OKAN-20-PID-004" }).click();
  await page.getByRole("dialog", { name: "P&ID OKAN-20-PID-004" }).waitFor();
  // and that sheet's own connector leads back; Back returns to the sheet before
  await page.getByRole("navigation", { name: "Connected sheets" }).getByRole("button", { name: /OKAN-20-PID-003/ }).waitFor();
  await page.goBack();
  await page.getByRole("dialog", { name: "P&ID OKAN-20-PID-003" }).waitFor();
  await page.goForward();
  await page.getByRole("dialog", { name: "P&ID OKAN-20-PID-004" }).waitFor();

  // Close leaves the drawings for the page they were opened from, past every sheet followed
  await page.getByRole("button", { name: "Close drawing" }).click();
  await page.waitForFunction(() => !location.hash.includes("drawing="));
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(new URL(page.url()).hash, `#/e/${doc(3)}`);
  await page.getByAltText("P&ID OKAN-20-PID-003").waitFor();
  assert.deepEqual(errors, []);
});

test("on a phone the page itself doesn't zoom: no double-tap zoom, fields at 16px, the viewport locked", async () => {
  const phone = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const p = await phone.newPage();
  await p.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/assets/") || path === "/" || path.endsWith(".svg") || path.endsWith(".png")) return route.continue();
    return route.fulfill({ json: path === "/auth/me" ? { mode: "local", configured: true, user: null } : [] });
  });
  await p.goto(`${url}/#/search`);
  const viewport = await p.getAttribute('meta[name="viewport"]', "content");
  assert.match(viewport, /maximum-scale=1/);
  assert.equal(await p.evaluate(() => getComputedStyle(document.documentElement).touchAction), "manipulation");
  const size = await p.evaluate(() => {
    const field = document.createElement("input");
    field.className = "yaml";
    document.body.append(field);
    return getComputedStyle(field).fontSize;
  });
  assert.equal(size, "16px");
  const cancelled = await p.evaluate(() => {
    const gesture = new Event("gesturestart", { cancelable: true, bubbles: true });
    document.body.dispatchEvent(gesture);
    return gesture.defaultPrevented;
  });
  assert.equal(cancelled, true);
  await phone.close();
});

/** A small PDF with `n` pages of one line each, with correct cross-reference offsets. */
function tinyPdf(n) {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: n }, (_, i) => `${4 + 2 * i} 0 R`).join(" ")}] /Count ${n} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (let i = 0; i < n; i++) {
    const text = `BT /F1 24 Tf 72 700 Td (Manual page ${i + 1}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`);
    objs.push(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  }
  let out = "%PDF-1.4\n";
  const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("a manual reads inside the app and Close goes back to the asset, so the installed app never strands anyone", async () => {
  const asset = "fz-equipment-00000000c040";
  const id = "fz-document-00000000c040";
  await page.route(`**/entities/${asset}`, (route) => route.fulfill({ json: { fuzer_id: asset, kind: "equipment_model",
    label: "Solar C40", golden: {}, values: {}, keys: [], edge_counts: {}, edges: [], records: [] } }));
  await page.route(`**/entities/${asset}/documents`, (route) => route.fulfill({ json: [{ id, label: "DOC-C40", title: "C40 manual",
    doc_type: "oem_manual", revision: "A", why: "this" }] }));
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "document", label: "DOC-C40",
    golden: { title: { value: "C40 manual", source: "edms", rule: "priority" }, doc_type: { value: "oem_manual", source: "edms", rule: "priority" },
      revision: { value: "A", source: "edms", rule: "priority" }, status: { value: "current", source: "edms", rule: "priority" } },
    values: {}, keys: [], edge_counts: {}, edges: [], records: [{ source: "edms", record_type: "document", source_key: "c40" }] } }));
  for (const x of [asset, id]) await page.route(`**/entities/${x}/map`, (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route(`**/documents/${id}/file*`, (route) => route.fulfill({ contentType: "application/pdf", body: tinyPdf(3) }));
  // From the asset's documents the manual opens straight in the reader, over the page, and Close comes back to it.
  await page.goto(`${url}/#/e/${asset}?tab=documents`);
  await page.getByRole("link", { name: "C40 manual" }).click();
  const reader = page.getByRole("dialog", { name: "C40 manual" });
  await reader.waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".doc-full canvas.doc-page").length === 3);
  const before = await reader.locator("canvas.doc-page").first().evaluate((c) => c.getBoundingClientRect().width);
  await reader.getByRole("button", { name: "Larger" }).click();
  await page.waitForFunction((w) => document.querySelector(".doc-full canvas.doc-page").getBoundingClientRect().width > w * 1.4, before);
  await reader.getByRole("button", { name: "Close document" }).click();
  await reader.waitFor({ state: "detached" });
  assert.match(page.url(), new RegExp(`#/e/${asset}\\?tab=documents$`));
  // The document's own page previews its pages drawn in the app, never the raw file in a frame or a new window.
  await page.getByRole("link", { name: "details" }).click();
  await page.getByRole("link", { name: "Read full screen" }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".doc-preview canvas.doc-page").length === 3);
  assert.equal(await page.locator("iframe.doc-file").count(), 0);
  await page.getByRole("link", { name: "Read full screen" }).click();
  await reader.waitFor();
  // Escape closes it too.
  await page.keyboard.press("Escape");
  await reader.waitFor({ state: "detached" });
  assert.match(page.url(), new RegExp(`#/e/${id}$`));
  assert.deepEqual(errors, []);
});

test("an asset's Overview says what it is; work orders and spares sit under Maintenance; every P&ID sheet is a tile", async () => {
  const id = "fz-tag-0000000c40aa";
  const sheet = (n) => `fz-document-00000000pid${n}`;
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "tag", label: "20-K-2300A",
    golden: { description: { value: "Train A 3rd Stage Compressor", source: "sap", rule: "priority" } },
    values: {}, keys: [], edge_counts: {}, edges: [], records: [] } }));
  await page.route(`**/entities/${id}/map`, (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route(`**/entities/${id}/profile`, (route) => route.fulfill({ json: { description: "Train A 3rd Stage Compressor",
    manufacturer: "Solar Turbines", model: "C40", serial: "SN79550", criticality: "A", template: "Compressor",
    equipment_model: { id: "fz-equipment_model-c40", label: "SOLAR TURBINES C40" },
    equipment_class: { id: "fz-equipment_class-co", label: "ISO14224:CO.CE", description: "Centrifugal compressors" },
    installed: { id: "fz-equipment-79550", label: "S/N 79550", since: "2009-06-01" }, position: null,
    location: [{ id: "fz-area-20", kind: "area", label: "OKAN-20", description: "Gas Compression Platform" }],
    manuals: [{ id: "fz-document-c40", label: "OEM-C40", title: "C40 manual", doc_type: "oem_manual", revision: "A", why: "model" }] } }));
  await page.route(`**/entities/${id}/spares`, (route) => route.fulfill({ json: [{ fuzer_id: "fz-material-1", label: "MAT-1",
    used_by: 1, description: "Dry gas seal", mpn: "C40-DGS", stock: 2, bin: "B-12", documents: [] }] }));
  await page.route(`**/entities/${id}/drawings`, (route) => route.fulfill({ json: { highlight: [id],
    drawings: [1, 2, 3].map((n) => ({ id: sheet(n), label: `OKAN-20-PID-00${n}`, title: `Sheet ${n}` })) } }));
  for (const n of [1, 2, 3]) await page.route(`**/documents/${sheet(n)}/drawing`, (route) => route.fulfill({ json: {
    sheet: `OKAN-20-PID-00${n}`, format: "smart", title: `Sheet ${n}`, read_by: "smart file", image: `/documents/${sheet(n)}/image`,
    width: 300, height: 200, marks: [{ text: "20-K-2300A", id, status: "linked", x: 150, y: 100 }], connections: [], findings: [] } }));
  await page.route("**/documents/*/image*", (route) => route.fulfill({ contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#eee"/></svg>' }));
  await page.goto(`${url}/#/e/${id}`);
  const about = page.getByRole("region", { name: "About this asset" }).or(page.locator(".asset-profile"));
  await about.getByRole("link", { name: "Solar Turbines C40" }).waitFor();
  for (const text of ["SN79550", "Centrifugal compressors", "Gas Compression Platform", "C40 manual"]) {
    await about.getByText(text, { exact: false }).first().waitFor();
  }
  await entityTabsRead(["Overview", "Work", "Timeline", "Documents", "Sources"]);
  assert.equal(await page.getByRole("heading", { name: "Spare parts" }).count(), 0);
  // The manual opens in the reader from the card.
  await about.getByRole("link", { name: "C40 manual" }).click();
  await page.locator(".doc-full").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".doc-full").waitFor({ state: "detached" });
  await page.getByRole("navigation", { name: "Views of this entity" }).getByRole("link", { name: "Work", exact: true }).click();
  await page.getByRole("heading", { name: "Spare parts" }).waitFor();
  await page.getByText("Dry gas seal").waitFor();
  // Every sheet is a tile, not a picker; a tile opens that sheet full screen with the asset ringed.
  await page.getByRole("link", { name: "Documents", exact: true }).click();
  await page.locator(".sheet-thumb").nth(2).waitFor();
  assert.equal(await page.locator(".sheet-thumb").count(), 3);
  assert.equal(await page.getByLabel("P&ID sheet").count(), 0);
  await page.waitForFunction(() => document.querySelectorAll(".sheet-thumb .hl-ring").length === 3);
  await page.getByRole("link", { name: "Open OKAN-20-PID-002 full screen" }).click();
  await page.waitForFunction(() => new URLSearchParams(location.hash.split("?")[1]).get("drawing")?.endsWith("pid2"));
  assert.deepEqual(errors, []);
});

test("on an iPhone the app follows iOS: a row of views too wide for the screen scrolls sideways as tabs, desktop is untouched", async () => {
  const id = "fz-tag-0000000c40ab";
  await page.route(`**/entities/${id}`, (route) => route.fulfill({ json: { fuzer_id: id, kind: "tag", label: "20-K-2300A",
    golden: { description: { value: "Train A 3rd Stage Compressor", source: "sap", rule: "priority" } },
    values: {}, keys: [], edge_counts: {}, edges: [], records: [] } }));
  await page.route(`**/entities/${id}/map`, (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route(`**/entities/${id}/profile`, (route) => route.fulfill({ json: { description: "Train A 3rd Stage Compressor",
    manufacturer: "Solar Turbines", model: "C40", serial: "SN79550", criticality: "A", template: "Compressor",
    equipment_model: null, equipment_class: null, installed: null, position: null, location: [], manuals: [] } }));
  await page.route(`**/entities/${id}/drawings`, (route) => route.fulfill({ json: { highlight: [id], drawings: [] } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/?ios=1#/e/${id}`);
  const views = page.getByRole("navigation", { name: "Views of this entity" });
  await views.getByRole("link").first().waitFor();
  await page.waitForFunction(() => document.documentElement.classList.contains("ios"));
  // Every view stays a tab: nothing folds into a menu, and the row scrolls inside itself, not the page.
  assert.equal(await views.getAttribute("data-ios-menu"), null);
  for (const link of await views.getByRole("link").all()) assert.equal(await link.isVisible(), true);
  assert.equal(await page.getByRole("menu").count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "the page itself does not scroll sideways");
  // Choosing a view goes to it, and the row opens with the chosen tab in view.
  await views.getByRole("link", { name: "Work", exact: true }).click();
  await page.waitForFunction(() => location.hash.includes("tab=work"));
  await page.waitForFunction(() => {
    const row = document.querySelector("nav.page-tabs"), tab = row?.querySelector(".on, [aria-current]");
    if (!row || !tab) return false;
    const r = row.getBoundingClientRect(), t = tab.getBoundingClientRect();
    return t.left >= r.left - 1 && t.right <= r.right + 1;
  });
  // ?ios=0 turns it off for the tab; a desktop browser never had it.
  await page.goto(`${url}/?ios=0#/e/${id}`);
  await views.getByRole("link").first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains("ios")), false);
  assert.equal(await views.getByRole("link", { name: "Work", exact: true }).isVisible(), true);
  assert.deepEqual(errors, []);
});

test("on an iPhone a table stacks as labelled rows and the section tabs stay tabs (#1077, #1131)", async () => {
  const route = { type: "short_gas_day", label: "Short gas day", description: "", declared_in: "source pack", source_system: "measurement",
    joins: false, join_hours: null, starts: "queue", process: "queue_item", role: "production_engineer", case_type: "short_gas_day",
    audience: ["ioc"], close_case_on_clear: true, due: null };
  await page.route("**/routing", (r) => r.fulfill({ json: [route] }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/?ios=1#/routing`);
  const title = page.getByRole("heading", { name: "Routing", exact: true });
  await title.waitFor();
  // Each cell carries its column heading, so the stacked row still says what each value is.
  const row = page.locator("table.routing-table tbody tr").first();
  await row.waitFor();
  assert.equal(await row.locator("td").nth(1).getAttribute("data-label"), "Goes to");
  assert.equal(await row.locator("td").first().getAttribute("data-label"), null);
  assert.ok((await page.locator("table.routing-table thead").boundingBox()).height <= 1, "headings move into the cells");
  // The Settings pages stay tabs: never a pull-down or a menu on the title. A row too wide for the phone scrolls
  // sideways, and it opens with the current tab in view.
  const picker = page.getByRole("navigation", { name: "Settings pages" });
  const current = picker.getByRole("link", { name: "Routing", exact: true });
  await current.waitFor();
  assert.equal(await picker.getAttribute("data-ios-menu"), null);
  assert.equal(await page.locator("main h1.ios-title-menu").count(), 0);
  assert.ok(await picker.getByRole("link").count() > 1);
  for (const link of await picker.getByRole("link").all()) assert.equal(await link.isVisible(), true);
  await page.waitForFunction(() => {
    const row = document.querySelector("main .area-navigation"), tab = row?.querySelector("[aria-current]");
    if (!row || !tab) return false;
    const r = row.getBoundingClientRect(), t = tab.getBoundingClientRect();
    return t.left >= r.left - 1 && t.right <= r.right + 1;
  });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "the page itself does not scroll sideways");
  // On a desktop the table keeps its headings and the picker its tabs.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${url}/?ios=0#/routing`);
  await page.locator("table.routing-table tbody tr").first().waitFor();
  assert.ok((await page.locator("table.routing-table thead").boundingBox()).height > 10, "a desktop keeps the heading row");
  assert.deepEqual(errors, []);
});

test("My work never scrolls sideways on a phone, even holding every role (#1077)", async () => {
  const roles = ["data_steward", "engineer", "field_operator", "ops_lead", "production_engineer", "planner", "maintenance_supervisor"];
  // A long escalated row with its kind and time: the time used to run off the right edge.
  const long = { ...homeRow(1), bulk: [], escalated_at: "2026-11-14T08:23:00Z",
    title: "High vibration on 1st stage compressor (notification 20000067), escalated: SLA PT4H on 'Work the case' passed while it was with sam" };
  await page.route("**/work/inbox*", (r) => r.fulfill({ json: { person: "demo", roles, mine: [], queue: [long],
    counts: { mine: { total: 0 }, queue: { total: 138 } } } }));
  // A long escalation notice with its kind and time: the time used to run off the right edge.
  const notifications = [{ id: 1, kind: "escalated", item_id: 41, token_id: null, link: "#/cases/41", channel: "in_app", delivery: null,
    text: "'High vibration on 1st stage compressor (notification 20000067)' was escalated to you. SLA PT4H on 'Work the case' passed while it was with sam",
    created_at: "2026-11-14T08:23:00Z", read_at: null }];
  await page.route("**/work/notifications?*", (r) => r.fulfill({ json: { notifications, unread: 1 } }));
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "demo"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/?ios=1#/inbox?steps=1`);
  const badge = page.getByText(/^Your roles:/);
  await badge.waitFor();
  assert.match(await badge.innerText(), /data steward, engineer/);
  await page.getByRole("link", { name: /High vibration/ }).waitFor();
  // Measured with the page's own clipping off, so this checks that nothing is wider than the screen.
  const width = await page.evaluate(() => {
    for (const el of [document.documentElement, document.body]) el.style.overflowX = "visible";
    return document.documentElement.scrollWidth;
  });
  assert.ok(width <= 390, `page is ${width} px wide on a 390 px screen`);
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflowX), "visible");
  await page.evaluate(() => { for (const el of [document.documentElement, document.body]) el.style.overflowX = ""; });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflowX), "clip");
  assert.deepEqual(errors, []);
});

test("P5.14e A dispatched job walked in the installed app at 390 px: My work, the step on its case, its asset, the trend, and Back to the step", async () => {
  // Installed on a phone: standalone display, no browser back button, a gloved thumb.
  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
  const job = { id: 7, type: "machine_health", key: "k-1", title: "Pump P-101 vibration", source: "sap", state: "open",
    first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z", joined_to: null, subjects: ["fz-p-101"],
    label: "Machine health", finding: FINDINGS.sap_notification, priority: null, unmatched: [], item_id: 7, case_state: "open",
    assignee: "fred", role: null, raised_count: 1, due: "2026-11-12T12:00:00Z", task_id: 42, task_name: "Review recorded evidence",
    own_step: true, assets: [{ fuzer_id: "fz-p-101", label: "P-101 export pump", kind: "pump", lat: null, lon: null }],
    checklist: [], sources: [], history: [], field: [], queued: false,
    sent: { reason: "Check the drive-end bearing", by: "ines", at: "2026-11-12T05:50:00Z" } };
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }));
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 1 }, queue: { total: 0 } } } }));
  await page.route("**/work/tasks/42", (route) => route.fulfill({ json: { ...demoTask,
    evidence: { ...demoTask.evidence, subjects: [{ fuzer_id: "fz-p-101" }] } } }));
  await page.route("**/work/items/7", (route) => route.fulfill({ json: { ...demoCase(), subjects: ["fz-p-101"] } }));
  await page.route("**/entities/fz-p-101/map", (route) => route.fulfill({ json: { features: [], focus: null } }));
  await page.route("**/entities/fz-p-101", (route) => route.fulfill({ json: { fuzer_id: "fz-p-101", kind: "equipment",
    label: "P-101 export pump", golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.route("**/entities/fz-p-101/map", (route) => route.fulfill({ json: { features: [], focus: null } }));
  const vals = [["2026-11-11T00:00", 4.1], ["2026-11-11T12:00", 4.3], ["2026-11-12T00:00", 7.9]];
  await page.route("**/entities/fz-p-101/trend-spec*", (route) => route.fulfill({ json: specOf({ provider: "synthetic",
    centre: "2026-11-12T00:00", start: "2026-11-10T00:00", end: "2026-11-12T06:00", step_minutes: 30, upsets: [],
    unit: "fz-p-101", unit_label: "P-101 export pump", classes: ["PU"], template: { key: "PU", title: "Pump" }, missing: [],
    groups: [{ key: "vibration", label: "Vibration", show: true, traces: [{ id: "vt1", point: "OK:VT101.PV",
      description: "Pump vibration", uom: "mm/s", axis: "mm/s", show: true, values: vals, min: 4.1, max: 7.9, mean: 5.4,
      last: 7.9, role_label: "Vibration", on: { id: "fz-p-101", label: "P-101 export pump", relation: "self" }, limits: [] }] }],
    other: [] }) }));
  await page.route("**/entities/fz-p-101/timeline*", (route) => route.fulfill({ json: { unit: "fz-p-101",
    start: "2026-11-10T00:00", end: "2026-11-12T06:00", lanes: [] } }));
  await page.route("**/entities/fz-p-101/measurements*", (route) => route.fulfill({ json: { id: "fz-p-101", series: [], truncated: false } }));
  await page.setViewportSize({ width: 390, height: 844 });
  const fits = async (where) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true,
    `${where} fits 390 px with no sideways scroll`);
  const back = page.locator(".topbar").getByRole("button", { name: /^Back/ });

  // My work: the job the IOC sent, opened from the home screen.
  await page.goto(`${url}/#/inbox`);
  assert.ok((await page.locator("html").getAttribute("class")).split(" ").includes("installed"));
  await page.getByRole("heading", { name: /Pump P-101 vibration/ }).waitFor();
  await fits("My work");
  // The step on that job, worked on its case (#1222).
  await page.getByRole("link", { name: "Open the case" }).click();
  await page.waitForURL(/#\/cases\/7$/);
  await page.locator(".case-next").getByText("Review recorded evidence", { exact: true }).waitFor();
  await fits("the step");
  // Its asset, from the case.
  await page.locator('#main-content a[title="fz-p-101"]').first().click();
  await page.waitForURL(/#\/e\/fz-p-101$/);
  await page.getByRole("heading", { name: "P-101 export pump" }).first().waitFor();
  await fits("the asset");
  // Its trend.
  await page.getByRole("navigation", { name: "Views of this entity" }).getByRole("link", { name: "Timeline", exact: true }).click();
  await page.locator(".trend-view .main-svg").first().waitFor();
  await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth + 1, null, { timeout: 10_000 })
    .catch(() => assert.fail("the trend fits 390 px with no sideways scroll"));
  const box = await back.boundingBox();
  assert.ok(box.height >= 44 && box.width >= 44, "Back is big enough for a gloved thumb");

  // Back on screen walks the way the operator came: the asset, then the step to report on, then My work.
  await back.click();
  await page.waitForURL(/#\/e\/fz-p-101$/);
  await page.getByRole("heading", { name: "P-101 export pump" }).first().waitFor();
  await back.click();
  await page.waitForURL(/#\/cases\/7$/);
  await page.locator(".case-next").getByText("Review recorded evidence", { exact: true }).waitFor();
  await fits("the step, after Back");
  await back.click();
  await page.waitForURL(/#\/inbox$/);
  await page.getByRole("heading", { name: /Pump P-101 vibration/ }).waitFor();
  await fits("My work, after Back");
});

// P5.15c to f (#1012): the Okan 20-K-2200B trip, read from the chart itself.
async function tripTrend(page, { width = 1280, height = 900 } = {}) {
  const vals = [["2024-03-14T02:00", 17], ["2024-03-14T02:30", 17], ["2024-03-14T03:00", 16.5], ["2024-03-14T03:30", 1], ["2024-03-14T04:00", 1]];
  const trace = (id, role_label, uom, scale = 1) => ({ id, point: `OK:${id}.PV`, description: `Compressor ${role_label}`, uom,
    axis: uom.toLowerCase(), show: true, values: vals.map(([t, v]) => [t, v * scale]), min: 1, max: 17 * scale, mean: 10, last: scale,
    role_label, on: { id: "k1", label: "K-1", relation: "self" }, limits: [] });
  const view = (start, end, step) => ({ provider: "synthetic", centre: "2024-03-14T03:20", start, end, step_minutes: step,
    upsets: ["2024-03-14T03:20"], unit: "k1", unit_label: "20-K-2200B", classes: ["CO"], template: { key: "CO", title: "Compressor" },
    missing: [], other: [], groups: [{ key: "pressures", label: "Pressures", show: true,
      traces: [trace("pt1", "Suction pressure", "barg"), trace("pt2", "Discharge pressure", "barg", 3)] }] });
  const alarm = (id, type, start) => ({ id, kind: "alarm", label: `OK:${id}.PV`, start, end: null, text: `${type} 5`, detail: null });
  const timeline = { unit: "k1", start: "2024-03-12T03:20", end: "2024-03-15T03:20", lanes: [
    { key: "alarms", label: "Alarms", events: [alarm("pt1", "lo", "2024-03-14T03:25"), alarm("pt2", "lolo", "2024-03-14T03:30"),
      alarm("pt1", "lo", "2024-03-14T05:00")] },
    { key: "log", label: "Operator log", events: [
      { id: "log1", kind: "log_entry", label: "op", start: "2024-03-14T03:25", end: null, text: "K-1 tripped", detail: null },
      { id: "log2", kind: "log_entry", label: "op", start: "2024-03-14T03:40", end: null, text: "Restart attempted", detail: null },
      { id: "log3", kind: "log_entry", label: "op", start: "2024-03-14T03:55", end: null, text: "Restart failed", detail: null }] },
    { key: "cases", label: "Cases", events: [{ id: null, item_id: 7, kind: "case", label: "Compressor trip", start: "2024-03-14T03:20",
      end: "2024-03-14T09:00", text: "Compressor trip", detail: "machine_trip", status: "open" }] },
  ] };
  const asked = [];
  await page.route("**/entities/k1", route => route.fulfill({ json: { fuzer_id: "k1", kind: "tag", label: "20-K-2200B",
    golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
  await page.route("**/entities/k1/trend-spec*", route => {
    const q = Object.fromEntries(new URL(route.request().url()).searchParams);
    asked.push(q);
    // a window of an hour or two reads at the provider's finest step
    const fine = q.hours_before === "0" && Number(q.hours_after) <= 2;
    return route.fulfill({ json: specOf(fine ? view(q.at, "2024-03-14T04:00", 5) : view("2024-03-12T03:20", "2024-03-15T03:20", 30)) });
  });
  await page.route("**/entities/k1/timeline*", route => route.fulfill({ json: timeline }));
  await page.route("**/entities/k1/measurements*", route => route.fulfill({ json: { id: "k1", series: [], truncated: false } }));
  await page.setViewportSize({ width, height });
  await page.goto(`${url}/#/e/k1?tab=trends`);
  const card = page.locator(".trend-view");
  await card.locator(".main-svg").first().waitFor();
  const emit = (name, data) => card.locator(".js-plotly-plot").evaluate((node, [n, d]) => node.emit(n, d), [name, data]);
  return { card, asked, emit };
}

test("P5.15c Alarms read one row per point, crowded log entries are counted, and a marker opens a card under the chart", async () => {
  const { card, emit } = await tripTrend(page);
  // top to bottom: the lolo point, then the lo point, then the log and the case
  const rows = await card.locator(".js-plotly-plot").evaluate((node) => [...node.layout.yaxis2.categoryarray].reverse());
  assert.deepEqual(rows, ["Discharge pressure alarm", "Suction pressure alarm", "Log", "Cases"]);
  const counted = await card.locator(".js-plotly-plot").evaluate((node) => node._fullData
    .filter((t) => t.mode === "markers+text").flatMap((t) => t.text).filter(Boolean));
  assert.ok(counted.includes("3"), `three log entries in 30 min are one marker saying 3 (${counted})`);
  // a click on that marker lists the three entries under the chart, and the page stays
  const log = await card.locator(".js-plotly-plot").evaluate((node) => node._fullData.find((t) => t.mode === "markers+text").customdata[0]);
  await emit("plotly_click", { points: [{ customdata: log, x: "2024-03-14 03:25" }] });
  const detail = page.getByRole("region", { name: "Selected events" });
  await detail.getByRole("heading", { name: "3 events" }).waitFor();
  await detail.getByText("K-1 tripped", { exact: false }).waitFor();
  await detail.getByText("Restart failed", { exact: false }).waitFor();
  assert.match(page.url(), /#\/e\/k1\?tab=trends/);
  // the case span opens its case from the card
  const caseRef = await card.locator(".js-plotly-plot").evaluate((node) => node._fullData
    .find((t) => t.mode === "lines" && (t.customdata ?? []).some(Boolean) && t.name === "Cases").customdata[0]);
  await emit("plotly_click", { points: [{ customdata: caseRef, x: "2024-03-14 03:20" }] });
  await detail.getByRole("heading", { name: "Case" }).waitFor();
  assert.equal(await detail.getByRole("link", { name: "Open case" }).getAttribute("href"), "#/cases/7");
  await detail.getByRole("button", { name: "Close" }).click();
  await detail.waitFor({ state: "detached" });
});

test("P5.15d Two pinned times read the trip's drop in every value", async () => {
  const { card, emit } = await tripTrend(page);
  await emit("plotly_click", { points: [{ x: "2024-03-14 02:30" }] });
  const pins = page.getByRole("region", { name: "Pinned times" });
  await pins.getByRole("heading", { name: "At Mar 14, 2024, 2:30 AM plant time" }).waitFor();
  await emit("plotly_click", { points: [{ x: "2024-03-14 03:30" }] });
  await pins.getByRole("heading", { name: "Mar 14, 2024, 2:30 AM plant time to Mar 14, 2024, 3:30 AM plant time" }).waitFor();
  const cells = await pins.locator("tbody tr").evaluateAll((rows) => rows.map((r) => [...r.cells].map((c) => c.textContent)));
  assert.deepEqual(cells, [["Suction pressure", "17 barg", "1 barg", "−16 barg (−94%)"],
                           ["Discharge pressure", "51 barg", "3 barg", "−48 barg (−94%)"]]);
  // the two times are drawn on the chart, marked A and B
  const marks = await card.locator(".js-plotly-plot").evaluate((node) => node.layout.annotations.map((a) => a.text).filter((t) => t.startsWith("<b>")));
  assert.deepEqual(marks, ["<b>A</b>", "<b>B</b>"]);
  await pins.getByRole("button", { name: "Unpin" }).click();
  await pins.waitFor({ state: "detached" });
});

test("P5.15e Zooming to an hour reads the values again at the provider's finest step, and says so", async () => {
  const { card, asked, emit } = await tripTrend(page);
  await card.getByText("every 30 min", { exact: false }).waitFor();
  await emit("plotly_relayout", { "xaxis.range[0]": "2024-03-14 03:00:00", "xaxis.range[1]": "2024-03-14 04:00:00" });
  await card.getByText("every 5 min", { exact: false }).waitFor();
  assert.deepEqual(asked.at(-1), { at: "2024-03-14T03:00", hours_before: "0", hours_after: "1" });
  const range = await card.locator(".js-plotly-plot").evaluate((node) => node.layout.xaxis.range);
  assert.deepEqual(range, ["2024-03-14T03:00", "2024-03-14T04:00"]);  // the zoomed range stays, at the finer step
  await card.getByRole("button", { name: "Reset zoom" }).click();
  await card.getByText("every 30 min", { exact: false }).waitFor();
});

test("P5.15f On a 390 px phone the controls are one row, the chart starts in the first screen, and a swipe moves the window", async () => {
  const { card, asked } = await tripTrend(page, { width: 390, height: 844 });
  const controls = await card.locator(".trend-controls").boundingBox();
  assert.ok(controls.height < 60, `one control row (${controls.height}px)`);
  const plot = await card.locator(".js-plotly-plot").boundingBox();
  assert.ok(plot.y + 120 < 844, `the chart starts in the first screen (${plot.y}px)`);
  const chips = await card.locator(".trend-view-chips").boundingBox();
  assert.ok(chips.y > plot.y, "the chips sit under the chart");
  await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth + 1, null, { timeout: 10_000 })
    .catch(() => assert.fail("no sideways scroll"));
  const before = asked.length;
  await card.locator(".trend-view-plot").evaluate((node) => {
    const touch = (x) => new Touch({ identifier: 1, target: node, clientX: x, clientY: 300 });
    node.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch(300)], changedTouches: [touch(300)] }));
    node.dispatchEvent(new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: [touch(120)] }));
  });
  for (let i = 0; i < 50 && asked.length === before; i++) await page.waitForTimeout(50);
  assert.equal(asked.length, before + 1, "a swipe to the left reads the later window");
  assert.ok(asked.at(-1).at > "2024-03-14T03:20", JSON.stringify(asked.at(-1)));
});

// #1071: the case page puts what it waits on and the next action above the evidence, says priority in words, and
// History reads a missed SLA as a sentence.
test("a case opens on its decision: what it waits on, the next action, and a missed SLA in words (#1071)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
  const at = "2026-11-12T18:04:00Z";
  await page.route("**/work/items/113", (route) => route.fulfill({ json: { id: 113, title: "Low alarm on OK-J08-03", type: "upset",
    state: "open", priority: 4026, subjects: [], created_by: "agent:sre", created_at: at, due: "2026-11-12T22:04:00Z",
    closed_at: null, sources: [], payload: {}, agents_configured: true,
    processes: [{ id: 9, definition_id: 1, process_key: "upset", version: 4, state: "running", outcome: null, correlation_key: "upset:13",
      started_at: at, started_by: "agent:sre", data: {}, path: [],
      open: [{ id: 42, kind: "user", element: "triage", name: "Triage", role: "ops_lead", assignee: null,
        due_at: "2026-11-12T22:04:00Z", escalated_at: "2026-11-12T22:04:00Z", requires_human: true, state: "waiting" }] }],
    events: [{ id: 3, kind: "escalated", actor: "system", element: "triage", at: "2026-11-12T22:04:00Z", data: {
      why: "SLA PT4H on 'Triage' passed at 2026-11-12 22:04 UTC while it was with the engineer queue; moved to the ops_lead queue",
      from: "the engineer queue", to: "role:ops_lead", due: "2026-11-12T22:04:00Z" } }] } }));
  await page.route("**/work/tasks/42", (route) => route.fulfill({ json: { ...demoTask,
    task: { ...demoTask.task, element: "triage", name: "Triage", role: "ops_lead", item_id: 113 } } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/cases/113`);
  const next = page.getByRole("region", { name: "Next step" }).or(page.locator(".case-next"));
  await next.getByText("Triage", { exact: true }).waitFor();
  // the step is worked right here (#1222): no separate step page
  await next.getByRole("button", { name: "Take it", exact: true }).waitFor();
  // sending it to someone else is one tap away, not standing above the evidence
  assert.equal(await next.getByLabel("Send to").count(), 0);
  await next.getByRole("button", { name: "Send to someone else" }).click();
  await next.getByLabel("Send to").waitFor();
  const history = page.locator(".timeline");
  await history.getByText("was due within 4 hours while it was with the engineer queue. It passed to the ops lead queue.", { exact: false }).waitFor();
  assert.equal(await history.getByText("SLA PT4H", { exact: false }).count(), 0);
  await page.getByText("priority, $4,026 at stake", { exact: false }).waitFor();
  const [card, timeline] = await Promise.all([next.boundingBox(), history.boundingBox()]);
  assert.ok(card.y < timeline.y, "the decision sits above the history");
});

test("Ask's Gantt from a schedule on the plan draws at phone, iPad and desktop widths (P5.18)", async () => {
  const gantt = JSON.parse(readFileSync(new URL("./fixtures/gantt-figure.json", import.meta.url)));
  await page.route("**/figures/f_9a7e", (route) => route.fulfill({ json: gantt }));
  for (const [w, h] of [[390, 844], [834, 1194], [1280, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    await askFor("The critical path runs through the compressor overhaul.\n\n[[figure:f_9a7e]]");
    const plot = page.locator(".figure-plot .main-svg").first();
    await plot.waitFor();
    // a phone names the bars by code, leaving the width to the bars; wider screens add the name
    await page.locator(".figure-plot").last().getByText(w < 520 ? "A0100" : "A0100 Decouple", { exact: w < 520 }).first().waitFor();
    const box = await page.locator(".figure-plot").last().boundingBox();
    assert.ok(box.width <= w, `the Gantt fits a ${w} px screen`);
    if (process.env.GANTT_SHOTS) await page.locator(".figure").last().screenshot({ path: `${process.env.GANTT_SHOTS}/gantt-${w}.png` });
  }
});

test("A planner works a schedule on an interactive Gantt board: drags an activity, edits it beside the board, undoes, and switches to resources, at phone, iPad and desktop widths (P5.18)", async () => {
  const okan = JSON.parse(readFileSync(new URL("./fixtures/schedule-okan.json", import.meta.url)));
  okan.analysis.other_work.push({ id: 9001, title: "Replace seal on 10-P-1002A", resource: "MECH", quantity: 2, start: "2026-04-21T06:00:00+00:00",
    end: "2026-04-22T06:00:00+00:00", project: null, order: "50000412", status: "proposed" });
  const changes = [];
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
  await page.route("**/plan/schedules", (route) => route.fulfill({ json: okan.list }));
  await page.route("**/plan/schedules/OK-TAR-2026", (route) => route.fulfill({ json: okan.analysis }));
  await page.route("**/plan/schedules/OK-TAR-2026/apply", (route) => {
    changes.push(["apply", route.request().postDataJSON()]);
    return route.fulfill({ json: { project: "OK-TAR-2026", finish: okan.analysis.levelled_finish, unconstrained_finish: okan.analysis.unconstrained_finish } });
  });
  await page.route("**/plan/schedules/activities/*", (route) => {
    changes.push([route.request().method(), route.request().postDataJSON()]);
    return route.fulfill({ json: {} });
  });
  const links = [], needs = [];
  await page.route("**/plan/schedules/links", (route) => { links.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.route("**/plan/schedules/activities/*/demand", (route) => { needs.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  const centre = async (loc) => { const b = await loc.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
  const dragTo = async (from, to) => {
    await page.mouse.move(...(await centre(from)));
    await page.mouse.down();
    const [tx, ty] = await centre(to);
    await page.mouse.move(tx, ty, { steps: 6 });
  };
  // A planner reaches a schedule from Plan's Schedules page.
  await page.goto(`${url}/#/plan`);
  await page.getByRole("navigation", { name: "Plan pages", exact: true }).getByRole("link", { name: "Schedules", exact: true }).click();
  await page.getByRole("link", { name: /Okan 2026 turnaround/ }).click();
  await page.getByRole("heading", { name: /Okan 2026 turnaround/ }).waitFor();
  await page.getByText("8 critical").waitFor();
  // Activities grouped by work order, the logic drawn between them.
  await page.locator(".gb-group", { hasText: "Overhaul train B 2nd stage compressor" }).waitFor();
  // Scheduled work orders in the turnaround's span are listed under it, each on its own row.
  await page.locator(".gb-group", { hasText: "Other planned work" }).waitFor();
  await page.locator(".gb-row", { hasText: "50000412" }).getByText("Replace seal on 10-P-1002A").waitFor();
  await page.locator(".gb-row", { hasText: "50000412" }).locator(".gb-puck.other.planned").waitFor();  // planned, not released: outlined
  assert.ok(await page.locator(".gb-arrows path").count() > 20, "the logic is drawn");
  const puck = page.getByRole("button", { name: /^A0500 / });
  await puck.scrollIntoViewIfNeeded();
  // Drag it two days later: it is held to start no earlier than where it was dropped.
  const box = await puck.boundingBox();
  const day = (await page.locator(".gb-tick").nth(1).boundingBox()).x - (await page.locator(".gb-tick").nth(0).boundingBox()).x;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + day, box.y + box.height / 2, { steps: 4 });
  await page.getByText(/A0500 starts /).waitFor();
  await page.mouse.up();
  await expectReports(changes, 1);
  assert.equal(changes[0][0], "PATCH");
  assert.ok(new Date(changes[0][1].not_before) > new Date(okan.analysis.activities.find((a) => a.code === "A0500").start));
  await page.getByText(/A0500 starts no earlier than/).waitFor();
  await page.getByRole("button", { name: "Undo" }).click();
  await expectReports(changes, 2);
  assert.equal(changes[1][1].clear_not_before, true);
  // Click an activity: its properties open beside the board, with its logic picked out.
  await page.getByRole("button", { name: /^A0100 / }).click();
  await page.getByRole("heading", { name: /A0100 Decouple/ }).waitFor();
  assert.ok(await page.locator(".gb-arrows .on path").count() >= 2);
  if (process.env.GANTT_SHOTS) await page.screenshot({ path: `${process.env.GANTT_SHOTS}/board-selected-1280.png`, fullPage: true });
  await page.getByLabel("Hours", { exact: true }).fill("30");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expectReports(changes, 3);
  assert.equal(changes[2][1].duration_hours, 30);
  await page.getByRole("button", { name: "Close" }).click();
  // Select an activity and drag the dot after it onto another: that one now follows it.
  await page.getByRole("button", { name: /^A0020 / }).click();
  await dragTo(page.locator(".gb-link"), page.getByRole("button", { name: /^A0050 / }));
  await page.getByText("Drop on the activity that follows A0020").waitFor();
  await page.mouse.up();
  await expectReports(links, 1);
  const idOf = (code) => okan.analysis.activities.find((a) => a.code === code).id;
  assert.deepEqual([links[0].pred, links[0].succ, links[0].type], [idOf("A0020"), idOf("A0050"), "FS"]);
  await page.getByText("A0050 now follows A0020.").waitFor();
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Schedule", exact: true }).click();
  await page.getByText(/These dates are on the plan/).waitFor();
  assert.equal(changes.at(-1)[0], "apply");
  // The same work by resource: a crew's row stacks what overlaps and carries its load against capacity.
  await page.getByRole("navigation", { name: "Rows" }).getByRole("link", { name: "Resources" }).click();
  const mech = page.locator(".gb-row", { hasText: "Mechanical fitters" });
  await mech.getByText("6 of 6 people").waitFor();
  assert.ok(await mech.locator(".gb-puck").count() >= 8);
  assert.ok(await mech.locator(".gb-load.full").count() > 0);
  // Drag work onto another resource's row: that resource carries it instead.
  const scaf = page.locator(".gb-row", { hasText: "Scaffold" }).getByRole("button", { name: /^A0050 / });
  await scaf.scrollIntoViewIfNeeded();
  const [sx] = await centre(scaf);
  const ndt = page.locator(".gb-row", { has: page.locator(".gb-label", { hasText: "NDT" }) });
  await page.mouse.move(...(await centre(scaf)));
  await page.mouse.down();
  await page.mouse.move(sx, (await centre(ndt))[1], { steps: 6 });
  await page.getByText(/A0050 goes to /).waitFor();
  if (process.env.GANTT_SHOTS) await page.screenshot({ path: `${process.env.GANTT_SHOTS}/board-reassign-1280.png`, fullPage: true });
  await page.mouse.up();
  await expectReports(needs, 2);
  assert.deepEqual(needs.map((n) => [n.resource, n.quantity]), [["SCAF", null], ["NDT", 4]]);
  for (const view of ["resources", "activities"]) {
    await page.goto(`${url}/#/plan?schedule=OK-TAR-2026${view === "resources" ? "&view=resources" : ""}`);
    for (const [w, h] of [[390, 844], [834, 1194], [1280, 900]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.locator(".gb-puck").first().waitFor();
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `fits ${w} px`);
      const b = await page.locator(".gb-puck").nth(3).boundingBox();
      assert.ok(b && b.width >= 6, `the pucks draw at ${w} px`);
      if (process.env.GANTT_SHOTS) await page.screenshot({ path: `${process.env.GANTT_SHOTS}/board-${view}-${w}.png`, fullPage: true });
    }
  }
});

test("A resource owner sees demand against capacity, the overload and its cheapest move, and sets capacity for a while at phone, iPad and desktop widths (P5.18)", async () => {
  const load = JSON.parse(readFileSync(new URL("./fixtures/resource-load-okan.json", import.meta.url)));
  const posted = [];
  load.resources.find((r) => r.code === "OPS").routine_load = { quantity: 0.4, source: "Rounds and checks", basis: "64 round checks a shift at 4 minutes each, over a 12-hour shift" };
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
  await page.route("**/plan/resources", (route) => route.fulfill({ json: load.resources.map(({ code, name, kind, unit, capacity }) => ({ code, name, kind, unit, capacity })) }));
  await page.route("**/plan/resources/load?*", (route) => route.fulfill({ json: load }));
  await page.route("**/plan/resources/MECH/capacity", (route) => { posted.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  const added = [];
  await page.route("**/plan/resources/BEDS", (route) => { added.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto(`${url}/#/plan`);
  await page.getByRole("link", { name: "Resources" }).click();
  await page.getByRole("heading", { name: "Resources", level: 1 }).waitFor();
  const mech = page.locator(".load-card", { hasText: "Mechanical fitters" });
  await mech.getByText(/over capacity on \d+ days?/).waitFor();
  await mech.getByText(/needs 6 against 4/).first().waitFor();
  await mech.getByText(/Slip .* h to /).first().waitFor();
  await mech.getByText("Two fitters on leave", { exact: false }).waitFor();
  await mech.getByRole("button", { name: /Apr 9: 6 of 4/ }).click();
  await mech.getByText(/OK-TAR-2026 6/).waitFor();
  await mech.getByRole("button", { name: "Change capacity" }).click();
  await mech.getByLabel("From", { exact: true }).fill("2026-04-14T06:00");
  await mech.getByLabel("To", { exact: true }).fill("2026-04-15T06:00");
  await mech.getByLabel("Capacity", { exact: true }).fill("5");
  await mech.getByLabel("Reason").fill("training");
  await mech.getByRole("button", { name: "Set for a while" }).click();
  await expectReports(posted, 1);
  assert.equal(posted[0].capacity, 5);
  assert.equal(posted[0].reason, "training");
  // The operators' rounds are named as load on their card, with what the number rests on.
  await page.locator(".load-card", { hasText: "Operations isolation team" }).getByText("Rounds and checks hold 0.4 the whole time: 64 round checks a shift at 4 minutes each, over a 12-hour shift.").waitFor();
  // The owner adds bed space that counts the visiting crews.
  await page.getByRole("button", { name: "Add a resource" }).click();
  const form = page.locator(".ui-card", { hasText: "Add a resource" });
  await form.getByLabel("Kind").selectOption("beds");
  await form.getByLabel("Code").fill("beds");
  await form.getByLabel("Name").fill("Beds for visiting crews");
  await form.getByLabel("Capacity (beds)").fill("14");
  await form.getByLabel("Counts the people on").fill("mech, welders");
  await form.getByText("No resource WELDERS.").waitFor();
  await form.getByLabel("Counts the people on").fill("mech, scaf");
  await form.getByRole("button", { name: "Add", exact: true }).click();
  await expectReports(added, 1);
  assert.deepEqual([added[0].kind, added[0].unit, added[0].capacity, added[0].counts], ["beds", "beds", 14, ["MECH", "SCAF"]]);
  for (const [w, h] of [[390, 844], [834, 1194], [1280, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    await mech.locator(".load-col").first().waitFor();
    const drawn = await mech.locator(".load-part").evaluateAll((ps) => ps.filter((p) => { const r = p.getBoundingClientRect(); return r.width > 2 && r.height > 2; }).length);
    assert.ok(drawn > 5, `the columns draw at ${w} px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `fits ${w} px`);
    if (process.env.GANTT_SHOTS) await page.screenshot({ path: `${process.env.GANTT_SHOTS}/resources-${w}.png`, fullPage: true });
  }
});

test("Logistics lists each day's crews and jobs, who travels and who stays aboard, seats and beds against what there is, what is booked and the materials to send, at phone, iPad and desktop widths (P5.18)", async () => {
  const job = (id, code, title, quantity, assets, area) => ({ item_id: id, code, title, schedule: "OK-TAR-2026", order: null, assets, area,
    start: "2027-02-23T06:00:00+00:00", end: "2027-02-23T18:00:00+00:00", quantity });
  const plan = { start: "2027-02-22", end: "2027-03-08", days: 14, by_day: [{
    day: "2027-02-23",
    crews: [{ resource: "SCAF", name: "Scaffolders", unit: "people", capacity: 4, kind: "crew",
      jobs: [job(11, "A0050", "Scaffold 20-K-2200B and 20-E-2350A", 4, ["20-K-2200B", "20-E-2350A"], "OKAN-20")] },
    { resource: "OPS", name: "Operations isolation team", unit: "people", capacity: 4, kind: "crew",
      jobs: [job(12, "A0030", "Isolate, drain and purge area 20", 3, ["OKAN-20"], "OKAN-20")] }],
    equipment: [{ resource: "CRANE", name: "Platform crane", unit: "cranes", capacity: 1, kind: "crane",
      jobs: [job(13, "A0200", "Lift the compressor casing", 1, ["20-K-2200B"], "OKAN-20")] }],
    travel: [{ crew: "SCAF", name: "Scaffolders", people: 4, way: "out", schedule: "OK-TAR-2026", by: "Helicopter seats" }],
    aboard: [{ crew: "NDT", name: "Inspection and NDT technicians", people: 2, schedule: "OK-TAR-2026" }],
    limits: [{ resource: "SEATS", name: "Helicopter seats", kind: "seats", unit: "seats", need: 4, capacity: 12, over: false },
      { resource: "BEDS", name: "Beds on board", kind: "beds", unit: "beds", need: 16, capacity: 14, over: true }],
    materials: [
      { material: "MAT-100034", material_id: "fz-material-34", description: "Dry gas seal cartridge", quantity: 2, order: "50000306",
        item_id: 14, title: "Decouple and open the 20-K-2200B casing", code: "A0100", schedule: "OK-TAR-2026", verdict: "late",
        due: "2027-02-27", days_late: 4, short: null },
      { material: "MAT-100035", material_id: "fz-material-35", description: "Journal bearing set", quantity: 1, order: "50000306",
        item_id: 14, title: "Decouple and open the 20-K-2200B casing", code: "A0100", schedule: "OK-TAR-2026", verdict: "in_stock",
        due: null, days_late: null, short: null }],
  }] };
  const asked = [];
  await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
  await page.route("**/plan/logistics?*", (route) => { asked.push(new URL(route.request().url()).searchParams.get("days")); return route.fulfill({ json: plan }); });
  await page.goto(`${url}/#/plan`);
  await page.getByRole("link", { name: "Logistics" }).click();
  await page.getByRole("heading", { name: "Logistics", level: 1 }).waitFor();
  const day = page.locator(".logistics-day").first();
  await day.getByText("4 Scaffolders travel out on Helicopter seats").waitFor();
  await day.getByText("Helicopter seats: 4 of 12").waitFor();
  await day.getByText("Beds on board: 16 of 14").waitFor();
  await day.getByText("2 Inspection and NDT technicians aboard, no job").waitFor();
  await day.getByRole("heading", { name: "Materials to send" }).waitFor();
  // the parts sit under the job they are for: the job named once, a line per part
  const parts = day.locator(".logistics-parts");
  assert.equal(await parts.count(), 1, "both parts are for A0100, so one job");
  await parts.getByRole("link", { name: /A0100 Decouple/ }).waitFor();
  await parts.getByText("order 50000306").waitFor();
  const seal = parts.getByRole("listitem").filter({ hasText: "MAT-100034" });
  await seal.getByText(/Late, due/).waitFor();
  await seal.getByText(/Dry gas seal cartridge × 2/).waitFor();
  assert.equal(await seal.getByRole("link", { name: "MAT-100034" }).getAttribute("href"), "#/e/fz-material-34");
  await parts.getByRole("listitem").filter({ hasText: "MAT-100035" }).getByText("In stock").waitFor();
  await day.getByRole("link", { name: /A0050 Scaffold 20-K-2200B/ }).waitFor();
  assert.equal(await day.getByRole("link", { name: /A0050/ }).getAttribute("href"), "#/plan?schedule=OK-TAR-2026");
  await day.getByText("Platform crane").waitFor();
  await day.getByText(/A0200 Lift the compressor casing/).waitFor();
  await page.getByLabel("Days shown").selectOption("28");
  await page.waitForTimeout(200);
  assert.deepEqual(asked.slice(-1), ["28"]);
  // the window is kept in the link: Back from a material returns to the same days
  await page.getByLabel("From").fill("2027-02-22");
  await page.waitForTimeout(200);
  assert.match(page.url(), /from=2027-02-22/);
  assert.match(page.url(), /days=28/);
  await page.reload();
  await page.locator(".logistics-day").first().waitFor();
  assert.equal(await page.getByLabel("From").inputValue(), "2027-02-22");
  assert.equal(await page.getByLabel("Days shown").inputValue(), "28");
  for (const w of [390, 820, 1280]) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `fits ${w} px`);
    if (w === 390) {  // a phone folds the day's jobs behind a line naming the crews; each job is then one line
      const jobs = day.getByRole("button", { name: "Jobs: Scaffolders, Operations isolation team" });
      await jobs.waitFor();
      assert.equal(await day.locator("table").filter({ hasText: "Crew" }).count(), 0);
      assert.equal(await day.getByRole("link", { name: /A0050/ }).count(), 0, "folded until asked");
      await jobs.click();
      await day.getByRole("listitem").filter({ hasText: "Scaffolders 4" }).getByRole("link", { name: /A0050 Scaffold/ }).waitFor();
    } else {
      await day.getByRole("columnheader", { name: "Crew" }).waitFor();
    }
    if (process.env.GANTT_SHOTS) await page.screenshot({ path: `${process.env.GANTT_SHOTS}/logistics-${w}.png`, fullPage: true });
  }
  await page.route("**/plan/logistics?*", (route) => route.fulfill({ json: { ...plan, by_day: [] } }));
  await page.getByLabel("Days shown").selectOption("7");
  await page.getByText("Nothing to send in these days.").waitFor();
});

test("#8 the List shows a page of rows with Show more, and a long Board column shows its first cards", async () => {
  const exc = (id) => ({ id, type: "upset", key: `k${id}`, source: "sre", state: "open", priority: null, value_usd: null,
    subjects: [], unmatched: [], case_state: "open", role: null, raised_count: 1, first_seen: "2026-11-08T06:00:00Z",
    last_seen: "2026-11-08T07:00:00Z", item_id: null, assignee: null, evidence: {}, title: `Upset number ${id}` });
  await page.route("**/exceptions?*", (route) => route.fulfill({ json: Array.from({ length: 62 }, (_, i) => exc(i + 1)) }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [] }));
  await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [] }));
  await page.route("**/exceptions/types", (route) => route.fulfill({ json: [] }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/list`);
  await page.locator(".work-table").waitFor();
  assert.equal(await page.locator("tr.work-row").count(), 50);
  await page.getByText("50 of 62 shown").waitFor();
  await page.getByRole("button", { name: "Show 12 more" }).click();
  await page.getByText("Upset number 62", { exact: true }).waitFor();
  assert.equal(await page.locator("tr.work-row").count(), 62);
  assert.equal(await page.getByRole("button", { name: /Show \d+ more/ }).count(), 0);

  await page.goto(`${url}/#/board`);
  const column = page.locator(".work-board-column", { hasText: "To dispatch" });
  await column.getByRole("button", { name: "Show all 62" }).waitFor();
  assert.equal(await column.locator(".work-card").count(), 20);
  await column.getByRole("button", { name: "Show all 62" }).click();
  assert.equal(await column.locator(".work-card").count(), 62);
});

test("#20 in Needs you a late risk comes before a late opportunity, however valuable", async () => {
  const late = (i, title, type) => ({ ...homeRow(i), title, type, overdue: true, escalated_at: "2026-10-02T00:00:00Z",
    due_at: "2026-10-01T00:00:00Z", role: "ops_lead" });
  await homeFixture({ ...homePopulated, "/work/inbox": { person: "Ada", roles: ["ops_lead"], mine: [],
    queue: [late(1, "Reallocate lift gas on 30-FT-3002", "opportunity"), late(2, "Reallocate lift gas on 20-FT-3002", "opportunity"),
            late(3, "PTW-30003 lapsed with isolations in place", "permit_lapse")],
    counts: { mine: { total: 0 }, queue: { total: 3 } } } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/#/`);
  const feed = page.getByRole("complementary", { name: "Needs you" });
  await feed.getByText("PTW-30003 lapsed", { exact: false }).waitFor();
  const titles = await feed.locator(".feed-item").allInnerTexts();
  const at = (s) => titles.findIndex((t) => t.includes(s));
  assert.ok(at("PTW-30003") >= 0 && at("PTW-30003") < at("30-FT-3002"), titles.join(" | "));
});

test("#23 sending to the field can say when it is wanted back", async () => {
  const sent = [];
  await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, title: "Separator level high", type: "upset",
    state: "open", subjects: [], created_by: "detector:sre", created_at: "2026-11-12T03:00:00Z", events: [], processes: [],
    payload: { exception_id: 7 } } }));
  await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "sam", roles: ["operator"], holding: 2 }] }));
  await page.route("**/exceptions/7/dispatch", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
  await page.goto(`${url}/#/cases/21`);
  await page.getByText("Send to the field…").click();
  await page.getByLabel("Send to").selectOption("sam");
  await page.getByLabel("What to check or do (they see this)").fill("check the level glass");
  await page.getByLabel("Wanted back by").fill("2026-11-12T09:00");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "Sent to sam, wanted back by" }).waitFor();
  assert.equal(sent[0].due, "2026-11-12T09:00");
});

test("A planner reads the portfolio as one tree, opens a business plan, writes a line and matches the unplanned case to it, and a data steward maps a status, at phone, iPad and desktop widths (work model 6, 8, 9)", async () => {
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "olga"));
  const tree = [
    { id: 1, kind: "business_plan", code: "BP-2027", title: "2027 business plan", parent_id: null, item_id: null, owner: "olga", status: "open",
      start_at: "2027-01-01T00:00:00Z", finish_by: "2027-12-31T00:00:00Z", source: null, source_key: null, jobs: {}, cases: 0, children: [2] },
    { id: 2, kind: "turnaround", code: "TA-SPRING", title: "Spring outage", parent_id: 1, item_id: 40, owner: "olga", status: "open",
      start_at: "2027-03-01T00:00:00Z", finish_by: "2027-03-31T00:00:00Z", source: null, source_key: null,
      jobs: { scheduled: 2, done: 1 }, cases: 3, children: [] },
  ];
  const plan = () => ({ container: { id: 1, kind: "business_plan", title: "2027 business plan" },
    lines: [{ id: 7, container_id: 1, title: "Overhaul pump 1", kind: "maintenance", subjects: ["fz-pump-1"], period_start: "2027-03-01",
      period_end: "2027-03-31", estimate_hours: 10, estimate_cost: 5000, estimate_value_usd: null, owner: "olga", note: null, status: "open",
      actual: { cases: 2, cases_closed: 1, jobs: 2, jobs_done: 1, hours_done: 6, hours_booked: 8, cost: null }, state: "in progress",
      case_ids: [11, 12], hours_variance: 4, cost_variance: null }],
    totals: { lines: 1, estimate_hours: 10, estimate_cost: 5000, hours_done: 6, hours_booked: 8, not_started: 0, done: 0, unplanned_cases: 1,
      unplanned: { cases: 1, cases_closed: 0, jobs: 1, jobs_done: 0, hours_done: 0, hours_booked: 3, cost: null } },
    unplanned: [{ id: 13, title: "Seal on pump 2", state: "open", type: "task" }] });
  const posted = { lines: [], matches: [], maps: [] };
  await page.route("**/containers?*", (route) => route.fulfill({ json: tree }));
  await page.route("**/containers/1", (route) => route.fulfill({ json: { ...tree[0], parents: [],
    children: [{ id: 2, kind: "turnaround", title: "Spring outage", status: "open" }], jobs: [], cases: [] } }));
  await page.route("**/containers/1/plan", (route) => route.fulfill({ json: plan() }));
  await page.route("**/containers/1/plan-lines", (route) => { posted.lines.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.route("**/plan-lines/7/cases", (route) => { posted.matches.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  const rows = [
    { id: 1, system: "sap", object_type: "order", status: "REL", user_status: "", state: "scheduled", move: null, note: "Released", updated_by: "fuzer", updated_at: "2026-11-01T00:00:00Z" },
    { id: 2, system: "sap", object_type: "order", status: "TECO", user_status: "", state: "done", move: "CNF", note: null, updated_by: "fuzer", updated_at: "2026-11-01T00:00:00Z" },
    { id: 3, system: "p6", object_type: "activity", status: "In Progress", user_status: "", state: "in_progress", move: null, note: null, updated_by: "fuzer", updated_at: "2026-11-01T00:00:00Z" },
  ];
  await page.route("**/status-map", (route) => {
    if (route.request().method() === "PUT") { posted.maps.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); }
    return route.fulfill({ json: rows });
  });

  // The portfolio: the business plan, the outage under it with its jobs by stage.
  await page.goto(`${url}/#/plan?portfolio=1`);
  await page.getByRole("heading", { name: "Portfolio", level: 1 }).waitFor();
  const table = page.getByRole("table", { name: "Portfolio" });
  await table.getByRole("link", { name: "Spring outage" }).waitFor();
  assert.deepEqual(await table.locator(".portfolio-depth").evaluateAll((ns) => ns.map((n) => [n.textContent, n.dataset.depth])),
    [["2027 business plan", "0"], ["Spring outage", "1"]]);
  await table.getByText("2 scheduled").waitFor();
  await page.getByRole("button", { name: "Add a business plan, program or project" }).waitFor();
  for (const [w, h] of [[390, 844], [834, 1194], [1280, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `the portfolio fits ${w} px`);
  }

  // The business plan's plan against actual: the line read against its cases, the case no line covers.
  await table.getByRole("link", { name: "2027 business plan" }).click();
  await page.getByRole("heading", { name: "2027 business plan", level: 1 }).waitFor();
  await page.getByRole("table", { name: "Under it" }).getByRole("link", { name: "Spring outage" }).waitFor();
  await page.getByRole("link", { name: "Plan against actual" }).click();
  const line = page.locator(".ui-card", { hasText: "Overhaul pump 1" });
  await line.getByText("in progress").waitFor();
  await page.getByRole("table", { name: "Unplanned work" }).getByRole("link", { name: "Seal on pump 2" }).waitFor();
  await line.getByLabel("Add a case").selectOption("13");
  await line.getByRole("button", { name: "Add", exact: true }).click();
  await expectReports(posted.matches, 1);
  assert.deepEqual(posted.matches[0], { by: "olga", item_id: 13 });
  await page.getByRole("button", { name: "Add a line" }).click();
  const form = page.locator(".ui-card", { hasText: "What the plan means to do" });
  await form.getByLabel("What the plan means to do").fill("Paint the deck");
  await form.getByLabel("Hours", { exact: true }).fill("40");
  await form.getByRole("button", { name: "Add the line" }).click();
  await expectReports(posted.lines, 1);
  assert.equal(posted.lines[0].title, "Paint the deck");
  assert.equal(posted.lines[0].estimate_hours, 40);
  for (const [w, h] of [[390, 844], [834, 1194], [1280, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    await line.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `the plan fits ${w} px`);
  }

  // The data steward's status mapping: each system's statuses, the Fuzer state, what a move sends back.
  await page.goto(`${url}/#/sources?view=statuses`);
  const sap = page.locator(".ui-card", { hasText: "SAP order" });
  await sap.getByRole("table", { name: "SAP order statuses" }).waitFor();
  await sap.getByText("CNF").waitFor();
  await page.getByRole("table", { name: "P6 activity statuses" }).waitFor();
  await sap.getByRole("button", { name: "Change REL" }).click();
  await sap.getByLabel("Fuzer state for REL").selectOption("in_progress");
  await sap.getByRole("button", { name: "Save" }).click();
  await expectReports(posted.maps, 1);
  assert.deepEqual([posted.maps[0].system, posted.maps[0].status, posted.maps[0].state, posted.maps[0].by], ["sap", "REL", "in_progress", "olga"]);
  await page.getByRole("button", { name: "Map a status" }).click();
  const add = page.locator(".ui-card", { hasText: "With user status" });
  await add.getByLabel("Status there").fill("CRTD");
  await add.getByLabel("Fuzer state").selectOption("proposed");
  await add.getByRole("button", { name: "Map it" }).click();
  await expectReports(posted.maps, 2);
  assert.deepEqual([posted.maps[1].status, posted.maps[1].state, posted.maps[1].object_type], ["CRTD", "proposed", "order"]);
  for (const [w, h] of [[390, 844], [834, 1194], [1280, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    await sap.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `the mapping fits ${w} px`);
  }
  assert.deepEqual(errors, []);
});

test("Skills lists each skill by area, and a draft reads against the live playbook before it is published (Ops IQ)", async () => {
  const row = (over = {}) => ({ skill: "maintenance-integrity/compression", name: "compression", title: "Compression",
    area: "maintenance-integrity", area_label: "Maintenance & Integrity", owner: "maintenance-integrity",
    owner_label: "Maintenance & Integrity", agents: ["maintenance-integrity"], shared: false,
    purpose: "Compressor health", live: { version: 0, by: null, at: null },
    draft: { version: 2, by: "agent:maintenance-integrity", at: "2026-11-20T10:00:00+00:00", note: "strainer first", review_case: 41 },
    shortfalls: 2, taken: { decided: 4, accepted: 3, rate: 0.75 }, questions: 3, score: null, ...over });
  const detail = { ...row(), agents: ["Maintenance & Integrity"], personas: ["Reliability Engineer"], data: "", output: "", boundary: "",
    playbook: "---\nname: compression\n---\n# Compression\nStart with `rotating_screen(at)`.\n", body: "# Compression\nStart with `rotating_screen(at)`.\n",
    pack: { classes: ["CO"], tools: ["rotating_screen"], methods: [], detectors: [], briefs: [] }, tools: ["rotating_screen"],
    named_tools: ["rotating_screen"], questions: [{ question: "Q1" }, { question: "Q2" }, { question: "Q3" }],
    shortfalls: [{ kind: "brief", case: 41, title: "K-1 surge", followed: "no", note: "the strainer was blocked", by: "olga", at: "2026-11-19T10:00:00+00:00" },
      { kind: "option", case: 42, title: "K-2 seal weep", chosen: "escalate", proposed: "dispatch", note: null, by: "olga", at: "2026-11-18T10:00:00+00:00" }],
    ai: { available: false, why: "AI is paused: this month's model spend has reached its budget." } };
  const versions = [
    { version: 2, status: "draft", playbook: "x", cases: [{ kind: "brief", case: 41 }], questions: [], note: "strainer first", created_by: "agent:maintenance-integrity", created_at: "2026-11-20T10:00:00+00:00", eval: {} },
    { version: 1, status: "refused", playbook: "y", cases: [], questions: [], note: "(set aside by olga)", created_by: "olga", created_at: "2026-11-18T10:00:00+00:00", eval: {} },
    { version: 0, status: "published", playbook: detail.playbook, cases: [], questions: [], note: "as shipped" },
  ];
  const lines = [...Array.from({ length: 20 }, (_, i) => ({ op: "same", text: `line ${i}` })),
    { op: "remove", text: "Start with `rotating_screen(at)`." }, { op: "add", text: "Check the suction strainer first." },
    ...Array.from({ length: 20 }, (_, i) => ({ op: "same", text: `after ${i}` }))];
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true, user: {
    id: "u1", actor: "user:u1", display_name: "Olga", enabled: true, owner: false, permissions: ["read", "operate", "ai"], roles: ["engineer"] } } }));
  await page.route("**/work/skills", (route) => route.fulfill({ json: { skills: [row(), row({ skill: "shared/charts", name: "charts", title: "Charts",
    area: "shared", area_label: "Shared by every agent", draft: null, shortfalls: 0, taken: null })], ai: detail.ai } }));
  await page.route("**/work/skills/detail?*", (route) => route.fulfill({ json: detail }));
  await page.route("**/work/skills/versions?*", (route) => route.fulfill({ json: versions }));
  await page.route("**/work/skills/diff?*", (route) => route.fulfill({ json: { skill: detail.skill, version: 2, against: 0, added: 1, removed: 1, questions: 3, lines } }));
  await page.goto(`${url}/#/skills`);
  await page.getByRole("heading", { name: "Maintenance & Integrity", exact: true }).waitFor();
  await page.getByRole("heading", { name: "Shared by every agent", exact: true }).waitFor();
  await page.getByRole("cell", { name: "75% of 4", exact: true }).waitFor();  // recommendations taken, per skill
  await page.getByRole("link", { name: "Draft waiting", exact: true }).click();
  await page.waitForURL(/#\/skills\?show=draft$/);
  await page.getByRole("link", { name: "Charts", exact: true }).waitFor({ state: "detached" });
  await page.getByRole("link", { name: "Draft v2", exact: true }).click();
  await page.waitForURL(/tab=versions&v=2/);
  const diff = page.getByRole("group", { name: "Changes against the live playbook" });
  await diff.getByText("Check the suction strainer first.").waitFor();
  await diff.getByText("18 unchanged lines").first().waitFor();  // the long same stretches either side fold
  // AI is paused: Publish says why rather than failing after the click.
  assert.equal(await page.getByRole("button", { name: "Publish", exact: true }).isDisabled(), true);
  await page.getByText("AI is paused: this month's model spend has reached its budget.").waitFor();
  await page.getByRole("link", { name: "Fell short (2)" }).click();
  await page.getByRole("link", { name: "K-1 surge" }).waitFor();
  await page.getByText("brief not followed").waitFor();
  await page.getByRole("link", { name: "K-2 seal weep" }).waitFor();
  await page.getByText("recommended option not taken").waitFor();
  await page.getByText("Recommendation taken 75% of 4").waitFor();
  await page.getByRole("link", { name: "Playbook", exact: true }).click();
  await page.getByRole("button", { name: "Edit playbook" }).click();
  const box = page.getByRole("textbox", { name: "Playbook" });
  assert.match(await box.inputValue(), /^---\nname: compression/);
  assert.equal(await page.getByRole("button", { name: "Save draft" }).isDisabled(), true);  // nothing changed yet
  let sent = null;
  await page.route("**/work/skills/versions", (route) => { sent = route.request().postDataJSON(); return route.fulfill({ json: { skill: detail.skill, version: 3, status: "draft" } }); });
  await box.fill(`${detail.playbook}Then the lube oil.\n`);
  await page.getByRole("textbox", { name: "What changed and why" }).fill("lube oil after the strainer");
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL(/tab=versions&v=3/);
  assert.equal(sent.note, "lube oil after the strainer");
  assert.match(sent.playbook, /Then the lube oil/);
  for (const [width, height] of [[390, 844], [820, 1180]]) {
    await page.setViewportSize({ width, height });
    await page.goto(`${url}/#/skills`);
    await page.getByRole("heading", { name: "Maintenance & Integrity", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px`);
  }
  assert.deepEqual(errors, []);
});

test("Knowledge holds each learned fact for a person, with what it would end, beside suggested lessons and skill drafts (Ops IQ)", async () => {
  const fact = (over = {}) => ({ id: 7, text: "OK-J07-05 lifts through GLV-4.", subject: "lift valve", entity_ids: ["fz-well-1"],
    entities: [{ id: "fz-well-1", label: "OK-J07-05" }], valid_from: "2025-07-02", valid_to: null, learned_at: "2026-11-23T09:00:00+00:00",
    episode: "a1", episode_question: "What changed on OK-J07-05's gas lift?", sources: [], status: "proposed", invalidated_by: null,
    by_user: "olga", edited_by: null, ended_by: null, ended_at: null, replaces: [3], reviewed_by: null, reviewed_at: null, review_note: null,
    replaced: [{ id: 3, text: "OK-J07-05 lifts through GLV-3." }], ...over });
  let queue = { facts: [fact(), fact({ id: 8, text: "OK-J07-05 makes sand.", replaces: [], replaced: [], valid_from: null })],
    lessons: [{ id: 4, title: "Check the strainer", text: "- Check the strainer", draft: "", failure_mode: "PLU", status: "suggested",
      stats: { incidents: 0, from_conversation: true }, evidence: [], decided_by: null, version: 1, owner: null, review_by: null, review_overdue: null }],
    skills: [{ skill: "maintenance-integrity/compression", name: "compression", title: "Compression", area: "maintenance-integrity",
      area_label: "Maintenance & Integrity", owner: "maintenance-integrity", owner_label: "Maintenance & Integrity", agents: [], shared: false,
      purpose: "", live: { version: 0, by: null, at: null }, draft: { version: 2, by: "agent:maintenance-integrity", at: "2026-11-20T10:00:00+00:00",
      note: "strainer first", review_case: 41 }, shortfalls: 2, questions: 3, score: null }],
    recent: [{ kind: "fact", ref: "2", title: "OK-J12-02's choke trim was replaced.", status: "current", by: "olga", at: "2026-11-22T10:00:00+00:00", note: null }],
    counts: { facts: 2, lessons: 1, skills: 1, total: 4 } };
  const sent = [];
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true, user: {
    id: "u1", actor: "user:u1", display_name: "Olga", enabled: true, owner: false, permissions: ["read", "operate"], roles: ["engineer"] } } }));
  await page.route("**/knowledge/review", (route) => route.fulfill({ json: queue }));
  await page.route("**/assistant/facts/*/approve", (route) => {
    sent.push(["approve", route.request().url()]);
    queue = { ...queue, facts: queue.facts.slice(1), counts: { ...queue.counts, facts: 1 } };
    return route.fulfill({ json: { ...fact(), status: "current", ended: [3] } });
  });
  await page.route("**/assistant/facts/*/reject", (route) => { sent.push(["reject", route.request().postDataJSON().note]); return route.fulfill({ json: fact({ status: "rejected" }) }); });
  await page.goto(`${url}/#/knowledge`);
  // Without AI access the Ops IQ group still holds Knowledge: deciding calls no model.
  await page.getByRole("link", { name: "Facts (2)" }).waitFor();
  const first = page.locator(".knowledge-fact").first();
  await first.getByText("OK-J07-05 lifts through GLV-3.").waitFor();  // what approving it ends
  await first.getByText("What changed on OK-J07-05's gas lift?", { exact: false }).waitFor();
  assert.equal(await first.getByRole("link", { name: "OK-J07-05" }).getAttribute("href"), "#/e/fz-well-1");
  await first.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("link", { name: "Facts (1)" }).waitFor();
  assert.match(sent[0][1], /\/assistant\/facts\/7\/approve$/);
  await page.locator(".knowledge-fact").first().getByRole("button", { name: "Reject" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("no sand in the separator reports");
  await page.getByRole("dialog").getByRole("button", { name: "Reject" }).click();
  for (let i = 0; i < 50 && sent.length < 2; i++) await page.waitForTimeout(20);
  assert.deepEqual(sent[1], ["reject", "no sand in the separator reports"]);
  await page.getByRole("link", { name: "Lessons (1)" }).click();
  await page.getByText("from a conversation", { exact: false }).waitFor();
  await page.getByRole("link", { name: "Skill drafts (1)" }).click();
  assert.equal(await page.getByRole("link", { name: "Compression" }).getAttribute("href"),
    "#/skills?skill=maintenance-integrity%2Fcompression&tab=versions&v=2");
  await page.getByRole("link", { name: "Decided" }).click();
  await page.getByText("OK-J12-02's choke trim was replaced.").waitFor();
  // The old suggested lessons link opens the queue.
  await page.goto(`${url}/#/lessons?status=suggested`);
  await page.waitForURL(/#\/knowledge\?tab=lessons$/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/knowledge?tab=facts`);
  await page.locator(".knowledge-fact").first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
});

test("Evals shows each skill and kind of output with its latest checks and grade, a run's results, and the questions an engineer keeps (Ops IQ)", async () => {
  const paused = { available: false, why: "AI is paused: this month's model spend ($50.00) has reached its budget of $50.00." };
  const run = (over = {}) => ({ id: 5, origin: "run", subject: "outputs:daily_report", status: "done", by: "olga", at: "2026-11-24T08:00:00+00:00",
    finished_at: "2026-11-24T08:00:01+00:00", scores: { score: 0.5, items: 2, passed: 1, operating_instructions: 1 }, score: 0.5,
    grade_status: "waiting", grade: null, grade_why: paused.why, error: null, cost_usd: 0, ...over });
  const question = { key: "shipped:0", origin: "shipped", shipped: "Why is K-1 surging?", question: "Why is K-1 surging?",
    must_mention: ["strainer", ["suction", "inlet"]], specialists: ["maintenance-integrity"], charts: [], status: "active",
    edited: false, by: null, at: null, note: null };
  const sent = [];
  await page.route("**/auth/me", (route) => route.fulfill({ json: { mode: "microsoft", configured: true, user: {
    id: "u1", actor: "user:u1", display_name: "Olga", enabled: true, owner: false, permissions: ["read", "operate"], roles: ["engineer"] } } }));
  await page.route("**/evals", (route) => route.fulfill({ json: { ai: paused, subjects: [
    { subject: "outputs:daily_report", label: "Daily reports", kind: "outputs", group: "What the agents wrote", questions: null,
      latest: run(), trend: [0.4, 0.5] },
    { subject: "skill:maintenance-integrity/compression", label: "Compression", kind: "skill", group: "Maintenance & Integrity",
      questions: 1, latest: null, trend: [] }] } }));
  await page.route("**/evals/subject?*", (route) => {
    const subject = new URL(route.request().url()).searchParams.get("subject");
    return route.fulfill({ json: subject.startsWith("skill:")
      ? { subject, label: "Compression", kind: "skill", runs: [], questions: [question], ai: paused }
      : { subject, label: "Daily reports", kind: "outputs", runs: [run()], questions: null, ai: paused } });
  });
  await page.route("**/evals/runs/5", (route) => route.fulfill({ json: { ...run(), label: "Daily reports", results: [
    { ref: "2026-11-23", label: "2026-11-23 v1 (agent)", href: "#/reports?day=2026-11-23", text: "- Open 20-XV-3100 now",
      checks: { ok: false, uncited_lines: [], unknown_numbers: [], operating_instructions: ["- Open 20-XV-3100"] }, grade: null }] } }));
  await page.route("**/evals/questions", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: question }); });
  await page.goto(`${url}/#/evals`);
  await page.getByText("AI is paused", { exact: false }).waitFor();
  await page.getByRole("link", { name: "Daily reports" }).click();
  await page.getByRole("button", { name: "Run now" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Run now" }).isDisabled(), false);  // the checks ask no model
  await page.getByRole("link", { name: /8:00|Nov/ }).first().click();
  await page.getByText("Tells someone to operate the plant: - Open 20-XV-3100").waitFor();
  assert.equal(await page.getByRole("button", { name: "Grade now" }).isDisabled(), true);  // no AI access
  await page.goto(`${url}/#/evals?subject=skill%3Amaintenance-integrity%2Fcompression`);
  assert.equal(await page.getByRole("button", { name: "Run now" }).isDisabled(), true);
  await page.getByRole("link", { name: "Questions (1)" }).click();
  await page.getByText("strainer; suction or inlet").waitFor();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Must name").fill("strainer\nsuction | inlet\ndifferential pressure");
  await page.getByRole("button", { name: "Save" }).click();
  for (let i = 0; i < 50 && !sent.length; i++) await page.waitForTimeout(20);
  assert.deepEqual(sent[0].must_mention, ["strainer", ["suction", "inlet"], "differential pressure"]);
  assert.equal(sent[0].key, "shipped:0");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/#/evals`);
  await page.getByRole("link", { name: "Compression" }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
});

// P5.25e (#1348): a case back from the field leads with the field's answer and Close out, carries no AI cost or
// agent/model table, offers one way to finish, and its close-out claims only what it filled.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`a case back from the field leads with the field's answer and one Close out (#1348, ${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const step = { id: 61, process_id: 9, element: "work", name: "Work the case", kind: "user", state: "waiting", flow: null,
      role: "ops_lead", assignee: null, requires_human: false, due_at: null, escalated_at: null, attempts: 0, error: null,
      created_at: "2026-11-25T11:45:00Z", finished_at: null, finished_by: null };
    const ledger = { agent: "maintenance-integrity", agents: ["maintenance-integrity"], models: ["claude-opus-5-5"], cost_usd: 0.53, tools: [] };
    await page.route("**/work/items/21", (route) => route.fulfill({ json: { id: 21, type: "machine_health", state: "open",
      title: "20-K-2100C needs action: running near surge, surged outright", subjects: [], created_by: "agent:rotating_screen",
      created_at: "2026-11-25T06:09:00Z", payload: { exception_id: 7 }, agent_spend: { usd: 0.53, cap_usd: 2 },
      processes: [{ id: 9, process_key: "queue_item", version: 1, definition_id: 3, parent_token: null, state: "running", outcome: null,
        data: {}, started_by: "agent:rotating_screen", started_at: "2026-11-25T06:09:00Z", path: [], open: [step] }],
      brief: { expected: true, due: "2026-11-26T06:00:00Z", verdict: null, entry: { pack: "maintenance-integrity/compression",
        ledger: { cost_usd: 0.53 }, budget_usd: 0.5, over_budget: true, late: true,
        brief: { what_happened: "Stage 1 ran near its surge line.", proposal: { disposition: "Check the anti-surge valve", confidence: 0.75 } } } },
      events: [{ id: 3, kind: "agent_result", actor: "agent:maintenance-integrity", element: "brief", at: "2026-11-25T14:13:00Z",
        data: { step: "brief", data: { brief: { answer: "Briefed.", ledger } } } }] } }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions({ applies: false, stage: "back",
      why_not: "the field reported it done: close it out", options: [] }) }));
    await page.route("**/work/tasks/61", (route) => route.fulfill({ json: { ...demoTask,
      task: { ...demoTask.task, task_id: 61, element: "work", name: "Work the case", role: "ops_lead", requires_human: false,
        process_id: 9, item_id: 21, process_key: "queue_item" },
      item: { id: 21, title: "20-K-2100C needs action", type: "machine_health", state: "open", subjects: [], created_by: "agent:rotating_screen" },
      data: { field_ask: "Go and have a look, report what you find", field_result: "done" },
      evidence: { ...demoTask.evidence, comments: [{ id: 5, kind: "commented", actor: "alex", element: null, at: "2026-11-25T11:45:00Z",
        data: { text: "Field: Done: Checked on site: no leak or damage found and the reading agrees locally." } }] } } }));
    await page.route("**/work/items/21/closeout", (route) => route.fulfill({ json: { item_id: 21, record: null, repeats: [],
      vocabulary: { dispositions: { real: "A real problem", false_alarm: "False alarm", duplicate: "Duplicate" },
        outcomes: { fixed: "Fixed" }, failure_modes: { VIB: "Vibration" }, mechanisms: {}, causes: { "1": "Design" }, activities: { "3": "Inspect" } },
      // the case's words named an action but no disposition: nothing the form shows is filled
      suggestion: { from: "words", activity: "3" } } }));
    await page.goto(`${url}/#/cases/21`);
    const box = page.locator(".from-field");
    await box.getByText("Done: Checked on site: no leak or damage found", { exact: false }).waitFor();
    const close = page.getByRole("button", { name: "Close out", exact: true });
    await close.waitFor();
    for (const [what, el] of [["From the field", box.getByRole("heading", { name: "From the field" })], ["Close out", close]]) {
      const b = await el.boundingBox();
      assert.ok(b && b.y + b.height <= viewport.height, `${what} is in the first screen (${b?.y} + ${b?.height} > ${viewport.height})`);
    }
    // no options to dispatch it again, and no second way to finish beside Close out
    assert.equal(await page.getByLabel("Options").count(), 0);
    assert.equal(await page.getByRole("button", { name: "Complete", exact: true }).count(), 0);
    await page.getByRole("heading", { name: "Specialist brief" }).waitFor();
    const text = await page.locator("main").innerText();
    for (const gone of ["budget", "over budget", "Agent work", "claude-opus", "$0.53", "cap"])
      assert.ok(!text.includes(gone), `no AI cost or agent/model detail on the case: ${gone}`);
    await close.click();
    const form = page.locator(".closeout-form");
    await form.getByLabel("What it was").waitFor();
    assert.equal(await form.getByLabel("What it was").inputValue(), "");
    assert.equal(await form.getByText("Filled in from", { exact: false }).count(), 0, "no claim of filling what is empty");
    assert.deepEqual(await page.locator("main .ui-button-primary").allTextContents(), ["Close the case"], "one way to finish");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// P5.25e (#1348): an answered steward question names the person who answered, no raw id chip and no trend.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`an answered question shows who answered by name, with no raw id or trend (#1348, ${size})`, async () => {
    await page.setViewportSize(viewport);
    const question = finding("external", "Two systems hold what may be one entity", [
      { label: "Answer", value: "#/masterdata?tab=questions&kind=match&item=5", kind: "page", text: "Answer it on Master data" }]);
    const source = { id: 7, type: "unmatched_record", key: "match:5", title: "Same item? JDE 500008 and maximo MX-00006", source: "stewardship",
      state: "closed", first_seen: "2026-11-23T17:01:00Z", last_seen: "2026-11-23T17:01:00Z", joined_to: null, subjects: [],
      label: "Unmatched record", finding: question };
    await page.route("**/work/items/30", (route) => route.fulfill({ json: { id: 30, type: "unmatched_record", state: "done",
      outcome: "answered by user:demo", closed_at: "2026-11-25T14:51:00Z", title: "Same item? JDE 500008 and maximo MX-00006 at 20-V-2001",
      subjects: ["fz-equipment-51b4c553a6dc"], created_by: "stewardship", created_at: "2026-11-23T17:01:00Z", processes: [], sources: [source],
      events: [{ id: 8, kind: "state_changed", actor: "user:demo", element: null, at: "2026-11-25T14:51:00Z",
        data: { state: "done", reason: "answered by user:demo" } }] } }));
    const around = [];
    await page.route("**/work/items/30/around", (route) => { around.push(1); return route.fulfill({ json: {
      window: { start: "2026-11-23T17:00", end: "2026-11-25T03:00" },
      units: [{ id: "fz-vessel-1", label: "20-V-2001" }, { id: "fz-equipment-51b4c553a6dc", label: null }], alarms: [], log: [], basis: "" } }); });
    await page.route("**/work/items/30/closeout", (route) => route.fulfill({ json: { item_id: 30, repeats: [], suggestion: { from: "words" },
      record: { item_id: 30, disposition: "data_problem", note: "answered by user:demo", by: "user:demo", at: "2026-11-25T14:51:00Z" },
      vocabulary: { dispositions: { data_problem: "Data problem" }, outcomes: {}, failure_modes: {}, mechanisms: {}, causes: {}, activities: {} } } }));
    await page.route("**/entities/names**", (route) => route.fulfill({ json: {
      "fz-equipment-51b4c553a6dc": { label: "20-V-2001", description: "GGCP inlet separator" } } }));
    await page.goto(`${url}/#/cases/30`);
    await page.locator(".closeout-done").getByText("answered by Demo account", { exact: false }).waitFor();
    await page.getByRole("heading", { name: "History" }).waitFor();
    const text = await page.locator("main").innerText();
    assert.ok(!text.includes("user:demo"), "the person by name, never their account id");
    assert.ok(!text.includes("fz-equipment-"), "no raw id chip");
    assert.equal(await page.getByRole("tablist", { name: "Trend of" }).count(), 0, "a question about records shows no trend");
    assert.equal(await page.locator(".trend-view").count(), 0);
    assert.deepEqual(errors, []);
  });
}

// P5.26a (#1363): a message is its own work. Its case opens with who sent it, how and when, then the whole message,
// under a short title; "Another system found this" and a fold of message fields are gone; one that only said what was
// done closes as log only.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.26a a message's case leads with the message and closes as log only (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const message = { id: "MSG-0013", channel: "radio", channel_label: "Radio call", sender: "PP CRO", subject: null,
      text: "Swapped 10-P-1001A to 10-P-1001C for the seal job, A is isolated and drained.", received_at: "2026-11-23T06:52" };
    const source = { id: 9, type: "message_report", key: "MSG-0013", title: "Swapped 10-P-1001A to 10-P-1001C for the seal job",
      source: "messages", state: "open", first_seen: "2026-11-25T16:30:00Z", last_seen: "2026-11-25T16:30:00Z", joined_to: null,
      subjects: [], label: "Reported in a message", finding: finding("external", "The tags, wells and aliases a message names", [
        text("Channel", "Radio call"), text("From", "PP CRO"), text("Message", message.text),
        text("Matched by", "“10-P-1001A”, tag")]) };
    const step = { id: 71, process_id: 19, element: "work", name: "Work the case", kind: "user", state: "waiting", flow: null,
      role: "ops_lead", assignee: null, requires_human: false, due_at: null, escalated_at: null, attempts: 0, error: null,
      created_at: "2026-11-25T16:30:00Z", finished_at: null, finished_by: null };
    await page.route("**/work/items/40", (route) => route.fulfill({ json: { id: 40, type: "message_report", state: "open",
      title: source.title, subjects: [], created_by: "messages", created_at: "2026-11-25T16:30:00Z",
      payload: { exception_id: 9, message }, sources: [source], events: [],
      processes: [{ id: 19, process_key: "queue_item", version: 1, definition_id: 3, parent_token: null, state: "running",
        outcome: null, data: {}, started_by: "messages", started_at: "2026-11-25T16:30:00Z", path: [], open: [step] }] } }));
    await page.route("**/work/items/40/options", (route) => route.fulfill({ json: caseOptions({ applies: false, item_id: 40,
      why_not: "a message", options: [] }) }));
    const closed = [];
    await page.route("**/work/items/40/closeout", (route) => {
      if (route.request().method() === "POST") {
        closed.push(route.request().postDataJSON());
        return route.fulfill({ json: { item_id: 40, disposition: "log_only", by: "riley", at: "2026-11-25T17:00:00Z" } });
      }
      return route.fulfill({ json: { item_id: 40, record: null, repeats: [], suggestion: { from: "words" }, equipment: false,
        message: true, vocabulary: { dispositions: { real: "A real problem", false_alarm: "False alarm", duplicate: "Duplicate",
          data_problem: "Data problem", done: "Done as asked", log_only: "Log only, no action" },
        outcomes: {}, failure_modes: {}, mechanisms: {}, causes: {}, activities: {} } } });
    });
    await page.goto(`${url}/#/cases/40`);
    await page.getByRole("heading", { level: 1, name: "Swapped 10-P-1001A to 10-P-1001C for the seal job" }).waitFor();
    const card = page.locator(".case-message");
    await card.getByRole("heading", { name: /^Radio call · PP CRO · Nov 23, 6:52 AM/ }).waitFor();
    await card.getByText(message.text).waitFor();
    // the message comes first: above the step that works it
    const [m, next] = [await card.boundingBox(), await page.getByLabel("Next step").boundingBox()];
    assert.ok(m.y < next.y, "the message is the case's first card");
    const main = await page.locator("main").innerText();
    for (const gone of ["Another system found this", "opened by", "7 fields"])
      assert.ok(!main.includes(gone), `no ${gone} on a message's case`);
    await page.getByRole("button", { name: "Close out", exact: true }).click();
    const form = page.locator(".closeout-form");
    await form.getByLabel("What it was").selectOption({ label: "Log only, no action" });
    assert.equal(await form.getByLabel("Failure mode").count(), 0);
    await form.getByRole("button", { name: "Close the case" }).click();
    for (let i = 0; i < 50 && !closed.length; i++) await page.waitForTimeout(20);
    assert.equal(closed[0]?.disposition, "log_only");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.26a the field's one free note sits above the work and links the case it opened (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
    await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
    const job = { id: 7, type: "leak", key: "walk-9", title: "Leak at P-101", source: "olga", state: "open", priority: null,
      value_usd: null, subjects: [], unmatched: [], item_id: 31, case_state: "open", assignee: "fred", role: null, raised_count: 1,
      first_seen: "2026-11-25T06:00:00Z", last_seen: "2026-11-25T07:00:00Z", label: "Leak", due: null, task_id: null, task_name: null,
      assets: [], finding: finding("external", null, []), history: [], field: [], queued: false,
      sent: { by: "ann", at: "2026-11-25T07:05:00Z", reason: "isolate and check the gland" } };
    await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "fred", jobs: [job], coming_up: [] } }));
    const sent = [];
    await page.route("**/messages", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: {
      id: "note-1", outcome: "case", said: "Sent to the IOC as case 1160 about 20-K-2300A.", exception_id: 88, review_item_id: null,
      item_id: 1160 } }); });
    await page.goto(`${url}/#/inbox`);
    const jobCard = page.locator(".field-job", { hasText: "Leak at P-101" });
    await jobCard.waitFor();
    const note = page.getByRole("textbox", { name: "Note to the IOC", exact: true });
    await note.waitFor();
    // one free note, at the top of the page, before the jobs (P5.27b, #1380): the job's own note stays on its card
    assert.equal(await page.getByRole("heading", { name: "Note to the IOC" }).count(), 1);
    assert.ok((await note.boundingBox()).y < (await jobCard.boundingBox()).y, "the free note sits above the jobs");
    const box = await note.boundingBox();
    assert.ok(box.width >= Math.min(viewport.width - 80, 600), `the note takes the card's width (${box.width})`);
    await note.fill("20-K-2300A lube oil pressure dropping, 28 psig, was 35");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const link = page.getByRole("link", { name: "Open case 1160" });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), "#/cases/1160");
    assert.equal(sent[0].text, "20-K-2300A lube oil pressure dropping, 28 psig, was 35");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// P2.8 (#1254): each message on All work shows the message as its source (channel and sender) and where it stands:
// its case to dispatch, its question with the steward, an answered one closed.
test("P2.8 each message on All work shows its source and state", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const said = (id, channel_label, sender) => ({ message: { id, channel: "radio", channel_label, sender, subject: null,
    text: "", received_at: "2026-11-23T11:05" } });
  const row = (id, type, title, stage, state, evidence) => ({ id, uid: `e${id}`, exception_id: id, type, kind: type,
    kind_label: type, key: `k${id}`, source: "messages", state, exception_state: state === "open" ? "open" : "cleared",
    priority: null, value_usd: null, subjects: [], unmatched: [], role: null, raised_count: 1, item_id: 100 + id,
    assignee: null, holder: "none", queue: "ops_lead", title, stage, evidence, due_at: null, overdue: false,
    first_seen: "2026-11-23T11:05:00Z", last_seen: "2026-11-23T11:05:00Z", opened: "2026-11-23T11:05:00Z",
    updated: "2026-11-23T11:05:00Z", facility: "none", area: "none", asset: "none", take: null });
  const rows = [row(1, "message_report", "10-P-1001B noisy on the outboard bearing", "dispatch", "open",
    said("MSG-0002", "Radio call", "PP CRO")),
  row(2, "message_to_match", "V-2002 level glass hard to read", "desk", "open", said("MSG-0020", "IOC mailbox", "Field Service")),
  row(3, "message_to_match", "PT-2001 reading erratic", "closed", "closed", said("MSG-0007", "Radio call", "ST1 CRO"))];
  await page.route("**/cases?*", (route) => route.fulfill({ json: { total: 3, labels: {}, facets: {}, rows } }));
  await page.goto(`${url}/#/list?state=all`);
  for (const [title, source, stage] of [["noisy on the outboard bearing", "Radio call from PP CRO", "To dispatch"],
    ["level glass hard to read", "IOC mailbox from Field Service", "With a desk"],
    ["reading erratic", "Radio call from ST1 CRO", "Closed"]]) {
    const r = page.locator("tr.work-row", { hasText: title });
    await r.getByText(source).waitFor();
    assert.equal((await r.locator(".work-row-stage").innerText()).trim(), stage, title);
  }
});

test("P5.26a the steward's answer to a message links the case it opened, with no links to loads", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
  const item = { id: 29797, kind: "message", subject: "MSG-0007", status: "open", label: null, payload: {
    message: { id: "MSG-0007", channel: "radio", channel_label: "Radio call", sender: "ST1 CRO", subject: null,
      text: "PT-2001 reading erratic, jumping 5 bar either way.", received_at: "2026-11-23T11:05" },
    why: "“PT-2001” is in 2 areas", question: "Which entity is this about? PT-2001 reading erratic",
    candidates: [{ fuzer_id: "fz-tag-30pt2001", kind: "tag", label: "30-PT-2001", description: null, parent_label: "ST1" },
      { fuzer_id: "fz-tag-20pt2001", kind: "tag", label: "20-PT-2001", description: null, parent_label: "GGCP" }],
    kinds: ["well", "pipeline", "pipeline_segment", "tag", "equipment"] } };
  let answered = false;
  await page.route("**/review?*", (route) => route.fulfill({ json: answered ? [] : [item] }));
  const decided = [];
  await page.route("**/review/29797", (route) => { decided.push(route.request().postDataJSON()); answered = true;
    return route.fulfill({ json: { decided: 29797, case: 1155 } }); });
  await page.goto(`${url}/#/masterdata?tab=questions&kind=message`);
  await page.getByRole("button", { name: /About 30-PT-2001/ }).click();
  await page.getByRole("button", { name: "Confirm decision" }).click();
  const status = page.getByRole("status").filter({ hasText: "Saved." });
  await status.waitFor();
  assert.equal(await status.getByRole("link", { name: "case 1155" }).getAttribute("href"), "#/cases/1155");
  assert.equal(await status.getByRole("link", { name: "Review source loads and freshness" }).count(), 0);
  assert.equal(decided[0].value, "fz-tag-30pt2001");
  assert.deepEqual(errors, []);
});

// P5.26f (#1368): the steward reaches Master data from Work's tabs, sees every kind of question, and matches a message
// only to what work can be about: tags, equipment, wells and lines, each with its description and place.
// P5.27d (#1382): the picker selects by tap, comes picked with one result, takes several and says "12 of N"; the
// answer on the case keeps its confirmation with the case and the entities; a message case's entity can be changed.
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`the steward picks several entities by tap and the answer links the case and them (#1382, ${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ana", roles: ["data_steward"] }] }));
    const item = { id: 29802, kind: "message", subject: "MSG-0021", status: "open", label: null, payload: {
      message: { id: "MSG-0021", channel: "mailbox", channel_label: "IOC mailbox", sender: "Field Service", subject: "Service bulletin",
        text: "Service bulletin attached for the fuel nozzles. It applies to all three gas turbine drivers.", received_at: "2026-11-24T12:15" },
      why: "names no tag, well or alias in the register", question: "Which entity is this about?", candidates: [],
      kinds: ["well", "pipeline", "pipeline_segment", "tag", "equipment"] } };
    let closed = false;
    await page.route("**/review?*", (route) => route.fulfill({ json: closed ? [] : [item] }));
    const gt = (x) => ({ fuzer_id: `fz-tag-gt${x}`, kind: "tag", label: `20-GT-2000${x}`, description: "Gas turbine driver", parent_label: "GGCP" });
    const searched = [];
    await page.route("**/entities?*", (route) => {
      const q = new URL(route.request().url()).searchParams;
      searched.push(q);
      const one = q.get("q") === "20-GT-2000A";
      return route.fulfill({ json: one ? { total: 1, hits: [gt("A")] }
        : { total: 40, hits: ["A", "B", "C", ...Array.from({ length: 9 }, (_, i) => `D${i}`)].map(gt) } });
    });
    const decided = [];
    await page.route("**/review/29802", (route) => { decided.push(route.request().postDataJSON()); closed = true;
      return route.fulfill({ json: { decided: 29802, case: 1163, about: ["A", "B", "C"].map((x) => ({ fuzer_id: `fz-tag-gt${x}`, label: `20-GT-2000${x}` })) } }); });
    const caseItem = () => ({ id: 1150, title: "Which entity is this about? IOC mailbox from Field Service", type: "message_to_match",
      state: closed ? "done" : "open", closed_at: closed ? "2026-11-25T22:10:00Z" : null, subjects: [], created_by: "stewardship",
      created_at: "2026-11-25T16:30:00Z", events: [], processes: [], payload: {},
      sources: [{ id: 9, type: "message_to_match", key: "message:MSG-0021", title: "Which entity is this about?",
        source: "stewardship", state: closed ? "cleared" : "open", first_seen: "2026-11-25T16:30:00Z",
        last_seen: "2026-11-25T16:30:00Z", joined_to: null, subjects: [], label: "Message to match",
        finding: finding("external", "Which entity is this about?", [{ label: "Answer", kind: "page",
          value: "#/masterdata?tab=questions&kind=message&item=29802", text: "Answer it on Master data" }]) }] });
    await page.route("**/work/items/1150", (route) => route.fulfill({ json: caseItem() }));
    await page.route("**/work/items/1150/closeout", (route) => route.fulfill({ json: { item_id: 1150, repeats: [],
      suggestion: { from: "words" }, record: closed ? { item_id: 1150, disposition: "data_problem", note: "answered by ana",
        by: "ana", at: "2026-11-25T22:10:00Z" } : null,
      vocabulary: { dispositions: { data_problem: "Data problem" }, outcomes: {}, failure_modes: {}, mechanisms: {}, causes: {}, activities: {} } } }));
    await page.goto(`${url}/#/cases/1150`);
    await page.getByRole("button", { name: "Another entity…" }).click();
    await page.getByLabel("Search the register").fill("20-GT-2000A");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    // one result is the pick: a line and Use it, nothing to tick or untick (tour F8)
    await page.locator(".match-ref").getByText(/^20-GT-2000A/).waitFor();
    assert.equal(await page.locator(".match-ref").getByRole("checkbox").count(), 0);
    await page.getByLabel("Search the register").fill("20-GT-");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.getByText("12 of 40", { exact: true }).waitFor();
    await page.getByRole("checkbox", { name: /^20-GT-2000A/ }).check();
    await page.getByRole("checkbox", { name: /^20-GT-2000B/ }).check();
    await page.getByRole("checkbox", { name: /^20-GT-2000C/ }).check();
    await page.getByRole("button", { name: "Use these 3" }).click();
    await page.getByRole("button", { name: "Confirm decision" }).click();
    // the case closes with the answer; its confirmation stays, linking the case and the three tags
    const saved = page.getByRole("status").filter({ hasText: "Saved." });
    await saved.getByRole("link", { name: "case 1163" }).waitFor();
    for (const x of ["A", "B", "C"]) await saved.getByRole("link", { name: `20-GT-2000${x}` }).waitFor();
    assert.deepEqual(decided[0], { decision: "choose", value: ["fz-tag-gtA", "fz-tag-gtB", "fz-tag-gtC"], by: "ana" });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });

  test(`a message case matched to the wrong entity is changed on the case (#1382, ${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ana", roles: ["data_steward"] }] }));
    let about = ["fz-tag-v2002-10"];
    await page.route("**/work/items/1156", (route) => route.fulfill({ json: { id: 1156, title: "V-2002 level glass cracked",
      type: "message_report", state: "open", subjects: about, created_by: "messages", created_at: "2026-11-25T16:30:00Z",
      events: [], processes: [], payload: { exception_id: 77, message: { id: "MSG-0019", channel: "phone", channel_label: "Field note",
        sender: "Ada Nwosu", subject: null, text: "V-2002 level glass cracked, isolated it.", received_at: "2026-11-25T10:00" } } } }));
    await page.route("**/work/items/1156/options", (route) => route.fulfill({ json: { applies: false, why_not: "x", exception_id: 77, options: [] } }));
    const searched = [];
    await page.route("**/entities?*", (route) => { searched.push(new URL(route.request().url()).searchParams);
      return route.fulfill({ json: { total: 1, hits: [{ fuzer_id: "fz-tag-v2002-40", kind: "tag", label: "40-V-2002",
        description: "ST2 production separator", parent_label: "ST2" }] } }); });
    const changed = [];
    await page.route("**/exceptions/77/message/entities", (route) => { changed.push(route.request().postDataJSON());
      about = ["fz-tag-v2002-40"];
      return route.fulfill({ json: { case: 1156, about: [{ fuzer_id: "fz-tag-v2002-40", label: "40-V-2002" }] } }); });
    await page.goto(`${url}/#/cases/1156`);
    const card = page.locator(".case-message");
    await card.getByRole("button", { name: "Change the entity…" }).click();
    await card.getByLabel("Search the register").fill("40-V-2002");
    await card.getByRole("button", { name: "Search", exact: true }).click();
    await card.getByText(/^40-V-2002/).waitFor();
    assert.equal(searched.at(-1).get("kind"), "work");  // what work can be about, the server's one list
    await card.getByRole("button", { name: "Use it" }).click();
    await page.waitForFunction(() => document.querySelector(".case-message .match-ref") === null);
    assert.deepEqual(changed, [{ by: "ana", fuzer_ids: ["fz-tag-v2002-40"] }]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// P5.30c (#1410, tour F): the case page follows every action. Options read again after Change the entity (E9); No work
// needed and a close-out show the case closed from the action's own answer, with no reload (F7, F12); a case sent to
// someone else drops its options and the send (E5); a single search result is a pick, not a box that unticks (F8).
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.30c Options name the new entity after Change the entity, and one result is a pick (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ana", roles: ["data_steward", "ops_lead"] }] }));
    let about = ["fz-tag-v2002-10"];
    await page.route("**/work/items/1156", (route) => route.fulfill({ json: { id: 1156, title: "V-2002 level glass cracked",
      type: "message_report", state: "open", subjects: about, created_by: "messages", created_at: "2026-11-25T16:30:00Z",
      events: [], processes: [], payload: { exception_id: 77, message: { id: "MSG-0019", channel: "phone", channel_label: "Field note",
        sender: "Ada Nwosu", subject: null, text: "V-2002 level glass cracked, isolated it.", received_at: "2026-11-25T10:00" } } } }));
    const base = caseOptions({ exception_id: 77, item_id: 1156 });
    // read for the new entity, the options take a while on a busy server
    await page.route("**/work/items/1156/options", async (route) => {
      if (about[0] === "fz-tag-v2002-10") return route.fulfill({ json: base });
      await new Promise((r) => setTimeout(r, 2500));
      return route.fulfill({ json: { ...base, loss: { ...base.loss, oil_bbld: 60000, usd_per_day: 4500000 } } }).catch(() => {});
    });
    await page.route("**/entities?*", (route) => route.fulfill({ json: { total: 1, hits: [{ fuzer_id: "fz-tag-v2002-40", kind: "tag",
      label: "40-V-2002", description: "ST2 production separator", parent_label: "ST2" }] } }));
    await page.route("**/exceptions/77/message/entities", (route) => { about = ["fz-tag-v2002-40"];
      return route.fulfill({ json: { case: 1156, about: [{ fuzer_id: "fz-tag-v2002-40", label: "40-V-2002" }],
        item: { id: 1156, title: "V-2002 level glass cracked", type: "message_report", state: "open", subjects: about,
          created_by: "messages", created_at: "2026-11-25T16:30:00Z", events: [], processes: [] } } }); });
    await page.goto(`${url}/#/cases/1156`);
    const options = page.getByLabel("Options");
    await options.getByText("Costing about 1,300 bbl/d", { exact: false }).waitFor();
    const card = page.locator(".case-message");
    await card.getByRole("button", { name: "Change the entity…" }).click();
    await card.getByLabel("Search the register").fill("40-V-2002");
    await card.getByRole("button", { name: "Search", exact: true }).click();
    // one result: a line and Use it, no box to tap off
    await card.getByText("40-V-2002 · Tag · ST2 production separator · ST2").waitFor();
    assert.equal(await card.getByRole("checkbox").count(), 0);
    const use = card.getByRole("button", { name: "Use it" });
    assert.equal(await use.isDisabled(), false);
    await use.click();
    // the old entity's options leave at once, and the new entity's come without a reload
    await page.getByText("Costing about 1,300 bbl/d", { exact: false }).waitFor({ state: "detached", timeout: 1000 });
    await options.getByText("Costing about 60,000 bbl/d", { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });

  test(`P5.30c No work needed shows the case Done at once, from its answer (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ana", roles: ["data_steward"] }] }));
    const item = { id: 29811, kind: "message", subject: "MSG-0031", status: "open", label: null, payload: {
      message: { id: "MSG-0031", channel: "phone", channel_label: "Field note", sender: "Demo account", subject: null,
        text: "Train A third stage scrubber gauge glass is dirty, hard to read", received_at: "2026-11-26T08:02" },
      why: "names no tag, well or alias in the register", question: "Which entity is this about?", candidates: [],
      kinds: ["well", "pipeline", "pipeline_segment", "tag", "equipment"] } };
    let answered = false;
    await page.route("**/review?*", (route) => route.fulfill({ json: answered ? [] : [item] }));
    const open = { id: 1265, title: "Train A third stage scrubber gauge glass is dirty, hard to read", type: "message_to_match",
      state: "open", closed_at: null, subjects: [], role: "data_steward", assignee: null, created_by: "stewardship",
      created_at: "2026-11-26T08:02:00Z", events: [], processes: [], payload: {},
      sources: [{ id: 9, type: "message_to_match", key: "message:MSG-0031", title: "Which entity is this about?",
        source: "stewardship", state: "open", first_seen: "2026-11-26T08:02:00Z", last_seen: "2026-11-26T08:02:00Z",
        joined_to: null, subjects: [], label: "Message to match",
        finding: finding("external", "Which entity is this about?", [{ label: "Answer", kind: "page",
          value: "#/masterdata?tab=questions&kind=message&item=29811", text: "Answer it on Master data" }]) }] };
    const done = { ...open, state: "done", closed_at: "2026-11-26T08:10:00Z", sources: undefined };
    // the server's read after the answer is slow, as on a busy server: the page shows Done from the answer itself
    let stall = false;
    await page.route("**/work/items/1265", async (route) => {
      if (stall) await new Promise((r) => setTimeout(r, 20_000));
      return route.fulfill({ json: open }).catch(() => {});
    });
    await page.route("**/work/items/1265/options", (route) => route.fulfill({ json: { applies: false, why_not: "x", exception_id: 9, options: [] } }));
    await page.route("**/work/items/1265/closeout", (route) => route.fulfill({ json: { item_id: 1265, repeats: [],
      suggestion: { from: "words" }, record: null,
      vocabulary: { dispositions: { no_work: "No work needed" }, outcomes: {}, failure_modes: {}, mechanisms: {}, causes: {}, activities: {} } } }));
    await page.route("**/review/29811", (route) => { answered = true; stall = true;
      return route.fulfill({ json: { decided: 29811, item: done } }); });
    await page.goto(`${url}/#/cases/1265`);
    await page.getByLabel("Next step").getByText("With data steward queue").waitFor();
    await page.getByRole("button", { name: "No work needed" }).click();
    await page.getByRole("button", { name: "Confirm decision" }).click();
    await page.getByText("Done", { exact: true }).first().waitFor({ timeout: 3000 });
    assert.equal(await page.getByLabel("Next step").count(), 0, "nothing waits on a closed case");
    assert.equal(await page.getByText("Send to someone else").count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  test(`P5.30c a case sent to someone else drops its options and the send (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ops_lead"] },
      { name: "pat", roles: ["maintenance_planner"] }] }));
    const open = { id: 21, title: "10-P-1001C coupling guard loose", type: "message_report", state: "open", closed_at: null,
      subjects: [], created_by: "messages", created_at: "2026-11-26T07:00:00Z", events: [], processes: [], payload: { exception_id: 7 } };
    let stall = false;
    await page.route("**/work/items/21", async (route) => {
      if (stall) await new Promise((r) => setTimeout(r, 20_000));
      return route.fulfill({ json: open }).catch(() => {});
    });
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions() }));
    await page.route("**/work/items/21/reassign", (route) => { stall = true;
      return route.fulfill({ json: { item: { ...open, assignee: "pat" } } }); });
    await page.goto(`${url}/#/cases/21`);
    const options = page.getByLabel("Options");
    await options.getByText("Recommended", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Send to someone else" }).click();
    await page.locator(".case-actions select").selectOption("pat");
    await page.locator(".case-actions").getByRole("button", { name: "Send", exact: true }).click();
    await page.locator(".case-actions").getByRole("status").filter({ hasText: "Sent to pat." }).waitFor();
    assert.equal(await page.getByLabel("Options").count(), 0, "the options leave once it is sent");
    assert.equal(await page.getByRole("button", { name: "Send to someone else" }).count(), 0, "so does the send");
    await page.getByLabel("Next step").getByText("With pat").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  test(`P5.30c a case closed out drops Waiting on and the send at once, from its answer (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ops_lead"] }] }));
    const open = { id: 21, title: "30-PT-2001 local gauge reads high", type: "message_report", state: "open", closed_at: null,
      subjects: [], created_by: "messages", created_at: "2026-11-26T07:00:00Z", events: [], processes: [], payload: { exception_id: 7 } };
    let stall = false;
    await page.route("**/work/items/21", async (route) => {
      if (stall) await new Promise((r) => setTimeout(r, 20_000));
      return route.fulfill({ json: open }).catch(() => {});
    });
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions() }));
    const vocabulary = { dispositions: { real: "A real problem", false_alarm: "False alarm" }, outcomes: {}, failure_modes: {},
      mechanisms: {}, causes: {}, activities: {} };
    let record = null;
    await page.route("**/work/items/21/closeout", (route) => {
      if (route.request().method() === "POST") {
        stall = true;
        record = { item_id: 21, disposition: "false_alarm", by: "riley", at: "2026-11-26T07:47:00Z" };
        return route.fulfill({ json: { ...record, item: { ...open, state: "done", closed_at: "2026-11-26T07:47:00Z" } } });
      }
      return route.fulfill({ json: { item_id: 21, record, vocabulary, repeats: [], equipment: false, suggestion: { from: "words" } } });
    });
    await page.goto(`${url}/#/cases/21`);
    await page.getByRole("button", { name: "Send to someone else" }).waitFor();
    await page.getByRole("button", { name: "Close out", exact: true }).click();
    await page.locator(".closeout-form").getByLabel("What it was").selectOption("false_alarm");
    await page.locator(".closeout-form").getByRole("button", { name: "Close the case" }).click();
    await page.getByLabel("Next step").waitFor({ state: "detached", timeout: 3000 });
    assert.equal(await page.getByRole("button", { name: "Send to someone else" }).count(), 0);
    assert.equal(await page.getByLabel("Options").count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  test(`P5.30c the list row's Send says what it needs (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const row = { id: 7, type: "message_report", key: "MSG-0040", title: "Test separator area smells of gas near the drain",
      source: "messages", state: "open", stage: "dispatch", priority: null, value_usd: null, subjects: [], unmatched: [],
      case_state: "open", item_id: 21, role: null, assignee: null, raised_count: 1, first_seen: "2026-11-26T08:00:00Z",
      last_seen: "2026-11-26T08:00:00Z" };
    await page.route("**/exceptions?*", (route) => route.fulfill({ json: [row] }));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "sam", roles: ["operator"] }] }));
    await page.goto(`${url}/#/list`);
    await page.getByRole("button", { name: "Send to", exact: true }).click();
    const send = page.locator(".dispatch-controls").getByRole("button", { name: "Send", exact: true });
    assert.equal(await send.isDisabled(), false, "a tablet has no hover to read a greyed button by");
    await send.click();
    await page.locator(".dispatch-controls").getByText("Choose who it goes to first.").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.26f the steward reaches Master data from Work and matches a message to an asset (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ana", roles: ["data_steward"] }] }));
    const kinds = ["well", "pipeline", "pipeline_segment", "tag", "equipment"];
    const item = { id: 29804, kind: "message", subject: "MSG-0022", status: "open", label: null, payload: {
      message: { id: "MSG-0022", channel: "phone", channel_label: "Field note", sender: "Femi Okoro, Field Operator", subject: null,
        text: "Pump B on oil export is noisy, sounds like cavitation.", received_at: "2026-11-24T12:15" },
      why: "names no tag, well or alias in the register", question: "Which entity is this about? Pump B on oil export is noisy",
      candidates: [{ fuzer_id: "fz-tag-30pt2001", kind: "tag", label: "30-PT-2001", description: "Test separator pressure",
        parent_label: "ST1" }], kinds } };
    let answered = false;
    await page.route("**/review?*", (route) => route.fulfill({ json: answered ? [] : [item] }));
    const searched = [];
    await page.route("**/entities?*", (route) => {
      searched.push(new URL(route.request().url()).searchParams);
      return route.fulfill({ json: { total: 2, hits: [
        { fuzer_id: "fz-tag-10p1001b", kind: "tag", label: "10-P-1001B", description: "Oil Export Pump B", parent: "fz-area-pp", parent_label: "PP" },
        { fuzer_id: "fz-equipment-sul600", kind: "equipment", label: "SUL-600 4471", description: "Sulzer export pump", parent: null, parent_label: null }] } });
    });
    const decided = [];
    await page.route("**/review/29804", (route) => { decided.push(route.request().postDataJSON()); answered = true;
      return route.fulfill({ json: { decided: 29804, case: 1157, about: [{ fuzer_id: "fz-tag-10p1001b", label: "10-P-1001B" }] } }); });

    // Master data is one of Work's pages, beside My work and List
    await page.goto(`${url}/#/inbox`);
    const workTabs = page.getByRole("navigation", { name: "Work pages", exact: true });
    await workTabs.getByRole("link", { name: "Master data", exact: true }).click();
    await page.getByRole("heading", { level: 1, name: "Master data" }).waitFor();
    assert.equal(await workTabs.getByRole("link", { name: "Master data", exact: true }).getAttribute("aria-current"), "page");

    // every kind of question in sight: wrapped on a desk; on a phone the row scrolls and the chosen kind is shown
    await page.goto(`${url}/#/masterdata?tab=questions&kind=message`);
    const chips = page.getByRole("navigation", { name: "Kinds of question" });
    const current = chips.getByRole("link", { name: /^Messages/ });
    await current.waitFor();
    assert.equal(await current.getAttribute("aria-current"), "page");
    await page.waitForTimeout(300);
    const box = await current.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, `Messages is on the screen (${box.x}, ${box.width})`);
    if (size === "desktop") for (const b of await chips.locator("a").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().right)))
      assert.ok(b <= viewport.width, `every kind fits the screen (${b})`);

    // a candidate says what it is and where; the search offers only what work can be about
    await page.getByRole("button", { name: "About 30-PT-2001 · Tag · Test separator pressure · ST1" }).waitFor();
    await page.getByRole("button", { name: "Another entity…" }).click();
    await page.getByLabel("Search the register").fill("oil export pump B");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    // a row is tapped, not picked from a dropdown (#1382)
    const pick = page.getByRole("checkbox", { name: "10-P-1001B · Tag · Oil Export Pump B · PP" });
    await pick.waitFor();
    assert.equal(searched.at(-1).get("kind"), kinds.join(","));
    assert.equal(await page.locator(".match-ref select").count(), 0);
    await pick.check();
    await page.getByRole("button", { name: "Use it" }).click();
    await page.getByRole("button", { name: "Confirm decision" }).click();
    const saved = page.getByRole("status").filter({ hasText: "Saved." });
    await saved.getByRole("link", { name: "case 1157" }).waitFor();
    await saved.getByRole("link", { name: "10-P-1001B" }).waitFor();  // and the entity it is about
    assert.deepEqual(decided[0], { decision: "choose", value: "fz-tag-10p1001b", by: "ana" });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// P5.27e (#1383, tour C C8, A23, B-N17): people and entities by name, from one formatter each. A field note's sender
// and the steward who chose its entity are actors ("user:demo"), a subject the register no longer holds is an id, a
// clash names whoever is booked by their actor, a 0-1 priority read "scored 0.90 of 1", and a step's first send read
// "sent ... again".
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.27e a case names people and entities, never their ids (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const gone = "fz-equipment-6124c3fd7d62";
    const message = { id: "MSG-0101", channel: "phone", channel_label: "Field note", sender: "user:demo", subject: null,
      text: "V-2002 level glass cracked, isolated it.", received_at: "2026-11-25T16:00" };
    const source = { id: 11, type: "message_report", key: "MSG-0101", title: "V-2002 level glass cracked", source: "messages",
      state: "open", first_seen: "2026-11-25T16:30:00Z", last_seen: "2026-11-25T16:30:00Z", joined_to: null, subjects: [gone],
      label: "Reported in a message", finding: finding("external", "The tags, wells and aliases a message names", [
        text("Channel", "Field note"), text("From", "user:demo"), text("Message", message.text), text("Chosen by", "user:demo")]) };
    await page.route("**/entities/names*", (route) => route.fulfill({ json: { [gone]: { label: null, description: null } } }));
    await page.route("**/work/items/41", (route) => route.fulfill({ json: { id: 41, type: "message_report", state: "open",
      title: source.title, subjects: [gone], priority: 0.9, created_by: "messages", created_at: "2026-11-25T16:30:00Z",
      payload: { exception_id: 11, message }, sources: [source], processes: [], events: [
        { id: 1, kind: "step_started", actor: "riley", element: "field_check", at: "2026-11-25T16:40:00Z",
          data: { role: "operator", assignee: null } },
        { id: 2, kind: "handed_off", actor: "riley", element: "field_check", at: "2026-11-25T16:40:00Z",
          data: { from: null, to: "role:operator", reason: "Look at the level glass" } }] } }));
    const options = caseOptions({ item_id: 41, exception_id: 11, type: "message_report" });
    options.options[0].clashes = ["user:demo is also on “Loose cable gland on 30-PT-2001” then"];
    await page.route("**/work/items/41/options", (route) => route.fulfill({ json: options }));
    await page.goto(`${url}/#/cases/41`);
    const card = page.locator(".case-message");
    await card.getByRole("heading", { name: /^Field note · Demo account · / }).waitFor();
    await card.getByText("Entity chosen by Demo account", { exact: true }).waitFor();
    await page.locator(".case-head").getByText("Equipment with no name").waitFor();
    await page.getByText("Demo account is also on", { exact: false }).first().waitFor();
    await page.locator(".timeline").getByText(/sent Field check to the operator queue/).waitFor();
    const main = await page.locator("main").innerText();
    for (const raw of ["user:demo", gone, "scored", "Matched by chosen", "again to"])
      assert.ok(!main.includes(raw), `no "${raw}" on the case`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// P5.28e (#1393, tour D8, D17): what #1387's formatters still missed. The case head printed its subject's id until the
// names came, a brief's text kept its "(fz-tag-...)" citations, a field report kept before it named its reporter read
// "Another system found this", and Plan showed the crew as "role:operator" and "user:demo".
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  test(`P5.28e plain words on a case and on Plan, never ids or actors (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const tag = "fz-tag-89c2b263acef";
    await page.route("**/entities/names*", async (route) => {
      await new Promise((r) => setTimeout(r, 700));  // the names come after the case
      return route.fulfill({ json: { [tag]: { label: "40-V-2002", description: "LP Production Separator" } } });
    });
    const source = { id: 12, type: "field_report", key: "2026-11-14T06:00#1", title: "Small drip from a drain valve on 40-V-2002",
      source: "sample crew", state: "open", first_seen: "2026-11-14T14:35:00Z", last_seen: "2026-11-14T14:35:00Z",
      joined_to: null, subjects: [tag], label: "Field report",
      finding: finding("external", "Noticed on the way round", [text("What was seen", "Small drip from a drain valve")]) };
    await page.route("**/work/items/51", (route) => route.fulfill({ json: { id: 51, type: "field_report", state: "open",
      title: source.title, subjects: [tag], priority: null, created_by: "sam", created_at: "2026-11-14T14:35:00Z",
      payload: { exception_id: 12 }, sources: [source], processes: [], events: [],
      brief: { expected: true, due: "2026-11-15T06:00:00Z", verdict: null, entry: { pack: "maintenance-integrity/static",
        ledger: { cost_usd: 0.1 }, budget_usd: 0.5, over_budget: false, late: false,
        brief: { what_happened: `The drain valve on 40-V-2002 (${tag}) weeps at the bonnet.` } } } } }));
    await page.route("**/work/items/51/options", (route) => route.fulfill({ json: caseOptions({ item_id: 51, exception_id: 12 }) }));
    await page.goto(`${url}/#/cases/51`);
    const head = page.locator(".case-head");
    await head.getByText("Field report", { exact: true }).first().waitFor();
    assert.ok(!(await head.innerText()).includes(tag), "no id while the names load");
    await head.getByRole("link", { name: /^40-V-2002/ }).waitFor();
    await page.getByText(/^sam reported this/).waitFor();
    await page.locator(".case-brief").getByRole("link", { name: "40-V-2002" }).waitFor();
    const main = await page.locator("main").innerText();
    for (const raw of [tag, "Another system", "sample crew"]) assert.ok(!main.includes(raw), `no "${raw}" on the case`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    const at = (d) => new Date(Date.now() + d * 86_400_000).toISOString();
    const bar = { source: "sap", subjects: [tag], area_id: "fz-area-0123456789ab", area_label: "North", crew_hours: null,
      deferment_usd: null, exception_id: null, notes: null, needs_shutdown: false, status: "scheduled", clashes: [],
      assets: [{ fuzer_id: tag, label: "40-V-2002" }] };
    await page.route("**/plan?*", (route) => route.fulfill({ json: [
      { ...bar, id: 1, kind: "maintenance", title: "Unusual noise from 10-P-1001A", source_key: "1", start_at: at(0), end_at: at(1),
        crew: "role:operator" },
      { ...bar, id: 2, kind: "maintenance", title: "Unusual noise from 10-V-2002", source_key: "2", start_at: at(0), end_at: at(1),
        crew: "user:demo" }] }));
    await page.goto(`${url}/#/plan`);
    await page.getByText(/operator queue/).first().waitFor();
    await page.getByText(/Demo account/).first().waitFor();
    const plan = await page.locator("main").innerText();
    for (const raw of ["role:operator", "user:demo"]) assert.ok(!plan.includes(raw), `no "${raw}" on Plan`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// ---- P5.28d (#1392): pages follow actions ---------------------------------------------------------------------------

const PHONE_DESK = [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]];
/** A case worked by the queue_item workflow, its one step with `role`. */
const queueCase = (role, extra = {}) => ({ id: 21, title: "V-2002 level glass cracked, isolated it", type: "machine_trip", state: "open",
  subjects: [], created_by: "agent:sre", created_at: "2026-11-22T12:00:00Z", events: [], payload: { exception_id: 7 },
  processes: [{ id: 1, process_key: "queue_item", state: "running", definition_id: 3, open: [{ id: 50, kind: "user", name: "Work the case",
    element: "work", role, assignee: null, process_id: 1, due_at: null, created_at: "2026-11-22T12:00:00Z" }] }], ...extra });

for (const [size, viewport] of PHONE_DESK) {
  test(`P5.28d after Dispatch the case shows its new owner at once, on a page opened with kept answers too (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    let chosen = 0, visits = 0;
    await page.route("**/work/items/21", (route) => route.fulfill({ json: queueCase(chosen ? "operator" : "ops_lead") }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: chosen
      ? caseOptions({ applies: false, why_not: "the field has it", stage: "field", options: [] }) : caseOptions() }));
    // the second visit's trend never answers: the kept answers it opened with hold the page's fresh answers together
    await page.route("**/work/items/21/around", (route) => (++visits > 1 ? undefined : route.fallback()));
    await page.route("**/exceptions/7/options/choose", (route) => {
      chosen++;
      return route.fulfill({ json: { choice: { id: 1, chosen: "dispatch", recommended: "dispatch", accepted: true },
        event: { id: 7, item_id: 21, stage: "field", state: "open" } } });
    });
    await page.goto(`${url}/#/cases/21`);
    const waiting = page.getByLabel("Next step");
    await waiting.getByText(/With .*ops lead/i).waitFor();
    await page.waitForTimeout(800);  // the answers are kept
    await page.evaluate(() => { location.hash = "#/inbox"; });
    await page.getByRole("navigation", { name: "Show in my work" }).waitFor();
    await page.evaluate(() => { location.hash = "#/cases/21"; });
    await page.getByLabel("Options").getByRole("button", { name: "Dispatch now", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Dispatched to the operator queue" }).waitFor();
    // the new owner, without a reload, well before the held trend would have let the page change (ten seconds)
    await waiting.getByText(/With .*operator/i).waitFor({ timeout: 3000 });
    assert.equal(chosen, 1, "the dispatch went once: only reads repeat");
    assert.deepEqual(errors, []);
  });

  test(`P5.28d a case draws without waiting for its evidence, and an entity's name never shows as its id (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => {
      window.__sawId = false;
      new MutationObserver(() => { if (document.body?.textContent?.includes("fz-tag-c8bb45ec62bf")) window.__sawId = true; })
        .observe(document, { subtree: true, childList: true, characterData: true });
    });
    let answered = false, askedEarly = false, aroundDone = false;
    await page.route("**/work/items/21", (route) => { answered = true;
      return route.fulfill({ json: queueCase("ops_lead", { subjects: ["fz-tag-c8bb45ec62bf"] }) }); });
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions({ applies: false, why_not: "desk work", options: [] }) }));
    await page.route("**/work/items/21/around", (route) => {
      if (!answered) askedEarly = true;
      setTimeout(() => { aroundDone = true; route.fulfill({ json: [] }).catch(() => {}); }, 3000);
    });
    await page.route("**/entities/names**", (route) => setTimeout(() => route.fulfill({ json: {
      "fz-tag-c8bb45ec62bf": { label: "40-V-2002", description: "Test separator" } } }).catch(() => {}), 800));
    await page.goto(`${url}/#/cases/21`);
    await page.getByRole("heading", { name: "V-2002 level glass cracked, isolated it" }).waitFor();
    await page.getByLabel("Next step").waitFor();
    assert.equal(aroundDone, false, "the case drew before its trend answered");
    assert.equal(askedEarly, false, "the trend is asked once the case has drawn, not ahead of it");
    await page.locator("main").getByRole("link", { name: "40-V-2002" }).first().waitFor();
    assert.equal(await page.evaluate(() => window.__sawId), false, "the raw id never showed before its name");
    assert.deepEqual(errors, []);
  });

  test(`P5.28d My work's chips are the server's counts, and To dispatch opens those cases (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
    const inbox = { person: "ann", roles: ["ops_lead"], mine: [], queue: [{ ...homeRow(2), bulk: [] }, { ...homeRow(3), bulk: [] }],
      counts: { mine: { total: 0, overdue: 0 }, queue: { total: 2, overdue: 0 } } };
    await page.route("**/work/inbox?*", (route) => route.fulfill({ json: inbox }));
    await page.route("**/work/counts?*", (route) => route.fulfill({ json: workCounts({ dispatch: 4, desk: 5 },
      { total: 9, overdue: 0, to_dispatch: 4, my_work: 5, assigned: 2, unclaimed: 3 }) }));
    await page.goto(`${url}/#/inbox`);
    const chips = page.getByRole("navigation", { name: "Show in my work" });
    await chips.getByRole("button", { name: "All 5" }).waitFor();
    // Assigned and Unclaimed add up to All; with To dispatch they make the Work badge (9)
    await chips.getByRole("button", { name: "Assigned to you 2" }).waitFor();
    await chips.getByRole("button", { name: "Unclaimed in your roles 3" }).waitFor();
    const toDispatch = chips.getByRole("link", { name: "To dispatch 4" });
    assert.equal(await toDispatch.getAttribute("href"), "#/list?stage=dispatch");
    await toDispatch.click();
    await page.waitForURL(/#\/list\?stage=dispatch$/);
    assert.deepEqual(errors, []);
  });
}

// ---- P5.28f (#1394): phone and iPad snags ---------------------------------------------------------------------------

const PHONE_IPAD = [["phone", { width: 390, height: 844 }], ["iPad portrait", { width: 834, height: 1194 }]];
for (const [size, viewport] of PHONE_IPAD) {
  test(`P5.28f the Close link lands on the close-out form, clear of the top bar (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    // a long message above Waiting on: the form starts below the first screen
    const said = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: the transmitter was checked and read zero against the local gauge.`).join(" ");
    await page.route("**/work/items/21", (route) => route.fulfill({ json: queueCase("ops_lead", { payload: { exception_id: 7,
      message: { id: "MSG-1", channel: "email", channel_label: "IOC mailbox", sender: "Tunde", subject: null, text: said,
        received_at: "2026-11-25T06:00" } } }) }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions({ applies: false, stage: "back",
      why_not: "the field reported it done: close it out", options: [] }) }));
    await page.route("**/work/items/21/closeout", (route) => route.fulfill({ json: { item_id: 21, record: null, repeats: [],
      vocabulary: { dispositions: { real: "A real problem", false_alarm: "False alarm" }, outcomes: { fixed: "Fixed" },
        failure_modes: {}, mechanisms: {}, causes: {}, activities: {} }, suggestion: { from: "words" } } }));
    await page.goto(`${url}/#/cases/21?close=1`);
    const form = page.locator(".closeout-form");
    await form.getByLabel("What it was").waitFor();
    await page.waitForTimeout(300);
    const bar = await page.locator(".topbar").boundingBox();
    const box = await form.boundingBox();
    const field = await form.getByLabel("What it was").boundingBox();
    assert.ok(box && field && box.y >= (bar ? bar.y + bar.height : 0) - 1 && field.y + field.height <= viewport.height,
      `the form is in view under the top bar (${box?.y}, bar ends ${bar ? bar.y + bar.height : 0}, field ${field?.y})`);
    assert.deepEqual(errors, []);
  });

  test(`P5.28f a row's Send says what it needs instead of greying out, and every Send names roles the same way (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    const exc = { id: 6, type: "sap_notification", key: "k6", source: "sap", state: "open", priority: 0.6, value_usd: null,
      subjects: [], unmatched: [], case_state: null, role: null, raised_count: 1, first_seen: "2026-11-25T06:00:00Z",
      last_seen: "2026-11-25T07:00:00Z", item_id: null, assignee: null, title: "365-day preventive maintenance, ST2 test separator", evidence: {} };
    const sent = [];
    await page.route("**/cases?*", (route) => route.fulfill({ json: { total: 1, labels: {}, facets: {},
      rows: [{ ...exc, uid: "e6", exception_id: 6, kind: "sap_notification", kind_label: "SAP notification", stage: "dispatch",
        holder: null, queue: null, due_at: null, overdue: false, opened: exc.first_seen, updated: exc.last_seen,
        facility: "none", area: "none", asset: "none" }] } }));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ops_lead"] },
      { name: "pat", roles: ["maintenance_planner"], holding: 2 }] }));
    await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "operator", kind: "person", members: [] }] }));
    await page.route("**/exceptions/6/readiness*", (route) => route.fulfill({ json: { ready: true, blockers: [], checks: [], warnings: [] } }));
    await page.route("**/exceptions/6/dispatch", (route) => { sent.push(route.request().postDataJSON()); return route.fulfill({ json: exc }); });
    await page.goto(`${url}/#/list?stage=dispatch`);
    await page.getByRole("button", { name: "Send to", exact: true }).click();
    const picker = page.getByLabel("Dispatch to");
    await picker.getByRole("option", { name: "pat (maintenance planner) · holds 2" }).waitFor({ state: "attached" });
    await picker.selectOption("pat");
    const send = page.locator(".dispatch-controls").getByRole("button", { name: "Send", exact: true });
    assert.equal(await send.isDisabled(), false, "no greyed Send with a reason only a hover shows");
    assert.equal(await send.getAttribute("title"), null);
    await send.click();
    await page.getByText("Say what to check or do first: they see it on their job.").waitFor();
    assert.equal(sent.length, 0, "nothing goes without what to do");
    await page.getByLabel("What to do").fill("Book the 365-day PM");
    await send.click();
    await expectReports(sent, 1);
    assert.equal(sent[0].to, "pat");
    assert.deepEqual(errors, []);
  });
}

for (const [size, viewport] of PHONE_DESK) {
  test(`P5.28f a case opened from My work lights My work, from the List the List (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
    await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "ann", roles: ["ops_lead"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
    await page.route("**/work/items/21", (route) => route.fulfill({ json: queueCase("ops_lead") }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions({ applies: false, why_not: "desk work", options: [] }) }));
    const tabs = page.getByRole("navigation", { name: "Work pages" });
    const lit = () => tabs.locator("[aria-current=page]").innerText();
    await page.goto(`${url}/#/inbox`);
    await page.getByRole("navigation", { name: "Show in my work" }).waitFor();
    await page.evaluate(() => { location.hash = "#/cases/21"; });
    await page.getByLabel("Next step").waitFor();
    assert.equal(await lit(), "My work");
    await page.evaluate(() => { location.hash = "#/list"; });
    await page.getByRole("heading", { name: "All work" }).waitFor();
    await page.evaluate(() => { location.hash = "#/cases/21"; });
    await page.getByLabel("Next step").waitFor();
    assert.equal(await lit(), "List");
  });
}

test("P5.28f the field's box on a job reads Note on this job, apart from the Note to the IOC at the top (390)", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "sam"));
  const job = { id: 7, type: "leak", key: "k", title: "Leak at P-101", source: "walk", state: "open", first_seen: "2026-11-12T05:00:00Z",
    last_seen: "2026-11-12T05:00:00Z", joined_to: null, subjects: [], label: "Leak", finding: FINDINGS.scada_alarm, priority: null,
    unmatched: [], item_id: 7, case_state: "open", assignee: "sam", role: null, raised_count: 1, due: null, task_id: null,
    task_name: null, assets: [], checklist: [], sources: [], history: [], field: [], queued: false,
    sent: { reason: "Look at the gland", by: "ines", at: "2026-11-12T05:10:00Z" } };
  await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "sam", roles: ["operator"], mine: [], queue: [],
    counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
  await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "sam", jobs: [job], coming_up: [] } }));
  await page.goto(`${url}/#/inbox`);
  await page.getByLabel("Note on this job").waitFor();
  await page.getByRole("textbox", { name: "Note to the IOC" }).waitFor();
  assert.equal(await page.getByText("Note for the IOC").count(), 0);
});

test("P5.28f on a phone the List card's attention stripe has room before its title (390)", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ivy"));
  const exc = { id: 6, type: "machine_health", key: "k6", source: "screen", state: "open", priority: 0.6, value_usd: null,
    subjects: [], unmatched: [], case_state: "open", role: "ops_lead", raised_count: 1, first_seen: "2026-11-25T06:00:00Z",
    last_seen: "2026-11-25T07:00:00Z", item_id: 16, assignee: null, title: "The flare meter has read zero since 05:00",
    evidence: { field: [{ status: "could_not_do", by: "alex", at: "2026-11-25T22:16:00Z", note: "No access, scaffold down" }] } };
  await page.route("**/cases?*", (route) => route.fulfill({ json: { total: 1, labels: {}, facets: {},
    rows: [{ ...exc, uid: "e6", exception_id: 6, kind: "machine_health", kind_label: "Machine health", stage: "back",
      holder: "role:ops_lead", queue: "ops_lead", due_at: null, overdue: false, opened: exc.first_seen, updated: exc.last_seen,
      facility: "none", area: "none", asset: "none" }] } }));
  await page.goto(`${url}/#/list?stage=back`);
  const row = page.locator("tr.work-row.attention");
  const title = row.locator(".work-card-title a");
  await title.waitFor();
  const [r, t] = [await row.boundingBox(), await title.boundingBox()];
  assert.ok(r && t && t.x - r.x >= 8, `the title starts ${t && r ? t.x - r.x : "?"} px from the stripe`);
});

// ---- P5.29d (#1403): pages follow every action -----------------------------------------------------------------------
// On the live one-CPU server every view read again after an action, the case's own read last, and Waiting on still said
// "With ops lead queue" seconds after "Dispatched to kai". Here the reads made after the action never answer: what the
// page shows next can only come from the action's own answer.

const never = () => new Promise(() => {});
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.29d after Choose who, Waiting on names who has it with the confirmation (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    let chosen = 0;
    const sent = queueCase("operator");
    sent.processes[0].open[0] = { ...sent.processes[0].open[0], id: 51, name: "Field check", element: "field_check", assignee: "sam" };
    await page.route("**/work/items/21", (route) => (chosen ? never() : route.fulfill({ json: queueCase("ops_lead") })));
    await page.route("**/work/items/21/options", (route) => (chosen ? never() : route.fulfill({ json: caseOptions() })));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ops_lead"] },
      { name: "sam", roles: ["operator"], holding: 1 }] }));
    await page.route("**/exceptions/7/options/choose", (route) => { chosen++;
      return route.fulfill({ json: { choice: { id: 1, chosen: "dispatch", recommended: "dispatch", accepted: true },
        event: { id: 7, item_id: 21, stage: "field", state: "open" }, item: sent } }); });
    await page.goto(`${url}/#/cases/21`);
    const waiting = page.getByLabel("Next step");
    await waiting.getByText(/With .*ops lead/i).waitFor();
    const opts = page.getByLabel("Options");
    await opts.getByRole("button", { name: "Choose who…" }).click();
    await opts.getByLabel("Send to").selectOption("sam");
    await opts.getByRole("button", { name: "Dispatch now", exact: true }).last().click();
    await page.getByRole("status").filter({ hasText: "Dispatched to sam" }).waitFor();
    await waiting.getByText("Field check").waitFor({ timeout: 1500 });
    await waiting.getByText(/with sam/i).waitFor({ timeout: 500 });
    assert.equal(await waiting.getByText(/ops lead/i).count(), 0, "the old owner is gone");
    assert.equal(chosen, 1);
    assert.deepEqual(errors, []);
  });

  test(`P5.29d Send to someone else says where it went, and Waiting on shows them at once (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    // a message case still at To dispatch: no step, nobody holds it (1203)
    const waitingCase = { id: 1203, title: "Lube oil console has a small oil puddle under the filter", type: "message_report",
      state: "open", subjects: [], created_by: "messages", created_at: "2026-11-25T16:30:00Z", events: [], processes: [],
      assignee: null, role: null, payload: { exception_id: 77 } };
    let sends = 0;
    await page.route("**/work/items/1203", (route) => (sends ? never() : route.fulfill({ json: waitingCase })));
    await page.route("**/work/items/1203/options", (route) => (sends ? never()
      : route.fulfill({ json: { applies: false, why_not: "x", exception_id: 77, options: [] } })));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ops_lead"] },
      { name: "pat", roles: ["maintenance_planner"] }] }));
    await page.route("**/work/roles/catalog", (route) => route.fulfill({ json: [{ name: "maintenance_planner", kind: "person" }] }));
    await page.route("**/work/items/1203/reassign", (route) => { sends++;
      return route.fulfill({ json: { item_id: 1203, to: "role:maintenance_planner",
        item: { ...waitingCase, role: "maintenance_planner" } } }); });
    await page.goto(`${url}/#/cases/1203`);
    const next = page.getByLabel("Next step");
    await next.getByText("No step is open").waitFor();
    await page.getByRole("button", { name: "Send to someone else" }).click();
    await page.locator(".case-actions select").selectOption("role:maintenance_planner");
    await page.locator(".case-actions").getByRole("button", { name: "Send", exact: true }).click();
    await page.locator(".case-actions").getByRole("status").filter({ hasText: "Sent to maintenance planner queue." }).waitFor();
    // a case without a step is held by its queue: that is who it waits on
    await next.getByText("With maintenance planner queue").waitFor({ timeout: 1500 });
    assert.equal(await next.getByText("No step is open").count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });

  test(`P5.29d after Use it, the case is about the new entity by name at once (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ana", roles: ["data_steward"] }] }));
    let changed = 0;
    const item = (about) => ({ id: 1156, title: "Export pump is making a grinding noise", type: "message_report", state: "open",
      subjects: about, created_by: "messages", created_at: "2026-11-25T16:30:00Z", events: [], processes: [],
      payload: { exception_id: 77, message: { id: "MSG-0019", channel: "phone", channel_label: "Field note", sender: "Ada Nwosu",
        subject: null, text: "Export pump is making a grinding noise at the coupling end.", received_at: "2026-11-25T10:00" } } });
    await page.route("**/work/items/1156", (route) => (changed ? never() : route.fulfill({ json: item(["fz-tag-p1001a"]) })));
    await page.route("**/work/items/1156/options", (route) => route.fulfill({ json: { applies: false, why_not: "x", exception_id: 77, options: [] } }));
    await page.route("**/entities/names**", (route) => route.fulfill({ json: {
      "fz-tag-p1001a": { label: "10-P-1001A", description: "Oil export pump A" },
      "fz-tag-p1001b": { label: "10-P-1001B", description: "Oil export pump B" } } }));
    await page.route("**/entities?*", (route) => route.fulfill({ json: { total: 1, hits: [{ fuzer_id: "fz-tag-p1001b", kind: "tag",
      label: "10-P-1001B", description: "Oil export pump B", parent_label: "OKAN-10" }] } }));
    await page.route("**/exceptions/77/message/entities", (route) => { changed++;
      return route.fulfill({ json: { case: 1156, about: [{ fuzer_id: "fz-tag-p1001b", label: "10-P-1001B" }],
        item: item(["fz-tag-p1001b"]) } }); });
    await page.goto(`${url}/#/cases/1156`);
    const head = page.locator(".case-head");
    await head.getByRole("link", { name: "10-P-1001A" }).waitFor();
    const card = page.locator(".case-message");
    await card.getByRole("button", { name: "Change the entity…" }).click();
    await card.getByLabel("Search the register").fill("10-P-1001B");
    await card.getByRole("button", { name: "Search", exact: true }).click();
    await card.getByText(/^10-P-1001B/).waitFor();
    await card.getByRole("button", { name: "Use it" }).click();
    await head.getByRole("link", { name: "10-P-1001B" }).waitFor({ timeout: 1500 });
    assert.equal(await head.getByRole("link", { name: "10-P-1001A" }).count(), 0);
    assert.deepEqual(errors, []);
  });

  test(`P5.29d On site shows as said once it is answered, before My work reads again (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "fred"));
    const finding = { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
      end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null };
    const job = { type: "upset", source: "scada", state: "open", priority: null, value_usd: null, subjects: [], unmatched: [],
      raised_count: 1, first_seen: "2026-11-25T06:00:00Z", last_seen: "2026-11-25T06:00:00Z", evidence: {}, finding, history: [],
      label: "Upset", role: "operator", assets: [], id: 30, key: "m", title: "Outlet gauge reads high on 20-E-2150A", item_id: 50,
      assignee: "fred", queued: false, sent: { by: "riley", at: "2026-11-25T07:00:00Z", reason: "Read the local gauge" }, field: [] };
    let reported = 0;
    await page.route("**/exceptions/field?*", (route) => (reported ? never()
      : route.fulfill({ json: { person: "fred", coming_up: [], jobs: [job] } })));
    await page.route("**/exceptions/30/report", (route) => { reported++; return route.fulfill({ json: job }); });
    await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "fred", roles: ["operator"], mine: [], queue: [],
      counts: { mine: { total: 0 }, queue: { total: 0 } } } }));
    await page.goto(`${url}/#/inbox`);
    const card = page.locator(".field-job", { hasText: "Outlet gauge reads high" });
    await card.getByRole("button", { name: "On site", exact: true }).click();
    await card.getByRole("button", { name: "On site ✓" }).waitFor({ timeout: 1500 });
    assert.equal(reported, 1);
    assert.deepEqual(errors, []);
  });
}

// ---- P5.21 (#1416): a plan change on its case ------------------------------------------------------------------------
const planSource = (id) => ({ id, type: "plan_change", key: "plan_change:machine_trip:7", title: "Plan change to review",
  source: "replan", state: "open", value_usd: null, first_seen: "2026-11-20T00:00:00Z", last_seen: "2026-11-20T00:00:00Z",
  joined_to: null, subjects: ["20-K-2200B"], label: "Plan change to review",
  finding: { detector: "replan.plan_change", origin: "deterministic", origin_label: "Worked out by", method: null, standard: null,
    start: null, end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null } });
const planMove = (start, end, because) => ({ item_id: 301, title: "Compressor valve inspection", code: null, project: null,
  kind: "pm", crew: "MECH", case: 41, order: "50000303", released: false,
  before: { start: "2026-11-20T08:00:00Z", end: "2026-11-20T16:00:00Z" }, after: { start, end }, hours: 24, because });
const planChangeOf = (constraints, move) => ({ exception_id: 12, key: "plan_change:machine_trip:7", say: "20-K-2200B tripped",
  constraint: "no work that needs it running until 21 Nov 08:00", start: "2026-11-20T08:00:00Z", until: "2026-11-21T08:00:00Z",
  cause_case: 7, case: 40, picks: {}, history: [], changed: [], reverted_by: null, reverted_at: null, open: true,
  forms: ["keep <job> on 12 Apr", "no <crew or resource> work before 10 Apr", "crew <crew> max 4"], constraints,
  proposal: { moves: [move], schedules: [], basis: "Fuzer's levelling and constraint check on the plan as it stands",
    pull_forward: [{ item_id: 302, title: "Seal oil filter change", start: "2026-11-24T08:00:00Z", end: "2026-11-24T12:00:00Z",
      order: "50000310", because: "needs 20-K-2200B stopped, and it is stopped until 21 Nov 08:00" }],
    kpis: { before: { finish: "2026-11-27T16:00:00Z", deferred_oil: 120, deferred_unit: "bbl", overloads: 0 },
      after: { finish: "2026-11-28T16:00:00Z", deferred_oil: 120, deferred_unit: "bbl", overloads: 1 },
      start: "2026-11-20T00:00:00Z", days: 14 } } });
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.21b a plan change shows each move before and after with why, and a typed constraint works it out again (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    const item = { ...demoTask.item, id: 40, title: "Plan change to review", type: "plan_change", state: "open", closed_at: null,
      processes: [], events: [], sources: [planSource(12)] };
    await page.route("**/work/items/40", (route) => route.fulfill({ json: item }));
    let current = planChangeOf([], planMove("2026-11-21T08:00:00Z", "2026-11-21T16:00:00Z",
      "20-K-2200B tripped: no work that needs it running until 21 Nov 08:00"));
    const typed = [];
    await page.route("**/plan/changes/12", (route) => route.fulfill({ json: current }));
    await page.route("**/plan/changes/12/constraints", (route) => {
      const body = route.request().postDataJSON();
      typed.push(body);
      if (body.text === "move it somewhere") return route.fulfill({ status: 400,
        json: { detail: "Write a constraint as one of: keep <job> on 12 Apr; no <crew or resource> work before 10 Apr; crew <crew> max 4" } });
      current = planChangeOf([{ text: body.text, form: "max" }],
        planMove("2026-11-22T08:00:00Z", "2026-11-22T16:00:00Z", "crew MECH max 1"));
      return route.fulfill({ json: current });
    });
    await page.goto(`${url}/#/cases/40`);
    const card = page.locator(".replan");
    await card.getByText("20-K-2200B tripped: no work that needs it running until 21 Nov 08:00.", { exact: true }).waitFor();
    const kpis = card.getByRole("table", { name: "Before and after" });
    await kpis.getByText("Deferred oil").waitFor();
    const moves = card.getByRole("list", { name: "Moves" });
    await moves.getByRole("link", { name: "Compressor valve inspection" }).waitFor();
    await moves.getByText(/20-K-2200B tripped: no work that needs it running/).waitFor();
    assert.equal(await moves.locator(".replan-before").count(), 1);
    assert.equal(await moves.locator(".replan-after").count(), 1);
    await card.getByText("Seal oil filter change", { exact: false }).waitFor();
    // a phrase Fuzer does not read says which forms it does
    await card.getByLabel("Constraint").fill("move it somewhere");
    await card.getByRole("button", { name: "Work it out again" }).click();
    await card.getByText("Write a constraint as one of", { exact: false }).first().waitFor();
    await card.getByLabel("Constraint").fill("crew MECH max 1");
    await card.getByRole("button", { name: "Work it out again" }).click();
    await card.getByRole("list", { name: "Constraints typed" }).getByText("crew MECH max 1").waitFor();
    await moves.getByText(/: crew MECH max 1$/).waitFor();
    assert.equal(typed.at(-1).by, "pat");
    assert.equal(await card.getByRole("button", { name: "Remove" }).count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.21c Approve moves the plan, links SAP's change waiting for the planner, and a notice is edited and sent (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    const item = { ...demoTask.item, id: 40, title: "Plan change to review", type: "plan_change", state: "open", closed_at: null,
      processes: [], events: [], sources: [planSource(12)] };
    await page.route("**/work/items/40", (route) => route.fulfill({ json: item }));
    const open = { ...planChangeOf([], planMove("2026-11-21T08:00:00Z", "2026-11-21T16:00:00Z",
      "20-K-2200B tripped: no work that needs it running until 21 Nov 08:00")), state: "open", approved_by: null,
      approved_at: null, writebacks: [], notices: [] };
    const notice = { n: 0, audience: "field", to: "sam", name: "sam", jobs: [301], sent_by: null, sent_at: null,
      text: "20-K-2200B tripped. Your job moved: 50000303 from Fri 20 Nov 08:00 to Sat 21 Nov 08:00." };
    const approved = { ...open, open: false, state: "approved", approved_by: "pat", approved_at: "2026-11-20T09:00:00Z",
      writebacks: [{ id: 21, record: "50000303", state: "awaiting_approval", item_id: 55, approver_role: "maintenance_planner" }],
      notices: [notice] };
    let current = open;
    const calls = [];
    await page.route("**/plan/changes/12", (route) => route.fulfill({ json: current }));
    await page.route("**/plan/changes/12/approve", (route) => {
      calls.push(["approve", route.request().postDataJSON()]);
      current = approved;
      return route.fulfill({ json: current });
    });
    await page.route("**/plan/changes/12/notices/0/send", (route) => {
      const body = route.request().postDataJSON();
      calls.push(["send", body]);
      current = { ...approved, notices: [{ ...notice, text: body.text, sent_by: body.by, sent_at: "2026-11-20T09:05:00Z" }] };
      return route.fulfill({ json: current });
    });
    await page.goto(`${url}/#/cases/40`);
    const card = page.locator(".replan");
    await card.getByRole("button", { name: "Approve" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Approve", exact: true }).click();
    await card.getByText("Approved by", { exact: false }).waitFor();
    assert.deepEqual(calls[0], ["approve", { by: "pat" }]);
    const sap = card.getByRole("list", { name: "SAP changes" });
    assert.equal(await sap.getByRole("link", { name: "SAP order 50000303" }).getAttribute("href"), "#/cases/55");
    await sap.getByText("awaiting approval", { exact: false }).waitFor();
    // once approved there is nothing more to work out
    assert.equal(await card.getByLabel("Constraint").count(), 0);
    assert.equal(await card.getByRole("button", { name: "Approve" }).count(), 0);
    const text = card.getByLabel("Notice to sam");
    await text.fill("20-K-2200B tripped: your PM moves to Saturday 08:00.");
    await card.getByRole("button", { name: "Send" }).click();
    await card.getByText("sent by", { exact: false }).waitFor();
    assert.deepEqual(calls[1], ["send", { by: "pat", text: "20-K-2200B tripped: your PM moves to Saturday 08:00." }]);
    assert.equal(await text.isDisabled(), true);
    assert.equal(await card.getByRole("button", { name: "Send" }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });

  test(`P5.21c a field operator reads why a planned job moved, on Coming up and on the job (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "sam"));
    const start = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const planned = { id: 301, kind: "maintenance", title: "Preventive maintenance 2nd stage compressor", source: "sap",
      source_key: "50000303", subjects: [], area_id: null, area_label: null, start_at: start,
      end_at: new Date(Date.parse(start) + 8 * 3_600_000).toISOString(), status: "scheduled", crew: "sam", crew_hours: null,
      needs_shutdown: false, deferment_usd: null, exception_id: null, notes: null, clashes: [], assets: [],
      moved_because: "20-K-2200B tripped" };
    const job = { id: 7, type: "leak", key: "walk-9", title: "Compressor valve inspection", source: "sap", state: "open",
      priority: null, value_usd: null, subjects: [], unmatched: [], item_id: 31, case_state: "open", assignee: "sam", role: null,
      raised_count: 1, first_seen: "2026-11-08T06:00:00Z", last_seen: "2026-11-08T07:00:00Z", label: "Leak", due: null,
      task_id: null, task_name: null, assets: [], history: [], field: [], queued: false, sent: null, sources: [],
      moved_because: "20-K-2200B tripped",
      finding: { detector: "test", origin: "external", origin_label: "Reported by", method: null, standard: null, start: null,
        end: null, confidence: null, items: [], checks: [], subjects: [], value_usd: null } };
    await page.route("**/exceptions/field?*", (route) => route.fulfill({ json: { person: "sam", jobs: [job], coming_up: [planned] } }));
    await page.goto(`${url}/#/inbox`);
    const coming = page.locator(".field-coming");
    await coming.getByText("Preventive maintenance 2nd stage compressor", { exact: false }).waitFor();
    await coming.getByText("Moved because 20-K-2200B tripped", { exact: true }).waitFor();
    await page.locator(".field-job", { hasText: "Compressor valve inspection" })
      .getByText("Moved because 20-K-2200B tripped", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// ---- P5.23a (#1420): a rule typed in words on Plan marks the jobs breaking it -----------------------------------------
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.23a a rule typed in words is said back, marks the tiles breaking it, and switches off (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    const hour = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
    const base = { source: "schedule", area_id: "fz-area-0123456789ab", area_label: "GGCP", crew: null, crew_hours: null, deferment_usd: null,
      notes: null, status: "proposed", needs_shutdown: false, clashes: [], parts_short: [], exception_id: null, subjects: [], assets: [],
      over_capacity: [] };
    const late = { rule: 1, rule_say: "A0130 done by Wed 15 Apr 00:00", say: "finishes Thu 16 Apr 06:00, after Wed 15 Apr 00:00" };
    const rule = { id: 1, text: "A0130 done by 14 Apr", form: "deadline", say: late.rule_say, on: true, created_by: "pat",
      created_at: hour(0), breaks: [{ item_id: 47, title: "Box up, align and couple 20-K-2200B", code: "A0130", start: hour(2),
        end: hour(20), say: late.say }] };
    let on = false, rules = [];
    const items = () => [
      { ...base, id: 47, kind: "turnaround", code: "A0130", title: "Box up, align and couple 20-K-2200B", start_at: hour(2), end_at: hour(20),
        breaks: on ? [late] : [] },
      { ...base, id: 45, kind: "turnaround", code: "A0110", title: "Replace 20-K-2200B bearings", start_at: hour(1), end_at: hour(10), breaks: [] },
    ];
    const asked = [], sent = [];
    await page.route("**/plan?*", (route) => { asked.push(Object.fromEntries(new URL(route.request().url()).searchParams)); return route.fulfill({ json: items() }); });
    await page.route("**/plan/rules", (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: rules });
      const body = route.request().postDataJSON();
      sent.push(body);
      if (body.text === "keep the fitters happy") return route.fulfill({ status: 400,
        json: { detail: "Write a rule as one of: <job> done by 15 Apr; no job longer than 36 h; at least 12 h between jobs on <crew>; no overlap on <resource>; <job> before <job>" } });
      on = true; rules = [rule];
      return route.fulfill({ json: rules });
    });
    await page.route("**/plan/rules/1", (route) => {
      const body = route.request().postDataJSON();
      sent.push(body);
      on = body.on; rules = [{ ...rule, on, breaks: on ? rule.breaks : [] }];
      return route.fulfill({ json: rules });
    });
    await page.goto(`${url}/#/plan`);
    await page.getByRole("heading", { name: "GGCP", exact: true }).waitFor();
    assert.equal(asked.at(-1).rules, "true", "Plan asks for the rules each job breaks");
    const card = page.locator(".plan-rules");
    await card.getByLabel("Rule").fill("keep the fitters happy");
    await card.getByRole("button", { name: "Add rule" }).click();
    await card.getByText("Write a rule as one of", { exact: false }).waitFor();
    await card.getByLabel("Rule").fill("A0130 done by 14 Apr");
    await card.getByRole("button", { name: "Add rule" }).click();
    // said back as read, with the job breaking it, and the job's tile marked on the plan
    const list = card.getByRole("list", { name: "Rules" });
    await list.getByRole("checkbox", { name: "A0130 done by Wed 15 Apr 00:00" }).waitFor();
    await list.getByText("deadline", { exact: true }).waitFor();
    await card.getByRole("link", { name: "Box up, align and couple 20-K-2200B" }).waitFor();
    assert.deepEqual(sent.at(-1), { by: "pat", text: "A0130 done by 14 Apr" });
    const job = page.getByRole("button", { name: /Box up, align and couple 20-K-2200B/ });
    await job.getByText("breaks a rule", { exact: true }).waitFor();
    assert.equal(await page.locator("#plan-item-47 .plan-bar.breaks").count(), 1);
    assert.equal(await page.locator("#plan-item-45 .plan-bar.breaks").count(), 0);
    await page.locator(".ui-badge", { hasText: "1 breaking a rule" }).first().waitFor();
    await job.click();
    await page.locator(".plan-detail").getByText(`${late.rule_say}: ${late.say}.`, { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    // switched off, it stays said back and marks nothing
    await list.getByRole("checkbox", { name: "A0130 done by Wed 15 Apr 00:00" }).click();
    await page.locator("#plan-item-47 .plan-bar:not(.breaks)").waitFor();
    assert.deepEqual(sent.at(-1), { by: "pat", on: false });
    assert.equal(await job.getByText("breaks a rule", { exact: true }).count(), 0);
    assert.equal(await list.getByRole("checkbox", { name: "A0130 done by Wed 15 Apr 00:00" }).isChecked(), false);
    assert.deepEqual(errors, []);
  });
}

// ---- P5.23b (#1421): auto-assign proposes a crew for each field job with none, as a plan change to review ----------
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.23b Auto-assign on Plan proposes crews as a plan change, the planner picks one, and approves (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    const line = (item_id, title, kind, crew, name, because, extra = {}) => ({ item_id, title, kind, start: "2025-10-15T00:00:00Z",
      end: "2025-10-16T00:00:00Z", case: null, order: null, crew, name, people: 1, because, breaks: [], picked: false, ...extra });
    const ndt = line(89, "Statutory internal inspection, 2nd stage suction scrubber", "inspection", "NDT",
      "Inspection and NDT technicians", "does inspection work");
    const left = line(124, "Statutory internal inspection, 1st stage suction scrubber", "inspection", null, null,
      "no crew has room: no two jobs on Inspection and NDT technicians at the same time: at the same time as “Statutory internal inspection, 2nd stage suction scrubber”");
    const sap = line(22, "Preventive maintenance ST1 production separator", "maintenance", "MECH", "Mechanical fitters",
      "does SAP work center MECH's orders", { order: "50000276" });
    const change = (assign, extra = {}) => ({ exception_id: 14, key: "auto_assign:20251001", say: "Field jobs with no crew",
      constraint: "a crew proposed for each, Wed 01 Oct to Mon 20 Oct", start: "2025-10-01T00:00:00Z", until: "2025-10-20T00:00:00Z",
      cause_case: null, case: 42, picks: {}, history: [], changed: [], reverted_by: null, reverted_at: null, open: true, forms: [], constraints: [], state: "open", approved_by: null, approved_at: null,
      writebacks: [], notices: [], proposal: { assign, moves: [], schedules: [], pull_forward: [], basis: "the crew of each job's SAP work center" },
      ...extra });
    let current = change([sap, ndt, left]);
    const calls = [];
    await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
    await page.route("**/plan/auto-assign", (route) => { calls.push(["ask", route.request().postDataJSON()]); return route.fulfill({ json: current }); });
    const item = { ...demoTask.item, id: 42, title: "Crews for 2 of 3 field jobs", type: "plan_change", state: "open", closed_at: null,
      processes: [], events: [], sources: [{ ...planSource(14), key: "plan_change:auto_assign:20251001" }] };
    await page.route("**/work/items/42", (route) => route.fulfill({ json: item }));
    await page.route("**/plan/changes/14", (route) => route.fulfill({ json: current }));
    await page.route("**/plan/resources", (route) => route.fulfill({ json: [
      { code: "MECH", name: "Mechanical fitters", kind: "crew", capacity: 6, counts: [] },
      { code: "NDT", name: "Inspection and NDT technicians", kind: "crew", capacity: 2, counts: [] },
      { code: "CRANE", name: "Platform crane", kind: "crane", capacity: 1, counts: [] }] }));
    await page.route("**/plan/changes/14/assign/124", (route) => {
      const body = route.request().postDataJSON();
      calls.push(["pick", body]);
      current = change([sap, ndt, body.crew === "NDT"
        ? { ...left, crew: "NDT", name: "Inspection and NDT technicians", because: "picked by the planner", picked: true,
            breaks: ["no two jobs on Inspection and NDT technicians at the same time: Statutory internal inspection, 1st stage suction scrubber at the same time as “Statutory internal inspection, 2nd stage suction scrubber”"] }
        : { ...left, crew: body.crew, name: "Mechanical fitters", because: "picked by the planner", picked: true }]);
      return route.fulfill({ json: current });
    });
    await page.route("**/plan/changes/14/approve", (route) => {
      calls.push(["approve", route.request().postDataJSON()]);
      current = { ...current, open: false, state: "approved", approved_by: "pat", approved_at: "2025-10-01T09:00:00Z" };
      return route.fulfill({ json: current });
    });
    await page.goto(`${url}/#/plan`);
    await page.getByRole("button", { name: "Auto-assign" }).click();
    await page.waitForURL(/#\/cases\/42$/);
    assert.equal(calls[0][0], "ask");
    assert.equal(calls[0][1].by, "pat");
    assert.ok(calls[0][1].start, "from the day Plan shows");
    assert.equal(calls[0][1].end, undefined, "a day shown: Fuzer looks twelve weeks ahead (tour G, G10)");
    const card = page.locator(".replan");
    const table = card.getByRole("table", { name: "Crews proposed" });
    await table.getByText("does SAP work center MECH's orders").waitFor();
    await table.getByText(/^no crew has room: no two jobs on Inspection and NDT technicians/).waitFor();
    assert.equal(await table.getByLabel("Crew for Statutory internal inspection, 2nd stage suction scrubber").inputValue(), "NDT");
    // a pick that breaks a rule says what it breaks
    const pick = table.getByLabel("Crew for Statutory internal inspection, 1st stage suction scrubber");
    await pick.selectOption("NDT");
    await table.getByText(/^breaks no two jobs on Inspection and NDT technicians at the same time: Statutory/).waitFor();
    assert.deepEqual(calls.at(-1), ["pick", { by: "pat", crew: "NDT" }]);
    await pick.selectOption("MECH");
    await table.getByText("breaks", { exact: true }).waitFor({ state: "detached" });
    assert.deepEqual(calls.at(-1), ["pick", { by: "pat", crew: "MECH" }]);
    assert.equal(await pick.inputValue(), "MECH");
    await card.getByRole("button", { name: "Approve" }).click();
    await page.getByRole("dialog").getByText("Book these 3 jobs on the crews proposed?").waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Approve", exact: true }).click();
    await card.getByText("Approved by", { exact: false }).waitFor();
    assert.deepEqual(calls.at(-1), ["approve", { by: "pat" }]);
    assert.equal(await table.getByRole("combobox").count(), 0, "once approved the crews are no longer picked");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// ---- P5.23c (#1422): an agent's plan change lists what was done to it and what it changed, and Revert puts it back --
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.23c a plan change lists its history and what it changed, and Revert puts the plan back (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    const item = { ...demoTask.item, id: 40, title: "Plan change to review", type: "plan_change", state: "done", closed_at: null,
      processes: [], events: [], sources: [planSource(12)] };
    await page.route("**/work/items/40", (route) => route.fulfill({ json: item }));
    const history = [
      { at: "2026-11-20T08:05:00Z", by: "agent:planner", did: "Worked out: 1 planned job to move" },
      { at: "2026-11-20T09:00:00Z", by: "pat", did: "Approved: 1 job moved, 1 SAP change queued, 1 notice drafted" }];
    const changed = [{ what: "job", id: 301, title: "Compressor valve inspection", code: null, case: 41,
      fields: { start_at: ["2026-11-20T08:00:00Z", "2026-11-21T08:00:00Z"], end_at: ["2026-11-20T16:00:00Z", "2026-11-21T16:00:00Z"],
        moved_because: [null, "20-K-2200B tripped"] } },
      { what: "capacity", id: 9, resource: "MECH", name: "Mechanical fitters", title: "Plan change: crew MECH max 1",
        start: "2026-11-20T08:00:00Z", end: "2027-02-18T08:00:00Z", before: null, after: 1 }];
    const notice = { n: 0, audience: "field", to: "sam", name: "sam", jobs: [301], sent_by: null, sent_at: null,
      text: "20-K-2200B tripped. Your job moved." };
    const approved = { ...planChangeOf([], planMove("2026-11-21T08:00:00Z", "2026-11-21T16:00:00Z", "20-K-2200B tripped")),
      open: false, state: "approved", approved_by: "pat", approved_at: "2026-11-20T09:00:00Z", history, changed, notices: [notice],
      writebacks: [{ id: 21, record: "50000303", state: "awaiting_approval", item_id: 55, approver_role: "maintenance_planner" }] };
    let current = approved;
    const calls = [];
    await page.route("**/plan/changes/12", (route) => route.fulfill({ json: current }));
    await page.route("**/plan/changes/12/revert", (route) => {
      calls.push(route.request().postDataJSON());
      current = { ...approved, state: "reverted", reverted_by: "pat", reverted_at: "2026-11-20T10:00:00Z",
        writebacks: [{ ...approved.writebacks[0], state: "rejected" }],
        history: [...history, { at: "2026-11-20T10:00:00Z", by: "pat", did: "Reverted: 4 changes put back" }] };
      return route.fulfill({ json: current });
    });
    await page.goto(`${url}/#/cases/40`);
    const card = page.locator(".replan");
    const steps = card.getByRole("list", { name: "History" });
    await steps.getByText(/Worked out: 1 planned job to move/).waitFor();
    await steps.getByText(/Approved: 1 job moved/).waitFor();
    const table = card.getByRole("table", { name: "What it changed" });
    assert.equal(await table.getByRole("link", { name: "Compressor valve inspection" }).first().getAttribute("href"), "#/cases/41");
    await table.getByText("Moved because", { exact: true }).waitFor();
    await table.getByText("20-K-2200B tripped", { exact: true }).waitFor();
    await table.getByText(/^Mechanical fitters from /).waitFor();
    assert.equal(await table.getByText("Start", { exact: true }).count(), 1);
    await card.getByRole("button", { name: "Revert" }).click();
    await page.getByRole("dialog").getByText("Put back the 2 changes it made? SAP changes not yet sent are dropped.").waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Revert", exact: true }).click();
    await card.getByText("Reverted by", { exact: false }).waitFor();
    assert.deepEqual(calls, [{ by: "pat" }]);
    await steps.getByText(/Reverted: 4 changes put back/).waitFor();
    await card.getByRole("list", { name: "SAP changes" }).getByText("rejected", { exact: false }).waitFor();
    assert.equal(await card.getByRole("button", { name: "Revert" }).count(), 0);
    assert.equal(await card.getByLabel("Notice to sam").isDisabled(), true, "nothing moved, so nothing to tell");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// ---- P5.22b (#1425): outages by asset, person and customer on Plan, a customer hit twice flagged ---------------------
const outagesFixture = () => {
  const day = (d, h = 6) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
  const pig = { key: "HR-PIG-2027", title: "Harrier mainline outage (pig run, midline pump A overhaul, receipt meter proving)",
    project: "HR-PIG-2027", item_ids: [13, 14], start: day(10, 12), end: day(14, 18), hours: 102,
    units: [{ id: "fz-tag-1", label: "A1-FT-1010" }], areas: [{ id: "fz-area-c1", label: "HRPT-C1" }],
    crews: [{ code: "ILI", name: "Inline inspection contractor" }], people: [],
    over_capacity: [{ key: "ILI@x", resource: "ILI", name: "Inline inspection contractor", peak: 3, capacity: 2, from: day(12), to: day(13) }],
    breaks: [], hits: [{ contract: "HR-TSA-102", customer: "Prairie Basin Producers", service: "transportation", point: "A1-FT-1010",
      start: day(10, 12), end: day(14, 18), hours: 102, volume_bbl: 93500, usd: 215050 }], volume_bbl: 93500, usd: 215050 };
  const valve = { ...pig, key: "item:8", title: "Relief valve bench test", project: null, item_ids: [8], start: day(26), end: day(27),
    hours: 24, areas: [{ id: "fz-area-a1", label: "HRPT-A1" }], crews: [], over_capacity: [],
    hits: [{ ...pig.hits[0], start: day(26), end: day(27), hours: 24, volume_bbl: 22000, usd: 50600 }], volume_bbl: 22000, usd: 50600 };
  return { start: day(1), end: day(28), days: 90, contracts: 3, basis: "", outages: [pig, valve],
    by_asset: [{ id: "fz-area-c1", label: "HRPT-C1", kind: "area", outages: [pig.key] },
      { id: "fz-tag-1", label: "A1-FT-1010", kind: "tag", outages: [pig.key, valve.key] }],
    by_person: [{ who: "ILI", name: "Inline inspection contractor", crew: true, outages: [pig.key], over_capacity: pig.over_capacity }],
    by_customer: [{ customer: "Prairie Basin Producers", customer_type: "shipper", contracts: ["HR-TSA-102"], outages: [pig.key, valve.key],
      times: 2, flagged: true, volume_bbl: 115500, usd: 265650 }] };
};
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.22b Plan shows the outages by customer, asset and person, and flags a customer hit twice (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
    await page.route("**/plan/outages?*", (route) => route.fulfill({ json: outagesFixture() }));
    await page.goto(`${url}/#/plan`);
    const card = page.locator(".plan-outages");
    const customers = card.getByRole("list", { name: "By customer" });
    await customers.getByText("Prairie Basin Producers", { exact: true }).waitFor();
    await customers.locator(".ui-badge", { hasText: "hit 2 times" }).waitFor();
    await customers.getByText("$265,650 · 115,500 bbl").waitFor();
    assert.equal(await customers.getByText("Relief valve bench test").count(), 1);
    await card.getByRole("button", { name: "By asset" }).click();
    const assets = card.getByRole("list", { name: "By asset" });
    await assets.getByText("A1-FT-1010", { exact: true }).waitFor();
    assert.equal(await assets.locator("li.plan-outage").count(), 2);
    await card.getByRole("button", { name: "By person" }).click();
    const people = card.getByRole("list", { name: "By person" });
    await people.getByText("Inline inspection contractor").waitFor();
    await people.locator(".ui-badge", { hasText: "over capacity" }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// ---- P5.22c (#1426): an outage gets three proposed windows; approving one drafts the crews' and customers' notices ---
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.22c an outage gets three windows with reasons and $ impact, and approving one drafts the notices (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    const at = (d, h = 12) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
    const win = (n, d, usd, reasons, extra = {}) => ({ n, start: at(d), end: at(d + 4, 18), hours: 102, usd, volume_bbl: 255000, reasons,
      alongside: [], hits: [], customers: [], ...extra });
    const windows = [
      win(0, 23, 512850, ["13 days later than planned", "shares its hours with Relief valve bench test: a contract both hit loses those hours once",
        "Northgate Crude Marketing still hit 2 times", "crews within capacity, no rule broken", "done Sun 27 Dec 12:00"],
      { alongside: ["Relief valve bench test"] }),
      win(1, 10, 562275, ["as planned", "HR-TML-201 not running then", "Prairie Basin Producers still hit 2 times",
        "crews within capacity, no rule broken", "done Mon 14 Dec 12:00"]),
      win(2, 5, 562275, ["5 days earlier than planned", "crews within capacity, no rule broken", "done Wed 09 Dec 12:00"]),
    ];
    const move = { item_id: 13, title: "Draw down the breakout tank and stop the mainline", code: "A010", project: "HR-PIG-2027",
      kind: "campaign", crew: null, case: null, released: false, order: null, before: { start: at(10), end: at(10, 20) },
      after: { start: at(23), end: at(23, 20) }, hours: 312, because: "Window 1: starts Wed 23 Dec 06:00" };
    const kpi = { finish: at(27, 18), deferred_oil: 0, deferred_unit: "bbl", overloads: 0 };
    const proposal = (picked) => ({ moves: [move], schedules: ["HR-PIG-2027"], pull_forward: [], basis: "its jobs moved as one",
      kpis: { before: { ...kpi, finish: at(14, 18) }, after: kpi, start: at(9), days: 20 }, windows, recommended: 0, picked,
      recommend: "Costs the customers least ($512,850): it shares its hours with Relief valve bench test",
      past: [{ key: "HRDT-0001", start: "2026-06-29T12:00:00Z", end: "2026-06-30T12:00:00Z", hours: 36, comment: "Planned line shutdown" }] });
    const change = (extra = {}) => ({ exception_id: 31, key: "outage_window:HR-PIG-2027",
      say: "Harrier mainline outage (pig run, midline pump A overhaul, receipt meter proving)",
      constraint: "a window to choose, planned Thu 10 Dec 06:00 to Mon 14 Dec 12:00", start: at(10), until: at(14, 18), cause_case: null,
      case: 60, picks: {}, history: [{ at: at(1), by: "pat", did: "Asked for windows" }, { at: at(1), by: "agent:planner", did: "Proposed 3 windows" }],
      changed: [], reverted_by: null, reverted_at: null, open: true, forms: [], constraints: [], state: "open", approved_by: null,
      approved_at: null, writebacks: [], notices: [], proposal: proposal(0), ...extra });
    let current = change();
    const calls = [];
    await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
    await page.route("**/plan/outages?*", (route) => route.fulfill({ json: outagesFixture() }));
    await page.route("**/plan/outages/HR-PIG-2027/windows", (route) => { calls.push(["ask", route.request().postDataJSON()]); return route.fulfill({ json: current }); });
    const item = { ...demoTask.item, id: 60, title: "Harrier mainline outage: 3 windows to choose", type: "plan_change", state: "open",
      closed_at: null, processes: [], events: [], sources: [{ ...planSource(31), key: "plan_change:outage_window:HR-PIG-2027" }] };
    await page.route("**/work/items/60", (route) => route.fulfill({ json: item }));
    await page.route("**/plan/changes/31", (route) => route.fulfill({ json: current }));
    await page.route("**/plan/changes/31/window", (route) => {
      const body = route.request().postDataJSON();
      calls.push(["pick", body]);
      current = change({ proposal: proposal(body.n) });
      return route.fulfill({ json: current });
    });
    await page.route("**/plan/changes/31/approve", (route) => {
      calls.push(["approve", route.request().postDataJSON()]);
      current = change({ open: false, state: "approved", approved_by: "pat", approved_at: at(2), proposal: proposal(0), notices: [
        { n: 0, audience: "crew", to: "ILI", name: "Inline inspection contractor", jobs: [13], sent_by: null, sent_at: null,
          text: "Harrier mainline outage. The plan moves your work." },
        { n: 1, audience: "customer", to: "Prairie Basin Producers", name: "Prairie Basin Producers", jobs: [13], sent_by: null, sent_at: null,
          text: "Harrier mainline outage: planned from Wed 23 Dec 06:00 to Sun 27 Dec 12:00. Your contracts it affects: HR-TSA-102." }] });
      return route.fulfill({ json: current });
    });
    await page.goto(`${url}/#/plan`);
    const outages = page.locator(".plan-outages");
    await outages.getByRole("list", { name: "By customer" }).getByRole("button", { name: "Propose windows" }).first().click();
    await page.waitForURL(/#\/cases\/60$/);
    assert.deepEqual(calls[0], ["ask", { by: "pat" }]);
    const card = page.locator(".replan");
    const list = card.getByRole("list", { name: "Windows" });
    await list.locator("li.replan-window").nth(2).waitFor();
    assert.equal(await list.locator("li.replan-window").count(), 3);
    const first = list.locator("li.replan-window").first();
    await first.getByText("$512,850", { exact: true }).waitFor();
    await first.locator(".ui-badge", { hasText: "recommended" }).waitFor();
    await first.getByText("shares its hours with Relief valve bench test", { exact: false }).waitFor();
    await card.getByText("Similar past work: HRDT-0001, 36 h", { exact: false }).waitFor();
    // another window is picked only with a reason
    await list.locator("li.replan-window").nth(1).getByRole("button", { name: "Pick" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill("the ILI contractor is booked that week");
    await page.getByRole("dialog").getByRole("button", { name: "Pick" }).click();
    await list.locator("li.replan-window").nth(1).locator(".ui-badge", { hasText: "picked" }).waitFor();
    assert.deepEqual(calls.at(-1), ["pick", { by: "pat", n: 1, reason: "the ILI contractor is booked that week" }]);
    await first.getByRole("button", { name: "Pick" }).click();  // back to the recommendation: no reason asked
    await first.locator(".ui-badge", { hasText: "picked" }).waitFor();
    assert.deepEqual(calls.at(-1), ["pick", { by: "pat", n: 0, reason: null }]);
    await card.getByRole("button", { name: "Approve" }).click();
    await page.getByRole("dialog").getByText("Move the outage to window 1", { exact: false }).waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Approve", exact: true }).click();
    await card.getByText("Approved by", { exact: false }).waitFor();
    assert.deepEqual(calls.at(-1), ["approve", { by: "pat" }]);
    await card.getByText("Customer: Prairie Basin Producers").waitFor();
    assert.equal(await card.getByLabel("Notice to Prairie Basin Producers").isDisabled(), false, "a draft, for a person to send");
    assert.equal(await list.getByRole("button", { name: "Pick" }).count(), 0, "once approved no window is picked");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// ---- P5.31c (#1441): a Harrier outage window, its moves and its notices read one clock and one volume ---------------
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.31c an outage window, its moves and its customer notices read one clock and one volume (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    // plan times as the API now sends them: on the plant's clock, no offset (the clock the notices are written in)
    const wall = (d, h = 0) => `2026-12-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00`;
    const customers = [
      { customer: "Northgate Crude Marketing", times: 2, flagged: true, volume_bbl: 38000, usd: 87400 },
      { customer: "Prairie Basin Producers", times: 1, flagged: false, volume_bbl: 22000, usd: 50600 }];
    const win = (n, d) => ({ n, start: wall(d), end: wall(d + 1), hours: 24, usd: 132300, volume_bbl: 60000, alongside: [], hits: [],
      customers, reasons: [`${30 - d} days earlier than planned`, "Northgate Crude Marketing still hit 2 times",
        "crews within capacity, no rule broken"] });
    const windows = [win(0, 19), win(1, 18), win(2, 17)];
    const move = { item_id: 12, title: "Relief valve bench test", code: null, project: null, kind: "inspection", crew: null, case: null,
      released: false, order: null, before: { start: wall(30), end: wall(31) }, after: { start: wall(19), end: wall(20) }, hours: -264,
      because: "window 1" };
    const kpi = { finish: wall(20), deferred_oil: null, deferred_unit: "bbl", overloads: 0 };
    const proposal = { moves: [move], schedules: [], pull_forward: [], basis: "its jobs moved as one to each start from 7 to 56 days ahead",
      kpis: { before: { ...kpi, finish: wall(31) }, after: kpi, start: wall(18), days: 14 }, windows, recommended: 0, picked: 0,
      recommend: "All 3 cost the customers the same ($132,300): window 1 is nearest the plan", past: [] };
    const change = (extra = {}) => ({ exception_id: 33, key: "outage_window:item:12", say: "Relief valve bench test",
      constraint: "a window to choose, planned Wed 30 Dec 00:00 to Thu 31 Dec 00:00", start: wall(30), until: wall(31),
      cause_case: null, case: 61, picks: {}, history: [], changed: [], reverted_by: null, reverted_at: null, open: true,
      forms: ["keep <job> on 12 Apr", "no <crew or resource> work before 10 Apr", "crew <crew> max 4"], constraints: [], state: "open",
      approved_by: null, approved_at: null, writebacks: [], notices: [], proposal, ...extra });
    const notice = (n, name, vol) => ({ n, audience: "customer", to: name, name, jobs: [12], sent_by: null, sent_at: null,
      text: `Relief valve bench test: planned from Sat 19 Dec 00:00 to Sun 20 Dec 00:00. Your contracts it affects: HR-TSA-10${n + 1} (transportation) at A1-FT-1010, about ${vol} bbl over 24 h.` });
    let current = change();
    const said = [];
    await page.route("**/plan/changes/33", (route) => route.fulfill({ json: current }));
    await page.route("**/plan/changes/33/approve", (route) => {
      current = change({ open: false, state: "approved", approved_by: "pat", approved_at: "2026-12-01T05:22:00Z",
        notices: [notice(0, "Northgate Crude Marketing", "38,000"), notice(1, "Prairie Basin Producers", "22,000")],
        changed: [{ what: "job", id: 12, title: "Relief valve bench test", code: null, case: null, fields: {
          start_at: [wall(30), wall(19)], end_at: [wall(31), wall(20)], moved_by: [null, "user:demo"],
          moved_because: [null, "the planner picked a new window for Relief valve bench test"] } }],
        history: [{ at: "2026-12-01T05:22:00Z", by: "pat", did: "Approved window 1 as recommended: 1 job moved, 2 notices drafted" }] });
      return route.fulfill({ json: current });
    });
    page.on("dialog", (d) => said.push(d.message()));
    const item = { ...demoTask.item, id: 61, title: "Relief valve bench test: 3 windows to choose", type: "plan_change", state: "open",
      closed_at: null, processes: [], events: [], sources: [{ ...planSource(33), key: "plan_change:outage_window:item:12",
        finding: { ...planSource(33).finding, detector: "replan.outage_window", start: wall(30).slice(0, 16), end: wall(31).slice(0, 16) } }] };
    await page.route("**/work/items/61", (route) => route.fulfill({ json: item }));
    await page.goto(`${url}/#/cases/61`);
    const card = page.locator(".replan");
    const list = card.getByRole("list", { name: "Windows" });
    const first = list.locator("li.replan-window").first();
    // "What was found" gives the outage's planned window in the same plant time as the card (one hour on the page)
    await page.getByText(/found this on Dec 30, 12:00 AM plant time to Dec 31, 12:00 AM plant time/).waitFor();
    assert.equal(await page.getByText(/Dec 30, 6:00 AM/).count(), 0);
    // the window on the plant's clock, the same midnight its notice says
    await first.getByText("Window 1: Dec 19, 12:00 AM plant time to Dec 20, 12:00 AM plant time").waitFor();
    // each customer with what its notice will say it loses there, not a total that matches no notice
    const hit = first.getByRole("list", { name: "Customers window 1 hits" });
    await hit.getByText("Northgate Crude Marketing: about 38,000 bbl", { exact: true }).waitFor();
    await hit.getByText("Prairie Basin Producers: about 22,000 bbl", { exact: true }).waitFor();
    assert.equal(await first.getByText("60,000 bbl", { exact: false }).count(), 0);
    await card.getByText("All 3 cost the customers the same ($132,300): window 1 is nearest the plan.").waitFor();
    // the move reads as a move, forward in its words, on one clock
    const moves = card.getByRole("list", { name: "Moves" });
    await moves.getByText("Moves from Dec 30, 12:00 AM plant time to Dec 19, 12:00 AM plant time: window 1", { exact: true }).waitFor();
    // a pipeline defers no oil: no row for it; and no placeholder "Fuzer reads" line under the constraint box
    const kpis = card.getByRole("table", { name: "Before and after" });
    await kpis.getByText("Finish").waitFor();
    assert.equal(await kpis.getByText("Deferred oil").count(), 0);
    assert.equal(await card.getByText("Fuzer reads", { exact: false }).count(), 0);
    assert.equal(await card.getByLabel("Constraint").getAttribute("placeholder"), "keep <job> on 12 Apr");
    // the question promises only the move
    await card.getByRole("button", { name: "Approve" }).click();
    await page.getByRole("dialog").getByText("Move the outage to window 1?", { exact: true }).waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Approve", exact: true }).click();
    await card.getByText("Approved by", { exact: false }).waitFor();
    for (const [name, vol] of [["Northgate Crude Marketing", "38,000"], ["Prairie Basin Producers", "22,000"]]) {
      const text = await card.getByLabel(`Notice to ${name}`).inputValue();
      assert.match(text, /planned from Sat 19 Dec 00:00 to Sun 20 Dec 00:00\./);
      assert.match(text, new RegExp(`about ${vol} bbl`));
    }
    // what it changed names the person, never the account id, and why it moved
    const table = card.getByRole("table", { name: "What it changed" });
    await table.getByText("the planner picked a new window for Relief valve bench test").waitFor();
    assert.equal(await table.getByText("user:demo", { exact: false }).count(), 0);
    await card.getByRole("list", { name: "History" }).getByText(/1 job moved, 2 notices drafted$/).waitFor();
    assert.equal(await card.getByText("0 SAP changes", { exact: false }).count(), 0);
    assert.deepEqual(said, []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });

  test(`P5.31c Plan on a pipeline: no production at risk card, each outage's volume per customer, rules in words, Auto-assign with nothing to assign (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    const out = outagesFixture();
    out.by_customer[0].lost = { [out.outages[0].key]: { volume_bbl: 93500, usd: 215050 }, [out.outages[1].key]: { volume_bbl: 22000, usd: 50600 } };
    const asked = [];
    await page.route("**/plan?*", (route) => route.fulfill({ json: [] }));
    await page.route("**/plan/outages?*", (route) => route.fulfill({ json: out }));
    await page.route("**/plan/at-risk?*", (route) => route.fulfill({ json: { start: "2026-12-01T00:00:00Z", end: "2027-03-01T00:00:00Z",
      days: 90, plant_wells: 0, basis: "", windows: [{ start: "2026-12-30T06:00:00Z", end: "2026-12-31T06:00:00Z", items: [], wells: [],
        untested: [], at_risk: [], assumptions: [] }] } }));
    await page.route("**/plan/auto-assign", (route) => { asked.push(route.request().postDataJSON()); return route.fulfill({ status: 400,
      json: { detail: "Nothing to assign: every field job from Tue 01 Dec to Tue 23 Feb has a crew" } }); });
    await page.goto(`${url}/#/plan`);
    const outages = page.locator(".plan-outages");
    const customers = outages.getByRole("list", { name: "By customer" });
    // the customer's total, and under it what each outage alone takes: 93,500 + 22,000 = 115,500
    await customers.getByText("$265,650 · 115,500 bbl").waitFor();
    await customers.getByText(/24 h down · \$50,600 · 22,000 bbl$/).waitFor();
    await customers.getByText(/102 h down · \$215,050 · 93,500 bbl$/).waitFor();
    // a pipeline has no wells: no "no tested wells behind it" card
    assert.equal(await page.getByRole("heading", { name: "Production at risk from planned shutdowns" }).count(), 0);
    assert.equal(await page.locator(".plan-rules").getByLabel("Rule").getAttribute("placeholder"), "<job> done by 15 Apr");
    // nothing to assign: said where the planner pressed it, and no case opens
    await page.getByRole("button", { name: "Auto-assign" }).click();
    await page.getByText("Nothing to assign: every field job from Tue 01 Dec to Tue 23 Feb has a crew", { exact: false }).waitFor();
    assert.equal(asked.length, 1);
    assert.equal(asked[0].end, undefined);
    assert.match(page.url(), /#\/plan$/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

// ---- P5.22d (#1428): on an outage, the line's flow and pressure with the outage shaded, and the maintenance history ---
for (const [size, viewport] of PHONE_DESK) {
  test(`P5.22d an outage shows the line's flow and pressure with its window shaded, and its maintenance history (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "pat"));
    const at = (d, h = 12) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
    const trace = (id, point, label, role, uom) => ({ id, point, description: label, role_label: label, role, uom, axis: uom, show: true,
      values: [["2026-11-22T08:00", 100], ["2026-11-26T08:00", 102]], min: 100, max: 102, mean: 101, last: 102, on: null, limits: [] });
    const view = { provider: "synthetic", centre: "2026-11-26T08:00", start: "2026-11-09T22:00", end: "2026-11-26T08:00", step_minutes: 240,
      upsets: [], unit: "fz-area-a1", unit_label: "HRPT-A1", classes: [], template: { key: "generic", title: "Process values" }, missing: [],
      other: [], groups: [
        { key: "pressure", label: "Pressure", show: true, traces: [trace("pt1004", "HRPT:A1.PT1004.PV", "Suction pressure", "suction_pressure", "psig"),
          trace("pt1005", "HRPT:A1.PT1005.PV", "Discharge pressure", "discharge_pressure", "psig")] },
        { key: "flow", label: "Flow", show: true, traces: [trace("ft1010", "HRPT:A1.FT1010.PV", "Process flow", "flow", "bbl/d")] }] };
    const shade = { kind: "window", start: "2026-12-10T06:00", end: "2026-12-14T12:00", tone: "accent",
      label: "Harrier mainline outage (pig run, midline pump A overhaul, receipt meter proving)" };
    const spec = { ...specOf(view), focus: ["pt1005", "ft1010"], marks: [shade], time: { start: view.start, end: shade.end, centre: view.centre } };
    const wo = (id, label, activity, start) => ({ id, label, activity, start, cost: null });
    const change = { exception_id: 31, key: "outage_window:HR-PIG-2027", say: shade.label, constraint: "a window to choose",
      start: at(10), until: at(14, 18), cause_case: null, case: 60, picks: {}, history: [], changed: [], reverted_by: null, reverted_at: null,
      open: true, forms: [], constraints: [], state: "open", approved_by: null, approved_at: null, writebacks: [], notices: [],
      proposal: { moves: [], schedules: ["HR-PIG-2027"], pull_forward: [], basis: "", windows: [
        { n: 0, start: at(23), end: at(27, 18), hours: 102, usd: 512850, volume_bbl: 255000, reasons: ["13 days later than planned"],
          alongside: [], hits: [], customers: [] }], recommended: 0, picked: 0, recommend: "Costs the customers least ($512,850)", past: [],
        maintenance: [
          { id: "fz-tag-p2001a", label: "B1-P-2001A", kind: "tag", downtime: [], notifications: [{ id: "fz-n-3", label: "10007003",
            created: "2026-11-22", type: "M2", priority: "2", failure_mode: "ELP", failure_mode_name: "External leakage - process medium",
            failure_mechanism_name: "Wear", text: "Mechanical seal leak on midline pump A", work_orders: [wo("fz-wo-1", "40009001", "Replace", "2026-11-23")] }] },
          { id: "fz-tag-xv3001", label: "C1-XV-3001", kind: "tag", notifications: [], downtime: [{ id: "fz-dt-1", label: "HRDT-0001",
            start: "2026-06-29 06:00", end: "2026-06-30 18:00", duration_h: 36, reason: "Planned maintenance", reason_category: "planned",
            lost_oil_bbl: 113217, comment: "Planned line shutdown for C1-XV-3001 valve repair and pig launcher work", reason_check: null,
            affects: [], caused_by: [] }] }] } };
    const item = { ...demoTask.item, id: 60, title: "Harrier mainline outage: 1 window to choose", type: "plan_change", state: "open",
      closed_at: null, processes: [], events: [], sources: [{ ...planSource(31), key: "plan_change:outage_window:HR-PIG-2027" }] };
    const asked = [];
    await page.route("**/work/items/60", (route) => route.fulfill({ json: item }));
    await page.route("**/plan/changes/31", (route) => route.fulfill({ json: change }));
    await page.route("**/work/items/60/around", (route) => route.fulfill({ json: { window: { start: "2026-11-22T08:00", end: shade.end },
      units: [{ id: "fz-area-a1", label: "HRPT-A1" }, { id: "fz-area-d1", label: "HRPT-D1" }], alarms: [], log: [], basis: "" } }));
    await page.route("**/entities/fz-area-a1/trend-spec*", (route) => { asked.push(new URL(route.request().url()).searchParams.get("case"));
      return route.fulfill({ json: spec }); });
    await page.route("**/entities/fz-area-a1/timeline*", (route) => route.fulfill({ json: { unit: "fz-area-a1", start: view.start, end: shade.end, lanes: [] } }));
    await page.goto(`${url}/#/cases/60`);
    // the line where the outage takes it down, the origin first, opened on its flow and pressure with the outage shaded ahead
    await page.getByRole("button", { name: "HRPT-D1" }).waitFor();
    const trend = page.locator(".trend-view");
    await trend.locator(".main-svg").first().waitFor();
    assert.deepEqual(asked, ["60"], "the trend is the case's: its marks and focus come from the server");
    assert.match(await trend.locator("[aria-label*=' series and ']").first().getAttribute("aria-label"), /: 2 series/);
    const drawn = await trend.locator(".js-plotly-plot").evaluate((node) => ({ range: node.layout.xaxis.range,
      shaded: node.layout.shapes.filter((x) => x.type === "rect").map((x) => [x.x0, x.x1]) }));
    assert.deepEqual(drawn.range, [view.start, shade.end], "the time axis runs on to the outage's end");
    assert.deepEqual(drawn.shaded, [[shade.start, shade.end]]);
    // beside the windows, the maintenance history of what its jobs work on, each record linked
    const card = page.locator(".replan");
    const history = card.getByRole("region", { name: "Maintenance history" });
    await history.getByRole("link", { name: "Mechanical seal leak on midline pump A" }).waitFor();
    await history.getByRole("link", { name: "B1-P-2001A" }).waitFor();
    await history.getByRole("link", { name: "40009001" }).waitFor();
    await history.getByRole("link", { name: /Planned line shutdown for C1-XV-3001/ }).waitFor();
    const windows = await card.getByRole("list", { name: "Windows" }).boundingBox();
    const box = await history.boundingBox();
    if (size === "desktop") assert.ok(box.x > windows.x + windows.width - 1 && box.y < windows.y + windows.height, "beside the windows");
    else assert.ok(box.y >= windows.y + windows.height - 1, "under the windows on a phone");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

// P5.31d (#1442, tour G): a long list on a phone shows its first rows and Show all (G21); a steward's question shows
// its message once, with no Change the entity that could only fail (G16); limits that sit close are named on one line,
// and one out of order says so (G13, G19).
for (const [size, viewport] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1440, height: 900 }]]) {
  const phone = size === "phone";
  test(`P5.31d My work on a phone lists ten cases and Show all, every case on a desk (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ann"));
    const mine = Array.from({ length: 14 }, (_, i) => ({ ...homeRow(i + 1), bulk: [] }));
    await page.route("**/work/inbox?*", (route) => route.fulfill({ json: { person: "ann", roles: ["ops_lead"], mine, queue: [],
      counts: { mine: { total: 14 }, queue: { total: 0 } } } }));
    await page.goto(`${url}/#/inbox?steps=1`);
    await page.locator("main .work-title").first().waitFor();
    assert.equal(await page.locator("main .work-title").count(), phone ? 10 : 14);
    const more = page.getByRole("button", { name: "Show all 14 cases" });
    assert.equal(await more.count(), phone ? 1 : 0);
    if (phone) {
      await more.click();
      await page.waitForFunction(() => document.querySelectorAll("main .work-title").length === 14);
      assert.equal(await more.count(), 0);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  test(`P5.31d Against the accounts on a phone shows the latest months and Show all (${size})`, async () => {
    await page.setViewportSize(viewport);
    const op = (since, through, days, value) => ({ value, since, through, days, days_expected: days, refs: [], source: "" });
    const months = Array.from({ length: 10 }, (_, i) => {
      const period = `2025-${String(12 - i).padStart(2, "0")}`;
      return ["oil", "gas"].map((product) => ({ period, product, unit: product === "oil" ? "bbl" : "ksm3", difference: 0,
        difference_pct: 0, verdict: "agrees", why: "within 1 % of the accounted volume",
        operational: op(`${period}-01`, `${period}-28`, 28, 1000), accounting: { value: 1000, status: "final",
          since: `${period}-01`, through: `${period}-28`, comment: null, record: `fz-accounting_volume-${period}-${product}`, source: "" } }));
    }).flat();
    await routePlan([]);
    await page.route("**/plant/accounting", (route) => route.fulfill({ json: { ...ACCOUNTS_NONE, reconciliation: {
      ...ACCOUNTS_NONE.reconciliation, since: "2025-03-01", until: "2025-12-31", months,
      summary: { ...ACCOUNTS_NONE.reconciliation.summary, agrees: 20 } } } }));
    await page.goto(`${url}/#/reports/plan`);
    await page.getByText("458.5 h").first().waitFor();
    await scrollToFoot();
    const card = page.locator(".against-accounts");
    await card.locator('tr[data-month="2025-12 oil"]').waitFor();
    assert.equal(await card.locator("tr[data-month]").count(), phone ? 6 : 20);
    if (phone) {
      assert.equal(await card.locator('tr[data-month="2025-09 oil"]').count(), 0, "the latest three months first");
      await card.getByRole("button", { name: "Show all 20 rows" }).click();
      await card.locator('tr[data-month="2025-03 gas"]').waitFor();
    } else assert.equal(await card.getByRole("button", { name: /^Show all/ }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  test(`P5.31d a steward's question shows its message once, answered on its own picker (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "ana"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "ana", roles: ["data_steward"] }] }));
    const message = { id: "MSG-0021", channel: "mailbox", channel_label: "IOC mailbox", sender: "Field Service", subject: null,
      text: "The first stage scrubber level glass is fogged, cannot read it.", received_at: "2026-11-24T12:15" };
    const item = { id: 29802, kind: "message", subject: "MSG-0021", status: "open", label: null, payload: { message,
      why: "names no tag, well or alias in the register", question: "Which entity is this about?", candidates: [],
      kinds: ["well", "pipeline", "pipeline_segment", "tag", "equipment"] } };
    await page.route("**/review?*", (route) => route.fulfill({ json: [item] }));
    await page.route("**/work/items/1150", (route) => route.fulfill({ json: { id: 1150, type: "message_to_match", state: "open",
      title: "Which entity is this about? IOC mailbox from Field Service", closed_at: null, subjects: [], created_by: "stewardship",
      created_at: "2026-11-25T16:30:00Z", events: [], processes: [], payload: { exception_id: 9, message },
      sources: [{ id: 9, type: "message_to_match", key: "message:MSG-0021", title: "Which entity is this about?",
        source: "stewardship", state: "open", first_seen: "2026-11-25T16:30:00Z", last_seen: "2026-11-25T16:30:00Z",
        joined_to: null, subjects: [], label: "Message to match", finding: finding("external", "Which entity is this about?",
          [{ label: "Answer", kind: "page", value: "#/masterdata?tab=questions&kind=message&item=29802", text: "Answer it on Master data" }]) }] } }));
    await page.goto(`${url}/#/cases/1150`);
    await page.getByRole("button", { name: "Another entity…" }).waitFor();
    assert.equal(await page.locator(".case-message").count(), 0, "no second message card");
    assert.equal(await page.getByRole("button", { name: "Change the entity…" }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  test(`P5.31d limits that sit close are named on one line, and one out of order says so (${size})`, async () => {
    await page.setViewportSize(viewport);
    const limits = [{ type: "hihi", value: 1392, basis: "alarm" }, { type: "hi", value: 1334, basis: "alarm" },
      { type: "hi", value: 1334, basis: "iow", iow: "IOW-HR-002" }, { type: "lo", value: 870, basis: "alarm" },
      { type: "lolo", value: 1000, basis: "alarm", order: "above Lo" }];
    const view = { provider: "synthetic", centre: "2026-11-26T08:00", start: "2026-11-25T08:00", end: "2026-11-26T08:00",
      step_minutes: 30, upsets: [], unit: "k1", unit_label: "HRPT-A1", classes: [], template: { key: "generic", title: "Process values" },
      missing: [], other: [], groups: [{ key: "pressure", label: "Pressure", show: true, traces: [{ id: "pt1005",
        point: "HRPT:A1.PT1005.PV", description: "Station discharge pressure", role_label: "Discharge pressure", uom: "psig",
        axis: "psig", show: true, values: [["2026-11-25T08:00", 900], ["2026-11-26T08:00", 1300]], min: 900, max: 1300,
        mean: 1100, last: 1300, on: { id: "k1", label: "HRPT-A1", relation: "self" }, limits }] }] };
    await page.route("**/entities/k1", (route) => route.fulfill({ json: { fuzer_id: "k1", kind: "area", label: "HRPT-A1",
      golden: {}, values: {}, records: [], keys: [], edges: [], edge_counts: {} } }));
    await page.route("**/entities/k1/trend-spec*", (route) => route.fulfill({ json: specOf(view) }));
    await page.route("**/entities/k1/timeline*", (route) => route.fulfill({ json: { unit: "k1", start: view.start, end: view.end, lanes: [] } }));
    await page.route("**/entities/k1/measurements*", (route) => route.fulfill({ json: { id: "k1", series: [], truncated: false } }));
    await page.goto(`${url}/#/e/k1?tab=trends`);
    const card = page.locator(".trend-view");
    await card.locator(".main-svg").first().waitFor();
    const names = await card.locator(".js-plotly-plot").evaluate((node) => node.layout.annotations.map((a) => a.text));
    const named = names.filter((t) => /HiHi|Hi |IOW|Lo/.test(t));
    // a Hi and an IOW high on one value no longer print over each other; lines further apart keep their own names
    assert.deepEqual(named, ["HiHi 1,392", "Hi 1,334, IOW-HR-002 high 1,334", "LoLo 1,000 (above Lo)", "Lo 870"]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
}

for (const [size, viewport] of PHONE_DESK) {
  test(`P5.31a a close shows the saved close-out, never "Close-out missing" (${size})`, async () => {
    await page.setViewportSize(viewport);
    await page.addInitScript(() => localStorage.setItem("fuzer.reviewer", "riley"));
    await page.route("**/work/people", (route) => route.fulfill({ json: [{ name: "riley", roles: ["ops_lead"] }] }));
    const open = { id: 21, title: "Small drip from the drain valve", type: "message_report", state: "open", closed_at: null,
      subjects: [], created_by: "messages", created_at: "2026-11-30T10:24:00Z", events: [], processes: [], payload: { exception_id: 7 } };
    let item = open;
    await page.route("**/work/items/21", (route) => route.fulfill({ json: item }));
    await page.route("**/work/items/21/options", (route) => route.fulfill({ json: caseOptions() }));
    const vocabulary = { dispositions: { real: "A real problem", false_alarm: "False alarm" }, outcomes: {}, failure_modes: {},
      mechanisms: {}, causes: {}, activities: {} };
    let record = null;
    await page.route("**/work/items/21/closeout", async (route) => {
      if (route.request().method() === "POST") {
        record = { item_id: 21, disposition: "false_alarm", by: "riley", at: "2026-11-30T10:47:00Z" };
        item = { ...open, state: "done", closed_at: "2026-11-30T10:47:00Z" };
        return route.fulfill({ json: { ...record, item } });
      }
      // a busy server: the read after the close takes a moment
      if (record) await new Promise((r) => setTimeout(r, 1500));
      return route.fulfill({ json: { item_id: 21, record, vocabulary, repeats: [], equipment: false, suggestion: { from: "words" } } }).catch(() => {});
    });
    await page.goto(`${url}/#/cases/21`);
    await page.getByRole("button", { name: "Close out", exact: true }).click();
    await page.evaluate(() => {
      window.__missing = false;
      new MutationObserver(() => { if (document.body.innerText.includes("Close-out missing")) window.__missing = true; })
        .observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await page.locator(".closeout-form").getByLabel("What it was").selectOption("false_alarm");
    await page.locator(".closeout-form").getByRole("button", { name: "Close the case" }).click();
    await page.locator(".closeout-done").getByText("False alarm").waitFor();
    assert.equal(await page.evaluate(() => window.__missing), false, "the close-out read before the close is not shown after it");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}

for (const [size, viewport] of PHONE_DESK) {
  test(`P5.31a a brief that couldn't be written says so once, with no error text or raw times (${size})`, async () => {
    await page.setViewportSize(viewport);
    const entry = { missing: "the specialist could not be reached", due: "2026-12-01T05:00:00+00:00", at: "2026-12-01T04:40:12.5+00:00" };
    await page.route("**/work/items/544", (route) => route.fulfill({ json: { id: 544, title: "HR-PL-001 pig run anomaly",
      type: "pig_run_anomaly", state: "open", closed_at: null, subjects: [], created_by: "rules", created_at: "2026-10-20T00:00:00Z",
      processes: [], payload: {}, brief: { expected: true, due: entry.due, verdict: null, entry },
      events: [{ id: 1, kind: "agent_result", actor: "agent:pipelines-commercial", element: "brief", at: "2026-12-01T04:40:12Z",
        data: { step: "brief", data: { brief: entry } } }] } }));
    await page.goto(`${url}/#/cases/544`);
    const card = page.locator(".case-brief");
    await card.getByText("No brief: the specialist could not be reached.").waitFor();
    const history = page.locator(".timeline");
    await history.getByText("has no specialist brief").waitFor();
    const text = await page.locator("main").innerText();
    assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}T|Error code|x-api-key/);
    assert.equal(await page.getByText("could not be reached").count(), 1, "said once, on its card");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
}
