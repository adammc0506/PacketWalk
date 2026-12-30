// Regression check: everything people could do on the site before the AWS build must still work (docs/aws-build.md, step 0.0).
// Usage: NODE_PATH=$(npm root -g) node scripts/regression.cjs [base url]
// Default base: https://packetwalk.adammc0506.workers.dev/?v=<timestamp> (cache-busting). Local: http://localhost:4173/
// Uses the session's pre-installed Playwright + Chromium; nothing is added to package.json.
// Exits 1 and prints FAIL lines if anything is wrong. A FAIL means don't push (or revert): never delete a check to get green.
//
// What must exist is written down in fixtures/expected.json (menu, resource kinds, labs, gallery templates), so a page or lab that
// disappears fails instead of being skipped. Add to it when something new ships.
// fixtures/save-*.json are localStorage saves made by using the live site on 2026-12-24. Never regenerate them: they stand for
// the saves people already have in their browsers.
// Addresses here are the old ones (#/vnets/...) on purpose: they must keep working after pages move under #/azure/.
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const base = process.argv[2] ?? `https://packetwalk.adammc0506.workers.dev/?v=${Date.now()}`;
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8"));
const expected = fixture("expected.json");

const fails = [];
let passed = 0;
const known = new Set();
/** Passing page checks are only counted: there are hundreds. Section results and every failure are printed. */
const check = (ok, msg, quiet) => {
  if (ok) passed++; else fails.push(msg);
  if (!ok || !quiet) console.log(`${ok ? "ok  " : "FAIL"} ${msg}`);
  return ok;
};

/** A new browser profile, with `saved` in localStorage before the app first reads it. */
async function open(browser, saved = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(10000);
  const s = { ctx, page, where: "start", errors: [], dialogs: [] };
  page.on("pageerror", (e) => s.errors.push(`${s.where}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") s.errors.push(`${s.where}: ${m.text()}`); });
  page.on("dialog", (d) => { s.dialogs.push(d.message()); d.accept(); });
  // An empty page of the same site, so the app hasn't run (and saved its own state) when the save is written.
  await page.route("**/__blank", (r) => r.fulfill({ contentType: "text/html", body: "" }));
  await page.goto(new URL("/__blank", base).href);
  await page.evaluate((kv) => { for (const [k, v] of Object.entries(kv)) localStorage.setItem(k, v); }, { "packetwalk.welcomed.v1": "1", ...saved });
  await page.goto(`${base}#/`);
  await page.locator("main h1").first().waitFor({ timeout: 20000 });
  return s;
}

/** Let React finish the render that a click or an address change started. */
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));

/** Go to an address inside the running app (no reload), as a link would. */
async function go(s, hash) {
  s.where = hash;
  await s.page.evaluate((h) => { window.location.hash = h; }, hash);
  await settle(s.page);
}

const heading = async (page) => ((await page.locator("h1").first().textContent({ timeout: 5000 }).catch(() => "")) ?? "").trim();

/** Wait up to 5 s for a condition on the page; false if it never holds. */
async function until(fn) {
  for (let i = 0; i < 50; i++) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
}

async function headingIs(s, label, test, quiet = true) {
  const ok = await until(async () => test(await heading(s.page)));
  return check(ok, `${label}: heading "${await heading(s.page)}"`, quiet);
}

/** A page that exists: it has a heading, isn't "Not found", and didn't fall back to Home (what unknown addresses do). */
const realPage = (h) => !!h && h !== "Not found" && h !== expected.homeHeading;

const noErrors = (s, label) => check(s.errors.length === 0, `${label}: no console errors ${[...new Set(s.errors)].slice(0, 5).join(" | ")}`);

/** The menu may have collapsible groups (step 0.1): open them all. */
async function openGroups(page) {
  const closed = page.locator('nav.sidenav [aria-expanded="false"]');
  for (let i = 0; i < 40 && (await closed.count()) > 0; i++) { await closed.first().click(); await settle(page); }
}

/** Open every tab in the page's own left menu. The heading of each says which tab it is. */
/** With `must`, the page has a menu of its own: wait for it, because a page that was only just opened may not be drawn yet, and fail without one. */
async function everyTab(s, label, must = false) {
  if (must) check(await until(async () => (await s.page.locator("nav.res-menu a").count()) > 0), `${label}: has its own menu`, true);
  const tabs = await s.page.locator("nav.res-menu a").evaluateAll((as) => as.map((a) => ({ to: a.getAttribute("href"), name: a.textContent.trim() })));
  for (const t of tabs) {
    // Faults the site already had when this check was written: reported, not failed. Remove the entry when one is fixed.
    if (expected.knownIssues.some((k) => t.to.endsWith(k.address))) { known.add(t.to); continue; }
    await go(s, t.to);
    await headingIs(s, `${label}, tab ${t.name}`, (h) => realPage(h) && h.endsWith(`| ${t.name}`));
  }
  return tabs.length;
}

async function sideMenu(browser) {
  const s = await open(browser);
  const menu = [...expected.menu, ...expected.sharedMenu];
  for (const m of menu) {
    s.where = `menu ${m.label}`;
    // From Labs, so that a link that does nothing can't pass on the previous page's heading (or Labs' own: that one starts from Home).
    await go(s, m.address === "#/labs" ? "#/" : "#/labs");
    await openGroups(s.page);
    const link = s.page.locator("nav.sidenav").getByRole("link", { name: m.label, exact: true });
    if (!check((await link.count()) === 1, `menu: "${m.label}" is there once`, true)) continue;
    await link.click();
    await headingIs(s, `menu: ${m.label}`, (h) => h === m.heading);
    // The address itself (bookmarks, shared links), from another page.
    await go(s, m.address === "#/labs" ? "#/" : "#/labs");
    await go(s, m.address);
    await headingIs(s, `address ${m.address}`, (h) => h === m.heading);
    await everyTab(s, m.label);
  }
  // Pages with their own details: open the first one listed on each.
  for (const kind of expected.scopeKinds) {
    await go(s, `#/${kind}`);
    const to = await s.page.locator("main a").evaluateAll((as, k) => as.map((a) => a.getAttribute("href") ?? "").find((h) => new RegExp(`^#/(azure/)?${k}/[^/]+(/overview)?$`).test(h)), kind);
    if (!check(!!to, `${kind}: the list links to a detail page`, true)) continue;
    await go(s, to);
    await headingIs(s, to, realPage);
    check((await everyTab(s, to)) > 0, `${to}: has its own menu`, true);
  }
  check(true, `side menu: ${menu.length} pages opened by link and by address`);
  noErrors(s, "side menu");
  await s.ctx.close();
}

/** Start every gallery template, then open one resource of each kind in it, every tab, the map and both exports. */
async function gallery(browser) {
  const s = await open(browser);
  const seen = new Set();
  await s.page.getByRole("button", { name: "Sandbox", exact: true }).click();
  const listed = await s.page.locator(".gallery-item strong").allTextContents();
  const missing = expected.gallery.filter((g) => !listed.includes(g));
  check(missing.length === 0, `gallery: all ${expected.gallery.length} templates listed ${missing.join(", ")}`);
  for (const title of expected.gallery.filter((g) => listed.includes(g))) {
    await go(s, "#/");
    s.where = `template ${title}`;
    s.dialogs.length = 0;
    const card = s.page.locator(".gallery-item").filter({ has: s.page.locator("strong", { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
    await card.getByRole("button", { name: "Start from this" }).click();
    await settle(s.page);
    check(s.dialogs.length === 1, `template "${title}": asks before replacing the sandbox`, true);
    check(await until(async () => (await s.page.locator(".gallery-item.active strong").allTextContents()).join() === title), `template "${title}": starts`, true);

    await go(s, "#/all");
    const rows = await s.page.locator("main table a").evaluateAll((as) => as.map((a) => ({ to: a.getAttribute("href"), name: a.textContent.trim() })));
    check(rows.length > 0 || title === expected.emptyTemplate, `template "${title}": has resources`, true);
    const kinds = new Map();
    for (const r of rows) { const kind = r.to.replace(/^#\/(azure\/)?/, "").split("/")[0]; if (!kinds.has(kind)) kinds.set(kind, r); }
    for (const [kind, r] of kinds) {
      seen.add(kind);
      const label = `template "${title}", ${kind} ${r.name}`;
      await go(s, r.to);
      await headingIs(s, label, (h) => h.startsWith(r.name));
      check((await everyTab(s, label)) > 0, `${label}: has its own menu`, true);
    }
    await go(s, "#/topology");
    await headingIs(s, `template "${title}", map`, (h) => h === "Topology");
    check((await s.page.locator("main svg").count()) > 0, `template "${title}": map is drawn`, true);
    await go(s, "#/export");
    await headingIs(s, `template "${title}", export`, (h) => h === "Export template");
  }
  const unopened = expected.resourceKinds.filter((k) => !seen.has(k));
  check(unopened.length === 0, `gallery: a detail page opened for all ${expected.resourceKinds.length} resource kinds ${unopened.join(", ")}`);
  noErrors(s, "gallery");
  await s.ctx.close();
}

/** Start every lab from its card; its guide, map and first step's page must open. */
async function labs(browser) {
  const s = await open(browser);
  await s.page.getByRole("button", { name: "Guided", exact: true }).click();
  await go(s, "#/labs");
  const card = (title) => s.page.locator("button.lab-card").filter({ has: s.page.getByText(title, { exact: true }) });
  const missing = [];
  // Last first: the first lab is the one a new visitor is already on, and starting the current lab doesn't replace anything.
  for (const title of [...expected.labs].reverse()) {
    await go(s, "#/labs");
    if ((await card(title).count()) !== 1) { missing.push(title); continue; }
    s.where = `lab ${title}`;
    s.dialogs.length = 0;
    await card(title).click();
    check(await until(async () => (await s.page.locator("main h2").allTextContents()).includes(`Lab: ${title}`)), `lab "${title}": starts`, true);
    check(s.dialogs.length === 1, `lab "${title}": asks before replacing the lab network`, true);
    check((await s.page.locator("ol.steps > li").count()) > 1 && (await s.page.locator("ol.steps > li.done").count()) === 0, `lab "${title}": guide shows its steps, none ticked`, true);
    const first = await s.page.locator("ol.steps > li.current a.cmd").getAttribute("href").catch(() => null);
    if (check(!!first, `lab "${title}": first step has a link`, true)) {
      await go(s, first);
      await headingIs(s, `lab "${title}", first step ${first}`, realPage);
      check((await s.page.getByRole("region", { name: "Lab guide" }).count()) === 1, `lab "${title}": guide bar on the step's page`, true);
    }
    await go(s, "#/topology");
    check((await s.page.locator("main svg").count()) > 0, `lab "${title}": map is drawn`, true);
  }
  check(missing.length === 0, `labs: all ${expected.labs.length} labs listed and started ${missing.join(", ")}`);
  noErrors(s, "labs");
  await s.ctx.close();
}

/** Actions in the "Peer two VNets" lab, done the way the guide says: follow the current step's own link, then act. */
const ping = (ip) => async (s) => { await s.page.locator(".term-input").fill(`ping ${ip}`); await s.page.locator(".term-input").press("Enter"); };
const answer = (route) => (s) => s.page.locator(".question .choice", { hasText: route }).first().click();
const peer = (vnet) => async (s) => {
  await s.page.getByRole("button", { name: "+ Add", exact: true }).click();
  await s.page.getByRole("combobox", { name: /^Remote virtual network/ }).selectOption(vnet);
  await s.page.getByRole("button", { name: "Add", exact: true }).click();
};
const PEERING_STEPS = [
  ["See the ping fail", ping("10.20.1.4")],
  ["Find the route that drops it", answer("10.0.0.0/8")],
  ["Peer vnet-a with vnet-b", peer("vnet-b")],
  ["Ping b01 again", ping("10.20.1.4")],
  ["Try to reach vnet-c through vnet-b", ping("10.30.1.4")],
  ["See that peering isn't transitive", answer("10.0.0.0/8")],
  ["Peer vnet-a with vnet-c", peer("vnet-c")],
  ["Prove a01 reaches c01", ping("10.30.1.4")],
];

async function playPeering(s, label, from) {
  for (let i = from; i < PEERING_STEPS.length; i++) {
    const [title, act] = PEERING_STEPS[i];
    await go(s, "#/");
    s.where = `${label}: ${title}`;
    const current = s.page.locator("ol.steps > li.current");
    if (!check((await current.locator("strong").first().textContent()) === title, `${label}: step ${i + 1} is "${title}"`, true)) return;
    await go(s, await current.locator("a.cmd").getAttribute("href"));
    await act(s);
    // The guide bar on the same page moves on when the step is ticked.
    const want = i + 1 === PEERING_STEPS.length ? "Lab complete" : `Step ${i + 2} of ${PEERING_STEPS.length}`;
    if (!check(await until(async () => (await s.page.locator(".guide-count").textContent()) === want), `${label}: "${title}" ticks`, true)) return;
  }
  await go(s, "#/");
  check(await until(async () => (await s.page.locator(".banner.ok", { hasText: "Lab complete." }).count()) === 1), `${label}: completes`);
  await s.page.reload();
  await s.page.locator("main h1").first().waitFor();
  await go(s, "#/labs");
  check((await s.page.locator("button.lab-card", { hasText: "Peer two VNets" }).locator(".lab-done").count()) === 1, `${label}: still finished after a reload`);
}

async function peeringLab(browser) {
  const s = await open(browser);
  await s.page.getByRole("button", { name: "Guided", exact: true }).click();
  await playPeering(s, "lab from the start", 0);
  noErrors(s, "lab from the start");
  await s.ctx.close();
}

/** A lab left half done on the site as it was on 2026-12-24 opens where it was, and can be finished. */
async function savedLab(browser) {
  const s = await open(browser, fixture("save-lab-half-done.json"));
  check((await s.page.locator("ol.steps > li.done").count()) === 4, "saved lab: opens with its 4 finished steps");
  await go(s, "#/vnets/vnet-a/peerings");
  check((await s.page.locator("main table tbody tr", { hasText: "vnet-b" }).locator(".status", { hasText: "Connected" }).count()) === 1, "saved lab: the peering made before is still there");
  await playPeering(s, "saved lab", 4);
  noErrors(s, "saved lab");
  await s.ctx.close();
}

/** An edited sandbox saved on 2026-12-24 opens with its edit; Labs and Sandbox stay separate; Reset goes back to its template. */
async function savedSandbox(browser) {
  const s = await open(browser, fixture("save-sandbox.json"));
  const spokePeering = () => s.page.locator("main table tbody tr", { hasText: "vnet-spoke2" }).count();
  check((await s.page.locator(".gallery-item.active strong").textContent()) === "Secured hub, finished", "saved sandbox: opens in the sandbox, started from its template");
  await go(s, "#/vnets/vnet-spoke1/peerings");
  check((await spokePeering()) === 1, "saved sandbox: the peering added to it is there");
  await go(s, "#/");
  await s.page.getByRole("button", { name: "Labs", exact: true }).click();
  await go(s, "#/vnets");
  check((await s.page.getByRole("link", { name: "vnet-a", exact: true }).count()) === 1, "saved sandbox: switching to Labs shows the lab's own network");
  await go(s, "#/");
  await s.page.getByRole("button", { name: "Sandbox", exact: true }).click();
  await go(s, "#/vnets/vnet-spoke1/peerings");
  check((await spokePeering()) === 1, "saved sandbox: unchanged after a visit to Labs");
  await go(s, "#/");
  await s.page.getByRole("button", { name: "Reset sandbox", exact: true }).click();
  await go(s, "#/vnets/vnet-spoke1/peerings");
  check((await spokePeering()) === 0 && (await s.page.locator("main table tbody tr", { hasText: "vnet-hub" }).count()) === 1, "saved sandbox: Reset returns to the template");
  noErrors(s, "saved sandbox");
  await s.ctx.close();
}

/** The AWS side: its menu pages, its saves, and the Azure | AWS switch, which must leave both clouds' work alone. */
async function awsSide(browser) {
  const kept = { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology: { region: "eu-west-2", later: ["kept"] }, startId: "empty", visited: ["vpcs"] }) };
  const s = await open(browser, { ...fixture("save-sandbox.json"), ...kept });
  const cloud = (name) => s.page.getByRole("navigation", { name: "Cloud" }).getByRole("link", { name });
  const saves = () => s.page.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter((k) => /^packetwalk\.(aws\.)?(topology|guide|sandbox)\.v1$/.test(k)).sort().map((k) => [k, localStorage.getItem(k)])));
  await go(s, "#/azure/vnets/vnet-spoke1/peerings");
  await headingIs(s, "aws: Azure page before switching", (h) => h === "vnet-spoke1 | Peerings");
  const before = await saves();
  for (const m of expected.awsMenu) {
    await go(s, "#/labs");
    await go(s, m.address);
    await headingIs(s, `address ${m.address}`, (h) => h === m.heading);
    await openGroups(s.page);
    const link = s.page.locator("nav.sidenav").getByRole("link", { name: m.label, exact: true });
    if (!check((await link.count()) === 1, `aws menu: "${m.label}" is there once`, true)) continue;
    await go(s, "#/aws/no-such-page");
    await headingIs(s, "aws: an unknown address", (h) => h === "Not found");
    await openGroups(s.page);
    await link.click();
    await headingIs(s, `aws menu: ${m.label}`, (h) => h === m.heading);
  }
  check((await s.page.locator("header .account, .guidebar").count()) === 0, "aws: no Azure account switcher or lab guide");
  // Back to the page left behind, twice, the second time after a reload.
  // Console Home is the AWS page left behind, whichever the menu loop ended on.
  await go(s, "#/aws");
  await headingIs(s, "aws: Console Home before switching", (h) => h === "Console Home");
  await go(s, "#/azure/vnets/vnet-spoke1/peerings");
  for (const reload of [false, true]) {
    await cloud("AWS").click();
    await headingIs(s, "aws: the switch opens AWS", (h) => h === "Console Home");
    if (reload) { await s.page.reload(); await s.page.locator("main h1").first().waitFor(); }
    await cloud("Azure").click();
    await headingIs(s, `aws: switching back returns to the Azure page${reload ? " after a reload" : ""}`, (h) => h === "vnet-spoke1 | Peerings", false);
  }
  check((await s.page.locator("main table tbody tr", { hasText: "vnet-spoke2" }).count()) === 1, "aws: the Azure sandbox's own edit is still there");
  const after = await saves();
  const azureKeys = Object.keys(before).filter((k) => !k.includes(".aws."));
  // Opening #/labs above adds a mark to the Azure sandbox, so compare its network, not its marks.
  const network = (all, k) => { const v = JSON.parse(all[k]); return JSON.stringify(v.topology ?? (k.includes("topology") ? v : null)); };
  check(azureKeys.length >= 2 && azureKeys.every((k) => network(before, k) === network(after, k)), "aws: Azure networks are the same after switching");
  const marks = JSON.parse(after["packetwalk.sandbox.v1"]).visited;
  check(!marks.some((m) => m.startsWith("aws")), "aws: AWS pages leave no marks in Azure");
  const aws = JSON.parse(after["packetwalk.aws.sandbox.v1"]);
  check(aws.topology.later?.[0] === "kept" && aws.visited[0] === "vpcs", "aws: its own save is kept");
  noErrors(s, "aws");
  await s.ctx.close();
}

/** Step 1.1: build a VPC, subnets and a route table by hand, see refusals, and delete it all again. */
async function awsNetwork(browser) {
  const s = await open(browser);
  const main = s.page.locator("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const fill = (label, value) => main.getByLabel(label, { exact: true }).fill(value);
  const refused = async (code, label) => check(await until(async () => (await main.locator('[role="alert"]').innerText().catch(() => "")).startsWith(code)), `aws network: ${label} is refused with ${code}`);
  const rows = async (n) => until(async () => (await main.locator("table.grid tbody tr").count()) === n);
  await go(s, "#/aws/vpcs");
  await button("Create VPC").click();
  await fill("Name tag (optional)", "app");
  await fill("IPv4 CIDR block", "10.0.0.0/8");
  await submit("Create VPC");
  await refused("InvalidVpcRange", "a /8 VPC");
  await fill("IPv4 CIDR block", "10.2.0.0/16");
  await submit("Create VPC");
  await headingIs(s, "aws network: the new VPC opens", (h) => h === "app | Details", false);
  const vpc = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await go(s, `#/aws/vpcs/${vpc}/subnets`);
  for (const [name, zone, cidr] of [["web-a", "eu-west-2a", "10.2.0.0/24"], ["web-b", "eu-west-2b", "10.2.1.0/24"]]) {
    await button("Create subnet").first().click();
    await fill("Subnet name (optional)", name);
    await main.locator("form select").selectOption(zone);
    await fill("IPv4 subnet CIDR block", cidr);
    await submit("Create subnet");
    await until(async () => (await main.locator("form").count()) === 0);
  }
  check(await rows(2), "aws network: two subnets listed");
  await button("Create subnet").first().click();
  await fill("IPv4 subnet CIDR block", "10.2.0.128/25");
  await submit("Create subnet");
  await refused("InvalidSubnet.Conflict", "an overlapping subnet");
  await go(s, `#/aws/vpcs/${vpc}/cidrs`);
  await fill("IPv4 CIDR block", "192.168.0.0/16");
  await submit("Add CIDR");
  await refused("InvalidParameterValue", "a restricted secondary CIDR");
  await fill("IPv4 CIDR block", "10.3.0.0/16");
  await submit("Add CIDR");
  check(await rows(2), "aws network: secondary CIDR added");
  await everyTab(s, "aws VPC", true);
  // A route table of its own for one subnet.
  await go(s, "#/aws/routetables");
  await button("Create route table").click();
  await fill("Name (optional)", "private");
  await submit("Create route table");
  await headingIs(s, "aws network: the new route table opens", (h) => h === "private | Subnet associations", false);
  const own = await s.page.evaluate(() => window.location.hash);
  await main.getByRole("checkbox", { name: /web-a/ }).check();
  check(await until(async () => (await main.locator("tbody tr", { hasText: "web-a" }).innerText()).includes("This one, explicit")), "aws network: web-a is explicitly associated");
  check((await main.locator("tbody tr", { hasText: "web-b" }).innerText()).includes("as the main table"), "aws network: web-b still follows the main table");
  await everyTab(s, "aws route table", true);
  await go(s, own.replace("/associations", "/routes"));
  check(await rows(2), "aws network: a local route for each CIDR");
  await main.getByLabel("Which route would an address take?").fill("10.3.4.5");
  check(await until(async () => (await main.locator('[role="status"]').innerText()).includes("takes 10.3.0.0/16, to local")), "aws network: the matching route is named");
  await button("Delete route table").click();
  await refused("DependencyViolation", "deleting a route table in use");
  await go(s, "#/aws/subnets");
  await main.locator("tbody tr", { hasText: "web-a" }).locator("a[href^='#/aws/subnets/']").click();
  await headingIs(s, "aws network: a subnet opens", (h) => h === "web-a | Details");
  await everyTab(s, "aws subnet", true);
  // The map, and the search box.
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .subnet-box").count()) === 2 && (await main.locator(".aws-map .az-box").count()) === 3), "aws network: the map shows both subnets and three zones");
  await s.page.getByRole("searchbox", { name: "Search AWS" }).fill("web-b");
  await s.page.locator(".search-results a").first().click();
  await headingIs(s, "aws network: search opens the subnet", (h) => h === "web-b | Details", false);
  // Survives a reload; deleting the VPC takes everything in it.
  await s.page.reload();
  await headingIs(s, "aws network: still there after a reload", (h) => h === "web-b | Details", false);
  await go(s, `#/aws/vpcs/${vpc}`);
  await button("Delete VPC").click();
  await headingIs(s, "aws network: back to the list after deleting", (h) => h === "Your VPCs", false);
  await go(s, "#/aws/routetables");
  check((await main.locator("table.grid").count()) === 0, "aws network: its subnets and route tables went with it");
  noErrors(s, "aws network");
  await s.ctx.close();
}

/** Step 1.2: security groups, network ACLs and prefix lists, starting from a save made before they existed. */
async function awsSecurity(browser) {
  const vpcId = "vpc-0abcdef0123456789";
  const topology = {
    region: "eu-west-2", vpcs: [{ id: vpcId, tags: [{ key: "Name", value: "old" }], cidrs: ["10.2.0.0/16"], mainRouteTableId: "rtb-1" }],
    subnets: [{ id: "subnet-1", tags: [{ key: "Name", value: "web-a" }], vpcId, az: "eu-west-2a", cidr: "10.2.0.0/24" }], routeTables: [{ id: "rtb-1", tags: [], vpcId, routes: [] }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const label = (t) => `aws security: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const refused = async (code, what) => check(await until(async () => (await main.locator('[role="alert"]').innerText({ timeout: 1000 }).catch(() => "")).startsWith(code)), label(`${what} is refused with ${code}`));
  const rows = async (n, what) => check(await until(async () => (await main.locator("table.grid tbody tr").count()) === n), label(what));
  const says = async (text, what) => check(await until(async () => (await main.locator('[role="status"]').innerText()).includes(text)), label(what));
  const here = () => s.page.evaluate(() => window.location.hash);
  // The old save's VPC has its defaults.
  await go(s, `#/aws/vpcs/${vpcId}`);
  await headingIs(s, label("the old save's VPC opens"), (h) => h === "old | Details");
  check(/default/.test(await main.locator(".essentials").innerText()) && (await main.locator('a[href="#/aws/networkacls/acl-0abcdef0123456789"]').count()) === 1, label("the old save's VPC has a default group and network ACL"));
  await go(s, "#/aws/securitygroups/sg-0abcdef0123456789");
  await button("Delete security group").click();
  await refused("CannotDelete", "deleting the default group");
  // A prefix list, then a group that uses it.
  await go(s, "#/aws/prefixlists");
  await button("Create prefix list").click();
  await field("Prefix list name").fill("offices");
  await submit("Create prefix list");
  await headingIs(s, label("the new prefix list opens"), (h) => h === "offices | Entries", false);
  const list = await here();
  await field("CIDR block").fill("203.0.113.9/24");
  await submit("Add entry");
  await rows(1, "prefix list entry added");
  await go(s, "#/aws/securitygroups");
  await button("Create security group").click();
  await field("Security group name").fill("default");
  await field("Description").fill("Web servers");
  await submit("Create security group");
  await refused("InvalidGroup.Reserved", "a second default group");
  await field("Security group name").fill("web");
  await submit("Create security group");
  await headingIs(s, label("the new group opens"), (h) => h === "web | Inbound rules", false);
  const group = await here();
  await button("Add rule").click();
  await field("Port range").fill("90-80");
  await field("Source").fill("0.0.0.0/0");
  await submit("Save rule");
  await refused("InvalidPermission.Malformed", "a backwards port range");
  await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("HTTPS");
  await submit("Save rule");
  await rows(1, "HTTPS rule added");
  await button("Add rule").click();
  await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("SSH");
  await main.getByRole("combobox", { name: "Source type", exact: true }).selectOption("prefixListId");
  await submit("Save rule");
  await rows(2, "prefix list rule added");
  await field("Source address").fill("203.0.113.10");
  await says("Allowed by rule 1 ", "HTTPS is allowed");
  await field("Destination port").fill("22");
  await says("Allowed by rule 2 ", "SSH is allowed from the prefix list");
  await field("Source address").fill("198.51.100.1");
  await says("Blocked", "SSH is blocked from elsewhere");
  await everyTab(s, "aws security group", true);
  await go(s, list);
  await everyTab(s, "aws prefix list", true);
  await button("Delete prefix list").click();
  await refused("DependencyViolation", "deleting a prefix list in use");
  await go(s, group);
  await button("Edit rule 1").click();
  await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("HTTP");
  await submit("Save rule");
  check(await until(async () => (await main.locator("tbody tr").first().innerText()).startsWith("HTTP\t")), label("a rule is edited"));
  await button("Delete rule 2").click();
  await rows(1, "a rule is deleted");
  // A custom network ACL: denies all, then first match decides.
  await go(s, "#/aws/networkacls");
  await button("Create network ACL").click();
  await field("Name (optional)").fill("strict");
  await submit("Create network ACL");
  await headingIs(s, label("the new network ACL opens"), (h) => h === "strict | Inbound rules", false);
  const acl = await here();
  await rows(1, "a new network ACL has only the * rule");
  await field("Source address").fill("192.0.2.5");
  await says("Denied by rule *", "everything is denied at first");
  await button("Add new rule").click();
  await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("HTTPS");
  await submit("Save rule");
  await says("Allowed by rule 100", "HTTPS is allowed");
  await button("Add new rule").click();
  await field("Rule number").fill("100");
  await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("All traffic");
  await submit("Save rule");
  await refused("NetworkAclEntryAlreadyExists", "a rule number twice");
  await field("Rule number").fill("90");
  await main.getByRole("combobox", { name: "Allow or deny", exact: true }).selectOption("deny");
  await submit("Save rule");
  await says("Denied by rule 90", "a lower deny wins");
  await rows(3, "rules listed in number order");
  await go(s, acl.replace("/inbound", "/associations"));
  await main.getByRole("checkbox", { name: /web-a/ }).check();
  check(await until(async () => (await main.locator("tbody tr", { hasText: "web-a" }).innerText()).includes("This one")), label("the subnet is associated"));
  await everyTab(s, "aws network ACL", true);
  await button("Delete network ACL").click();
  await refused("DependencyViolation", "deleting a network ACL in use");
  await go(s, "#/aws/subnets/subnet-1/networkacl");
  await rows(4, "the subnet shows its network ACL's rules");
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map").innerText().catch(() => main.locator(".aws-map").textContent())).includes("strict")), label("the map names the network ACL"));
  await s.page.reload();
  await go(s, acl);
  await rows(3, "still there after a reload");
  noErrors(s, "aws security");
  await s.ctx.close();
}

/** Labs and Compare: shown in the frame of the cloud last used, with working links, filters and "Equivalent in ..." lines. */
async function sharedPages(browser) {
  const s = await open(browser);
  const main = s.page.locator("main");
  const cloud = (name) => s.page.getByRole("navigation", { name: "Cloud" }).getByRole("link", { name });
  const inAws = async () => (await s.page.locator("header .region").count()) === 1 && (await s.page.locator("header .account").count()) === 0;
  const hash = () => s.page.evaluate(() => window.location.hash);
  // Every list page names its equivalent, and that opens the Compare page at the right row.
  for (const kind of expected.resourceKinds) {
    await go(s, `#/azure/${kind}`);
    const what = main.locator(".equivalent a[href^='#/compare/']").first();
    if (!check(await until(async () => (await what.count()) > 0), `${kind}: names its AWS equivalent`, true)) continue;
    const to = await what.getAttribute("href");
    await what.click();
    await headingIs(s, `${kind}: ${to}`, (h) => h === "Compare Azure and AWS");
    check(await until(async () => (await main.locator(".cross-row.asked").count()) === 1 && (await main.locator(".cross-row.asked").evaluate((e) => { const r = e.getBoundingClientRect(); return e === document.activeElement && r.top >= 0 && r.bottom <= window.innerHeight; }))), `${kind}: its row is on screen and focused`, true);
  }
  // Every link on the Compare page opens a real page.
  const links = await main.locator(".cross-side a").evaluateAll((as) => [...new Set(as.map((a) => a.getAttribute("href")))]);
  check(links.length >= 25, `compare: links to ${links.length} pages`);
  for (const l of links) { await go(s, l); await headingIs(s, `compare: ${l}`, realPage); }
  // The checks below are about someone who used Azure last, whichever cloud the last link was in.
  await go(s, "#/azure");
  await go(s, "#/compare");
  await main.getByRole("searchbox", { name: "Search the comparison" }).fill("nat gateways");
  check(await until(async () => { const n = await main.locator(".cross-row").count(); return n > 0 && n < 5; }), "compare: search narrows the list");
  // Labs: the Cloud filter.
  await go(s, "#/labs");
  const cards = main.locator("button.lab-card");
  const only = (name) => main.getByRole("group", { name: "Cloud" }).getByRole("button", { name, exact: true }).click();
  await until(async () => (await cards.count()) === expected.labs.length);
  await only("AWS");
  check(await until(async () => (await cards.count()) === (expected.awsLabs ?? []).length), "labs: the AWS filter shows only AWS labs");
  await only("Azure");
  check(await until(async () => (await cards.count()) === expected.labs.length), "labs: the Azure filter shows every Azure lab");
  // The frame follows the cloud last used, across a reload; the switch works on a shared page.
  check(!(await inAws()), "shared pages: in Azure's frame for an Azure user");
  await go(s, "#/aws");
  await until(inAws);
  await go(s, "#/labs");
  check(await until(inAws), "shared pages: in AWS's frame after using AWS");
  await s.page.reload();
  await s.page.locator("main h1").first().waitFor();
  check(await inAws(), "shared pages: still in AWS's frame after a reload");
  await cloud("Azure").click();
  check(await until(async () => !(await inAws()) && (await hash()) === "#/labs"), "shared pages: the switch changes the frame when both clouds are on Labs");
  check(await cloud("Azure").evaluate((e) => e === document.activeElement), "shared pages: the switch keeps focus");
  await cloud("AWS").click();
  check(await until(inAws), "shared pages: and back again");
  // Welcome: picking a cloud opens that cloud.
  await go(s, "#/welcome");
  const pick = s.page.getByRole("group", { name: "Pick a cloud" });
  for (const [name, heading] of [["AWS", "Console Home"], ["Azure", expected.homeHeading]]) {
    await go(s, "#/welcome");
    await pick.getByRole("button", { name }).click();
    check((await s.page.locator(".lp h1").innerText()).includes(`Learn ${name} networking`), `welcome: ${name} picked`);
    await s.page.getByRole("button", { name: "Open the portal" }).click();
    await headingIs(s, `welcome: ${name} opens its own side`, (h) => h === heading, false);
  }
  noErrors(s, "shared pages");
  await s.ctx.close();
}

/** Step 1.3a: a public and a private subnet, an internet gateway, instances and an Elastic IP address, starting from a 1.2 save. */
async function awsInternet(browser) {
  const vpcId = "vpc-0abcdef0123456789";
  const everything = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const subnet = (id, name, cidr) => ({ id, tags: [{ key: "Name", value: name }], vpcId, az: "eu-west-2a", cidr });
  const topology = {
    region: "eu-west-2", vpcs: [{ id: vpcId, tags: [{ key: "Name", value: "shop" }], cidrs: ["10.2.0.0/16"], mainRouteTableId: "rtb-main", defaultNetworkAclId: "acl-1" }],
    subnets: [subnet("subnet-1", "web", "10.2.0.0/24"), subnet("subnet-2", "data", "10.2.1.0/24")],
    routeTables: [{ id: "rtb-main", tags: [], vpcId, routes: [] }, { id: "rtb-web", tags: [{ key: "Name", value: "web-routes" }], vpcId, routes: [] }],
    securityGroups: [{ id: "sg-1", tags: [], vpcId, name: "default", description: "default VPC security group", inbound: [], outbound: everything("sgr-1") }, { id: "sg-2", tags: [], vpcId, name: "web", description: "web", inbound: [], outbound: everything("sgr-2") }],
    networkAcls: [{ id: "acl-1", tags: [], vpcId, inbound: [], outbound: [] }], prefixLists: [],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const label = (t) => `aws internet: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const refused = async (code, what) => check(await until(async () => (await main.locator('[role="alert"]').first().innerText({ timeout: 1000 }).catch(() => "")).startsWith(code)), label(`${what} is refused with ${code}`));
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const here = () => s.page.evaluate(() => window.location.hash);
  const publicIp = async () => ((await main.locator(".essentials div", { hasText: "Public IPv4 address" }).last().innerText()).match(/\d+\.\d+\.\d+\.\d+/) ?? [""])[0];

  await go(s, "#/aws/internetgateways");
  await button("Create internet gateway").click();
  await field("Name tag (optional)").fill("edge");
  await submit("Create internet gateway");
  await headingIs(s, label("the new gateway opens"), (h) => h === "edge | Details", false);
  const gateway = await here();
  await shows("Detached", "a new gateway is detached");
  await submit("Attach internet gateway");
  await shows("Attached, but no route uses it yet", "it attaches to the VPC");
  await everyTab(s, "aws internet gateway", true);
  // A route table with a route to it makes a subnet public.
  await go(s, "#/aws/routetables/rtb-web/associations");
  await main.getByRole("checkbox", { name: /web/ }).first().check();
  await go(s, "#/aws/subnets/subnet-1");
  await shows("Private: its route table", "a subnet without a route to the gateway is private");
  await go(s, "#/aws/routetables/rtb-web/routes");
  await field("Destination").fill("10.2.1.0/24");
  await submit("Add route");
  await refused("InvalidParameterValue", "a route more specific than the local one");
  await field("Destination").fill("0.0.0.0/0");
  await submit("Add route");
  check(await until(async () => (await main.locator("table.grid tbody tr").count()) === 2), label("the route is added"));
  await go(s, "#/aws/subnets");
  check((await main.locator("tbody tr", { hasText: "subnet-1" }).innerText()).includes("Public") && (await main.locator("tbody tr", { hasText: "subnet-2" }).innerText()).includes("Private"), label("only the subnet with the route is public"));
  // Instances.
  await go(s, "#/aws/instances");
  await button("Launch instance").click();
  await field("Name (optional)").fill("web-1");
  await main.locator("label", { hasText: "Auto-assign public IP" }).locator("select").selectOption("yes");
  await field("Listening ports (simulated)").fill("http");
  await submit("Launch instance");
  await refused("InvalidParameterValue", "a port that isn't a number");
  await field("Listening ports (simulated)").fill("80, 443");
  await submit("Launch instance");
  await headingIs(s, label("the new instance opens"), (h) => h === "web-1 | Details", false);
  const instance = await here();
  await shows("10.2.0.4", "it has the first free private address");
  const first = await publicIp();
  await everyTab(s, "aws instance", true);
  await go(s, gateway);
  await button("Detach from VPC").click();
  await refused("DependencyViolation", "detaching the gateway from under a public instance");
  await go(s, instance);
  await button("Stop instance").click();
  await shows("Stopped", "it stops");
  check((await publicIp()) === "", label("stopping takes its public address"));
  await button("Start instance").click();
  await shows("(auto-assigned)", "it starts with a public address");
  check(first !== "" && (await publicIp()) !== first, label("and that is a different one"));
  await go(s, `${instance.replace("/details", "")}/security`);
  await main.getByRole("checkbox", { name: /web/ }).check();
  await submit("Save");
  check(await until(async () => /sg-1.*sg-2/s.test(await main.locator("p").first().innerText())), label("a second security group is added"));
  await go(s, "#/aws/securitygroups/sg-2");
  await button("Delete security group").click();
  await refused("DependencyViolation", "deleting a security group in use");
  // An Elastic IP address stays.
  await go(s, "#/aws/elasticips");
  await button("Allocate Elastic IP address").click();
  await field("Name tag (optional)").fill("site");
  await submit("Allocate");
  await headingIs(s, label("the new address opens"), (h) => h === "site | Details", false);
  const address = await here();
  await submit("Associate");
  await shows("10.2.0.4", "it's associated with the instance");
  await everyTab(s, "aws elastic ip", true);
  await go(s, address);
  await button("Release Elastic IP address").click();
  await refused("InvalidIPAddress.InUse", "releasing an address in use");
  await go(s, instance);
  const fixed = await publicIp();
  await button("Stop instance").click();
  await shows("Stopped", "it stops again");
  check(fixed !== "" && (await publicIp()) === fixed, label("its Elastic IP address survives a stop"));
  // The map, a reload, and the way down.
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .instance-box").count()) === 1 && (await main.locator(".aws-map .igw-box").count()) === 1), label("the map shows the instance and the gateway"));
  await s.page.reload();
  check(await until(async () => (await main.locator(".aws-map .instance-box.stopped").count()) === 1), label("the map is the same after a reload"));
  await go(s, `#/aws/vpcs/${vpcId}`);
  await button("Delete VPC").click();
  await refused("DependencyViolation", "deleting a VPC with an instance in it");
  await go(s, gateway);
  await button("Detach from VPC").click();
  await shows("Detached", "the gateway detaches once nothing running has a public address");
  await go(s, "#/aws/routetables/rtb-web/routes");
  await shows("Blackhole", "its route becomes a blackhole");
  await go(s, instance);
  await button("Terminate (delete) instance").click();
  await headingIs(s, label("back to the list after terminating"), (h) => h === "Instances", false);
  await go(s, `#/aws/vpcs/${vpcId}`);
  await button("Delete VPC").click();
  await headingIs(s, label("the VPC can be deleted then"), (h) => h === "Your VPCs", false);
  noErrors(s, "aws internet");
  await s.ctx.close();
}

/** Step 1.3b: a zonal and a regional NAT gateway for a private subnet, starting from a 1.3a save (no `natGateways` in it). */
async function awsNat(browser) {
  const vpcId = "vpc-0abcdef0123456789";
  const everything = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const named = (id, name) => ({ id, tags: [{ key: "Name", value: name }], vpcId });
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const topology = {
    region: "eu-west-2", vpcs: [{ id: vpcId, tags: [{ key: "Name", value: "shop" }], cidrs: ["10.2.0.0/16"], mainRouteTableId: "rtb-main", defaultNetworkAclId: "acl-1" }],
    subnets: [{ ...named("subnet-1", "web"), az: "eu-west-2a", cidr: "10.2.0.0/24", routeTableId: "rtb-web" }, { ...named("subnet-2", "data"), az: "eu-west-2b", cidr: "10.2.1.0/24" }],
    routeTables: [{ id: "rtb-main", tags: [], vpcId, routes: [] }, { ...named("rtb-web", "web-routes"), routes: [{ destination: "0.0.0.0/0", target: { type: "internet-gateway", id: "igw-1" } }] }],
    securityGroups: [{ id: "sg-1", tags: [], vpcId, name: "default", description: "default VPC security group", inbound: [], outbound: everything("sgr-1") }],
    networkAcls: [{ id: "acl-1", tags: [], vpcId, inbound: all, outbound: all }], prefixLists: [], internetGateways: [named("igw-1", "edge")],
    instances: [{ id: "i-1", tags: [{ key: "Name", value: "db-1" }], subnetId: "subnet-2", state: "running", os: "Ubuntu", listening: [], networkInterface: { id: "eni-1", privateIp: "10.2.1.4", securityGroupIds: ["sg-1"], autoAssignPublicIp: false } }], elasticIps: [],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const label = (t) => `aws nat: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const pick = (name) => main.locator("label", { hasText: name }).locator("select");
  const refused = async (code, what) => check(await until(async () => (await main.locator('[role="alert"]').first().innerText({ timeout: 1000 }).catch(() => "")).startsWith(code)), label(`${what} is refused with ${code}`));
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const here = () => s.page.evaluate(() => window.location.hash);

  // Zonal.
  await go(s, "#/aws/natgateways");
  await button("Create NAT gateway").click();
  await submit("Create NAT gateway");
  await refused("MissingParameter", "a zonal one without an Elastic IP address");
  await submit("Allocate Elastic IP");
  check(await until(async () => /^\d+\.\d+\.\d+\.\d+ /.test(await pick("Elastic IP allocation ID").locator("option").first().innerText())), label("an address is allocated in the form"));
  await field("Name (optional)").fill("nat-a");
  await submit("Create NAT gateway");
  await headingIs(s, label("the new zonal one opens"), (h) => h === "nat-a | Details", false);
  const zonal = await here();
  await shows("10.2.0.4", "it has a private address in the public subnet");
  await everyTab(s, "aws nat gateway", true);
  // The private subnet's route.
  await go(s, "#/aws/routetables/rtb-main/routes");
  await pick("Target").selectOption({ label: await pick("Target").locator("option", { hasText: "nat-a" }).innerText() });
  await submit("Add route");
  check(await until(async () => (await main.locator("table.grid tbody tr", { hasText: "nat-a" }).innerText().catch(() => "")).includes("Active")), label("the private subnet's table gets a route to it"));
  await go(s, "#/aws/subnets/subnet-2");
  await shows("Private: its route table", "the subnet stays private");
  // What it holds in place.
  await go(s, "#/aws/elasticips");
  await main.locator("tbody a").first().click();
  await shows("A NAT gateway keeps this address", "its Elastic IP address says who has it");
  await button("Release Elastic IP address").click();
  await refused("InvalidIPAddress.InUse", "releasing its address");
  await go(s, "#/aws/internetgateways/igw-1");
  await button("Detach from VPC").click();
  await refused("DependencyViolation", "detaching the internet gateway");
  await go(s, "#/aws/subnets/subnet-1");
  await button("Delete subnet").click();
  await refused("DependencyViolation", "deleting its subnet");
  // Regional.
  await go(s, "#/aws/natgateways");
  await button("Create NAT gateway").click();
  await pick("Availability mode").selectOption("regional");
  await field("Name (optional)").fill("nat-all");
  await submit("Create NAT gateway");
  await headingIs(s, label("the new regional one opens"), (h) => h === "nat-all | Details", false);
  const regional = await here();
  await shows("eu-west-2b", "it covers the instance's zone");
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .nat-box").count()) === 2), label("the map shows both"));
  await s.page.reload();
  check(await until(async () => (await main.locator(".aws-map .nat-box").count()) === 2), label("the map is the same after a reload"));
  // Deleting the zonal one leaves a blackhole, which can point at the regional one.
  await go(s, zonal);
  await button("Delete NAT gateway").click();
  await headingIs(s, label("back to the list after deleting"), (h) => h === "NAT gateways", false);
  await go(s, "#/aws/routetables/rtb-main/routes");
  await shows("Blackhole", "its route becomes a blackhole");
  await pick("Target").selectOption({ label: await pick("Target").locator("option", { hasText: "nat-all" }).innerText() });
  await submit("Change route");
  check(await until(async () => (await main.locator("table.grid tbody tr", { hasText: "nat-all" }).innerText().catch(() => "")).includes("Active")), label("the route moves to the regional one"));
  await go(s, `#/aws/vpcs/${vpcId}`);
  await shows("nat-all", "the VPC lists it");
  await go(s, regional);
  await button("Delete NAT gateway").click();
  await headingIs(s, label("the regional one can be deleted too"), (h) => h === "NAT gateways", false);
  await go(s, "#/aws/internetgateways/igw-1");
  await button("Detach from VPC").click();
  await shows("Detached", "the internet gateway detaches after that");
  noErrors(s, "aws nat");
  await s.ctx.close();
}

/** Step 1.4: both export formats, from a network with changed defaults, an instance and a NAT gateway. */
async function awsExport(browser) {
  const label = (t) => `aws export: ${t}`;
  const empty = await open(browser);
  await go(empty, "#/aws/export");
  check(await until(async () => (await empty.page.locator("main").innerText()).includes("nothing to export yet")), label("an empty network has nothing to export"));
  noErrors(empty, "aws export, empty");
  await empty.ctx.close();

  const vpcId = "vpc-0abcdef0123456789";
  const named = (id, name) => ({ id, tags: [{ key: "Name", value: name }], vpcId });
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const topology = {
    region: "eu-west-2", vpcs: [{ id: vpcId, tags: [{ key: "Name", value: "shop" }], cidrs: ["10.2.0.0/16"], mainRouteTableId: "rtb-main", defaultNetworkAclId: "acl-1" }],
    subnets: [{ ...named("subnet-1", "web"), az: "eu-west-2a", cidr: "10.2.0.0/24" }],
    routeTables: [{ id: "rtb-main", tags: [], vpcId, routes: [{ destination: "0.0.0.0/0", target: { type: "internet-gateway", id: "igw-1" } }] }],
    securityGroups: [{ id: "sg-1", tags: [], vpcId, name: "default", description: "default VPC security group", inbound: [], outbound: [] }],
    networkAcls: [{ id: "acl-1", tags: [], vpcId, inbound: all, outbound: all }], prefixLists: [], internetGateways: [named("igw-1", "edge")],
    natGateways: [{ ...named("nat-1", "out"), availabilityMode: "zonal", subnetId: "subnet-1", networkInterfaceId: "eni-2", privateIp: "10.2.0.5" }],
    instances: [{ id: "i-1", tags: [{ key: "Name", value: "web-1" }], subnetId: "subnet-1", state: "running", os: "Ubuntu", listening: [], networkInterface: { id: "eni-1", privateIp: "10.2.0.4", securityGroupIds: ["sg-1"], autoAssignPublicIp: false } }],
    elasticIps: [{ id: "eipalloc-1", tags: [], publicIp: "203.0.113.1", natGatewayId: "nat-1" }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const has = async (text, what) => check(await until(async () => (await main.locator("pre.code").innerText().catch(() => "")).includes(text)), label(what));
  const saves = async (name, text) => {
    const [d] = await Promise.all([s.page.waitForEvent("download"), main.getByRole("button", { name: `Download ${name}`, exact: true }).click()]);
    check(d.suggestedFilename() === name && fs.readFileSync(await d.path(), "utf8").includes(text), label(`${name} downloads`));
  };
  await go(s, "#/aws/export");
  await has('AWSTemplateFormatVersion: "2010-09-09"', "CloudFormation comes first");
  await has("Type: AWS::EC2::NatGateway", "the template has the NAT gateway");
  await has("GroupName: packetwalk-default", "a changed default group is replaced in the template");
  await saves("main.yaml", "Type: AWS::EC2::Instance");
  await main.getByRole("button", { name: "Terraform", exact: true }).click();
  await has('resource "aws_nat_gateway" "out"', "Terraform has the NAT gateway");
  await has('resource "aws_default_security_group" "default"', "Terraform adopts the changed default group");
  await saves("main.tf", 'resource "aws_instance" "web_1"');
  // It follows changes.
  await go(s, "#/aws/subnets/subnet-1/tags");
  await main.getByLabel("Value of tag 1").fill("front");
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await go(s, "#/aws/export");
  await has("SubnetFront:", "a new name shows up in the template");
  noErrors(s, "aws export");
  await s.ctx.close();
}

/** Step 2.2: every example button in each instance's terminal, the marks a test leaves, and its path on the map. Starts from a 1.4 save. */
async function awsTerminal(browser) {
  const vpcId = "vpc-0abcdef0123456789";
  const named = (id, name) => ({ id, tags: [{ key: "Name", value: name }], vpcId });
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const everything = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const instance = (id, name, os, subnetId, privateIp, port, autoPublicIp) => ({ id, tags: [{ key: "Name", value: name }], subnetId, state: "running", os, listening: [{ protocol: "tcp", port }], networkInterface: { id: `eni-${id}`, privateIp, securityGroupIds: ["sg-1"], autoAssignPublicIp: !!autoPublicIp, ...(autoPublicIp ? { autoPublicIp } : {}) } });
  const topology = {
    region: "eu-west-2", vpcs: [{ id: vpcId, tags: [{ key: "Name", value: "shop" }], cidrs: ["10.2.0.0/16"], mainRouteTableId: "rtb-main", defaultNetworkAclId: "acl-1" }],
    subnets: [{ ...named("subnet-1", "web"), az: "eu-west-2a", cidr: "10.2.0.0/24", routeTableId: "rtb-web" }, { ...named("subnet-2", "data"), az: "eu-west-2b", cidr: "10.2.1.0/24" }],
    routeTables: [{ id: "rtb-main", tags: [], vpcId, routes: [{ destination: "0.0.0.0/0", target: { type: "nat-gateway", id: "nat-1" } }] }, { ...named("rtb-web", "web-routes"), routes: [{ destination: "0.0.0.0/0", target: { type: "internet-gateway", id: "igw-1" } }] }],
    securityGroups: [{ id: "sg-1", tags: [], vpcId, name: "default", description: "default VPC security group", inbound: everything("sgr-2"), outbound: everything("sgr-1") }],
    networkAcls: [{ id: "acl-1", tags: [], vpcId, inbound: all, outbound: all }], prefixLists: [], internetGateways: [named("igw-1", "edge")],
    natGateways: [{ ...named("nat-1", "out"), availabilityMode: "zonal", subnetId: "subnet-1", networkInterfaceId: "eni-2", privateIp: "10.2.0.5" }],
    instances: [instance("i-1", "web-1", "Amazon Linux", "subnet-1", "10.2.0.4", 80, "203.0.113.2"), instance("i-2", "win-1", "Windows", "subnet-1", "10.2.0.6", 443, "203.0.113.3"), instance("i-3", "db-1", "Ubuntu", "subnet-2", "10.2.1.4", 5432)],
    elasticIps: [{ id: "eipalloc-1", tags: [], publicIp: "203.0.113.1", natGatewayId: "nat-1" }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const label = (t) => `aws terminal: ${t}`;
  const log = main.locator('.term [role="log"]');
  const says = async (text, what) => check(await until(async () => (await log.innerText()).includes(text)), label(what));
  const type = async (line) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); };
  for (const [id, name] of [["i-1", "web-1"], ["i-2", "win-1"], ["i-3", "db-1"]]) {
    await go(s, `#/aws/instances/${id}/terminal`);
    const examples = main.locator(".term-examples button");
    const count = await examples.count();
    check(count >= 6, label(`${name} has examples (${count})`));
    for (let n = 0; n < count; n++) {
      const line = await examples.nth(n).innerText();
      await examples.nth(n).click();
      check(await until(async () => (await log.locator(":scope > div").count()) === n + 1), label(`${name}: "${line}" answers`));
      const text = await log.locator(":scope > div").last().innerText();
      check(text.split("\n").length > 1 && !/not found|not recognized|usage|refused|timed out|100% packet loss|False/i.test(text), label(`${name}: "${line}" works`));
    }
  }
  await says("203.0.113.1", "the private instance goes out with the NAT gateway's address");
  await says("10.2.0.5", "traceroute shows the NAT gateway");
  await go(s, "#/aws/map");
  const map = main.locator(".aws-map");
  const caption = async (text, what) => check(await until(async () => (await main.locator(".path-caption").innerText({ timeout: 1000 }).catch(() => "")).includes(text)), label(what));
  await caption("reachable", "the map names the last test");
  check((await map.locator(".path.ok .path-line").count()) === 1 && (await map.locator(".on-path.ok").count()) === 3, label("the map draws the path through both gateways"));
  // Output is kept while pages change. A failed test is red, and stops where it was dropped.
  await go(s, "#/aws/instances/i-3/terminal");
  check((await log.locator(":scope > div").count()) >= 6, label("its output is still there"));
  await type("nc -zv 10.2.0.4 22");
  await says("Connection refused", "a closed port refuses");
  await go(s, "#/aws/routetables/rtb-main/routes");
  await main.getByRole("button", { name: /^(Delete|Remove)/ }).last().click();
  check(await until(async () => (await main.locator("table.grid tbody tr").count()) === 1), label("the way out is deleted"));
  await go(s, "#/aws/instances/i-3/terminal");
  await type("curl https://checkip.amazonaws.com");
  await says("no route to", "then curl says there's no route");
  await go(s, "#/aws/map");
  await caption("failed", "the map says the test failed");
  check((await map.locator(".path.bad .path-x").count()) === 1 && (await map.locator(".path-line").count()) === 0, label("with a cross on the instance, and no line"));
  const marks = await s.page.evaluate(() => JSON.parse(localStorage.getItem("packetwalk.aws.sandbox.v1")).visited);
  check(["egress:i-3:203.0.113.1", "pass-via:nat-1:i-3:198.51.100.20", "fail-at:route-table:i-3:198.51.100.20:tcp-443", "dns:i-3:checkip.amazonaws.com:198.51.100.20"].every((m) => marks.includes(m)), label("tests are recorded for lab steps"));
  await go(s, "#/aws/vpcs/" + vpcId + "/resourcemap");
  await caption("failed", "the VPC's own map shows it too");
  await go(s, "#/aws/instances/i-3");
  await main.getByRole("button", { name: "Stop instance" }).click();
  await go(s, "#/aws/instances/i-3/terminal");
  await type("ip addr");
  await says("The instance is stopped", "a stopped instance answers nothing");
  noErrors(s, "aws terminal");
  await s.ctx.close();
}

/** Step 2.3: Reachability Analyzer. A path that works, one that a security group blocks, the fix, and what AWS's docs don't settle. Starts from a 2.2 save. */
async function awsReachability(browser) {
  const label = (t) => `aws reachability: ${t}`;
  const empty = await open(browser);
  await go(empty, "#/aws/reachability");
  check(await until(async () => (await empty.page.locator("main").innerText()).includes("nothing to analyze yet")), label("an empty network has nothing to analyze"));
  noErrors(empty, "aws reachability, empty");
  await empty.ctx.close();

  const vpcId = "vpc-0abcdef0123456789";
  const named = (id, name) => ({ id, tags: [{ key: "Name", value: name }], vpcId });
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const everything = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const instance = (id, name, subnetId, privateIp, group, autoPublicIp) => ({ id, tags: [{ key: "Name", value: name }], subnetId, state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 80 }], networkInterface: { id: `eni-${id}`, privateIp, securityGroupIds: [group], autoAssignPublicIp: !!autoPublicIp, ...(autoPublicIp ? { autoPublicIp } : {}) } });
  const topology = {
    region: "eu-west-2", vpcs: [{ id: vpcId, tags: [{ key: "Name", value: "shop" }], cidrs: ["10.2.0.0/16"], mainRouteTableId: "rtb-main", defaultNetworkAclId: "acl-1" }],
    subnets: [{ ...named("subnet-1", "web"), az: "eu-west-2a", cidr: "10.2.0.0/24" }, { ...named("subnet-2", "data"), az: "eu-west-2b", cidr: "10.2.1.0/24" }],
    routeTables: [{ id: "rtb-main", tags: [], vpcId, routes: [{ destination: "0.0.0.0/0", target: { type: "internet-gateway", id: "igw-1" } }] }],
    securityGroups: [{ id: "sg-1", tags: [], vpcId, name: "default", description: "default VPC security group", inbound: everything("sgr-2"), outbound: everything("sgr-1") }, { id: "sg-2", tags: [], vpcId, name: "db", description: "database", inbound: [], outbound: everything("sgr-3") }],
    networkAcls: [{ id: "acl-1", tags: [], vpcId, inbound: all, outbound: all }], prefixLists: [], internetGateways: [named("igw-1", "edge")], natGateways: [], elasticIps: [],
    instances: [instance("i-1", "web-1", "subnet-1", "10.2.0.4", "sg-1", "203.0.113.2"), instance("i-2", "db-1", "subnet-2", "10.2.1.4", "sg-2")],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const result = main.getByRole("region", { name: "Analysis explorer" });
  const shows = async (text, what) => check(await until(async () => (await result.innerText({ timeout: 1000 }).catch(() => "")).includes(text)), label(what));
  const run = () => main.getByRole("button", { name: "Create and analyze path" }).click();
  const field = (name) => main.getByRole("combobox", { name, exact: true }).or(main.getByRole("textbox", { name, exact: true }));
  await go(s, "#/aws/reachability");
  await run();
  await shows("Not reachable", "web-1 can't reach db-1");
  await shows("ENI_SG_RULES_MISMATCH", "with AWS's explanation code");
  await result.getByRole("link", { name: "sg-2" }).first().click();
  await headingIs(s, label("the blocking security group opens"), (h) => h.startsWith("db"), false);
  // Put db-1 in the default group instead.
  await s.page.evaluate(() => { window.location.hash = "#/aws/instances/i-2/security"; });
  await main.getByLabel(/default/).check();
  await main.getByRole("button", { name: /^(Save|Change)/ }).first().click();
  await go(s, "#/aws/reachability");
  await shows("The network has changed", "it says when the result is old");
  await result.getByRole("button", { name: "Analyze path again" }).click();
  await shows("Reachable", "the fix works");
  check((await result.locator("ol.hops").count()) === 2 && (await result.locator("ol.hops").first().locator("li").count()) === 9, label("both directions are listed"));
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".path-caption").innerText({ timeout: 1000 }).catch(() => "")).includes("analysis of web-1 to db-1, TCP 80: reachable")), label("the map draws it"));
  await go(s, "#/aws/reachability");
  await field("Source type").selectOption("igw");
  await field("Destination type").selectOption("instance");
  await field("Address on the internet").fill("198.51.100.7");
  await run();
  await shows("Reachable", "the internet reaches web-1 through the gateway");
  await field("Destination").selectOption("i-2");
  await run();
  await shows("IGW_PRIVATE_IP_ASSOCIATION_FOR_INGRESS", "but not db-1, which has no public address");
  await field("Source type").selectOption("instance");
  await field("Destination type").selectOption("ip");
  await field("Destination").fill("198.51.100.7");
  await run();
  await shows("Not simulated", "what AWS's documentation doesn't settle is called that");
  const marks = await s.page.evaluate(() => JSON.parse(localStorage.getItem("packetwalk.aws.sandbox.v1")).visited);
  check(["analyzed:i-1:i-2:tcp-80:ENI_SG_RULES_MISMATCH", "analyzed:i-1:i-2:tcp-80:reachable", "analyzed:igw-1:i-1:tcp-80:reachable"].every((m) => marks.includes(m)) && !marks.some((m) => m.startsWith("pass:")), label("analyses are recorded for lab steps"));
  noErrors(s, "aws reachability");
  await s.ctx.close();
}

/** Step 3.1: VPC peering. Two peered VPCs made by hand from a 2.4 save, an overlap, a rule across the connection, and what stays when it's deleted. */
async function awsPeering(browser) {
  const label = (t) => `aws peering: ${t}`;
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const everything = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const make = (n, name, net) => {
    const vpcId = `vpc-${n}`;
    const tags = (x) => [{ key: "Name", value: x }];
    return {
      vpcs: [{ id: vpcId, tags: tags(name), cidrs: [`${net}.0.0/16`], mainRouteTableId: `rtb-${n}`, defaultNetworkAclId: `acl-${n}` }],
      subnets: [{ id: `subnet-${n}`, tags: tags(`${name}-a`), vpcId, az: "eu-west-2a", cidr: `${net}.1.0/24` }],
      routeTables: [{ id: `rtb-${n}`, tags: [], vpcId, routes: [] }],
      securityGroups: [{ id: `sg-${n}`, tags: [], vpcId, name: "default", description: "default VPC security group", inbound: [], outbound: everything(`sgr-${n}`) }],
      networkAcls: [{ id: `acl-${n}`, tags: [], vpcId, inbound: all, outbound: all }],
      instances: [{ id: `i-${n}`, tags: tags(`${name}-1`), subnetId: `subnet-${n}`, state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 80 }], networkInterface: { id: `eni-${n}`, privateIp: `${net}.1.10`, securityGroupIds: [`sg-${n}`], autoAssignPublicIp: false } }],
    };
  };
  const parts = [make(1, "shop", "10.1"), make(2, "stock", "10.2"), make(3, "copy", "10.1")];
  // As 2.4 saved it: no list of peering connections.
  const topology = { region: "eu-west-2", prefixLists: [], internetGateways: [], natGateways: [], elasticIps: [], ...Object.fromEntries(Object.keys(parts[0]).map((k) => [k, parts.flatMap((p) => p[k])])) };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const create = async (from, to) => {
    await go(s, "#/aws/peerings");
    await button("Create peering connection").first().click();
    await main.getByRole("combobox", { name: "VPC ID (Requester)", exact: true }).selectOption(from);
    await main.getByRole("combobox", { name: "VPC ID (Accepter)", exact: true }).selectOption(to);
    await submit("Create peering connection");
  };
  const type = async (line) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); };
  const log = main.locator('.term [role="log"]');
  const says = async (text, what) => check(await until(async () => (await log.locator(":scope > div").last().innerText({ timeout: 1000 }).catch(() => "")).includes(text)), label(what));

  await go(s, "#/aws/peerings");
  await shows("No peering connections yet", "an older save has none");
  await create("vpc-1", "vpc-3");
  await shows("overlap", "matching blocks: the request fails, and says why");
  check((await button("Accept request").count()) === 0, label("a failed one can't be accepted"));
  await button("Skip the 2 hours").click();
  await headingIs(s, label("and is gone after its two hours"), (h) => h === "Peering connections", false);
  await create("vpc-1", "vpc-2");
  await shows("Pending acceptance", "a good request waits");
  const id = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await go(s, "#/aws/map");
  check((await main.locator(".aws-map .peering-box.pending").count()) === 2, label("the map shows it as pending, in both VPCs"));
  await go(s, `#/aws/peerings/${id}`);
  await button("Accept request").click();
  await shows("Active, but no route leads to it yet", "accepted, and it says what's missing");
  await everyTab(s, "aws peering connection", true);
  for (const [table, cidr] of [["rtb-1", "10.2.0.0/16"], ["rtb-2", "10.1.0.0/16"]]) {
    await go(s, `#/aws/routetables/${table}/routes`);
    check((await field("Destination").inputValue()) === cidr, label(`${table}: the form suggests ${cidr}`));
    await submit("Add route");
    check(await until(async () => (await main.locator("tbody tr", { hasText: id }).innerText({ timeout: 1000 }).catch(() => "")).includes("Active")), label(`${table}: the route is active`));
  }
  await go(s, "#/aws/instances/i-1/terminal");
  await type("nc -zv 10.2.1.10 80");
  await says("timed out", "stock-1's security group still says no");
  await go(s, "#/aws/securitygroups/sg-2/inbound");
  await button("Add rule").click();
  await field("Port range").fill("80");
  await main.getByRole("combobox", { name: "Source type", exact: true }).selectOption("groupId");
  await main.getByRole("combobox", { name: "Source", exact: true }).selectOption({ label: "A group in a peered VPC (type its ID)" });
  await field("Security group ID").fill("sg-3");
  await submit("Save rule");
  await shows("InvalidGroup.NotFound", "a group in a VPC that isn't peered is refused");
  await field("Security group ID").fill("sg-1");
  await submit("Save rule");
  await shows("in shop", "one in the peered VPC is accepted, and named with its VPC");
  await go(s, "#/aws/instances/i-1/terminal");
  await type("nc -zv 10.2.1.10 80");
  await says("succeeded", "then shop-1 reaches stock-1");
  await go(s, "#/aws/map");
  check((await main.locator(".aws-map .path.ok .path-line").count()) === 1 && (await main.locator(".aws-map .on-path.ok").count()) === 4, label("the map draws the path through both badges"));
  await go(s, "#/aws/reachability");
  await main.getByRole("combobox", { name: "Destination", exact: true }).selectOption("i-2");
  await submit("Create and analyze path");
  await shows("Peering connection pcx-", "Reachability Analyzer lists the connection");
  await go(s, "#/aws/export");
  await shows("AWS::EC2::VPCPeeringConnection", "the export has it");
  await go(s, `#/aws/vpcs/vpc-1`);
  check((await main.locator(`a[href="#/aws/peerings/${id}"]`).count()) === 1, label("the VPC's page links to it"));
  await s.page.reload();
  await go(s, `#/aws/peerings/${id}`);
  await button("Delete peering connection").click();
  await headingIs(s, label("deleted, and back to the list"), (h) => h === "Peering connections", false);
  await go(s, "#/aws/routetables/rtb-1/routes");
  await shows("Blackhole", "its routes become blackholes");
  await go(s, "#/aws/securitygroups/sg-2/inbound");
  await shows("(stale)", "and the rule is stale");
  await go(s, "#/aws/export");
  await shows("stale rule", "the export leaves the stale rule out, and says so");
  noErrors(s, "aws peering");
  await s.ctx.close();
}

/** Step 3.2: a transit gateway made by hand from a 3.1 save: three VPCs that all talk, then one kept apart with a second route table, the zone rule, and a private NAT gateway. */
async function awsTransit(browser) {
  const label = (t) => `aws transit gateway: ${t}`;
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const open4 = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const tags = (x) => [{ key: "Name", value: x }];
  const make = (n, name) => ({
    vpcs: [{ id: `vpc-${n}`, tags: tags(name), cidrs: [`10.${n}.0.0/16`], mainRouteTableId: `rtb-${n}`, defaultNetworkAclId: `acl-${n}` }],
    subnets: [
      { id: `subnet-${n}`, tags: tags(`${name}-a`), vpcId: `vpc-${n}`, az: "eu-west-2a", cidr: `10.${n}.1.0/24` },
      { id: `subnet-${n}b`, tags: tags(`${name}-b`), vpcId: `vpc-${n}`, az: "eu-west-2b", cidr: `10.${n}.2.0/24` },
    ],
    routeTables: [{ id: `rtb-${n}`, tags: [], vpcId: `vpc-${n}`, routes: [] }],
    securityGroups: [{ id: `sg-${n}`, tags: [], vpcId: `vpc-${n}`, name: "default", description: "default VPC security group", inbound: open4(`sgr-${n}1`), outbound: open4(`sgr-${n}2`) }],
    networkAcls: [{ id: `acl-${n}`, tags: [], vpcId: `vpc-${n}`, inbound: all, outbound: all }],
    instances: [{ id: `i-${n}`, tags: tags(`${name}-1`), subnetId: `subnet-${n}`, state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 80 }], networkInterface: { id: `eni-${n}`, privateIp: `10.${n}.1.10`, securityGroupIds: [`sg-${n}`], autoAssignPublicIp: false } }],
  });
  const parts = [make(1, "dev"), make(2, "prod"), make(3, "shared")];
  // As 3.1 saved it: nothing about transit gateways.
  const topology = { region: "eu-west-2", prefixLists: [], internetGateways: [], natGateways: [], elasticIps: [], peeringConnections: [], ...Object.fromEntries(Object.keys(parts[0]).map((k) => [k, parts.flatMap((p) => p[k])])) };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const select = (name) => main.getByRole("combobox", { name, exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const type = async (line) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); };
  const log = main.locator('.term [role="log"]');
  const says = async (text, what) => check(await until(async () => (await log.locator(":scope > div").last().innerText({ timeout: 1000 }).catch(() => "")).includes(text)), label(what));
  const idHere = async () => (await s.page.evaluate(() => window.location.hash)).split("/")[3];

  await go(s, "#/aws/transitgateways");
  await shows("No transit gateways yet", "an older save has none");
  await button("Create transit gateway").first().click();
  await field("Name tag (optional)").fill("hub");
  await submit("Create transit gateway");
  await shows("Nothing is attached yet", "created, and it says what's next");
  const tgw = await idHere();
  await everyTab(s, "aws transit gateway", true);
  const attachments = [];
  for (const n of [1, 2, 3]) {
    await go(s, "#/aws/tgwattachments");
    await button("Create transit gateway attachment").first().click();
    check((await select("VPC ID").inputValue()) === `vpc-${n}`, label(`the form suggests VPC ${n}, which isn't attached yet`));
    if (n === 1) await select("eu-west-2b").selectOption("");
    await submit("Create transit gateway attachment");
    // The zones are on the form too, so wait for the attachment's own page: going on before it's drawn left the form open for the next one.
    check(await until(async () => (await idHere())?.startsWith("tgw-attach-") && (await s.page.locator("nav.res-menu a").count()) > 0), label(`VPC ${n}'s attachment has a page`));
    await shows(n === 1 ? "eu-west-2a" : "eu-west-2a, eu-west-2b", `VPC ${n} is attached`);
    attachments.push(await idHere());
  }
  await everyTab(s, "aws transit gateway attachment", true);
  for (const n of [1, 2, 3]) {
    await go(s, `#/aws/routetables/rtb-${n}/routes`);
    await field("Destination").fill("10.0.0.0/8");
    await submit("Add route");
    check(await until(async () => (await main.locator("tbody tr", { hasText: tgw }).innerText({ timeout: 1000 }).catch(() => "")).includes("Active")), label(`VPC ${n}: the route is active`));
  }
  await go(s, "#/aws/instances/i-1/terminal");
  await type("nc -zv 10.2.1.10 80");
  await says("succeeded", "dev reaches prod while all share one table");
  await go(s, "#/aws/map");
  check((await main.locator(".aws-map .tgw-box").count()) === 3 && (await main.locator(".aws-map .path.ok .path-line").count()) === 1 && (await main.locator(".aws-map .on-path.ok").count()) >= 4, label("the map draws the path through the transit gateway's badges"));

  await go(s, "#/aws/tgwroutetables");
  await main.locator("tbody a[href^='#/aws/tgwroutetables/']").first().click();
  await until(async () => (await idHere())?.startsWith("tgw-rtb-"));
  const shared = await idHere();
  await everyTab(s, "aws transit gateway route table", true);
  await go(s, `#/aws/tgwroutetables/${shared}/routes`);
  await shows("Propagated", "its routes came by propagation");
  await go(s, `#/aws/tgwroutetables/${shared}/associations`);
  await button("Delete the association of dev, 10.1.0.0/16").click();
  await go(s, "#/aws/tgwroutetables");
  await button("Create transit gateway route table").first().click();
  await field("Name tag (optional)").fill("dev-only");
  await submit("Create transit gateway route table");
  await shows("Nothing is associated with this table", "a second table starts empty");
  const own = await idHere();
  await select("Choose attachment").selectOption(attachments[1]);
  await submit("Create association");
  await shows("Resource.AlreadyAssociated", "an attachment has one association at a time");
  await select("Choose attachment").selectOption(attachments[0]);
  await submit("Create association");
  await go(s, `#/aws/tgwroutetables/${own}/propagations`);
  await select("Choose attachment").selectOption(attachments[2]);
  await submit("Create propagation");
  await go(s, "#/aws/instances/i-1/terminal");
  await type("nc -zv 10.3.1.10 80");
  await says("succeeded", "dev reaches shared by the new table");
  await type("nc -zv 10.2.1.10 80");
  await says("timed out", "and not prod any more");
  await go(s, `#/aws/tgwroutetables/${own}/routes`);
  await field("CIDR").fill("10.3.0.0/16");
  await select("Choose attachment").selectOption("blackhole");
  await submit("Create static route");
  await shows("Blackhole", "a static blackhole takes the propagated route's place");
  await button("Delete the static route to 10.3.0.0/16").click();
  await shows("Propagated", "which comes back when it's deleted");
  await go(s, "#/aws/reachability");
  await select("Destination").selectOption("i-3");
  await submit("Create and analyze path");
  await shows("Transit gateway route table tgw-rtb-", "Reachability Analyzer lists the route table");
  await go(s, "#/aws/export");
  await shows("AWS::EC2::TransitGatewayRouteTablePropagation", "the export has it");

  await go(s, "#/aws/natgateways");
  await button("Create NAT gateway").first().click();
  await select("Connectivity type").selectOption("private");
  await submit("Create NAT gateway");
  await shows("through a transit gateway", "a private NAT gateway needs no address or internet gateway");
  await go(s, "#/aws/vpcs/vpc-1");
  check((await main.locator(`a[href="#/aws/tgwattachments/${attachments[0]}"]`).count()) === 1, label("the VPC's page links to its attachment"));
  await s.page.reload();
  await go(s, `#/aws/transitgateways/${tgw}`);
  await button("Delete transit gateway").click();
  await shows("DependencyViolation", "it can't be deleted while VPCs are attached");
  await go(s, `#/aws/tgwattachments/${attachments[2]}`);
  await button("Delete transit gateway attachment").click();
  await headingIs(s, label("an attachment can"), (h) => h === "Transit gateway attachments", false);
  await go(s, "#/aws/routetables/rtb-3/routes");
  await shows("Blackhole", "and the VPC's route becomes a blackhole");
  noErrors(s, "aws transit gateway");
  await s.ctx.close();
}

/** Step 2.4: every AWS lab played from the Labs page, following each step's own link, then the sandbox's gallery. Azure's own labs stay as they were. */
async function awsLabs(browser) {
  const s = await open(browser, fixture("save-lab-half-done.json"));
  const main = s.page.locator("main");
  const label = (t) => `aws labs: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const type = async (line) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); };
  const card = (title) => main.locator("button.lab-card").filter({ has: s.page.getByText(title, { exact: true }) });
  const pick = async (name, option) => { const f = main.getByRole("combobox", { name, exact: true }); await f.selectOption({ label: await f.locator("option", { hasText: option }).first().innerText() }); };
  const azureLab = () => s.page.evaluate(() => localStorage.getItem("packetwalk.topology.v1"));
  const azureBefore = await azureLab();
  const isolatedTab = async (tab) => {
    await go(s, "#/aws/tgwroutetables");
    await go(s, `${await main.locator("tbody tr", { hasText: "isolated" }).locator("a[href^='#/aws/tgwroutetables/']").first().getAttribute("href")}/${tab.toLowerCase()}`);
  };
  /** Starts on hub-routes' associations, where the step's link leads. */
  const moveToIsolated = async (vpc) => {
    await button(`Delete the association of ${vpc}`).click();
    await isolatedTab("Associations");
    await pick("Choose attachment", vpc);
    await submit("Create association");
  };
  /** sam, or his role in one of the organization's accounts. */
  const actAs = async (account) => {
    // By way of sam: a role in one account isn't trusted by the next.
    for (const name of ["sam", ...(account ? [`OrganizationAccountAccessRole · ${account}`] : [])]) await s.page.locator("header .account select").selectOption({ label: name });
  };
  const newVpc = async (cidr) => { await button("Create VPC").click(); await field("IPv4 CIDR block").fill(cidr); await submit("Create VPC"); };
  const PLAY = {
    "Give a private subnet internet access": [
      () => type("curl https://checkip.amazonaws.com"),
      () => main.getByLabel("Which route would an address take?").fill("198.51.100.20"),
      async () => {
        await button("Create NAT gateway").click();
        await submit("Allocate Elastic IP");
        await until(async () => /^\d/.test(await main.locator("label", { hasText: "Elastic IP allocation ID" }).locator("option").first().innerText()));
        await submit("Create NAT gateway");
      },
      async () => { await pick("Target", "NAT Gateway"); await submit("Add route"); },
      () => type("curl https://checkip.amazonaws.com"),
      async () => { await pick("Source type", "Internet gateways"); await pick("Destination", "app-1"); await field("Destination port").fill("8080"); await submit("Create and analyze path"); },
    ],
    "Peer two VPCs": [
      () => type("nc -zv 10.20.1.10 5432"),
      async () => { await button("Create peering connection").click(); await pick("VPC ID (Requester)", "app"); await pick("VPC ID (Accepter)", "data"); await submit("Create peering connection"); },
      async () => { await main.locator("tbody tr", { hasText: "Pending acceptance" }).locator("a[href^='#/aws/peerings/']").click(); await button("Accept request").click(); },
      async () => { await field("Destination").fill("10.20.0.0/16"); await submit("Add route"); },
      async () => { const f = main.getByRole("combobox", { name: "Target", exact: true }); await f.selectOption({ index: 1 }); await field("Destination").fill("10.10.0.0/16"); await submit("Add route"); },
      async () => {
        await button("Add rule").click();
        await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("Custom TCP");
        await field("Port range").fill("5432");
        await main.getByRole("combobox", { name: "Source type", exact: true }).selectOption("groupId");
        await pick("Source", "A group in a peered VPC");
        await field("Security group ID").fill("sg-000000000000000c1");
        await submit("Save rule");
      },
      () => type("nc -zv 10.20.1.10 5432"),
      () => type("ping 10.30.1.10"),
    ],
    "The network ACL forgot the return traffic": [
      () => type("nc -zv 10.1.1.10 8080"),
      () => {},
      async () => { await field("Destination port").fill("8080"); await submit("Create and analyze path"); },
      async () => {
        await button("Add new rule").click();
        await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("Custom TCP");
        await field("Port range").fill("1024-65535");
        await field("Destination").fill("10.1.0.0/24");
        await submit("Save rule");
      },
      () => type("nc -zv 10.1.1.10 8080"),
      () => type("ping 10.1.1.10"),
    ],
    "S3 traffic still goes through the NAT": [
      () => type("aws s3 ls s3://packetwalk-reports"),
      () => main.getByLabel("Which route would an address take?").fill("198.51.100.65"),
      async () => { await main.locator("label.toggle", { hasText: "DNS hostnames" }).click(); await submit("Save"); },
      async () => {
        await button("Create endpoint").first().click();
        await field("Name (optional)").fill("s3-endpoint");
        await main.getByRole("checkbox", { name: /private-routes/ }).check();
        await submit("Create endpoint");
      },
      () => type("aws s3 ls s3://packetwalk-reports"),
      () => type("curl https://checkip.amazonaws.com"),
    ],
    "The VPC can't resolve on-premises names": [
      () => type("nslookup files.corp.example"),
      () => {},
      async () => {
        await button("Create rule").first().click();
        await field("Rule name (optional)").fill("corp");
        await main.getByRole("textbox", { name: "Domain name", exact: true }).fill("corp.example");
        await main.getByRole("textbox", { name: "Target IP addresses", exact: true }).fill("192.168.1.53");
        await submit("Create rule");
      },
      async () => {
        await main.locator("tbody a[href^='#/aws/resolverrules/']").first().click();
        await main.getByRole("link", { name: "Associate a VPC", exact: true }).click();
        await pick("VPC", "app");
        await submit("Associate");
      },
      () => type("nslookup files.corp.example"),
      async () => {
        await button("Add rule").click();
        await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("Custom UDP");
        await field("Port range").fill("53");
        await field("Destination").fill("192.168.1.53/32");
        await submit("Save rule");
      },
      async () => {
        await type("nslookup files.corp.example");
        await until(async () => (await main.locator('.term [role="log"]').innerText()).includes("192.168.1.10"));
        await go(s, "#/aws/map");
        check(await until(async () => (await main.locator(".aws-map .resolver-box.on-path.ok").count()) === 1), label("the map draws the forwarded query from the endpoint"));
      },
      () => type("nc -zv files.corp.example 443"),
    ],
    "Every target is unhealthy behind the ALB": [
      async () => {
        await submit("Send request");
        check(await until(async () => (await main.locator(".banner.bad").innerText({ timeout: 1000 }).catch(() => "")).includes("504 Gateway Timeout")), label("the load balancer answers 504"));
      },
      async () => check(await until(async () => (await main.locator("tbody code").allInnerTexts()).join() === "Target.Timeout,Target.Timeout"), label("both targets time out")),
      async () => {
        await button("Add rule").click();
        await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("HTTP");
        await main.getByRole("combobox", { name: "Source type", exact: true }).selectOption("groupId");
        await pick("Source", /^alb/);
        await submit("Save rule");
      },
      async () => {
        await submit("Send request");
        check(await until(async () => (await main.locator(".banner.ok").innerText({ timeout: 1000 }).catch(() => "")).includes("although it's unhealthy")), label("then it answers 200, through an unhealthy target"));
      },
      async () => {
        await go(s, "#/aws/targetgroups/00000000000003a2/targets");
        check(await until(async () => (await main.locator("tbody code").allInnerTexts()).join() === "Target.ResponseCodeMismatch,Target.ResponseCodeMismatch"), label("both targets give the wrong code"));
      },
      async () => { await main.getByRole("textbox", { name: "Health check path", exact: true }).fill("/"); await submit("Save changes"); },
    ],
    "Keep dev apart from prod": [
      () => type("nc -zv 10.50.1.10 443"),
      () => {},
      async () => { await button("Create transit gateway route table").click(); await field("Name tag (optional)").fill("isolated"); await submit("Create transit gateway route table"); },
      async () => { await isolatedTab("Propagations"); await pick("Choose attachment", "shared"); await submit("Create propagation"); },
      () => moveToIsolated("dev, 10.40.0.0/16"),
      () => moveToIsolated("prod, 10.50.0.0/16"),
      () => type("nc -zv 10.50.1.10 443"),
      async () => { await type("nc -zv 10.60.1.10 443"); await go(s, "#/aws/instances/i-000000000000001b1/terminal"); await type("nc -zv 10.60.1.10 443"); },
    ],
    "Inspect traffic between VPCs": [
      () => type("nc -zv 10.120.1.10 5432"),
      () => {},
      async () => { await field("CIDR").fill("0.0.0.0/0"); await pick("Choose attachment", "inspection"); await submit("Create static route"); },
      async () => { await button("Delete the propagation of app, 10.110.0.0/16").click(); await button("Delete the propagation of data, 10.120.0.0/16").click(); },
      async () => { await type("nc -zv 10.120.1.10 5432"); check(await until(async () => (await main.locator('.term [role="log"]').innerText()).includes("Appliance mode keeps both in one zone")), label("the terminal explains the two zones")); },
      async () => { await main.getByRole("checkbox", { name: "Appliance mode support", exact: true }).check(); await submit("Modify transit gateway attachment"); },
      async () => {
        await type("nc -zv 10.120.1.10 5432");
        await until(async () => (await main.locator('.term [role="log"]').innerText()).includes("succeeded"));
        await go(s, "#/aws/map");
        check((await main.locator(".aws-map .firewall-box.on-path.ok").count()) === 1 && (await main.locator(".aws-map .tgw-box.on-path.ok").count()) === 3, label("the map shows the detour through one firewall endpoint"));
      },
      async () => {
        await button("Add rule").click();
        await main.getByRole("combobox", { name: "Action", exact: true }).selectOption("DROP");
        for (const [name, value] of [["Source", "10.110.0.0/16"], ["Destination", "10.120.0.0/16"], ["Destination port", "22"]]) await main.getByRole("textbox", { name, exact: true }).fill(value);
        await submit("Save rule");
      },
      () => type("nc -zv 10.120.1.10 22"),
    ],
    "An SCP blocks the new VPC": [
      async () => { await actAs("network"); await newVpc("10.1.0.0/16"); check(await until(async () => (await main.locator('[role="alert"]').first().innerText().catch(() => "")).includes("with an explicit deny in a service control policy")), label("the network account's administrator is stopped by a service control policy")); },
      () => {},
      () => {},
      async () => { await actAs(); await pick("Policy", "central-network"); await submit("Attach policy"); },
      () => button("Detach from Root").click(),
      async () => { await actAs("network"); await newVpc("10.1.0.0/16"); check(await until(async () => /^#\/aws\/vpcs\/vpc-/.test(await s.page.evaluate(() => window.location.hash))), label("then the VPC is there")); },
      async () => { await actAs("shop-prod"); await newVpc("10.30.0.0/16"); },
      async () => { await type("curl https://checkip.amazonaws.com"); check(await until(async () => (await main.locator('.term [role="log"]').innerText()).includes("203.0.113.20")), label("shop-1 leaves from the network account's NAT gateway")); },
    ],
    "The change set wants to replace the VPC": [
      async () => { check((await main.innerText()).includes("Replaced, and the old one is deleted"), label("the change set says that the VPC is replaced")); },
      () => button("Delete change set").click(),
      async () => {
        await button("Update").click();
        const box = main.locator("#stack-template");
        await box.fill(`${await box.inputValue()}  MoreRoom: { Type: AWS::EC2::VPCCidrBlock, Properties: { VpcId: !Ref Vpc, CidrBlock: 10.50.1.0/24 } }\n  BatchSubnet: { Type: AWS::EC2::Subnet, DependsOn: MoreRoom, Properties: { VpcId: !Ref Vpc, AvailabilityZone: eu-west-2a, CidrBlock: 10.50.1.0/25 } }\n`);
        await button("Create change set").click();
      },
      () => button("Execute change set").click(),
      () => type("nc -zv 10.50.0.140 5432"),
      async () => { await button("Detect drift").click(); check(await until(async () => (await main.innerText()).includes("AppGroup: drift details")), label("drift detection finds the rule that was added by hand")); },
      async () => {
        await button("Delete rule 2").click();
        await go(s, "#/aws/stacks");
        await main.locator("tbody a", { hasText: "orders" }).click();
        await button("Detect drift").click();
        check(await until(async () => (await main.innerText()).includes("Stack drift status: IN_SYNC")), label("and nothing any more once it's gone"));
      },
    ],
    "The branch can't reach the VPC": [
      () => submit("Test connection"),
      () => {},
      () => {},
      async () => {
        await main.getByRole("checkbox", { name: /^Propagate from orders-vgw/ }).check();
        await go(s, "#/aws/routetables/rtb-000000000000005a1/routes");
        check(await until(async () => (await main.locator("tbody tr", { hasText: "192.168.10.0/24" }).getByText("By route propagation").count()) === 1), label("the static prefix is propagated to the subnet's table"));
      },
      () => submit("Test connection"),
      async () => { await pick("From", "till-1"); await submit("Test connection"); },
      async () => { await main.locator("form textarea").fill("192.168.10.0/24\n192.168.20.0/24"); await submit("Save changes"); },
      async () => { await pick("From", "till-1"); await submit("Test connection"); check(await until(async () => (await main.locator(".banner.ok").innerText().catch(() => "")).startsWith("Reachable")), label("till-1 reaches orders-1")); },
    ],
  };
  /** Subnets in each lab's network and each gallery template: two, unless it's listed here. */
  const SUBNETS = { "A pipeline that deploys the network": 1, "The change set wants to replace the VPC": 3, "A network made by a CloudFormation stack": 3, "An SCP blocks the new VPC": 1, "Landing zone with seven accounts": 0, "Every target is unhealthy behind the ALB": 4, "Web servers behind an Application Load Balancer": 4, "Peer two VPCs": 3, "The VPC can't resolve on-premises names": 3, "Names from another network's DNS server": 3, "Three VPCs, two peering connections": 3, "Keep dev apart from prod": 3, "Dev and prod apart, with shared services": 3, "Inspect traffic between VPCs": 6, "Traffic between VPCs through a firewall": 6, "The branch can't reach the VPC": 1, "A branch over a Site-to-Site VPN": 1, "Direct Connect with a VPN as backup": 1, "Direct Connect to many VPCs": 2 };
  check(JSON.stringify(Object.keys(PLAY)) === JSON.stringify(expected.awsLabs), label("every lab is played"));
  await go(s, "#/aws");
  for (const [n, title] of expected.awsLabs.entries()) {
    await go(s, "#/labs");
    if (!check((await card(title).count()) === 1, label(`"${title}" is listed`), true)) continue;
    check((await main.locator("li").filter({ has: s.page.getByText(title, { exact: true }) }).getByText("Same idea in Azure").count()) === (expected.awsLabsWithoutPair.includes(title) ? 0 : 1), label(`"${title}" names its Azure lab, if it has one`), true);
    s.dialogs.length = 0;
    await card(title).click();
    check(await until(async () => (await main.locator("h2").allTextContents()).includes(`Lab: ${title}`)), label(`"${title}" starts`));
    check(s.dialogs.length === (n ? 1 : 0), label(`"${title}": asks only when another lab's network would go`), true);
    if (!n) await button("Guided").click();
    const steps = PLAY[title];
    check((await main.locator("ol.steps > li").count()) === steps.length && (await main.locator("ol.steps > li.done").count()) === 0, label(`"${title}" shows ${steps.length} steps, none ticked`), true);
    for (const [i, act] of steps.entries()) {
      await go(s, "#/aws");
      s.where = `${title}, step ${i + 1}`;
      if (!check((await main.locator("ol.steps > li.done").count()) === i, label(`"${title}": ${i} steps done before step ${i + 1}`), true)) return;
      await go(s, await main.locator("ol.steps > li.current a.cmd").getAttribute("href"));
      await headingIs(s, label(`"${title}", step ${i + 1}`), realPage);
      await act();
      const want = i + 1 === steps.length ? "Lab complete" : `Step ${i + 2} of ${steps.length}`;
      if (!check(await until(async () => (await s.page.locator(".guide-count").textContent({ timeout: 1000 }).catch(() => "")) === want), label(`"${title}": step ${i + 1} ticks`), true)) return;
    }
    await go(s, "#/aws/map");
    check((await main.locator(".aws-map .subnet-box").count()) === (SUBNETS[title] ?? 2) && (await main.locator(".path-caption").count()) === 1, label(`"${title}": the map draws the network and the last test`), true);
    // prod-1 to repo-1 was the last test: dev is attached to the same transit gateway, but wasn't part of it.
    if (title === "Keep dev apart from prod") check((await main.locator(".aws-map .tgw-box").count()) === 3 && (await main.locator(".aws-map .tgw-box.on-path.ok").count()) === 2, label("the map marks only the attachments the test used"));
    await go(s, "#/aws");
    check(await until(async () => (await main.locator(".banner.ok", { hasText: "Lab complete." }).count()) === 1), label(`"${title}" completes`));
  }
  await s.page.reload();
  await headingIs(s, label("still in the lab after a reload"), (h) => h === "Console Home");
  check((await main.locator(".banner.ok", { hasText: "Lab complete." }).count()) === 1, label("still complete after a reload"));
  await go(s, "#/labs");
  check(await until(async () => (await main.locator(".lab-done").count()) === expected.awsLabs.length), label("all are marked finished"));
  await go(s, "#/aws");
  await button("Reset lab").click();
  check(await until(async () => (await main.locator("ol.steps > li.done").count()) === 0), label("Reset lab starts it again"));
  // The sandbox and its gallery.
  await button("Sandbox").click();
  const listed = await main.locator(".gallery-item strong").allTextContents();
  check(JSON.stringify(listed) === JSON.stringify(expected.awsGallery), label("the gallery lists its templates"));
  check((await main.locator(".gallery-item.active strong").innerText()) === expected.awsGallery[0] && (await s.page.locator(".guidebar").count()) === 0, label("the sandbox is its own network, without a guide"));
  for (const title of [...expected.awsGallery].reverse()) {
    s.dialogs.length = 0;
    await main.locator(".gallery-item").filter({ has: s.page.getByText(title, { exact: true }) }).getByRole("button", { name: "Start from this" }).click();
    check(await until(async () => (await main.locator(".gallery-item.active strong").innerText()) === title) && s.dialogs.length === 1, label(`template "${title}" starts, after asking`));
    for (const page of ["instances", "subnets", "routetables", "networkacls", "map", "export"]) { await go(s, `#/aws/${page}`); await headingIs(s, label(`template "${title}", ${page}`), realPage); }
    await go(s, "#/aws/subnets");
    check((await main.locator("table.grid tbody tr").count()) === (title === expected.awsGallery[0] ? 0 : SUBNETS[title] ?? 2), label(`template "${title}": its subnets are listed`), true);
    await go(s, "#/aws");
  }
  await button("Labs").click();
  await go(s, "#/aws/vpcs");
  // The last lab's own VPCs.
  check((await main.locator("tbody tr").count()) === 1 && (await main.locator("tbody tr", { hasText: "10.130.0.0/16" }).count()) === 1, label("the lab's network is kept while the sandbox changes"));
  check((await azureLab()) === azureBefore, label("the Azure lab is untouched"));
  // The welcome page starts the first AWS lab.
  await go(s, "#/welcome");
  await s.page.getByRole("group", { name: "Pick a cloud" }).getByRole("button", { name: "AWS" }).click();
  await s.page.getByRole("button", { name: "Start the first lab" }).first().click();
  check(await until(async () => (await main.locator("h2").allTextContents()).includes(`Lab: ${expected.awsLabs[0]}`)), label("the welcome page starts the first one"));
  noErrors(s, "aws labs");
  await s.ctx.close();
}

/** Step 4.1a: DNS attributes, instances' names, a DHCP option set and DNS over peering, starting from a 3.3 save (no list of option sets, no DNS settings on the VPCs). */
async function awsDns(browser) {
  const label = (t) => `aws dns: ${t}`;
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const any = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const tags = (x) => [{ key: "Name", value: x }];
  const make = (n, name, net) => ({
    vpcs: [{ id: `vpc-${n}`, tags: tags(name), cidrs: [`${net}.0.0/16`], mainRouteTableId: `rtb-${n}`, defaultNetworkAclId: `acl-${n}` }],
    subnets: [{ id: `subnet-${n}`, tags: tags(`${name}-a`), vpcId: `vpc-${n}`, az: "eu-west-2a", cidr: `${net}.1.0/24` }],
    routeTables: [{ id: `rtb-${n}`, tags: [], vpcId: `vpc-${n}`, routes: [{ destination: "0.0.0.0/0", target: { type: "internet-gateway", id: `igw-${n}` } }] }],
    internetGateways: [{ id: `igw-${n}`, tags: [], vpcId: `vpc-${n}` }],
    securityGroups: [{ id: `sg-${n}`, tags: [], vpcId: `vpc-${n}`, name: "default", description: "default VPC security group", inbound: any(`sgr-${n}1`), outbound: any(`sgr-${n}2`) }],
    networkAcls: [{ id: `acl-${n}`, tags: [], vpcId: `vpc-${n}`, inbound: all, outbound: all }],
    instances: [{ id: `i-${n}`, tags: tags(`${name}-1`), subnetId: `subnet-${n}`, state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 80 }], networkInterface: { id: `eni-${n}`, privateIp: `${net}.1.10`, securityGroupIds: [`sg-${n}`], autoAssignPublicIp: true, autoPublicIp: `203.0.113.${n}` } }],
  });
  const parts = [make(1, "shop", "10.1"), make(2, "stock", "10.2")];
  const topology = { region: "eu-west-2", prefixLists: [], natGateways: [], elasticIps: [], transitGateways: [], transitGatewayAttachments: [], transitGatewayRouteTables: [], peeringConnections: [{ id: "pcx-1", tags: [], requesterVpcId: "vpc-1", accepterVpcId: "vpc-2", status: "active" }], ...Object.fromEntries(Object.keys(parts[0]).map((k) => [k, parts.flatMap((p) => p[k])])) };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const flip = (name) => main.locator("label.toggle", { hasText: name }).click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const type = async (line) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); };
  const last = () => main.locator('.term [role="log"] > div').last().innerText({ timeout: 1000 }).catch(() => "");
  const says = async (line, text, what) => { await type(line); check(await until(async () => (await last()).includes(line) && (await last()).includes(text)), label(what)); };
  const names = ["ec2-203-0-113-1.eu-west-2.compute.amazonaws.com", "ec2-203-0-113-2.eu-west-2.compute.amazonaws.com"];

  await go(s, "#/aws/instances/i-1/terminal");
  await says("nslookup example.com", "10.1.0.2#53", "an older save has DNS, as before");
  await says("nslookup ip-10-1-1-10", "NXDOMAIN", "but no private names");
  await go(s, "#/aws/peerings/pcx-1/dns");
  await flip("Accepter DNS resolution");
  await submit("Save changes");
  await shows("InvalidVpcPeeringConnectionState.DnsHostnamesDisabled", "peering DNS needs DNS hostnames in both VPCs");
  for (const n of [1, 2]) {
    await go(s, `#/aws/vpcs/vpc-${n}/dns`);
    await flip("DNS hostnames");
    await submit("Save");
    check(await until(async () => main.locator("form").getByRole("button", { name: "Save", exact: true }).isDisabled()), label(`vpc-${n}: DNS hostnames are saved`));
  }
  await go(s, "#/aws/instances/i-1");
  await shows(names[0], "the instance has a public DNS name");
  await go(s, "#/aws/instances/i-1/terminal");
  await says("nslookup ip-10-1-1-10", "ip-10-1-1-10.eu-west-2.compute.internal", "its short private name is completed");
  await says(`nslookup ${names[1]}`, "Address: 203.0.113.2", "a peer's public name gives its public address");
  await go(s, "#/aws/peerings/pcx-1/dns");
  await flip("Accepter DNS resolution");
  await submit("Save changes");
  check(await until(async () => main.getByRole("button", { name: "Save changes", exact: true }).isDisabled()), label("the peering's DNS settings are saved"));
  await everyTab(s, "aws peering connection with DNS", true);
  await go(s, "#/aws/instances/i-1/terminal");
  await says(`nslookup ${names[1]}`, "Address: 10.2.1.10", "and its private address once the accepter allows it");
  await go(s, "#/aws/dhcpoptions");
  await main.getByRole("button", { name: "Create DHCP option set", exact: true }).first().click();
  await field("DHCP option set name (optional)").fill("corp");
  await field("Domain name servers").fill("");
  await field("Domain name").fill("corp.example");
  await submit("Create DHCP option set");
  await shows("MissingParameter", "a set needs a server of some kind");
  await field("Domain name servers").fill("198.51.100.53");
  await submit("Create DHCP option set");
  await headingIs(s, label("the set has a page"), (h) => h.startsWith("corp"), false);
  await everyTab(s, "aws DHCP option set", true);
  const id = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await go(s, "#/aws/vpcs/vpc-1/dns");
  await main.getByRole("combobox", { name: "DHCP option set", exact: true }).selectOption(id);
  await submit("Save");
  await everyTab(s, "aws VPC with DNS settings", true);
  await go(s, "#/aws/instances/i-1/terminal");
  await says("nslookup example.com", "198.51.100.53#53", "its VPC's instances use the new server");
  await s.page.reload();
  await go(s, `#/aws/dhcpoptions/${id}`);
  await main.getByRole("button", { name: "Delete DHCP option set", exact: true }).click();
  await shows("DependencyViolation", "it can't be deleted while a VPC uses it");
  await go(s, "#/aws/export");
  for (const type of ["AWS::EC2::DHCPOptions", "AWS::EC2::VPCDHCPOptionsAssociation", "EnableDnsHostnames", "PeerVpcPeeringConnectionOptions"]) await shows(type, `the export has ${type}`);
  await go(s, "#/aws/vpcs/vpc-1/dns");
  await main.getByRole("combobox", { name: "DHCP option set", exact: true }).selectOption("");
  await flip("DNS resolution");
  await submit("Save");
  await go(s, "#/aws/instances/i-1/terminal");
  await says("curl http://example.com/", "Could not resolve host", "with DNS resolution off, nothing resolves");
  noErrors(s, "aws dns");
  await s.ctx.close();
}

/** Step 4.1b: a private hosted zone with its records and VPCs, starting from a 4.1a save (no list of zones). */
async function awsZones(browser) {
  const label = (t) => `aws hosted zones: ${t}`;
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const any = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const tags = (x) => [{ key: "Name", value: x }];
  const make = (n, name, net) => ({
    vpcs: [{ id: `vpc-${n}`, tags: tags(name), cidrs: [`${net}.0.0/16`], mainRouteTableId: `rtb-${n}`, defaultNetworkAclId: `acl-${n}` }],
    subnets: [{ id: `subnet-${n}`, tags: tags(`${name}-a`), vpcId: `vpc-${n}`, az: "eu-west-2a", cidr: `${net}.1.0/24` }],
    routeTables: [{ id: `rtb-${n}`, tags: [], vpcId: `vpc-${n}`, routes: [] }],
    securityGroups: [{ id: `sg-${n}`, tags: [], vpcId: `vpc-${n}`, name: "default", description: "default VPC security group", inbound: any(`sgr-${n}1`), outbound: any(`sgr-${n}2`) }],
    networkAcls: [{ id: `acl-${n}`, tags: [], vpcId: `vpc-${n}`, inbound: all, outbound: all }],
    instances: [10, 11].map((h) => ({ id: `i-${n}${h}`, tags: tags(`${name}-${h}`), subnetId: `subnet-${n}`, state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 80 }], networkInterface: { id: `eni-${n}${h}`, privateIp: `${net}.1.${h}`, securityGroupIds: [`sg-${n}`], autoAssignPublicIp: false } })),
  });
  const parts = [make(1, "shop", "10.1"), make(2, "stock", "10.2")];
  const topology = { region: "eu-west-2", prefixLists: [], dhcpOptions: [], internetGateways: [], natGateways: [], elasticIps: [], transitGateways: [], transitGatewayAttachments: [], transitGatewayRouteTables: [], peeringConnections: [], ...Object.fromEntries(Object.keys(parts[0]).map((k) => [k, parts.flatMap((p) => p[k])])) };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const last = () => main.locator('.term [role="log"] > div').last().innerText({ timeout: 1000 }).catch(() => "");
  const says = async (line, text, what) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); check(await until(async () => (await last()).includes(line) && (await last()).includes(text)), label(what)); };
  const formGone = () => until(async () => (await main.locator("form").count()) === 0);

  await go(s, "#/aws/hostedzones");
  await main.getByRole("button", { name: "Create hosted zone", exact: true }).first().click();
  await field("Domain name").fill("com");
  await submit("Create hosted zone");
  await shows("InvalidDomainName", "a top-level domain is refused");
  await field("Domain name").fill("corp.example");
  await submit("Create hosted zone");
  await headingIs(s, label("the zone has a page"), (h) => h === "corp.example | Records", false);
  const id = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await shows("can't use this zone yet", "it says that the VPC's DNS settings are off");
  const record = async (name, type, value) => {
    await main.getByRole("button", { name: "Create record", exact: true }).first().click();
    await field("Record name").fill(name);
    await main.getByRole("combobox", { name: "Record type", exact: true }).selectOption(type);
    await main.getByRole("textbox", { name: "Value", exact: true }).fill(value);
    await submit("Create record");
  };
  await record("web", "A", "10.1.1.300");
  await shows("InvalidChangeBatch", "a wrong address is refused");
  await main.getByRole("textbox", { name: "Value", exact: true }).fill("10.1.1.11");
  await submit("Create record");
  check(await formGone(), label("an A record is created"));
  await record("app", "CNAME", "web.corp.example");
  check(await formGone(), label("a CNAME record is created"));
  await go(s, "#/aws/instances/i-110/terminal");
  await says("nslookup web.corp.example", "needs both DNS resolution", "the zone needs DNS hostnames");
  await go(s, "#/aws/vpcs/vpc-1/dns");
  await main.locator("label.toggle", { hasText: "DNS hostnames" }).click();
  await submit("Save");
  check(await until(async () => main.locator("form").getByRole("button", { name: "Save", exact: true }).isDisabled()), label("DNS hostnames are saved"));
  await go(s, "#/aws/instances/i-110/terminal");
  await says("nslookup app.corp.example", "canonical name = web.corp.example.", "the CNAME record leads to the A record");
  await says("curl http://app.corp.example/", "Hello from shop-11", "a name works in curl");
  await says("nslookup no.corp.example", "NXDOMAIN", "a name without a record doesn't exist");
  await go(s, "#/aws/instances/i-210/terminal");
  await says("nslookup web.corp.example", "isn't associated with stock", "another VPC doesn't see the zone");
  await go(s, `#/aws/hostedzones/${id}/vpcs`);
  await main.getByRole("button", { name: "Remove VPC shop (vpc-1)", exact: true }).click();
  await shows("LastVPCAssociation", "the last VPC can't be removed");
  await submit("Add VPC");
  await shows("No, its DNS settings are off", "a second VPC is added, with its settings off");
  await everyTab(s, "aws hosted zone", true);
  await go(s, `#/aws/hostedzones/${id}`);
  await main.getByRole("button", { name: "Edit web.corp.example A", exact: true }).click();
  await main.getByRole("textbox", { name: "Value", exact: true }).fill("10.1.1.10");
  await submit("Save");
  check(await formGone() && (await main.innerText()).includes("10.1.1.10"), label("a record is edited"));
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .zone-box").count()) === 2 && (await main.locator(".aws-map .zone-box.pending").count()) === 1), label("the map shows the zone in both VPCs"));
  await go(s, "#/aws/export");
  for (const type of ["AWS::Route53::HostedZone", "AWS::Route53::RecordSet"]) await shows(type, `the export has ${type}`);
  await s.page.reload();
  await go(s, `#/aws/hostedzones/${id}`);
  await main.getByRole("button", { name: "Delete zone", exact: true }).click();
  await shows("HostedZoneNotEmpty", "a zone with records can't be deleted");
  for (const r of ["app.corp.example CNAME", "web.corp.example A"]) await main.getByRole("button", { name: `Delete ${r}`, exact: true }).click();
  check(await until(async () => (await main.locator("tbody tr").count()) === 2), label("only NS and SOA are left"));
  await main.getByRole("button", { name: "Delete zone", exact: true }).click();
  await headingIs(s, label("back to the list after deleting"), (h) => h === "Hosted zones", false);
  await shows("No hosted zones yet", "the zone is gone");
  noErrors(s, "aws hosted zones");
  await s.ctx.close();
}

/** Step 4.2a: S3 traffic moves from the NAT gateway to a gateway endpoint, starting from a 4.1b save (no lists of endpoints or buckets). */
async function awsEndpoints(browser) {
  const label = (t) => `aws endpoints: ${t}`;
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const any = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const tags = (x) => [{ key: "Name", value: x }];
  const topology = {
    region: "eu-west-2", prefixLists: [], dhcpOptions: [], hostedZones: [], transitGateways: [], transitGatewayAttachments: [], transitGatewayRouteTables: [], peeringConnections: [],
    vpcs: [{ id: "vpc-1", tags: tags("shop"), cidrs: ["10.1.0.0/16"], mainRouteTableId: "rtb-1", defaultNetworkAclId: "acl-1" }],
    subnets: [{ id: "subnet-1", tags: tags("public"), vpcId: "vpc-1", az: "eu-west-2a", cidr: "10.1.1.0/24" }, { id: "subnet-2", tags: tags("private"), vpcId: "vpc-1", az: "eu-west-2a", cidr: "10.1.2.0/24", routeTableId: "rtb-2" }],
    routeTables: [{ id: "rtb-1", tags: [], vpcId: "vpc-1", routes: [{ destination: "0.0.0.0/0", target: { type: "internet-gateway", id: "igw-1" } }] }, { id: "rtb-2", tags: tags("private"), vpcId: "vpc-1", routes: [{ destination: "0.0.0.0/0", target: { type: "nat-gateway", id: "nat-1" } }] }],
    securityGroups: [{ id: "sg-1", tags: [], vpcId: "vpc-1", name: "default", description: "default VPC security group", inbound: any("sgr-1"), outbound: any("sgr-2") }],
    networkAcls: [{ id: "acl-1", tags: [], vpcId: "vpc-1", inbound: all, outbound: all }],
    internetGateways: [{ id: "igw-1", tags: [], vpcId: "vpc-1" }],
    natGateways: [{ id: "nat-1", tags: tags("nat"), vpcId: "vpc-1", availabilityMode: "zonal", subnetId: "subnet-1", networkInterfaceId: "eni-9", privateIp: "10.1.1.9" }],
    elasticIps: [{ id: "eipalloc-1", tags: [], publicIp: "203.0.113.5", natGatewayId: "nat-1" }],
    instances: [{ id: "i-1", tags: tags("app"), subnetId: "subnet-2", state: "running", os: "Amazon Linux", listening: [], networkInterface: { id: "eni-1", privateIp: "10.1.2.10", securityGroupIds: ["sg-1"], autoAssignPublicIp: false } }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const last = () => main.locator('.term [role="log"] > div').last().innerText({ timeout: 1000 }).catch(() => "");
  const says = async (line, text, what) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); check(await until(async () => (await last()).includes(line) && (await last()).includes(text)), label(what)); };
  const terminal = () => go(s, "#/aws/instances/i-1/terminal");
  const ls = "aws s3 ls s3://shop-data";

  await go(s, "#/aws/buckets");
  await main.getByRole("button", { name: "Create bucket", exact: true }).first().click();
  await main.getByLabel("Bucket name", { exact: true }).fill("Shop_Data");
  await submit("Create bucket");
  await shows("InvalidBucketName", "a wrong bucket name is refused");
  await main.getByLabel("Bucket name", { exact: true }).fill("shop-data");
  await submit("Create bucket");
  await headingIs(s, label("the bucket has a page"), (h) => h === "shop-data | Properties", false);
  await terminal();
  await says(ls, "over the public endpoint, from 203.0.113.5", "without an endpoint S3 traffic uses the NAT gateway");

  await go(s, "#/aws/endpoints");
  await main.getByRole("button", { name: "Create endpoint", exact: true }).first().click();
  await main.getByLabel("Name (optional)", { exact: true }).fill("s3");
  await submit("Create endpoint");
  await headingIs(s, label("the endpoint has a page"), (h) => h === "s3 | Details", false);
  const id = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await shows("No route table uses this endpoint", "it says that no route table uses it");
  await shows("doesn't have both on", "it says that the VPC's DNS settings are off");
  await terminal();
  await says(ls, "over the public endpoint", "an endpoint without route tables changes nothing");
  await go(s, `#/aws/endpoints/${id}/routetables`);
  const box = main.getByRole("checkbox", { name: /rtb-2/ });
  check(((await box.boundingBox()) ?? { width: 0 }).width > 10, label("the route tables have visible check boxes"));
  await box.check();
  await submit("Modify route tables");
  check(await until(async () => main.locator("form").getByRole("button", { name: "Modify route tables", exact: true }).isDisabled()), label("a route table is associated"));
  await terminal();
  await says(ls, "through the gateway endpoint s3", "S3 traffic now uses the endpoint");
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .endpoint-box.on-path.ok").count()) === 1 && (await main.locator(".aws-map .nat-box.on-path").count()) === 0), label("the map draws the test to the endpoint"));
  await go(s, "#/aws/routetables/rtb-2/routes");
  await shows("Managed by the endpoint", "the route table lists the endpoint route, without a Remove button");
  await go(s, `#/aws/endpoints/${id}/policy`);
  await main.getByRole("combobox", { name: "Policy", exact: true }).selectOption("Deny");
  await main.getByRole("textbox", { name: "Bucket names", exact: true }).fill("shop-data");
  await submit("Save");
  await shows("arn:aws:s3:::shop-data/*", "the policy is shown as JSON");
  await terminal();
  await says(ls, "AccessDenied", "the policy denies the bucket");
  await says("curl https://dynamodb.eu-west-2.amazonaws.com/", "Amazon DynamoDB works, over the public endpoint", "DynamoDB still goes the old way");
  await go(s, "#/aws/securitygroups/sg-1/outbound");
  await main.getByRole("button", { name: "Add rule", exact: true }).click();
  await main.getByRole("combobox", { name: "Type", exact: true }).selectOption("HTTPS");
  await main.getByRole("combobox", { name: "Destination type", exact: true }).selectOption("prefixListId");
  await submit("Save rule");
  check(await until(async () => (await main.locator("form.panel").getByRole("button", { name: "Save rule" }).count()) === 0 && (await main.innerText()).includes("com.amazonaws.eu-west-2.s3")), label("a rule can name AWS's prefix list"));
  await go(s, `#/aws/endpoints/${id}`);
  await everyTab(s, "aws endpoint", true);
  await go(s, "#/aws/prefixlists/pl-00000053");
  await headingIs(s, label("AWS's prefix list has a page"), (h) => h.startsWith("com.amazonaws.eu-west-2.s3"), false);
  await go(s, "#/aws/export");
  for (const type of ["AWS::EC2::VPCEndpoint", "AWS::S3::Bucket", "S3PrefixListId"]) await shows(type, `the export has ${type}`);
  await s.page.reload();
  await go(s, `#/aws/endpoints/${id}`);
  await main.getByRole("button", { name: "Delete VPC endpoint", exact: true }).click();
  await headingIs(s, label("back to the list after deleting"), (h) => h === "Endpoints", false);
  await terminal();
  await says(ls, "over the public endpoint", "without the endpoint it's the NAT gateway again");
  noErrors(s, "aws endpoints");
  await s.ctx.close();
}

/** Interface endpoints, from a 4.2b save: a gateway endpoint for S3 and a bucket, two VPCs that are peered, DNS hostnames on, no way to the internet. */
async function awsInterfaceEndpoints(browser) {
  const label = (t) => `aws interface endpoints: ${t}`;
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const any = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const tags = (x) => [{ key: "Name", value: x }];
  const instance = (n, name) => ({ id: `i-${n}`, tags: tags(name), subnetId: `subnet-${n}`, state: "running", os: "Amazon Linux", listening: [], networkInterface: { id: `eni-${n}`, privateIp: `10.${n}.1.10`, securityGroupIds: [`sg-${n}`], autoAssignPublicIp: false } });
  const topology = {
    region: "eu-west-2", prefixLists: [], dhcpOptions: [], hostedZones: [], transitGateways: [], transitGatewayAttachments: [], transitGatewayRouteTables: [], internetGateways: [], natGateways: [], elasticIps: [],
    peeringConnections: [{ id: "pcx-1", tags: [], requesterVpcId: "vpc-1", accepterVpcId: "vpc-2", status: "active" }],
    vpcs: [1, 2].map((n) => ({ id: `vpc-${n}`, tags: tags(n === 1 ? "shop" : "far"), cidrs: [`10.${n}.0.0/16`], mainRouteTableId: `rtb-${n}`, defaultNetworkAclId: `acl-${n}`, ...(n === 2 ? { enableDnsHostnames: true } : {}) })),
    subnets: [...[1, 2].map((n) => ({ id: `subnet-${n}`, tags: tags(`s${n}`), vpcId: `vpc-${n}`, az: "eu-west-2a", cidr: `10.${n}.1.0/24` })), { id: "subnet-3", tags: tags("s3b"), vpcId: "vpc-1", az: "eu-west-2b", cidr: "10.1.2.0/24" }],
    routeTables: [1, 2].map((n) => ({ id: `rtb-${n}`, tags: [], vpcId: `vpc-${n}`, routes: [{ destination: `10.${3 - n}.0.0/16`, target: { type: "vpc-peering-connection", id: "pcx-1" } }] })),
    securityGroups: [...[1, 2].map((n) => ({ id: `sg-${n}`, tags: [], vpcId: `vpc-${n}`, name: "default", description: "default VPC security group", inbound: any(`sgr-${n}1`), outbound: any(`sgr-${n}2`) })), { id: "sg-3", tags: [], vpcId: "vpc-1", name: "closed", description: "Nothing in", inbound: [], outbound: any("sgr-32") }],
    networkAcls: [1, 2].map((n) => ({ id: `acl-${n}`, tags: [], vpcId: `vpc-${n}`, inbound: all, outbound: all })),
    instances: [instance(1, "app"), instance(2, "remote")],
    vpcEndpoints: [{ id: "vpce-1", tags: tags("s3-gw"), type: "gateway", vpcId: "vpc-1", service: "s3", routeTableIds: ["rtb-1"] }],
    buckets: [{ id: "shop-data", tags: [] }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const last = () => main.locator('.term [role="log"] > div').last().innerText({ timeout: 1000 }).catch(() => "");
  const says = async (line, text, what) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); check(await until(async () => (await last()).includes(line) && (await last()).includes(text)), label(what)); };
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const curl = "curl https://sqs.eu-west-2.amazonaws.com/";

  await go(s, "#/aws/endpoints/vpce-1");
  await headingIs(s, label("an old gateway endpoint still opens"), (h) => h === "s3-gw | Details", false);
  await go(s, "#/aws/endpoints");
  await main.getByRole("button", { name: "Create endpoint", exact: true }).first().click();
  await main.getByLabel("Name (optional)", { exact: true }).fill("queue");
  await pick("Service", "interface sqs");
  check(((await main.getByRole("checkbox", { name: /sg-3/ }).boundingBox()) ?? { width: 0 }).width > 10, label("the security groups have visible check boxes"));
  await main.getByRole("checkbox", { name: /sg-1/ }).uncheck();
  await main.getByRole("checkbox", { name: /sg-3/ }).check();
  await submit("Create endpoint");
  await shows("Private DNS names need both", "private DNS names are refused while DNS hostnames are off");
  await pick("Private DNS names", "");
  await submit("Create endpoint");
  await headingIs(s, label("the endpoint has a page"), (h) => h === "queue | Details", false);
  const id = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await shows("10.1.1.4, 10.1.2.4", "it lists an address in each zone");
  const name = (await main.locator("td.mono", { hasText: "vpce.amazonaws.com" }).first().innerText()).trim();
  await go(s, "#/aws/vpcs/vpc-1/dns");
  await main.locator("label.toggle", { hasText: "DNS hostnames" }).click();
  await submit("Save");
  await go(s, `#/aws/endpoints/${id}/dns`);
  await pick("Private DNS names", "all");
  await submit("Save changes");
  await go(s, `#/aws/endpoints/${id}`);
  await shows("(in this VPC only)", "private DNS names are on");
  await go(s, "#/aws/instances/i-1/terminal");
  await says("nslookup sqs.eu-west-2.amazonaws.com", "10.1.2.4", "the public name gives the private addresses");
  await says(curl, "don't allow inbound TCP 443", "a security group without a rule for HTTPS blocks it");
  await go(s, `#/aws/endpoints/${id}/securitygroups`);
  await main.getByRole("checkbox", { name: /sg-1/ }).check();
  await submit("Modify security groups");
  await go(s, "#/aws/instances/i-1/terminal");
  await says(curl, "through the interface endpoint queue", "with the rule it works");
  await says("ping 10.1.1.4", "don't answer ping", "it doesn't answer ping");
  await says(curl, "through the interface endpoint queue", "and works again");
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .endpoint-box.on-path.ok").count()) === 1 && (await main.locator(".aws-map .endpoint-box").count()) === 3), label("the map draws the test to one of its network interfaces"));
  await go(s, "#/aws/instances/i-2/terminal");
  await says("nslookup sqs.eu-west-2.amazonaws.com", "only work in its own VPC", "a peered VPC gets the public address");
  await says(`curl https://${name}/`, "through the interface endpoint queue", "a peered VPC can use the endpoint's own name");

  await go(s, "#/aws/endpoints");
  await main.getByRole("button", { name: "Create endpoint", exact: true }).first().click();
  await main.getByLabel("Name (optional)", { exact: true }).fill("s3-if");
  await pick("Service", "interface s3");
  await pick("Private DNS names", "inbound-only");
  await submit("Create endpoint");
  await headingIs(s, label("an interface endpoint for S3 has a page"), (h) => h === "s3-if | Details", false);
  const s3 = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await go(s, "#/aws/instances/i-1/terminal");
  await says("aws s3 ls s3://shop-data", "through the gateway endpoint s3-gw", "private DNS only for inbound leaves S3 traffic with the gateway endpoint");
  await go(s, "#/aws/endpoints/vpce-1");
  await main.getByRole("button", { name: "Delete VPC endpoint", exact: true }).click();
  await shows("DependencyViolation", "the gateway endpoint can't be deleted then");
  await go(s, `#/aws/endpoints/${s3}/dns`);
  await pick("Private DNS names", "all");
  await submit("Save changes");
  await go(s, "#/aws/instances/i-1/terminal");
  await says("aws s3 ls s3://shop-data", "through the interface endpoint s3-if", "private DNS for the whole VPC moves it to the interface endpoint");
  await go(s, `#/aws/endpoints/${s3}/subnets`);
  await pick("eu-west-2b", "");
  await submit("Modify subnets");
  check(await until(async () => (await main.locator("table.grid tbody tr").count()) === 1), label("a subnet can be taken out"));
  await everyTab(s, "aws interface endpoint", true);
  await go(s, "#/aws/subnets/subnet-3");
  await shows("Interface endpoints here", "a subnet lists its interface endpoints");
  await main.getByRole("button", { name: "Delete subnet", exact: true }).click();
  await shows("DependencyViolation", "a subnet with an endpoint's network interface can't be deleted");
  await go(s, "#/aws/export");
  for (const text of ["VpcEndpointType: Interface", "PrivateDnsEnabled: true", "AllResolvers"]) await shows(text, `the export has ${text}`);
  await s.page.reload();
  await go(s, `#/aws/endpoints/${id}`);
  await main.getByRole("button", { name: "Delete VPC endpoint", exact: true }).click();
  await headingIs(s, label("back to the list after deleting"), (h) => h === "Endpoints", false);
  noErrors(s, "aws interface endpoints");
  await s.ctx.close();
}

/** Route 53 Resolver: a DNS server in another VPC, an outbound endpoint and a rule that leads to it, and an inbound endpoint the other way. Starts from a 4.2c save, without the new lists. */
async function awsResolver(browser) {
  const label = (t) => `aws resolver: ${t}`;
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const any = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const tags = (x) => [{ key: "Name", value: x }];
  const net = (n) => (n === 1 ? "10.1" : "10.9");
  const instance = (n, name) => ({ id: `i-${n}`, tags: tags(name), subnetId: `subnet-${n}a`, state: "running", os: "Amazon Linux", listening: [{ protocol: "tcp", port: 80 }], networkInterface: { id: `eni-${n}`, privateIp: `${net(n)}.1.10`, securityGroupIds: [`sg-${n}`], autoAssignPublicIp: false } });
  const topology = {
    region: "eu-west-2", prefixLists: [], dhcpOptions: [], transitGateways: [], transitGatewayAttachments: [], transitGatewayRouteTables: [], internetGateways: [], natGateways: [], elasticIps: [], vpcEndpoints: [], buckets: [],
    hostedZones: [{ id: "Z01", tags: [], name: "aws.example", vpcIds: ["vpc-1"], records: [{ name: "db.aws.example", type: "A", ttl: 300, values: ["10.1.1.77"] }] }],
    peeringConnections: [{ id: "pcx-1", tags: [], requesterVpcId: "vpc-1", accepterVpcId: "vpc-2", status: "active" }],
    vpcs: [1, 2].map((n) => ({ id: `vpc-${n}`, tags: tags(n === 1 ? "app" : "site"), cidrs: [`${net(n)}.0.0/16`], mainRouteTableId: `rtb-${n}`, defaultNetworkAclId: `acl-${n}`, enableDnsHostnames: true })),
    subnets: [1, 2].flatMap((n) => ["a", "b"].map((z, k) => ({ id: `subnet-${n}${z}`, tags: tags(`s${n}${z}`), vpcId: `vpc-${n}`, az: `eu-west-2${z}`, cidr: `${net(n)}.${k + 1}.0/24` }))),
    routeTables: [1, 2].map((n) => ({ id: `rtb-${n}`, tags: [], vpcId: `vpc-${n}`, routes: [{ destination: `${net(3 - n)}.0.0/16`, target: { type: "vpc-peering-connection", id: "pcx-1" } }] })),
    securityGroups: [1, 2].map((n) => ({ id: `sg-${n}`, tags: [], vpcId: `vpc-${n}`, name: "default", description: "default VPC security group", inbound: any(`sgr-${n}1`), outbound: any(`sgr-${n}2`) })),
    networkAcls: [1, 2].map((n) => ({ id: `acl-${n}`, tags: [], vpcId: `vpc-${n}`, inbound: all, outbound: all })),
    instances: [instance(1, "web"), instance(2, "dns")],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const last = () => main.locator('.term [role="log"] > div').last().innerText({ timeout: 1000 }).catch(() => "");
  const says = async (line, text, what) => { await main.locator(".term-input").fill(line); await main.locator(".term-input").press("Enter"); check(await until(async () => (await last()).includes(line) && (await last()).includes(text)), label(what)); };
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const box = (name) => main.getByRole("textbox", { name, exact: true });

  await go(s, "#/aws/instances/i-2");
  await main.locator("summary", { hasText: "DNS server (simulated)" }).click();
  await box("Domain it answers for").fill("corp.example");
  await box("Names and addresses").fill("files.other.example 10.9.1.20");
  await submit("Save DNS server");
  await shows("isn't in corp.example", "a name outside the DNS server's domain is refused");
  await box("Names and addresses").fill("files.corp.example 10.9.1.20");
  await submit("Save DNS server");
  await shows("answers for corp.example", "an instance can be a DNS server");
  await go(s, "#/aws/instances/i-1/terminal");
  await says("nslookup files.corp.example", "No Resolver rule forwards", "its names can't be looked up without a rule");

  await go(s, "#/aws/resolverendpoints");
  await main.getByRole("button", { name: "Create endpoint", exact: true }).first().click();
  await box("Endpoint name (optional)").fill("to-site");
  await submit("Create endpoint");
  await shows("at least one security group", "an endpoint needs a security group");
  check(((await main.getByRole("checkbox", { name: /sg-1/ }).boundingBox()) ?? { width: 0 }).width > 10, label("the security groups have visible check boxes"));
  await main.getByRole("checkbox", { name: /sg-1/ }).check();
  await submit("Create endpoint");
  await headingIs(s, label("the endpoint has a page"), (h) => h === "to-site | Details", false);
  await shows("10.1.1.4, 10.1.2.4", "it has an address in each of two zones");
  const id = (await s.page.evaluate(() => window.location.hash)).split("/")[3];

  await go(s, "#/aws/resolverrules");
  await main.getByRole("button", { name: "Create rule", exact: true }).first().click();
  await box("Rule name (optional)").fill("corp");
  await box("Domain name").fill("corp.example");
  await box("Target IP addresses").fill("10.9.1.999");
  await submit("Create rule");
  await shows("isn't an IPv4 address", "a target has to be an address");
  await box("Target IP addresses").fill("10.9.1.10");
  await submit("Create rule");
  await headingIs(s, label("the rule has a page"), (h) => h === "corp | Details", false);
  await shows("No VPC uses this rule yet", "a rule without a VPC says so");
  const rule = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await go(s, "#/aws/instances/i-1/terminal");
  await says("nslookup files.corp.example", "isn't associated with app", "a rule without the VPC does nothing");
  await go(s, `#/aws/resolverrules/${rule}/vpcs`);
  await pick("VPC", "vpc-1");
  await submit("Associate");
  check(await until(async () => (await main.locator("table.grid tbody tr").count()) === 1), label("a VPC can be associated"));
  await go(s, "#/aws/instances/i-1/terminal");
  await says("nslookup files.corp.example", "10.9.1.20", "the forwarded name resolves");
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .resolver-box").count()) === 2 && (await main.locator(".aws-map .resolver-box.on-path.ok").count()) === 1), label("the map draws the query from one of the endpoint's addresses"));

  await go(s, "#/aws/resolverendpoints");
  await main.getByRole("button", { name: "Create endpoint", exact: true }).first().click();
  await pick("Direction", "INBOUND");
  await box("Endpoint name (optional)").fill("from-site");
  await main.getByRole("checkbox", { name: /sg-1/ }).check();
  await box("IP address 1 (optional)").fill("10.1.1.53");
  await submit("Create endpoint");
  await headingIs(s, label("an inbound endpoint has a page"), (h) => h === "from-site | Details", false);
  await go(s, "#/aws/instances/i-2/terminal");
  await says("nslookup db.aws.example 10.1.1.53", "10.1.1.77", "another network gets the VPC's private hosted zone through it");
  await says("nslookup db.aws.example 10.1.0.2", "can't be reached", "and not from the VPC's own DNS server");

  await go(s, `#/aws/resolverendpoints/${id}/addresses`);
  await main.getByRole("button", { name: "Remove 10.1.1.4", exact: true }).click();
  await shows("at least two IP addresses", "an endpoint keeps two addresses");
  await pick("Subnet for IP address 1", "subnet-1b");
  await submit("Save changes");
  check(await until(async () => (await main.locator("table.grid tbody tr").count()) === 3), label("an address can be added"));
  await main.getByRole("button", { name: "Delete endpoint", exact: true }).click();
  await shows("InvalidRequestException", "an endpoint can't be deleted while a VPC uses its rule");
  await everyTab(s, "aws resolver endpoint", true);
  await go(s, `#/aws/resolverrules/${rule}`);
  await headingIs(s, label("the rule still opens"), (h) => h === "corp | Details", false);
  await everyTab(s, "aws resolver rule", true);
  await go(s, "#/aws/subnets/subnet-1a");
  await shows("Resolver endpoints here", "a subnet lists its Resolver endpoints");
  await go(s, "#/aws/export");
  for (const text of ["AWS::Route53Resolver::ResolverEndpoint", "AWS::Route53Resolver::ResolverRuleAssociation"]) await shows(text, `the export has ${text}`);
  await s.page.reload();
  await go(s, `#/aws/resolverrules/${rule}/vpcs`);
  await main.getByRole("button", { name: "Disassociate app (vpc-1)", exact: true }).click();
  await shows("No VPC uses this rule yet", "a VPC can be disassociated, also after a reload");
  await main.getByRole("button", { name: "Delete rule", exact: true }).click();
  await headingIs(s, label("back to the list after deleting"), (h) => h === "Resolver rules", false);
  noErrors(s, "aws resolver");
  await s.ctx.close();
}

/** The save of step 4.3 that both load balancer parts start from: "shop", with public and web subnets in two zones, and a web server in each. It has no load balancers in it, not even empty lists. */
function balancerSave() {
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const any = (id) => [{ id, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }];
  const tags = (x) => [{ key: "Name", value: x }];
  const zones = ["a", "b"];
  return {
    region: "eu-west-2", prefixLists: [], dhcpOptions: [], transitGateways: [], transitGatewayAttachments: [], transitGatewayRouteTables: [], natGateways: [], elasticIps: [], vpcEndpoints: [], buckets: [], hostedZones: [], peeringConnections: [], resolverEndpoints: [], resolverRules: [],
    internetGateways: [{ id: "igw-1", tags: tags("igw"), vpcId: "vpc-1" }],
    vpcs: [{ id: "vpc-1", tags: tags("shop"), cidrs: ["10.1.0.0/16"], mainRouteTableId: "rtb-1", defaultNetworkAclId: "acl-1" }],
    subnets: zones.flatMap((z, k) => [{ id: `subnet-p${z}`, tags: tags(`public-${z}`), vpcId: "vpc-1", az: `eu-west-2${z}`, cidr: `10.1.${k + 1}.0/24`, routeTableId: "rtb-2" }, { id: `subnet-w${z}`, tags: tags(`web-${z}`), vpcId: "vpc-1", az: `eu-west-2${z}`, cidr: `10.1.${k + 11}.0/24` }]),
    routeTables: [{ id: "rtb-1", tags: [], vpcId: "vpc-1", routes: [] }, { id: "rtb-2", tags: tags("public"), vpcId: "vpc-1", routes: [{ destination: "0.0.0.0/0", target: { type: "internet-gateway", id: "igw-1" } }] }],
    securityGroups: [
      { id: "sg-1", tags: [], vpcId: "vpc-1", name: "default", description: "default VPC security group", inbound: [], outbound: any("sgr-1") },
      { id: "sg-2", tags: [], vpcId: "vpc-1", name: "front", description: "front", inbound: [{ id: "sgr-2", protocol: "tcp", from: 80, to: 80, peer: { cidr: "0.0.0.0/0" } }], outbound: any("sgr-3") },
      { id: "sg-3", tags: [], vpcId: "vpc-1", name: "web", description: "web", inbound: [{ id: "sgr-4", protocol: "tcp", from: 80, to: 80, peer: { groupId: "sg-2" } }], outbound: any("sgr-5") },
    ],
    networkAcls: [{ id: "acl-1", tags: [], vpcId: "vpc-1", inbound: all, outbound: all }],
    instances: zones.map((z, k) => ({ id: `i-${k + 1}`, tags: tags(`web-${k + 1}`), subnetId: `subnet-w${z}`, state: "running", os: "Amazon Linux", listening: [{ protocol: "tcp", port: 80 }], networkInterface: { id: `eni-${k + 1}`, privateIp: `10.1.${k + 11}.10`, securityGroupIds: ["sg-3"], autoAssignPublicIp: false } })),
  };
}

/** An Application Load Balancer from nothing: target group, load balancer, a failing health check, a rule, the errors, and the map. Starts from a save of step 4.3, which has no load balancers. */
async function awsLoadBalancers(browser) {
  const label = (t) => `aws load balancer: ${t}`;
  const topology = balancerSave();
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const box = (name) => main.getByRole("textbox", { name, exact: true });
  const idHere = async () => (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  const health = (states, what) => shows2(async () => (await main.locator("table.grid tbody tr td:nth-child(4)").allInnerTexts()).join(), states, what);
  const shows2 = async (read, want, what) => check(await until(async () => (await read()) === want), `${label(what)}: "${await read()}"`);

  await go(s, "#/aws/targetgroups");
  await main.getByRole("button", { name: "Create target group", exact: true }).first().click();
  await box("Target group name").fill("web_1");
  await submit("Create target group");
  await shows("letters, digits and hyphens", "a target group's name is checked");
  await box("Target group name").fill("web");
  await submit("Create target group");
  await headingIs(s, label("the target group has a page"), (h) => h === "web | Targets", false);
  const group = await idHere();
  check(((await main.getByRole("checkbox", { name: /web-1/ }).boundingBox()) ?? { width: 0 }).width > 10, label("the instances have visible check boxes"));
  await main.getByRole("checkbox", { name: /web-1/ }).check();
  await main.getByRole("checkbox", { name: /web-2/ }).check();
  await submit("Register targets");
  await health("Unused,Unused", "targets are unused without a load balancer");
  await shows("Target.NotInUse", "with the documented reason");

  await go(s, "#/aws/loadbalancers");
  await main.getByRole("button", { name: "Create load balancer", exact: true }).first().click();
  await box("Load balancer name").fill("shop");
  await main.getByRole("checkbox", { name: /default/ }).uncheck();
  await main.getByRole("checkbox", { name: /front/ }).check();
  await pick("eu-west-2b", "");
  await submit("Create load balancer");
  await shows("two different Availability Zones", "one zone isn't enough");
  await pick("eu-west-2b", "subnet-pb");
  await submit("Create load balancer");
  await headingIs(s, label("the load balancer has a page"), (h) => h === "shop | Details", false);
  const id = await idHere();
  await shows(".eu-west-2.elb.amazonaws.com", "it has a DNS name");
  await go(s, `#/aws/targetgroups/${group}/targets`);
  await health("Healthy,Healthy", "both targets are healthy behind it");

  await go(s, `#/aws/loadbalancers/${id}/test`);
  await submit("Send request");
  await shows("Hello from web-1", "a browser reaches the first target");
  await submit("Send request");
  await shows("Hello from web-2", "and then the second");
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .balancer-box").count()) === 2 && (await main.locator(".aws-map .balancer-box.on-path.ok").count()) === 1 && (await main.locator(".aws-map .instance-box.on-path.ok").count()) === 1), label("the map draws both connections, through one node"));
  await shows("Internet: GET / from shop", "the map names the request");

  await go(s, "#/aws/instances/i-1");
  await main.locator("summary", { hasText: "Web server (simulated)" }).click();
  await box("Paths and HTTP status codes").fill("/ 700");
  await submit("Save web server");
  await shows("HTTP status from 200 to 599", "a status has to be one");
  await box("Paths and HTTP status codes").fill("/ 404");
  await submit("Save web server");
  await shows("1 path(s) with a status of their own", "a path can give another status");
  await go(s, `#/aws/targetgroups/${group}/targets`);
  await health("Unhealthy,Healthy", "its health check fails");
  await shows("Target.ResponseCodeMismatch", "because of the status code");
  await go(s, `#/aws/targetgroups/${group}/healthchecks`);
  await box("Health check path").fill("/health");
  await submit("Save changes");
  await go(s, `#/aws/targetgroups/${group}/targets`);
  await health("Healthy,Healthy", "another path makes it healthy again");

  await go(s, `#/aws/loadbalancers/${id}/listeners`);
  await main.getByRole("button", { name: "Add rule", exact: true }).click();
  await box("Path is").fill("/old/*");
  const rule = main.locator("form", { has: s.page.getByRole("button", { name: "Save rule", exact: true }) });
  await rule.getByRole("combobox", { name: "Action", exact: true }).selectOption("fixed-response");
  await rule.getByRole("textbox", { name: "Response code", exact: true }).fill("410");
  await rule.getByRole("textbox", { name: "Response body (optional)", exact: true }).fill("Gone for good");
  await submit("Save rule");
  await shows("Path is /old/*", "a rule can be added");
  await submit("Add listener");
  await main.getByRole("region", { name: "Listener HTTP:8080" }).waitFor();
  await main.getByRole("region", { name: "Listener HTTP:8080" }).getByRole("button", { name: "Delete listener", exact: true }).click();
  check(await until(async () => (await main.getByRole("region", { name: /^Listener/ }).count()) === 1), label("a listener can be added and deleted"));
  await go(s, `#/aws/loadbalancers/${id}/test`);
  await box("Path").fill("/old/page");
  await submit("Send request");
  await shows("Gone for good", "the rule answers for its path");

  await go(s, "#/aws/instances/i-1");
  await main.getByRole("button", { name: "Stop instance", exact: true }).click();
  await go(s, "#/aws/instances/i-2");
  await main.getByRole("button", { name: "Stop instance", exact: true }).click();
  await go(s, `#/aws/loadbalancers/${id}/test`);
  await submit("Send request");
  await shows("HTTP 503 Service Unavailable", "without a target in use it answers 503");
  await go(s, `#/aws/targetgroups/${group}`);
  await main.getByRole("button", { name: "Delete target group", exact: true }).click();
  await shows("ResourceInUse", "a target group in use can't be deleted");
  await everyTab(s, "aws target group", true);
  await go(s, `#/aws/loadbalancers/${id}`);
  await headingIs(s, label("the load balancer still opens"), (h) => h === "shop | Details", false);
  await everyTab(s, "aws load balancer", true);
  await go(s, "#/aws/subnets/subnet-pa");
  await shows("Load balancers here", "a subnet lists its load balancers");
  await go(s, "#/aws/export");
  for (const text of ["AWS::ElasticLoadBalancingV2::LoadBalancer", "AWS::ElasticLoadBalancingV2::ListenerRule"]) await shows(text, `the export has ${text}`);
  await s.page.reload();
  await go(s, `#/aws/loadbalancers/${id}`);
  await main.getByRole("button", { name: "Delete load balancer", exact: true }).click();
  await headingIs(s, label("back to the list after deleting, also after a reload"), (h) => h === "Load balancers", false);
  noErrors(s, "aws load balancer");
  await s.ctx.close();
}

/** AWS WAF on the load balancer of a save from step 5.1, which knows no web ACLs: association, a managed rule group, an override to Count, a rule with an IP set, the default action, and what can't be deleted. */
async function awsWaf(browser) {
  const label = (t) => `aws waf: ${t}`;
  const topology = balancerSave();
  topology.targetGroups = [{ id: "00000000000000a1", tags: [], name: "web", vpcId: "vpc-1", targetType: "instance", protocol: "HTTP", port: 80, healthCheck: { path: "/", matcher: "200", interval: 30, timeout: 5, healthyThreshold: 5, unhealthyThreshold: 2 }, targets: [{ id: "i-1", port: 80 }] }];
  topology.loadBalancers = [{ id: "00000000000000b1", tags: [], name: "shop", type: "application", scheme: "internet-facing", vpcId: "vpc-1", securityGroupIds: ["sg-2"], interfaces: ["a", "b"].map((z, k) => ({ subnetId: `subnet-p${z}`, id: `eni-lb${k}`, privateIp: `10.1.${k + 1}.20`, publicIp: `203.0.113.${k + 60}` })), listeners: [{ id: "00000000000000c1", protocol: "HTTP", port: 80, defaultAction: { type: "forward", targetGroupId: "00000000000000a1" }, rules: [] }] }];
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const press = (name) => main.getByRole("button", { name, exact: true }).first().click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const box = (name) => main.getByRole("textbox", { name, exact: true });
  const idHere = async () => (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  const test = "#/aws/loadbalancers/00000000000000b1/test";
  const send = async (path, text, what) => { await go(s, test); await box("Path").fill(path); await submit("Send request"); const read = async () => (await main.getByRole("region", { name: "Result" }).innerText().catch(() => "")); check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 200)}"`); };
  const attack = "/?q=' OR '1'='1";

  await send(attack, "Hello from web-1", "without a web ACL an attack gets through");
  check((await box("User-Agent header").count()) === 0, label("the Test tab stays as it was without one"));
  await go(s, "#/aws/webacls");
  await press("Create web ACL");
  await box("Name").fill("two words");
  await submit("Create web ACL");
  await shows("WAFInvalidParameterException", "a name is checked");
  await box("Name").fill("guard");
  await main.getByRole("checkbox", { name: "shop" }).check();
  await submit("Create web ACL");
  await headingIs(s, label("the web ACL has a page"), (h) => h === "guard | Rules", false);
  const id = await idHere();
  const rules = `#/aws/webacls/${id}/rules`;
  await press("Add managed rule group");
  await pick("Managed rule group", "AWSManagedRulesSQLiRuleSet");
  await submit("Save rule");
  await shows("AWS-AWSManagedRulesSQLiRuleSet", "a managed rule group can be added");
  await send(attack, "HTTP 403 Forbidden", "it blocks SQL injection");
  await shows("SQLi_QUERYARGUMENTS", "and says which rule did");
  await send("/", "Hello from web-1", "an ordinary request passes");
  await go(s, rules);
  await press("Edit rule AWS-AWSManagedRulesSQLiRuleSet");
  await pick("Action of SQLi_QUERYARGUMENTS", "count");
  await submit("Save rule");
  await shows("1 overridden", "a rule's action can be overridden");
  await send(attack, "counted by SQLi_QUERYARGUMENTS", "then it only counts");

  await go(s, "#/aws/ipsets");
  await press("Create IP set");
  await box("IP set name").fill("visitors");
  await box("IP addresses").fill("0.0.0.0/0");
  await submit("Create IP set");
  await shows("every CIDR range except /0", "an IP set can't hold everything");
  await box("IP addresses").fill("198.51.100.0/24");
  await submit("Create IP set");
  await headingIs(s, label("the IP set has a page"), (h) => h === "visitors | Details", false);
  const set = await idHere();
  await go(s, rules);
  await press("Add my own rule");
  await box("Rule name").fill("block-admin");
  await box("String to match").fill("/admin");
  await press("Add statement (AND)");
  await main.getByRole("combobox", { name: "Inspect", exact: true }).nth(1).selectOption("ip-set");
  await submit("Save rule");
  await shows("starts with string \"/admin\", AND originates from an IP address in visitors", "a rule of two statements can be added");
  await send("/admin", "by rule block-admin", "it blocks its path");
  await go(s, "#/aws/map");
  await shows("+ WAF", "the map marks the load balancer");
  await go(s, `#/aws/ipsets/${set}`);
  await press("Delete IP set");
  await shows("WAFAssociatedItemException", "an IP set in use can't be deleted");
  await box("IP addresses").fill("192.0.2.0/24");
  await submit("Save changes");
  await send("/admin", "Hello from web-1", "the rule follows the IP set");
  await everyTab(s, "aws ip set", true);
  await go(s, `#/aws/webacls/${id}`);
  await pick("Default action", "block");
  await send("/", "by the default action", "the default action can block");
  await go(s, `#/aws/webacls/${id}`);
  await everyTab(s, "aws web acl", true);
  await go(s, "#/aws/export");
  for (const text of ["AWS::WAFv2::WebACL", "AWS::WAFv2::WebACLAssociation", "AWS::WAFv2::IPSet"]) await shows(text, `the export has ${text}`);
  await s.page.reload();
  await go(s, `#/aws/webacls/${id}`);
  await press("Delete web ACL");
  await shows("WAFAssociatedItemException", "a web ACL in use can't be deleted, also after a reload");
  await go(s, `#/aws/webacls/${id}/resources`);
  await press("Disassociate shop");
  await shows("No associated resources", "it can be disassociated");
  await press("Delete web ACL");
  await headingIs(s, label("back to the list after deleting"), (h) => h === "Web ACLs", false);
  await send(attack, "Hello from web-1", "without it the load balancer works as before");
  noErrors(s, "aws waf");
  await s.ctx.close();
}

/** CloudFront in front of the load balancer of a save from step 5.2a, which knows no distributions: creating one, a bucket for the pictures, the order of behaviors, the errors, the managed prefix list, the map, the export and deleting. */
async function awsCloudFront(browser) {
  const label = (t) => `aws cloudfront: ${t}`;
  const topology = { ...balancerSave(), webAcls: [], ipSets: [] };
  topology.targetGroups = [{ id: "00000000000000a1", tags: [], name: "web", vpcId: "vpc-1", targetType: "instance", protocol: "HTTP", port: 80, healthCheck: { path: "/", matcher: "200", interval: 30, timeout: 5, healthyThreshold: 5, unhealthyThreshold: 2 }, targets: [{ id: "i-1", port: 80 }] }];
  topology.loadBalancers = [{ id: "00000000000000b1", tags: [], name: "shop", type: "application", scheme: "internet-facing", vpcId: "vpc-1", securityGroupIds: ["sg-2"], interfaces: ["a", "b"].map((z, k) => ({ subnetId: `subnet-p${z}`, id: `eni-lb${k}`, privateIp: `10.1.${k + 1}.20`, publicIp: `203.0.113.${k + 60}` })), listeners: [{ id: "00000000000000c1", protocol: "HTTP", port: 80, defaultAction: { type: "forward", targetGroupId: "00000000000000a1" }, rules: [] }] }];
  topology.buckets = [{ id: "shop-assets", tags: [] }];
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const press = (name) => main.getByRole("button", { name, exact: true }).first().click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const box = (name) => main.getByRole("textbox", { name, exact: true });

  await go(s, "#/aws/distributions");
  await shows("No distributions yet", "an older save has none");
  await press("Create distribution");
  await box("Distribution name (optional)").fill("shop-cdn");
  await box("Origin name (optional)").fill("app");
  await box("Origin path (optional)").fill("v1/");
  await submit("Create distribution");
  await shows("InvalidRelativePath", "an origin path is checked");
  await box("Origin path (optional)").fill("");
  await submit("Create distribution");
  await headingIs(s, label("the distribution has a page"), (h) => h === "shop-cdn | General", false);
  const id = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  const at = (tab) => `#/aws/distributions/${id}/${tab}`;
  const send = async (path, text, what, more = async () => {}) => { await go(s, at("test")); await more(); await box("Path").fill(path); await submit("Send request"); const read = async () => (await main.getByRole("region", { name: "Result" }).innerText().catch(() => "")); check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 200)}"`); };
  await send("/", "Hello from web-1", "a request gets to a target");
  await send("/", "HTTP 301 Moved Permanently", "HTTP is redirected", () => pick("Protocol", "http"));

  await go(s, "#/aws/buckets/shop-assets/objects");
  await box("Object keys").fill("images/logo.png\nindex.html");
  await submit("Save objects");
  await go(s, at("origins"));
  await press("Create origin");
  await pick("Origin domain", "s3 shop-assets");
  await box("Origin name (optional)").fill("files");
  await submit("Save origin");
  await shows("No behavior uses the origin files", "an unused origin is pointed out");
  await go(s, at("behaviors"));
  await press("Create behavior");
  await box("Path pattern").fill("/images/*");
  await pick("Origin", "files");
  await submit("Save behavior");
  await send("/images/logo.png", "HTTP 403 Forbidden, from the origin", "a bucket needs a policy");
  await go(s, "#/aws/buckets/shop-assets/permissions");
  await main.getByRole("checkbox").first().check();
  await shows("AllowCloudFrontServicePrincipalReadOnly", "the bucket policy is shown");
  await send("/images/logo.png", "The object images/logo.png", "then the picture comes from the bucket");
  await go(s, at("behaviors"));
  await press("Create behavior");
  await box("Path pattern").fill("*.png");
  await pick("Origin", "app");
  await submit("Save behavior");
  await send("/images/logo.png", "The object images/logo.png", "the first behavior that matches counts");
  await go(s, at("behaviors"));
  await press("Move *.png up");
  await send("/images/logo.png", "Hello from web-1", "and moving one changes that");

  await go(s, at("origins"));
  await shows("let in more than CloudFront", "going round CloudFront is pointed out");
  await go(s, "#/aws/prefixlists/pl-000000cf");
  await shows("com.amazonaws.global.cloudfront.origin-facing", "the managed prefix list has a page");
  await go(s, "#/aws/map");
  await shows("CloudFront", "the map shows the distribution");
  await go(s, "#/aws/export");
  for (const text of ["AWS::CloudFront::Distribution", "AWS::CloudFront::OriginAccessControl", "AWS::S3::BucketPolicy"]) await shows(text, `the export has ${text}`);
  await go(s, at("general"));
  await everyTab(s, "aws distribution", true);
  await go(s, "#/aws/buckets/shop-assets");
  await everyTab(s, "aws bucket", true);
  await s.page.reload();
  await go(s, at("general"));
  await press("Delete distribution");
  await shows("DistributionNotDisabled", "an enabled one can't be deleted, also after a reload");
  await press("Disable");
  await send("/", "No answer", "a disabled one takes no requests");
  await press("Delete distribution");
  await headingIs(s, label("back to the list after deleting"), (h) => h === "Distributions", false);
  noErrors(s, "aws cloudfront");
  await s.ctx.close();
}

/** Step 5.2c: a web ACL and an IP set for CloudFront, and a secret header that the load balancer checks, from a save of step 5.2b. */
async function awsEdgeProtection(browser) {
  const label = (t) => `aws edge protection: ${t}`;
  const topology = { ...balancerSave(), webAcls: [{ id: "acl-old", tags: [], name: "old", defaultAction: "allow", rules: [] }], ipSets: [{ id: "set-old", tags: [], name: "old-set", addresses: ["192.0.2.0/24"] }] };
  topology.targetGroups = [{ id: "00000000000000a1", tags: [], name: "web", vpcId: "vpc-1", targetType: "instance", protocol: "HTTP", port: 80, healthCheck: { path: "/", matcher: "200", interval: 30, timeout: 5, healthyThreshold: 5, unhealthyThreshold: 2 }, targets: [{ id: "i-1", port: 80 }] }];
  topology.loadBalancers = [{ id: "00000000000000b1", tags: [], name: "shop", type: "application", scheme: "internet-facing", vpcId: "vpc-1", securityGroupIds: ["sg-2"], interfaces: ["a", "b"].map((z, k) => ({ subnetId: `subnet-p${z}`, id: `eni-lb${k}`, privateIp: `10.1.${k + 1}.20`, publicIp: `203.0.113.${k + 60}` })), listeners: [{ id: "00000000000000c1", protocol: "HTTP", port: 80, defaultAction: { type: "forward", targetGroupId: "00000000000000a1" }, rules: [] }] }];
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const press = (name) => main.getByRole("button", { name, exact: true }).first().click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const box = (name) => main.getByRole("textbox", { name, exact: true });
  const idHere = async () => (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  const send = async (page, path, text, what, more = async () => {}) => { await go(s, page); await box("Path").fill(path); await more(); await submit("Send request"); const read = async () => (await main.getByRole("region", { name: "Result" }).innerText().catch(() => "")); check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 200)}"`); };

  await go(s, "#/aws/distributions");
  await press("Create distribution");
  await box("Distribution name (optional)").fill("shop-cdn");
  await box("Origin name (optional)").fill("app");
  await submit("Create distribution");
  await headingIs(s, label("the distribution has a page"), (h) => h === "shop-cdn | General", false);
  const cdn = await idHere();
  const at = (tab) => `#/aws/distributions/${cdn}/${tab}`;
  await shows("create a web ACL for CloudFront", "a regional web ACL isn't offered");

  await go(s, "#/aws/ipsets");
  await press("Create IP set");
  await box("IP set name").fill("edge-set");
  await pick("Resource type", "cloudfront");
  await box("IP addresses").fill("192.0.2.0/24");
  await submit("Create IP set");
  await shows("Global (CloudFront), in us-east-1", "an IP set has a scope");
  await go(s, "#/aws/webacls");
  await shows("Regional (eu-west-2)", "a web ACL from an older save is regional");
  await press("Create web ACL");
  await box("Name").fill("edge");
  await pick("Resource type", "cloudfront");
  await main.getByRole("checkbox", { name: "shop-cdn" }).check();
  await submit("Create web ACL");
  await headingIs(s, label("the web ACL has a page"), (h) => h === "edge | Rules", false);
  const acl = await idHere();
  await press("Add my own rule");
  await box("Rule name").fill("block-admin");
  await pick("Inspect", "ip-set");
  const sets = await main.getByRole("combobox", { name: "IP set", exact: true }).innerText();
  check(sets.includes("edge-set") && !sets.includes("old-set"), label("only IP sets of the same scope are offered"));
  await pick("Inspect", "string");
  await box("String to match").fill("/admin");
  await submit("Save rule");
  await send(at("test"), "/admin", "stopped at the edge", "it blocks at the edge");
  await shows("AWS WAF at the edge: blocked by rule block-admin", "and says which rule did");
  await send(at("test"), "/", "Hello from web-1", "an ordinary request passes");
  await go(s, `#/aws/webacls/${acl}`);
  await press("Delete web ACL");
  await shows("WAFAssociatedItemException", "a web ACL that a distribution has can't be deleted");
  await everyTab(s, "aws web acl for cloudfront", true);
  await go(s, "#/aws/map");
  await shows("CloudFront + WAF", "the map marks the distribution");

  await go(s, at("origins"));
  await shows("adds no custom header", "the missing header is pointed out");
  await press("Edit origin app");
  await press("Add custom header");
  await box("Header name").fill("Via");
  await box("Value").fill("secret-1");
  await submit("Save origin");
  await shows("can't add the header Via", "a header's name is checked");
  await box("Header name").fill("X-Shop-Key");
  await submit("Save origin");
  await shows("Adds X-Shop-Key", "the origin shows its header");
  await shows("doesn't check yet", "and that nothing checks it");
  await go(s, "#/aws/loadbalancers/00000000000000b1/listeners");
  await press("Add rule");
  await press("Add HTTP header condition");
  await box("Header name").fill("X-Shop-Key");
  await box("Header value is").fill("secret-1");
  await submit("Save rule");
  await shows("Header X-Shop-Key is secret-1", "a rule can check a header");
  await press("Edit the default rule of HTTP:80");
  await main.getByRole("region", { name: "Listener HTTP:80" }).getByRole("combobox").first().selectOption("fixed-response");
  await box("Response code").first().fill("403");
  await submit("Save default rule");
  const lb = "#/aws/loadbalancers/00000000000000b1/test";
  await send(lb, "/", "HTTP 403 Forbidden", "without the header the load balancer refuses");
  await send(lb, "/", "Hello from web-1", "with it, it answers", () => box("Another header (optional)").fill("x-shop-key: SECRET-1"));
  await send(at("test"), "/", "Hello from web-1", "CloudFront sends the header");
  await go(s, at("origins"));
  await shows("200 OK with the custom header, and 403 Forbidden without", "the distribution's page confirms it");

  await go(s, "#/aws/export");
  for (const text of ["OriginCustomHeaders", "HttpHeaderConfig", "WebAclEdgeArn"]) await shows(text, `the export has ${text}`);
  await press("CloudFormation, us-east-1");
  await shows("Scope: CLOUDFRONT", "there's a template for us-east-1");
  await press("Terraform");
  await shows('"us-east-1"', "Terraform has the Region");
  await s.page.reload();
  await go(s, at("general"));
  await pick("Web ACL", "");
  await send(at("test"), "/admin", "from the origin", "without the web ACL the request goes on");
  noErrors(s, "aws edge protection");
  await s.ctx.close();
}

/** AWS Network Firewall from a save of step 5.2, which knows no firewalls: a rule group, a policy, a firewall, routes both ways between two subnets, asymmetric routing, a block, the map, the analyzer, the export and what can't be deleted. */
async function awsFirewall(browser) {
  const label = (t) => `aws network firewall: ${t}`;
  const topology = balancerSave();
  const tags = (x) => [{ key: "Name", value: x }];
  topology.subnets.push({ id: "subnet-fw", tags: tags("firewall-a"), vpcId: "vpc-1", az: "eu-west-2a", cidr: "10.1.100.0/28", routeTableId: "rtb-fw" });
  topology.routeTables.push(...["fw", "wa", "wb"].map((k) => ({ id: `rtb-${k}`, tags: tags(`table-${k}`), vpcId: "vpc-1", routes: [] })));
  for (const z of ["a", "b"]) topology.subnets.find((x) => x.id === `subnet-w${z}`).routeTableId = `rtb-w${z}`;
  topology.securityGroups.find((g) => g.id === "sg-3").inbound.push({ id: "sgr-9", protocol: "tcp", from: 80, to: 80, peer: { cidr: "10.1.0.0/16" } });
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const press = (name) => main.getByRole("button", { name, exact: true }).first().click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const box = (name) => main.getByRole("textbox", { name, exact: true });
  const idHere = async () => (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  const connect = async (text, what) => {
    await go(s, "#/aws/instances/i-1/terminal");
    await main.locator(".term-input").fill("nc -zv 10.1.12.10 80");
    await main.locator(".term-input").press("Enter");
    const read = async () => (await main.locator('.term [role="log"]').innerText().catch(() => "")).split("nc -zv").pop();
    check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 300)}"`);
  };

  await connect("succeeded", "without a firewall the two instances are connected");
  await go(s, "#/aws/firewalls");
  await press("Create firewall");
  await shows("A firewall needs a firewall policy", "a firewall needs a policy first");
  await go(s, "#/aws/rulegroups");
  await press("Create rule group");
  await box("Rule group name").fill("two words");
  await submit("Create rule group");
  await shows("InvalidRequestException", "a name is checked");
  await box("Rule group name").fill("allow-web");
  await submit("Create rule group");
  await headingIs(s, label("the rule group has a page"), (h) => h === "allow-web | Rules", false);
  const group = await idHere();
  await press("Add rule");
  await box("Source").fill("10.1.11.0/24");
  await box("Destination port").fill("80");
  await submit("Save rule");
  await shows("10.1.11.0/24", "a stateful rule can be added");
  await go(s, "#/aws/firewallpolicies");
  await press("Create firewall policy");
  await box("Firewall policy name").fill("strict");
  await pick("Stateful default action", "drop_strict");
  await submit("Create firewall policy");
  await headingIs(s, label("the policy has a page"), (h) => h === "strict | Details", false);
  const policy = await idHere();
  await go(s, "#/aws/firewalls");
  await press("Create firewall");
  await box("Firewall name").fill("guard");
  await pick("eu-west-2a", "subnet-fw");
  await submit("Create firewall");
  await headingIs(s, label("the firewall has a page"), (h) => h === "guard | Details", false);
  const firewall = await idHere();
  await shows("No route table leads to this firewall", "it says that nothing goes through it yet");
  const route = async (table, cidr) => {
    await go(s, `#/aws/routetables/${table}/routes`);
    await pick("Target", await main.locator("option", { hasText: "Firewall endpoint: guard" }).getAttribute("value"));
    await box("Destination").fill(cidr);
    await submit("Add route");
    check(await until(async () => (await main.locator("tbody tr", { hasText: cidr }).innerText({ timeout: 1000 }).catch(() => "")).includes("guard")), label(`${table}: the route leads to the firewall`));
  };
  await route("rtb-wa", "10.1.12.0/24");
  await connect("blocks TCP 80", "with Drop all and no rule group, the firewall blocks everything");
  await go(s, `#/aws/firewallpolicies/${policy}/rulegroups`);
  await submit("Add stateful rule group");
  await shows("100", "the rule group is in the policy");
  await connect("the reply goes around it", "a reply past the firewall breaks the connection");
  await route("rtb-wb", "10.1.11.0/24");
  await connect("succeeded", "with a route back it works");
  await go(s, "#/aws/map");
  await shows("firewall endpoint", "the map shows the endpoint");
  check((await main.locator(".firewall-box.on-path.ok").count()) === 1, label("and the test's path through it"));
  await go(s, `#/aws/rulegroups/${group}/rules`);
  await press("Edit rule 1");
  await box("Destination port").fill("8080");
  await submit("Save rule");
  await connect("blocks TCP 80", "the firewall follows a changed rule");
  await go(s, `#/aws/rulegroups/${group}`);
  await press("Delete rule group");
  await shows("InvalidOperationException", "a rule group in use can't be deleted");
  await everyTab(s, "aws rule group", true);
  await go(s, `#/aws/firewallpolicies/${policy}`);
  await everyTab(s, "aws firewall policy", true);
  await go(s, "#/aws/export");
  for (const text of ["AWS::NetworkFirewall::Firewall", "AWS::NetworkFirewall::FirewallPolicy", "AWS::NetworkFirewall::RuleGroup", "VpcEndpointId"]) await shows(text, `the export has ${text}`);
  await s.page.reload();
  await go(s, `#/aws/firewalls/${firewall}`);
  await everyTab(s, "aws firewall", true);
  await go(s, `#/aws/firewalls/${firewall}`);
  await press("Delete firewall");
  await shows("Delete protection is on", "delete protection holds, also after a reload");
  await main.getByRole("checkbox", { name: "Delete protection", exact: true }).uncheck();
  await press("Delete firewall");
  await shows("Route tables still lead to it", "and so do the routes to it");
  for (const [table, cidr] of [["rtb-wa", "10.1.12.0/24"], ["rtb-wb", "10.1.11.0/24"]]) { await go(s, `#/aws/routetables/${table}/routes`); await press(`Remove the route to ${cidr}`); await until(async () => (await main.locator("tbody tr").count()) === 1); }
  await go(s, `#/aws/firewalls/${firewall}`);
  await press("Delete firewall");
  await headingIs(s, label("back to the list after deleting"), (h) => h === "Firewalls", false);
  await connect("succeeded", "without it the instances are connected as before");
  noErrors(s, "aws network firewall");
  await s.ctx.close();
}

/** A gateway route table: an edge association that sends what comes in from the internet for a public subnet to a firewall endpoint. Starts from a save of step 5.3a, whose internet gateway has no association. */
async function awsGatewayRouteTable(browser) {
  const label = (t) => `aws gateway route table: ${t}`;
  const topology = balancerSave();
  const tags = (x) => [{ key: "Name", value: x }];
  topology.subnets.push({ id: "subnet-fw", tags: tags("firewall-a"), vpcId: "vpc-1", az: "eu-west-2a", cidr: "10.1.100.0/28", routeTableId: "rtb-2" });
  topology.subnets.find((x) => x.id === "subnet-wa").routeTableId = "rtb-wa";
  topology.routeTables.push({ id: "rtb-wa", tags: tags("table-wa"), vpcId: "vpc-1", routes: [{ destination: "0.0.0.0/0", target: { type: "firewall-endpoint", id: "vpce-fw" } }] });
  Object.assign(topology, {
    elasticIps: [{ id: "eipalloc-1", tags: [], publicIp: "203.0.113.50", instanceId: "i-1" }], firewallRuleGroups: [],
    firewallPolicies: [{ id: "policy-1", tags: [], name: "open", ruleOrder: "DEFAULT_ACTION_ORDER", statelessDefaultAction: "forward", statelessGroups: [], statefulGroups: [] }],
    networkFirewalls: [{ id: "firewall-1", tags: [], name: "guard", vpcId: "vpc-1", policyId: "policy-1", interfaces: [{ subnetId: "subnet-fw", id: "eni-fw", privateIp: "10.1.100.4", endpointId: "vpce-fw" }], deleteProtection: true, subnetChangeProtection: true, policyChangeProtection: true }],
  });
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const connect = async (text, what) => {
    await go(s, "#/aws/instances/i-1/terminal");
    await main.locator(".term-input").fill("nc -zv 198.51.100.200 443");
    await main.locator(".term-input").press("Enter");
    const read = async () => (await main.locator('.term [role="log"]').innerText().catch(() => "")).split("nc -zv").pop();
    check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 300)}"`);
  };
  const edge = () => main.getByRole("checkbox", { name: /Associate igw/ });

  await connect("the reply goes around it", "without an edge association the reply goes past the firewall");
  await go(s, "#/aws/routetables/rtb-2/edge");
  await edge().click();
  await shows("InvalidParameterValue", "a table with a route to the internet gateway is refused");
  await go(s, "#/aws/routetables");
  await main.getByRole("button", { name: "Create route table", exact: true }).first().click();
  await main.getByRole("textbox", { name: /^Name/ }).fill("ingress");
  await main.locator("form").getByRole("button", { name: "Create route table", exact: true }).click();
  await headingIs(s, label("the new table has a page"), (h) => h === "ingress | Subnet associations", false);
  const id = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await go(s, `#/aws/routetables/${id}/edge`);
  await shows("None: straight to the destination", "it says where traffic goes without one");
  await edge().click();
  await shows("This one", "the table can be associated with the gateway");
  await connect("the reply goes around it", "without a route in it nothing changes");
  await go(s, `#/aws/routetables/${id}/routes`);
  const targets = main.getByRole("combobox", { name: "Target", exact: true });
  check((await targets.locator("option").allInnerTexts()).every((x) => x.startsWith("Firewall endpoint")), label("its routes can only go to a firewall endpoint"));
  await main.getByRole("textbox", { name: "Destination", exact: true }).fill("0.0.0.0/0");
  await main.locator("form").getByRole("button", { name: "Add route", exact: true }).click();
  await shows("has to be inside the VPC", "and only be for the VPC's subnets");
  await main.getByRole("textbox", { name: "Destination", exact: true }).fill("10.1.11.0/24");
  await main.locator("form").getByRole("button", { name: "Add route", exact: true }).click();
  check(await until(async () => (await main.locator("tbody tr", { hasText: "10.1.11.0/24" }).innerText({ timeout: 1000 }).catch(() => "")).includes("guard")), label("the subnet's block goes to the endpoint"));
  await connect("succeeded", "now both ways go through the firewall");
  await go(s, "#/aws/map");
  check((await main.locator(".firewall-box.on-path.ok").count()) === 1, label("the map shows the path through the endpoint"));
  await go(s, "#/aws/internetgateways/igw-1");
  await shows(id, "the gateway's page names the table");
  await go(s, "#/aws/export");
  await shows("AWS::EC2::GatewayRouteTableAssociation", "the export has the association");
  await s.page.reload();
  await go(s, `#/aws/routetables/${id}`);
  await everyTab(s, "aws gateway route table", true);
  await go(s, `#/aws/routetables/${id}`);
  await main.getByRole("button", { name: "Delete route table", exact: true }).first().click();
  await shows("edge association", "it can't be deleted while associated, also after a reload");
  await go(s, `#/aws/routetables/${id}/edge`);
  await edge().click();
  await shows("None: straight to the destination", "the association can be removed");
  noErrors(s, "aws gateway route table");
  await s.ctx.close();
}

/** A Network Load Balancer from nothing: a TCP target group, an Elastic IP address, a zone each and both, client IP preservation, what a UDP listener is offered, and the map. */
async function awsNetworkLoadBalancers(browser) {
  const label = (t) => `aws network load balancer: ${t}`;
  const topology = balancerSave();
  topology.elasticIps = [{ id: "eipalloc-1", tags: [{ key: "Name", value: "edge" }], publicIp: "203.0.113.50" }];
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const box = (name) => main.getByRole("textbox", { name, exact: true });
  const idHere = async () => (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  const result = async (text, what) => { const read = async () => (await main.getByRole("status").innerText().catch(() => "")); check(await until(async () => (await read()).includes(text)), `${label(what)}: "${await read()}"`); };

  await go(s, "#/aws/targetgroups");
  await main.getByRole("button", { name: "Create target group", exact: true }).first().click();
  await box("Target group name").fill("web");
  await pick("Protocol", "TCP");
  await main.locator("summary", { hasText: "Health checks" }).click();
  check((await box("Health check path").count()) === 0 && (await box("Timeout (seconds)").inputValue()) === "10", label("a TCP group is checked over TCP, with its own defaults"));
  await submit("Create target group");
  await headingIs(s, label("the target group has a page"), (h) => h === "web | Targets", false);
  const group = await idHere();
  for (const name of [/web-1/, /web-2/]) await main.getByRole("checkbox", { name }).check();
  await submit("Register targets");

  await go(s, "#/aws/loadbalancers");
  await main.getByRole("button", { name: "Create load balancer", exact: true }).first().click();
  await shows("no free target group for HTTP", "an Application Load Balancer can't have the group");
  await pick("Load balancer type", "network");
  await box("Load balancer name").fill("edge");
  await main.getByRole("checkbox", { name: /default/ }).uncheck();
  await main.getByRole("checkbox", { name: /front/ }).check();
  await main.getByRole("group", { name: /Elastic IP addresses/ }).getByRole("combobox").first().selectOption("eipalloc-1");
  await submit("Create load balancer");
  await headingIs(s, label("the load balancer has a page"), (h) => h === "edge | Details", false);
  const id = await idHere();
  await shows(`edge-${id}.elb.eu-west-2.amazonaws.com`, "it has a DNS name of its own kind");
  await go(s, "#/aws/elasticips/eipalloc-1");
  await shows("Associated load balancer", "the Elastic IP address says where it is");
  await main.getByRole("button", { name: "Release Elastic IP address", exact: true }).click();
  await shows("InvalidIPAddress.InUse", "and can't be released");

  await go(s, `#/aws/loadbalancers/${id}/test`);
  await submit("Connect");
  await result("web-1", "a client reaches the target in the first zone");
  await result("The target sees 198.51.100.10", "which sees the client's own address");
  await submit("Connect");
  await result("web-1", "again the same zone, as cross-zone load balancing is off");
  await pick("To the node in", "eu-west-2b");
  await submit("Connect");
  await result("web-2", "the other node uses its own zone");
  await go(s, "#/aws/map");
  check(await until(async () => (await main.locator(".aws-map .balancer-box.on-path.ok").count()) === 1 && (await main.locator(".aws-map .instance-box.on-path.ok").count()) === 1), label("the map draws the connection through one node to one target"));

  await go(s, `#/aws/loadbalancers/${id}/network`);
  await main.getByRole("checkbox", { name: "Cross-zone load balancing" }).check();
  await go(s, `#/aws/targetgroups/${group}/attributes`);
  await shows("Now on (as the load balancer has it)", "the target group follows the load balancer");
  await pick("Client IP preservation", "off");
  await go(s, `#/aws/loadbalancers/${id}/test`);
  await submit("Connect");
  await result("The target sees 10.1.1.", "without preservation the target sees the node");
  await submit("Connect");
  await result("web-2", "with cross-zone on, the targets take turns");
  await go(s, "#/aws/instances/i-2");
  await main.getByRole("button", { name: "Stop instance", exact: true }).click();
  await go(s, `#/aws/targetgroups/${group}/attributes`);
  await pick("Cross-zone load balancing", "off");
  await go(s, `#/aws/loadbalancers/${id}/test`);
  await pick("To the node in", "eu-west-2b");
  await submit("Connect");
  await result("no target to send it to in eu-west-2b", "a zone without targets has nowhere to send it");

  await go(s, `#/aws/loadbalancers/${id}/listeners`);
  await pick("Protocol", "UDP");
  await box("Port").fill("53");
  check((await main.getByRole("combobox", { name: "Forward to target group", exact: true }).innerText()).includes("None free"), label("a UDP listener isn't offered a TCP group"));
  check((await main.getByRole("button", { name: "Add rule", exact: true }).count()) === 0, label("its listeners have no rules"));
  await everyTab(s, "aws network load balancer", true);
  await go(s, `#/aws/targetgroups/${group}`);
  await everyTab(s, "aws tcp target group", true);
  await go(s, "#/aws/export");
  for (const text of ["SubnetMappings", "preserve_client_ip.enabled"]) await shows(text, `the export has ${text}`);
  await s.page.reload();
  await go(s, `#/aws/loadbalancers/${id}`);
  await headingIs(s, label("it's still there after a reload"), (h) => h === "edge | Details", false);
  noErrors(s, "aws network load balancer");
  await s.ctx.close();
}

/** Domain lists: from a save of step 5.3b, with a firewall between a public instance and the internet, and no rule group. Creates an Allow list, tests it with curl, changes it, and sets HOME_NET. SHOTS=<folder> saves pictures. */
async function awsDomainLists(browser) {
  const label = (t) => `aws domain lists: ${t}`;
  const topology = balancerSave();
  const tags = (x) => [{ key: "Name", value: x }];
  topology.subnets.push({ id: "subnet-fw", tags: tags("firewall-a"), vpcId: "vpc-1", az: "eu-west-2a", cidr: "10.1.100.0/28", routeTableId: "rtb-2" });
  topology.subnets.find((x) => x.id === "subnet-wa").routeTableId = "rtb-wa";
  topology.routeTables.push({ id: "rtb-wa", tags: tags("table-wa"), vpcId: "vpc-1", routes: [{ destination: "0.0.0.0/0", target: { type: "firewall-endpoint", id: "vpce-fw" } }] }, { id: "rtb-in", tags: tags("ingress"), vpcId: "vpc-1", routes: [{ destination: "10.1.11.0/24", target: { type: "firewall-endpoint", id: "vpce-fw" } }] });
  topology.internetGateways[0].routeTableId = "rtb-in";
  Object.assign(topology, {
    elasticIps: [{ id: "eipalloc-1", tags: [], publicIp: "203.0.113.50", instanceId: "i-1" }], firewallRuleGroups: [],
    firewallPolicies: [{ id: "policy-1", tags: [], name: "open", ruleOrder: "DEFAULT_ACTION_ORDER", statelessDefaultAction: "forward", statelessGroups: [], statefulGroups: [] }],
    networkFirewalls: [{ id: "firewall-1", tags: [], name: "guard", vpcId: "vpc-1", policyId: "policy-1", interfaces: [{ subnetId: "subnet-fw", id: "eni-fw", privateIp: "10.1.100.4", endpointId: "vpce-fw" }], deleteProtection: true, subnetChangeProtection: true, policyChangeProtection: true }],
  });
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const box = (name) => main.getByRole("textbox", { name, exact: true });
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const curl = async (url, text, what) => {
    await go(s, "#/aws/instances/i-1/terminal");
    await main.locator(".term-input").fill(`curl ${url}`);
    await main.locator(".term-input").press("Enter");
    const read = async () => (await main.locator('.term [role="log"]').innerText().catch(() => "")).split(`curl ${url}`).pop();
    check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 300)}"`);
  };

  await curl("http://example.com", "Hello from example.com", "without a rule group every name gets through");
  await go(s, "#/aws/rulegroups");
  await main.getByRole("button", { name: "Create rule group", exact: true }).first().click();
  await box("Rule group name").fill("allowed-names");
  await pick("Rule group type", "DOMAINS");
  await pick("Rule evaluation order", "DEFAULT_ACTION_ORDER");
  await submit("Create rule group");
  await shows("at least one domain name", "a list needs a domain");
  await box("Domain names, one per line").fill("*.amazonaws.com");
  await submit("Create rule group");
  await shows("isn't a domain name", "a wildcard is a dot, not a star");
  await box("Domain names, one per line").fill(".amazonaws.com");
  await shot("domain-create");
  await submit("Create rule group");
  await headingIs(s, label("the domain list has a page"), (h) => h === "allowed-names | Rules", false);
  const group = (await s.page.evaluate(() => window.location.hash)).split("/")[3];
  await go(s, "#/aws/firewallpolicies/policy-1/rulegroups");
  await submit("Add stateful rule group");
  await shows("1 domain", "the policy lists it");
  await curl("https://checkip.amazonaws.com", "203.0.113.50", "a name on the list gets through");
  await curl("http://example.com", "curl hangs here", "one that isn't doesn't");
  await shot("domain-terminal");
  await go(s, `#/aws/rulegroups/${group}/rules`);
  await pick("Action", "REJECTLIST");
  await box("Domain names, one per line").fill("example.com");
  await submit("Save domain list");
  await shot("domain-rules");
  await curl("http://example.com", "Connection reset by peer", "Reject resets the connection");
  await curl("https://checkip.amazonaws.com", "203.0.113.50", "and leaves other names alone");
  await go(s, "#/aws/firewallpolicies/policy-1");
  await box("HOME_NET (optional)").fill("10.9.0.0/16");
  await submit("Save HOME_NET");
  await shot("domain-policy");
  await curl("http://example.com", "Hello from example.com", "with a HOME_NET that leaves the instance out, the list doesn't count");
  await go(s, "#/aws/export");
  for (const text of ["RulesSourceList", "HOME_NET"]) await shows(text, `the export has ${text}`);
  await s.page.reload();
  await go(s, `#/aws/rulegroups/${group}`);
  await everyTab(s, "aws domain list", true);
  noErrors(s, "aws domain lists");
  await s.ctx.close();
}

/** Central inspection: a firewall in an inspection VPC between two spokes, whose instances are in different zones. From a save without appliance mode (scripts/fixtures/save-aws-inspection.json): the reply gets lost, appliance mode fixes it, the map draws it, and the analyzer says what it leaves out. */
async function awsInspection(browser) {
  const label = (t) => `aws central inspection: ${t}`;
  const topology = require("./fixtures/save-aws-inspection.json");
  const named = (list, name) => list.find((x) => (x.tags.find((y) => y.key === "Name") || {}).value === name).id;
  const [from, to] = ["a-0", "b-1"].map((x) => named(topology.instances, x));
  const attachment = named(topology.transitGatewayAttachments, "inspection");
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const connect = async (ip, text, what) => {
    await go(s, `#/aws/instances/${from}/terminal`);
    await main.locator(".term-input").fill(`nc -zv ${ip} 443`);
    await main.locator(".term-input").press("Enter");
    const read = async () => (await main.locator('.term [role="log"]').innerText().catch(() => "")).split(`nc -zv ${ip}`).pop();
    check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 300)}"`);
  };
  const analyze = async (protocol) => {
    await go(s, "#/aws/reachability");
    await main.getByRole("combobox", { name: "Source", exact: true }).selectOption(from);
    await main.getByRole("combobox", { name: "Destination", exact: true }).selectOption(to);
    await main.getByRole("combobox", { name: "Protocol", exact: true }).selectOption(protocol);
    await main.getByLabel("Destination port", { exact: true }).fill("443");
    await main.getByRole("button", { name: "Create and analyze path", exact: true }).click();
  };

  await connect("10.2.0.10", "succeeded", "within one zone the firewall sees both directions");
  await connect("10.2.1.10", "Appliance mode keeps both in one zone", "across zones the reply reaches another endpoint");
  await shot("inspection-terminal-off");
  await analyze("udp");
  await shows("TGW_ATTACH_VPC_AZ_RESTRICTION", "the analyzer has AWS's code for it");
  await analyze("tcp");
  await shows("Only the way there was analyzed", "with TCP it says that it leaves out the reply");
  await shot("inspection-analyzer");
  await go(s, `#/aws/tgwattachments/${attachment}/subnets`);
  await main.getByRole("checkbox", { name: "Appliance mode support", exact: true }).check();
  await main.locator("form").getByRole("button", { name: "Modify transit gateway attachment", exact: true }).click();
  await shot("inspection-attachment");
  await connect("10.2.1.10", "succeeded", "appliance mode fixes it");
  await shot("inspection-terminal-on");
  await go(s, "#/aws/map");
  check((await main.locator(".firewall-box.on-path.ok").count()) === 1, label("the map shows the endpoint on the path"));
  check((await main.locator(".tgw-box.on-path.ok").count()) === 3, label("and the transit gateway in all three VPCs"));
  await shot("inspection-map");
  await connect("198.51.100.200", "succeeded", "the spokes reach the internet through the same firewall");
  await go(s, `#/aws/firewalls/${topology.networkFirewalls[0].id}/endpoints`);
  await shows("To inspect traffic between VPCs", "the firewall's page says how to route it");
  await shot("inspection-endpoints");
  noErrors(s, "aws central inspection");
  await s.ctx.close();
}

/** Step 6.2a: Direct Connect made by hand, from a save of before there was any: a connection, a Direct Connect gateway, a private virtual interface, allowed prefixes, a VPN as backup, tests both ways, the map and the exports. */
async function awsDirectConnect(browser) {
  const label = (t) => `aws direct connect: ${t}`;
  const tags = (x) => [{ key: "Name", value: x }];
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const topology = {
    region: "eu-west-2",
    vpcs: [{ id: "vpc-1", tags: tags("app"), cidrs: ["10.1.0.0/16"], mainRouteTableId: "rtb-1", defaultNetworkAclId: "acl-1" }],
    subnets: [{ id: "subnet-1", tags: tags("app-a"), vpcId: "vpc-1", az: "eu-west-2a", cidr: "10.1.1.0/24" }],
    routeTables: [{ id: "rtb-1", tags: [], vpcId: "vpc-1", routes: [], propagatingVgwIds: ["vgw-1"] }],
    securityGroups: [{ id: "sg-1", tags: [], vpcId: "vpc-1", name: "default", description: "default VPC security group", inbound: [{ id: "sgr-1", protocol: "tcp", from: 443, to: 443, peer: { cidr: "192.168.0.0/16" } }], outbound: [{ id: "sgr-2", protocol: "-1", peer: { cidr: "0.0.0.0/0" } }] }],
    networkAcls: [{ id: "acl-1", tags: [], vpcId: "vpc-1", inbound: all, outbound: all }],
    instances: [{ id: "i-1", tags: tags("app-1"), subnetId: "subnet-1", state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 443 }], networkInterface: { id: "eni-1", privateIp: "10.1.1.10", securityGroupIds: ["sg-1"], autoAssignPublicIp: false } }],
    vpnGateways: [{ id: "vgw-1", tags: tags("vgw"), amazonSideAsn: 64512, vpcId: "vpc-1" }],
    customerGateways: [{ id: "cgw-1", tags: tags("dc"), ipAddress: "198.51.100.77", bgpAsn: 65000, site: { cidrs: ["192.168.0.0/16"], hosts: [{ id: "host-1", name: "files-1", ip: "192.168.1.20", listening: [{ protocol: "tcp", port: 445 }] }] } }],
    vpnConnections: [{ id: "vpn-1", tags: tags("backup"), customerGatewayId: "cgw-1", vpnGatewayId: "vgw-1", staticRoutesOnly: false, staticRoutes: [], deviceRoutes: [], tunnels: [{ outsideIp: "203.0.113.30", insideCidr: "169.254.10.0/30", up: false }, { outsideIp: "203.0.113.31", insideCidr: "169.254.10.4/30", up: false }] }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const idOf = async (kind) => { await until(async () => (await s.page.evaluate(() => window.location.hash)).startsWith(`#/aws/${kind}/`)); return (await s.page.evaluate(() => window.location.hash)).split("/")[3]; };
  const connect = async (text, what) => {
    await go(s, "#/aws/instances/i-1/terminal");
    await main.locator(".term-input").fill("nc -zv 192.168.1.20 445");
    await main.locator(".term-input").press("Enter");
    const read = async () => (await main.locator('.term [role="log"]').innerText().catch(() => "")).split("nc -zv 192.168.1.20").pop();
    check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 300)}"`);
  };
  const fromSite = async (text, what) => {
    await go(s, "#/aws/customergateways/cgw-1/test");
    await submit("Test connection");
    await shows(text, what);
  };

  await go(s, "#/aws/virtualinterfaces");
  await button("Create virtual interface").first().click();
  await shows("First create", "it says what comes first");
  await go(s, "#/aws/directconnect");
  await button("Create connection").first().click();
  await field("Connection name").fill("london-1");
  await submit("Create connection");
  const line = await idOf("directconnect");
  await shows("pending or down", "a new connection has no link");
  await go(s, "#/aws/dxgateways");
  await button("Create Direct Connect gateway").first().click();
  await field("Name").fill("to-vpcs");
  await submit("Create Direct Connect gateway");
  const dxg = await idOf("dxgateways");
  await go(s, `#/aws/dxgateways/${dxg}/associations`);
  check((await field("Allowed prefixes").inputValue()) === "10.1.0.0/16", label("the form suggests the VPC's block"));
  await field("Allowed prefixes").fill("10.1.0.0/24");
  await submit("Associate gateway");
  await shows("isn't advertised on premises", "too narrow a prefix gets a warning");
  await shot("dx-associations");
  await go(s, "#/aws/virtualinterfaces");
  await button("Create virtual interface").first().click();
  await field("Virtual interface name").fill("dc-vif");
  await field("BGP ASN").fill("64512");
  await submit("Create virtual interface");
  await shows("DirectConnectClientException", "the gateway's own ASN is refused");
  await field("BGP ASN").fill("65000");
  await shot("dx-vif-create");
  await submit("Create virtual interface");
  const vif = await idOf("virtualinterfaces");
  await main.getByRole("checkbox").check();
  await go(s, `#/aws/directconnect/${line}`);
  await main.getByRole("checkbox").check();
  await shows("available", "the link comes up");
  await shot("dx-connection");
  await fromSite("allowed prefixes of the Direct Connect gateway", "the allowed prefixes keep the VPC's block back");
  await go(s, `#/aws/dxgateways/${dxg}/associations`);
  await main.locator("form textarea").fill("10.0.0.0/8");
  await submit("Save the allowed prefixes of vgw (vgw-1)");
  await fromSite("Reachable: TCP 443 on app-1", "with a wider prefix files-1 reaches app-1");
  await shows("private virtual interface, VLAN 101", "over Direct Connect");
  await shot("dx-test");
  await go(s, "#/aws/map");
  check((await main.locator(".vpn-box.on-path.ok").count()) === 2 && (await main.locator(".aws-map .path.ok .path-line").count()) === 1, label("the map draws the path"));
  await shot("dx-map");
  await connect("succeeded", "app-1 reaches files-1");
  await go(s, "#/aws/vpnconnections/vpn-1/tunnels");
  await button("Configure the device for both tunnels").click();
  await go(s, "#/aws/vpngateways/vgw-1");
  check(await until(async () => /BGP, Direct Connect[\s\S]*\bBGP\b/.test(await main.locator("tbody").innerText())), label("the gateway puts Direct Connect before the VPN"));
  await shot("dx-vgw");
  await go(s, `#/aws/directconnect/${line}`);
  await main.getByRole("checkbox").uncheck();
  await fromSite("through tunnel 1", "without the link the VPN takes over");
  await connect("succeeded", "in the other direction too");
  await go(s, `#/aws/virtualinterfaces/${vif}/routes`);
  await shows("The virtual interface is down", "the routes tab says it's down");
  await everyTab(s, "aws virtual interface", true);
  await go(s, `#/aws/dxgateways/${dxg}`);
  await everyTab(s, "aws Direct Connect gateway", true);
  await go(s, "#/aws/export");
  await shows("AWS::DirectConnect::PrivateVirtualInterface", "the export has it");
  await s.page.reload();
  await go(s, `#/aws/directconnect/${line}`);
  await everyTab(s, "aws Direct Connect connection", true);
  await go(s, `#/aws/directconnect/${line}`);
  await button("Delete connection").click();
  await shows("still has virtual interfaces", "it can't go while it has a virtual interface, also after a reload");
  noErrors(s, "aws direct connect");
  await s.ctx.close();
}

/** Step 6.2b: Direct Connect to a transit gateway made by hand, from a save of before that: a Direct Connect gateway with the wrong ASN and the right one, a transit virtual interface, allowed prefixes, a VPN as backup, tests both ways, the map and the exports. */
async function awsTransitDirectConnect(browser) {
  const label = (t) => `aws transit direct connect: ${t}`;
  const tags = (x) => [{ key: "Name", value: x }];
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const both = [["1", "app", "10.1"], ["2", "data", "10.2"]];
  const topology = {
    region: "eu-west-2",
    vpcs: both.map(([n, name, net]) => ({ id: `vpc-${n}`, tags: tags(name), cidrs: [`${net}.0.0/16`], mainRouteTableId: `rtb-${n}`, defaultNetworkAclId: `acl-${n}` })),
    subnets: both.map(([n, name, net]) => ({ id: `subnet-${n}`, tags: tags(`${name}-a`), vpcId: `vpc-${n}`, az: "eu-west-2a", cidr: `${net}.1.0/24` })),
    routeTables: both.map(([n]) => ({ id: `rtb-${n}`, tags: [], vpcId: `vpc-${n}`, routes: [{ destination: "192.168.0.0/16", target: { type: "transit-gateway", id: "tgw-1" } }] })),
    securityGroups: both.map(([n]) => ({ id: `sg-${n}`, tags: [], vpcId: `vpc-${n}`, name: "default", description: "default VPC security group", inbound: [{ id: `sgr-${n}1`, protocol: "tcp", from: 443, to: 443, peer: { cidr: "192.168.0.0/16" } }], outbound: [{ id: `sgr-${n}2`, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }] })),
    networkAcls: both.map(([n]) => ({ id: `acl-${n}`, tags: [], vpcId: `vpc-${n}`, inbound: all, outbound: all })),
    instances: both.map(([n, name, net]) => ({ id: `i-${n}`, tags: tags(`${name}-1`), subnetId: `subnet-${n}`, state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 443 }], networkInterface: { id: `eni-${n}`, privateIp: `${net}.1.10`, securityGroupIds: [`sg-${n}`], autoAssignPublicIp: false } })),
    transitGateways: [{ id: "tgw-1", tags: tags("hub"), associationDefaultRouteTableId: "tgw-rtb-1", propagationDefaultRouteTableId: "tgw-rtb-1" }],
    transitGatewayAttachments: both.map(([n, name, net]) => ({ id: `tgw-attach-${n}`, tags: tags(name), transitGatewayId: "tgw-1", vpcId: `vpc-${n}`, applianceMode: false, routeTableId: "tgw-rtb-1", interfaces: [{ subnetId: `subnet-${n}`, id: `eni-${n}9`, privateIp: `${net}.1.20` }] })),
    transitGatewayVpnAttachments: [{ id: "tgw-attach-3", tags: [], transitGatewayId: "tgw-1", vpnConnectionId: "vpn-1", routeTableId: "tgw-rtb-1" }],
    transitGatewayRouteTables: [{ id: "tgw-rtb-1", tags: tags("main"), transitGatewayId: "tgw-1", propagatingIds: ["tgw-attach-1", "tgw-attach-2", "tgw-attach-3"], routes: [] }],
    customerGateways: [{ id: "cgw-1", tags: tags("dc"), ipAddress: "198.51.100.77", bgpAsn: 65000, site: { cidrs: ["192.168.0.0/16"], hosts: [{ id: "host-1", name: "files-1", ip: "192.168.1.20", listening: [{ protocol: "tcp", port: 445 }] }] } }],
    vpnConnections: [{ id: "vpn-1", tags: tags("backup"), customerGatewayId: "cgw-1", transitGatewayId: "tgw-1", staticRoutesOnly: false, staticRoutes: [], deviceRoutes: [], tunnels: [{ outsideIp: "203.0.113.30", insideCidr: "169.254.10.0/30", up: false }, { outsideIp: "203.0.113.31", insideCidr: "169.254.10.4/30", up: false }] }],
    dxConnections: [{ id: "dxcon-aaaaaaaa", tags: [], name: "london-1", location: "EqLD5", bandwidth: "1Gbps", linkUp: true }],
    dxGateways: [{ id: "00000000-0000-4000-8000-000000000001", tags: [], name: "default-asn", amazonSideAsn: 64512, associations: [] }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const pick = (name) => main.getByRole("combobox", { name, exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const idOf = async (kind) => { await until(async () => (await s.page.evaluate(() => window.location.hash)).startsWith(`#/aws/${kind}/`)); return (await s.page.evaluate(() => window.location.hash)).split("/")[3]; };
  const fromSite = async (text, what) => { await go(s, "#/aws/customergateways/cgw-1/test"); await submit("Test connection"); await shows(text, what); };
  const connect = async (text, what) => {
    await go(s, "#/aws/instances/i-2/terminal");
    await main.locator(".term-input").fill("nc -zv 192.168.1.20 445");
    await main.locator(".term-input").press("Enter");
    const read = async () => (await main.locator('.term [role="log"]').innerText().catch(() => "")).split("nc -zv 192.168.1.20").pop();
    check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 300)}"`);
  };

  await go(s, "#/aws/dxgateways/00000000-0000-4000-8000-000000000001/associations");
  check((await field("Allowed prefixes").inputValue()) === "10.1.0.0/16, 10.2.0.0/16", label("the form suggests the blocks of both VPCs"));
  await submit("Associate gateway");
  await shows("both have the ASN 64512", "two gateways with the default ASN are refused");
  await shot("dxt-asn");
  await go(s, "#/aws/dxgateways");
  await button("Create Direct Connect gateway").first().click();
  await field("Name").fill("to-hub");
  await field("Amazon side ASN").fill("64513");
  await submit("Create Direct Connect gateway");
  const dxg = await idOf("dxgateways");
  await go(s, `#/aws/dxgateways/${dxg}/associations`);
  await field("Allowed prefixes").fill("10.2.0.0/16");
  await submit("Associate gateway");
  await shows("No allowed prefix covers 10.1.0.0/16", "a VPC that's left out gets a warning");
  await shot("dxt-associations");
  await go(s, "#/aws/virtualinterfaces");
  await button("Create virtual interface").first().click();
  await pick("Type").selectOption("transit");
  check((await pick("Gateway").locator("option").count()) === 2, label("a transit one ends at a Direct Connect gateway only"));
  await field("Virtual interface name").fill("dc-vif");
  await pick("Gateway").selectOption(dxg);
  await shot("dxt-vif-create");
  await submit("Create virtual interface");
  const vif = await idOf("virtualinterfaces");
  await shows("Transit virtual interface", "its page says what it is");
  await main.getByRole("checkbox").check();
  await fromSite("one of the allowed prefixes of the Direct Connect gateway includes 10.1.1.10", "app-1 can't be reached without an allowed prefix");
  await go(s, `#/aws/dxgateways/${dxg}/associations`);
  await main.locator("form textarea").fill("10.1.0.0/16\n10.2.0.0/16");
  await submit("Save the allowed prefixes of hub (tgw-1)");
  await fromSite("Reachable: TCP 443 on app-1", "with one for each VPC files-1 reaches app-1");
  await shows("transit virtual interface, VLAN 101", "over Direct Connect");
  await shot("dxt-test");
  await go(s, "#/aws/map");
  check((await main.locator(".tgw-box.on-path.ok").count()) === 1 && (await main.locator(".aws-map .path.ok .path-line").count()) === 1, label("the map draws the path"));
  await shot("dxt-map");
  await connect("succeeded", "data-1 reaches files-1");
  await go(s, "#/aws/vpnconnections/vpn-1/tunnels");
  await button("Configure the device for both tunnels").click();
  await go(s, "#/aws/tgwroutetables/tgw-rtb-1/routes");
  await shows("to-hub", "the route table has the route over Direct Connect");
  check((await main.locator("tbody tr").filter({ hasText: "192.168.0.0/16" }).count()) === 1, label("and only that one while the VPN is up too"));
  await shot("dxt-routes");
  await everyTab(s, "aws transit gateway route table with Direct Connect", true);
  await go(s, "#/aws/directconnect/dxcon-aaaaaaaa");
  await main.getByRole("checkbox").uncheck();
  await fromSite("through tunnel 1", "without the link the VPN takes over");
  await connect("succeeded", "in the other direction too");
  await go(s, `#/aws/virtualinterfaces/${vif}/routes`);
  await shows("exactly as they're written there", "the routes tab explains the allowed prefixes");
  await shot("dxt-vif-routes");
  await everyTab(s, "aws transit virtual interface", true);
  await go(s, "#/aws/tgwattachments");
  await shows("Direct Connect Gateway", "the attachments page lists it");
  await main.locator("tbody tr").filter({ hasText: "Direct Connect Gateway" }).locator("td.mono a").click();
  await shows("No virtual interface is up", "the attachment's page says why nothing is learned");
  await shot("dxt-attachment");
  await everyTab(s, "aws Direct Connect attachment", true);
  await go(s, `#/aws/dxgateways/${dxg}`);
  await everyTab(s, "aws Direct Connect gateway with a transit gateway", true);
  check((await main.locator(".banner.warn").count()) === 0, label("no warning while the site advertises only its own block"));
  await go(s, "#/aws/customergateways/cgw-1/site");
  await main.locator("form textarea").fill("192.168.0.0/16\n10.0.0.0/8");
  await submit("Save CIDR blocks");
  await go(s, `#/aws/dxgateways/${dxg}`);
  await shows("can then reach each other through this Direct Connect gateway", "a block that includes both VPCs gets a warning");
  await shot("dxt-wide-block");
  await go(s, "#/aws/export");
  await shows("AWS::DirectConnect::TransitVirtualInterface", "the export has it");
  await s.page.reload();
  await go(s, `#/aws/dxgateways/${dxg}`);
  await button("Delete Direct Connect gateway").click();
  await shows("still has virtual interfaces", "it can't go while it's in use, also after a reload");
  noErrors(s, "aws transit direct connect");
  await s.ctx.close();
}

/** Step 6.1a: a Site-to-Site VPN made by hand from a save of before there were any: gateways, a static connection, tunnels, propagation, tests both ways, the map and the exports. */
async function awsVpn(browser) {
  const label = (t) => `aws vpn: ${t}`;
  const tags = (x) => [{ key: "Name", value: x }];
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const topology = {
    region: "eu-west-2",
    vpcs: [{ id: "vpc-1", tags: tags("app"), cidrs: ["10.1.0.0/16"], mainRouteTableId: "rtb-1", defaultNetworkAclId: "acl-1" }],
    subnets: [{ id: "subnet-1", tags: tags("app-a"), vpcId: "vpc-1", az: "eu-west-2a", cidr: "10.1.1.0/24" }],
    routeTables: [{ id: "rtb-1", tags: [], vpcId: "vpc-1", routes: [] }],
    securityGroups: [{ id: "sg-1", tags: [], vpcId: "vpc-1", name: "default", description: "default VPC security group", inbound: [{ id: "sgr-1", protocol: "tcp", from: 443, to: 443, peer: { cidr: "192.168.0.0/16" } }], outbound: [{ id: "sgr-2", protocol: "-1", peer: { cidr: "0.0.0.0/0" } }] }],
    networkAcls: [{ id: "acl-1", tags: [], vpcId: "vpc-1", inbound: all, outbound: all }],
    instances: [{ id: "i-1", tags: tags("app-1"), subnetId: "subnet-1", state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 443 }], networkInterface: { id: "eni-1", privateIp: "10.1.1.10", securityGroupIds: ["sg-1"], autoAssignPublicIp: false } }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const idOf = async (kind) => { await until(async () => (await s.page.evaluate(() => window.location.hash)).startsWith(`#/aws/${kind}/`)); return (await s.page.evaluate(() => window.location.hash)).split("/")[3]; };
  const connect = async (text, what) => {
    await go(s, "#/aws/instances/i-1/terminal");
    await main.locator(".term-input").fill("nc -zv 192.168.1.20 445");
    await main.locator(".term-input").press("Enter");
    const read = async () => (await main.locator('.term [role="log"]').innerText().catch(() => "")).split("nc -zv 192.168.1.20").pop();
    check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 300)}"`);
  };

  await go(s, "#/aws/vpnconnections");
  await button("Create VPN connection").first().click();
  await shows("A VPN connection joins two gateways", "it says what comes first");
  await go(s, "#/aws/vpngateways");
  await button("Create virtual private gateway").first().click();
  await field("Name tag (optional)").fill("vgw");
  await submit("Create virtual private gateway");
  const vgw = await idOf("vpngateways");
  await submit("Attach to VPC");
  await shows("Attached, but nothing is at the other end yet", "attached to the VPC");
  await go(s, "#/aws/customergateways");
  await button("Create customer gateway").first().click();
  await field("Name tag (optional)").fill("office");
  await field("IP address").fill("10.0.0.1");
  await submit("Create customer gateway");
  await shows("isn't internet-routable", "a private address is refused");
  await field("IP address").fill("198.51.100.77");
  await submit("Create customer gateway");
  const cgw = await idOf("customergateways");
  await field("Host name").fill("files-1");
  await field("Host IP address").fill("192.168.1.20");
  await field("Ports it answers on").fill("445");
  await submit("Add host");
  check(await until(async () => (await main.locator("tbody tr", { hasText: "files-1" }).count()) === 1), label("a host on premises"));
  await shot("vpn-site");
  await go(s, "#/aws/vpnconnections");
  await button("Create VPN connection").first().click();
  await field("Name tag (optional)").fill("to-office");
  await main.getByRole("combobox", { name: "Routing options", exact: true }).selectOption("static");
  check((await field("Static IP prefixes").inputValue()) === "192.168.0.0/16", label("the form suggests the site's block"));
  await submit("Create VPN connection");
  const vpn = await idOf("vpnconnections");
  await everyTab(s, "aws vpn connection", true);
  await go(s, "#/aws/routetables/rtb-1/routes");
  check((await field("Destination").inputValue()) === "192.168.0.0/16", label("the route form suggests the on-premises block"));
  await submit("Add route");
  await connect("Both tunnels of to-office are down", "a route alone isn't enough: the tunnels are down");
  await go(s, "#/aws/map");
  check((await main.locator(".vpn-box.on-path.bad").count()) === 1, label("the map shows where it stopped"));
  await go(s, `#/aws/vpnconnections/${vpn}/tunnels`);
  await button("Configure the device for both tunnels").click();
  check(await until(async () => (await main.locator("tbody").innerText()).match(/Up/g)?.length === 2), label("both tunnels come up"));
  await shot("vpn-tunnels");
  await connect("succeeded", "then app-1 reaches files-1");
  await shot("vpn-terminal");
  await go(s, "#/aws/map");
  check((await main.locator(".vpn-box.on-path.ok").count()) === 2 && (await main.locator(".aws-site .instance-box.on-path.ok").count()) === 1 && (await main.locator(".aws-map .path.ok .path-line").count()) === 1, label("the map draws the path to the office"));
  await shot("vpn-map");
  await go(s, "#/aws/routetables/rtb-1/routes");
  await main.getByRole("button", { name: "Remove the route to 192.168.0.0/16", exact: true }).click();
  await go(s, "#/aws/routetables/rtb-1/propagation");
  await main.getByRole("checkbox", { name: /^Propagate from vgw/ }).check();
  await go(s, "#/aws/routetables/rtb-1/routes");
  await shows("By route propagation", "propagation brings the route back by itself");
  await shot("vpn-routes");
  await go(s, `#/aws/customergateways/${cgw}/test`);
  await submit("Test connection");
  await shows("Reachable: TCP 443 on app-1", "files-1 reaches app-1");
  await shot("vpn-test");
  await go(s, "#/aws/map");
  check((await main.locator(".aws-map .path.ok .path-line").count()) === 1, label("and the map draws that too"));
  await go(s, `#/aws/vpnconnections/${vpn}/device`);
  await main.locator("form textarea").fill("");
  await submit("Save changes");
  await connect("the customer gateway device", "without a route on the device the reply is lost");
  await go(s, "#/aws/export");
  await shows("AWS::EC2::VPNGatewayRoutePropagation", "the export has it");
  await go(s, `#/aws/vpngateways/${vgw}`);
  await everyTab(s, "aws virtual private gateway", true);
  await go(s, `#/aws/customergateways/${cgw}`);
  await everyTab(s, "aws customer gateway", true);
  await s.page.reload();
  await go(s, `#/aws/customergateways/${cgw}`);
  await button("Delete customer gateway").click();
  await shows("DependencyViolation", "it can't go while the connection is there, also after a reload");
  noErrors(s, "aws vpn");
  await s.ctx.close();
}

/** Step 6.1b: a VPN connection as a transit gateway attachment, from a save of before there were any: two VPCs and an office, with BGP and a second connection, tests both ways, route tables, the map and the exports. */
async function awsTransitVpn(browser) {
  const label = (t) => `aws transit vpn: ${t}`;
  const tags = (x) => [{ key: "Name", value: x }];
  const all = [{ number: 100, protocol: "-1", cidr: "0.0.0.0/0", action: "allow" }];
  const both = [["app", 1], ["data", 2]];
  const topology = {
    region: "eu-west-2",
    vpcs: both.map(([name, n]) => ({ id: `vpc-${n}`, tags: tags(name), cidrs: [`10.${n}.0.0/16`], mainRouteTableId: `rtb-${n}`, defaultNetworkAclId: `acl-${n}` })),
    subnets: both.map(([name, n]) => ({ id: `subnet-${n}`, tags: tags(`${name}-a`), vpcId: `vpc-${n}`, az: "eu-west-2a", cidr: `10.${n}.1.0/24` })),
    routeTables: both.map(([, n]) => ({ id: `rtb-${n}`, tags: [], vpcId: `vpc-${n}`, routes: [{ destination: "0.0.0.0/0", target: { type: "transit-gateway", id: "tgw-1" } }] })),
    securityGroups: both.map(([, n]) => ({ id: `sg-${n}`, tags: [], vpcId: `vpc-${n}`, name: "default", description: "default VPC security group", inbound: [{ id: `sgr-${n}1`, protocol: "tcp", from: 443, to: 443, peer: { cidr: "192.168.0.0/16" } }], outbound: [{ id: `sgr-${n}2`, protocol: "-1", peer: { cidr: "0.0.0.0/0" } }] })),
    networkAcls: both.map(([, n]) => ({ id: `acl-${n}`, tags: [], vpcId: `vpc-${n}`, inbound: all, outbound: all })),
    instances: both.map(([name, n]) => ({ id: `i-${n}`, tags: tags(`${name}-1`), subnetId: `subnet-${n}`, state: "running", os: "Ubuntu", listening: [{ protocol: "tcp", port: 443 }], networkInterface: { id: `eni-${n}`, privateIp: `10.${n}.1.10`, securityGroupIds: [`sg-${n}`], autoAssignPublicIp: false } })),
    transitGateways: [{ id: "tgw-1", tags: tags("hub"), associationDefaultRouteTableId: "tgw-rtb-1", propagationDefaultRouteTableId: "tgw-rtb-1" }],
    transitGatewayAttachments: both.map(([name, n]) => ({ id: `tgw-attach-${n}`, tags: tags(name), transitGatewayId: "tgw-1", vpcId: `vpc-${n}`, interfaces: [{ subnetId: `subnet-${n}`, id: `eni-t${n}`, privateIp: `10.${n}.1.4` }], applianceMode: false, routeTableId: "tgw-rtb-1" })),
    transitGatewayRouteTables: [{ id: "tgw-rtb-1", tags: tags("main"), transitGatewayId: "tgw-1", propagatingIds: ["tgw-attach-1", "tgw-attach-2"], routes: [] }],
    customerGateways: [{ id: "cgw-1", tags: tags("office"), ipAddress: "198.51.100.77", bgpAsn: 65000, site: { cidrs: ["192.168.0.0/16"], hosts: [{ id: "host-1", name: "files-1", ip: "192.168.1.20", listening: [{ protocol: "tcp", port: 445 }] }] } }],
  };
  const s = await open(browser, { "packetwalk.aws.sandbox.v1": JSON.stringify({ topology, startId: "empty", visited: [] }) });
  const main = s.page.locator("main");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const pick = (name, value) => main.getByRole("combobox", { name, exact: true }).selectOption(value);
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const idOf = async (kind) => { await until(async () => (await s.page.evaluate(() => window.location.hash)).startsWith(`#/aws/${kind}/`)); return (await s.page.evaluate(() => window.location.hash)).split("/")[3]; };
  const connect = async (n, text, what) => {
    await go(s, `#/aws/instances/i-${n}/terminal`);
    await main.locator(".term-input").fill("nc -zv 192.168.1.20 445");
    await main.locator(".term-input").press("Enter");
    const read = async () => (await main.locator('.term [role="log"]').innerText().catch(() => "")).split("nc -zv 192.168.1.20").pop();
    check(await until(async () => (await read()).includes(text)), `${label(what)}: "${(await read()).slice(0, 300)}"`);
  };

  await go(s, "#/aws/vpnconnections");
  await button("Create VPN connection").first().click();
  check((await main.getByRole("combobox", { name: "Target gateway type", exact: true }).inputValue()) === "tgw", label("without a virtual private gateway the form offers the transit gateway"));
  await field("Name tag (optional)").fill("to-office");
  await submit("Create VPN connection");
  const vpn = await idOf("vpnconnections");
  await connect(1, "has no route to 192.168.1.20", "nothing is propagated while the tunnels are down");
  await go(s, `#/aws/vpnconnections/${vpn}/tunnels`);
  await button("Configure the device for both tunnels").click();
  await everyTab(s, "aws vpn connection on a transit gateway", true);
  await go(s, `#/aws/vpnconnections/${vpn}/device`);
  await shows("10.1.0.0/16, 10.2.0.0/16", "the device learns both VPCs");
  await shot("tvpn-device");
  await connect(1, "succeeded", "app-1 reaches the office");
  await connect(2, "succeeded", "and so does data-1");
  await go(s, "#/aws/map");
  check((await main.locator(".aws-map .path.ok .path-line").count()) === 1 && (await main.locator(".tgw-box.on-path.ok").count()) === 1 && (await main.locator(".aws-site .on-path.ok").count()) === 2, label("the map draws the path from data-1 to the office"));
  await shot("tvpn-map");
  await go(s, "#/aws/tgwroutetables/tgw-rtb-1/routes");
  check((await main.locator("tbody tr", { hasText: "192.168.0.0/16" }).innerText()).includes("Propagated"), label("the office's block is propagated"));
  await shot("tvpn-routes");

  await go(s, "#/aws/tgwattachments");
  await shot("tvpn-attachments");
  await button("Create transit gateway attachment").first().click();
  await pick("Attachment type", "vpn");
  await shot("tvpn-create");
  await submit("Create transit gateway attachment");
  await until(async () => (await s.page.evaluate(() => window.location.hash)).startsWith("#/aws/vpnconnections/"));
  await button("Configure the device for both tunnels").click();
  await go(s, "#/aws/tgwroutetables/tgw-rtb-1/routes");
  check((await main.locator("tbody tr", { hasText: "192.168.0.0/16" }).innerText()).match(/tgw-attach-/g)?.length === 2, label("a second connection shares the route (ECMP)"));
  await go(s, "#/aws/customergateways/cgw-1/test");
  await field("To IP address").fill("10.2.1.10");
  await submit("Test connection");
  await shows("Reachable: TCP 443 on data-1", "the office reaches data-1");
  await shot("tvpn-test");
  await go(s, "#/aws/map");
  check((await main.locator(".aws-map .path.ok .path-line").count()) === 1, label("and the map draws that too"));

  await go(s, "#/aws/tgwroutetables/tgw-rtb-1/associations");
  await button("Delete the association of data, 10.2.0.0/16").click();
  await connect(2, "isn't associated with a transit gateway route table", "without an association data-1 can't reach the office");
  await go(s, "#/aws/export");
  await shows("HasVpnConnectionToOfficeAttachment", "the export takes the attachment's ID as a parameter");
  await s.page.reload();
  await go(s, "#/aws/tgwattachments");
  await main.locator("tbody tr", { hasText: "to-office" }).locator("a").first().click();
  await idOf("tgwattachments");
  await everyTab(s, "aws vpn attachment", true);
  await shot("tvpn-attachment");
  await go(s, "#/aws/transitgateways/tgw-1");
  await everyTab(s, "aws transit gateway with a VPN", true);
  await go(s, `#/aws/vpnconnections/${vpn}`);
  await button("Delete VPN connection").click();
  await go(s, "#/aws/tgwattachments");
  check((await main.locator("tbody tr").count()) === 3, label("the attachment goes with its connection, also after a reload"));
  noErrors(s, "aws transit vpn");
  await s.ctx.close();
}

/** Steps 7.1a and 7.1b: IAM users, policies and roles. A user is refused with AWS's message until a policy allows the edit, and a deny beats an allow. */
async function awsIam(browser) {
  const s = await open(browser);
  const main = s.page.locator("main");
  const label = (t) => `aws iam: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const who = s.page.locator("header .account select");
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const alert = async (text, what) => check(await until(async () => (await main.locator('[role="alert"]').first().innerText().catch(() => "")).includes(text)), label(what));
  const createVpc = async (cidr) => { await go(s, "#/aws/iamusers"); await go(s, "#/aws/vpcs"); await button("Create VPC").click(); await field("IPv4 CIDR block").fill(cidr); await submit("Create VPC"); };
  const opened = async (what) => check(await until(async () => /^#\/aws\/vpcs\/vpc-/.test(await s.page.evaluate(() => window.location.hash))), label(what));

  await createVpc("10.0.0.0/16");
  await opened("the root user creates a VPC");
  check((await who.count()) === 0, label("no user switcher until there's a user"));
  await go(s, "#/aws/iamusers");
  await button("Create user").click();
  await shot("iam-create-user");
  await field("User name").fill("sam");
  await submit("Create user");
  await headingIs(s, "aws iam: the new user opens", (h) => h === "sam | Permissions", false);
  await button("Sign in as sam").click();
  check(await until(async () => (await who.locator("option:checked").innerText()) === "sam"), label("sam is signed in"));

  await createVpc("10.1.0.0/16");
  await alert("You are not authorized to perform this operation. User: arn:aws:iam::123456789012:user/sam is not authorized to perform: ec2:CreateVpc", "without a policy sam is refused with EC2's message");
  await shot("iam-refused");
  await go(s, "#/aws/vpcs");
  check((await main.locator("table.grid tbody tr").count()) === 1, label("and nothing changed"));

  await who.selectOption({ label: "Root user" });
  await go(s, "#/aws/iampolicies");
  await button("Create policy").click();
  await field("Policy name").fill("builders");
  const text = await field("Policy document (JSON)").inputValue();
  await field("Policy document (JSON)").fill(text.replace("Allow", "allow"));
  await submit("Create policy");
  await alert("MalformedPolicyDocument", "a wrong policy document is refused");
  await shot("iam-create-policy");
  await field("Policy document (JSON)").fill(text);
  await submit("Create policy");
  await headingIs(s, "aws iam: the new policy opens", (h) => h === "builders | Permissions", false);
  await everyTab(s, "aws iam policy", true);

  await go(s, "#/aws/iamusers");
  await main.locator("tbody tr", { hasText: "sam" }).locator("a").first().click();
  await main.locator("form select").selectOption({ label: "builders" });
  await submit("Add permissions");
  check(await until(async () => (await main.locator("tbody tr", { hasText: "builders" }).count()) === 1), label("the policy is attached"));
  await shot("iam-user");
  await everyTab(s, "aws iam user", true);
  await main.getByRole("link", { name: "Policy simulator" }).click();
  check(await until(async () => (await main.locator('[role="status"]').innerText()).includes("An explicit deny beats every allow")), label("the simulator names the deny"));
  await field("Action").fill("ec2:CreateSubnet");
  check(await until(async () => (await main.locator('[role="status"]').innerText()).includes("Allowed by builders, statement 1")), label("and the allow"));
  await shot("iam-simulator");

  await who.selectOption({ label: "sam" });
  await createVpc("10.1.0.0/16");
  await opened("with the policy sam creates a VPC");
  await button("Delete VPC").click();
  await alert("with an explicit deny in an identity-based policy: arn:aws:iam::123456789012:policy/builders", "but the policy's deny stops sam deleting one");
  await s.page.reload();
  check(await until(async () => (await who.locator("option:checked").innerText()) === "sam"), label("still signed in after a reload"));
  await go(s, "#/aws/iampolicies/NetworkAdministrator");
  await headingIs(s, "aws iam: an AWS managed policy", (h) => h === "NetworkAdministrator");
  await shot("iam-managed");

  // Step 7.1b: a role that trusts the account. sam's policy has to allow switching too, and then its permissions are the only ones.
  const top = s.page.locator('header [role="alert"]');
  await who.selectOption({ label: "Root user" });
  await go(s, "#/aws/iamroles");
  await button("Create role").click();
  await field("Role name").fill("Test-network");
  const trust = await field("Trust policy (JSON)").inputValue();
  await field("Trust policy (JSON)").fill(trust.replace(":root", ":user/nobody"));
  await submit("Create role");
  await alert("Invalid principal in policy", "a trust policy with an unknown user is refused");
  await field("Trust policy (JSON)").fill(trust);
  await main.getByLabel("AmazonVPCFullAccess", { exact: true }).check();
  await shot("iam-create-role");
  await submit("Create role");
  await headingIs(s, "aws iam: the new role opens", (h) => h === "Test-network | Permissions", false);
  await everyTab(s, "aws iam role", true);
  await who.selectOption({ label: "sam" });
  await who.selectOption({ label: "Test-network" });
  check(await until(async () => (await top.innerText().catch(() => "")).includes("because no identity-based policy allows the sts:AssumeRole action")), label("sam can't switch to a role without a policy that allows it"));
  await shot("iam-switch-refused");
  check((await who.locator("option:checked").innerText()) === "sam", label("and is still sam"));
  await who.selectOption({ label: "Root user" });
  check(await until(async () => (await top.count()) === 0), label("the refusal goes with the next choice"));
  await go(s, "#/aws/iampolicies");
  await button("Create policy").click();
  await field("Policy name").fill("switchers");
  await main.getByLabel("Start from an example").selectOption({ label: "Switch to roles whose name starts with Test" });
  await submit("Create policy");
  await headingIs(s, "aws iam: the policy for switching opens", (h) => h === "switchers | Permissions", false);
  await go(s, "#/aws/iamusers");
  await main.locator("tbody tr", { hasText: "sam" }).locator("a").first().click();
  await main.locator("form select").selectOption({ label: "switchers" });
  await submit("Add permissions");
  await who.selectOption({ label: "sam" });
  await who.selectOption({ label: "Test-network" });
  check(await until(async () => (await who.locator("option:checked").innerText()) === "Test-network"), label("with it sam switches"));
  await go(s, "#/aws/vpcs");
  await main.locator("table.grid tbody tr a").first().click();
  await button("Delete VPC").click();
  check(await until(async () => /^#\/aws\/vpcs$/.test(await s.page.evaluate(() => window.location.hash))), label("the role may delete a VPC, which sam's own policy denies"));
  await go(s, "#/aws/iampolicies");
  await button("Create policy").click();
  await field("Policy name").fill("more");
  await submit("Create policy");
  await alert("User: arn:aws:sts::123456789012:assumed-role/Test-network/sam is not authorized to perform: iam:CreatePolicy", "what the role may not do is refused in the role's name");
  await s.page.reload();
  check(await until(async () => (await who.locator("option:checked").innerText()) === "Test-network"), label("still that role after a reload"));
  await go(s, "#/aws/iamroles");
  await main.locator("tbody a").first().click();
  await main.getByRole("link", { name: "Who can switch" }).click();
  check(await until(async () => (await main.locator("tbody tr", { hasText: "sam" }).innerText()).includes("Allow")), label("who can switch lists sam"));
  await shot("iam-role-who");
  await button("Switch back").click();
  check(await until(async () => (await who.locator("option:checked").innerText()) === "sam"), label("switching back"));
  await go(s, "#/aws/export");
  const template = await main.locator("pre.code").innerText();
  check(["AWS::IAM::User", "AWS::IAM::Role", "AWS::IAM::ManagedPolicy", "CAPABILITY_NAMED_IAM"].every((x) => template.includes(x)), label("users, roles and policies are in the template"));
  check(!(await main.innerText()).includes("aren't in the template yet"), label("and the page doesn't say they're missing"));
  // A phone: the switcher fits in the top bar.
  await s.page.setViewportSize({ width: 375, height: 667 });
  await who.selectOption({ label: "Test-network" });
  await who.selectOption({ label: "Root user" });
  await who.selectOption({ label: "Test-network" });
  check(await until(async () => { const b = await top.boundingBox().catch(() => null); return !!b && b.x >= 0 && b.x + b.width <= 375 && b.height > 0; }), label("a refused switch is readable on a phone"));
  await shot("iam-phone-refused");
  await top.getByRole("button", { name: "Dismiss" }).click();
  await go(s, "#/aws/iamusers");
  check(await s.page.evaluate(() => { const bar = document.querySelector(".topbar"); return bar.scrollWidth <= bar.clientWidth && document.documentElement.scrollWidth <= window.innerWidth; }), label("the top bar fits a phone"));
  await shot("iam-phone");
  noErrors(s, "aws iam");
  await s.ctx.close();
}

/** Step 7.3: the page that explains landing zones, clicked through, and the starter it opens. */
async function awsLandingZone(browser) {
  const s = await open(browser);
  const main = s.page.locator("main");
  const label = (t) => `aws landing zone: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const detail = () => main.locator('[aria-labelledby="lz-tree"] .lz-detail').innerText();
  const node = (name) => main.locator(".lz-tree .lz-node:not(p .lz-node)").filter({ hasText: new RegExp(`^${name}(,|$)`) });
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  await go(s, "#/aws/landingzones");
  await headingIs(s, "aws landing zone: the page opens", (h) => h === "Landing zones explained", false);
  check((await main.locator(".lz-areas > li").count()) === 6 && (await main.locator(".lz-areas > li").evaluateAll((l) => new Set(l.map((x) => x.getBoundingClientRect().top)).size)) === 1, label("the tree's six areas are side by side"));
  await shot("lz-page");
  await node("shop-prod").click();
  check((await detail()).includes("No networks of your own (from Workloads)") && (await detail()).includes("Nobody leaves (from Root)"), label("an account shows what applies and from where"));
  await button("Follow a rule").click();
  await main.getByRole("button", { name: "Nobody leaves" }).click();
  check(await until(async () => (await main.locator(".lz-node.reached").count()) === 15 && (await main.locator(".lz-node.dim").innerText()).startsWith("Management account")), label("a policy at the root reaches everything but the management account"));
  await shot("lz-rule");
  await button("Where does it go?").click();
  await node("Workloads").click();
  check((await detail()).includes("one level further down"), label("a guess that's one level too high says so"));
  await node("Prod").click();
  check((await detail()).includes("Yes, Prod"), label("the right one is right"));
  for (const j of ["Workload to the internet", "Office to a workload", "Test to production", "Sandbox to a workload"]) {
    await button(j).click();
    check((await main.locator(".lz-stop").count()) === (/^(Test|Sandbox)/.test(j) ? 1 : 0), label(`journey: ${j}`));
    await shot(`lz-${j.split(" ")[0].toLowerCase()}`);
  }
  await s.page.setViewportSize({ width: 375, height: 667 });
  check(await s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label("fits a phone"));
  await shot("lz-phone");
  await s.page.setViewportSize({ width: 1280, height: 900 });
  await button("Open the starter in the sandbox").click();
  await headingIs(s, "aws landing zone: the starter opens on its accounts", (h) => h === "AWS accounts", false);
  check(await until(async () => (await main.locator("tbody tr").count()) === 15) && s.dialogs.length === 1, label("the root, seven OUs and seven accounts, after asking"));
  await shot("lz-starter");
  await go(s, "#/aws/accounts/444444444444/policies");
  const verdict = async (text) => check(await until(async () => (await main.locator('[role="status"]').innerText()).includes(text)), label(`the check says "${text}"`));
  await verdict("central-network, attached to Workloads, denies it");
  await main.getByRole("combobox", { name: "For", exact: true }).selectOption({ label: "NetworkProvisioning" });
  await verdict("No service control policy is in the way");
  await shot("lz-check");
  for (const account of ["network", "shop-prod", "sandbox-01"]) {
    for (const name of ["sam", `OrganizationAccountAccessRole · ${account}`]) await s.page.locator("header .account select").selectOption({ label: name });
    for (const page of ["vpcs", "transitgateways", "tgwattachments", "resourceshares", "map", "export"]) { await go(s, `#/aws/${page}`); await headingIs(s, label(`${account}: ${page}`), realPage); if (page === "map") await shot(`lz-map-${account}`); }
  }
  noErrors(s, "aws landing zone");
  await s.ctx.close();
}

/** Step 7.2a: an organization with a member account. Each account has its own networks, and a service control policy stops even an administrator in it, but never the management account. */
async function awsOrganization(browser) {
  const s = await open(browser);
  const main = s.page.locator("main");
  const label = (t) => `aws organization: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const who = s.page.locator("header .account select");
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const alert = async (text, what) => check(await until(async () => (await main.locator('[role="alert"]').first().innerText().catch(() => "")).includes(text)), label(what));
  const createVpc = async (cidr) => { await go(s, "#/aws/iamusers"); await go(s, "#/aws/vpcs"); await button("Create VPC").click(); await field("IPv4 CIDR block").fill(cidr); await submit("Create VPC"); };
  const opened = async (what) => check(await until(async () => /^#\/aws\/vpcs\/vpc-/.test(await s.page.evaluate(() => window.location.hash))), label(what));
  const vpcs = async () => { await go(s, "#/aws/vpcs"); return main.locator("table.grid tbody tr").count(); };

  await createVpc("10.0.0.0/16");
  await opened("a VPC in the first account");
  await go(s, "#/aws/scps");
  check((await main.innerText()).includes("There's no organization yet"), label("no policies without an organization"));
  await go(s, "#/aws/accounts");
  await button("Create an organization").click();
  check(await until(async () => (await main.locator("tbody tr").count()) === 2), label("the root and the management account"));
  await button("Create organizational unit").click();
  await field("Organizational unit name").fill("Workloads");
  await submit("Create organizational unit");
  await button("Add an AWS account").click();
  await field("AWS account name").fill("dev");
  await field("Email address of the account's owner").fill("nobody");
  await submit("Create AWS account");
  await alert("InvalidInputException", "a wrong address is refused");
  await shot("org-add-account");
  await field("Email address of the account's owner").fill("dev@example.com");
  await submit("Create AWS account");
  check(await until(async () => (await main.locator("tbody tr", { hasText: "dev" }).count()) === 1), label("the account is in the tree"));
  await main.locator("tbody tr", { hasText: "dev" }).locator("a").click();
  await headingIs(s, "aws organization: the account opens", (h) => h === "dev | Details", false);
  await main.locator("form select").selectOption({ label: "Root / Workloads" });
  await submit("Move AWS account");
  check(await until(async () => (await main.innerText()).includes("Root / Workloads / dev")), label("the account moves to the OU"));
  await shot("org-account");
  await everyTab(s, "aws organization account", true);

  await go(s, "#/aws/iamusers");
  await button("Create user").click();
  await field("User name").fill("sam");
  await main.getByLabel("AdministratorAccess", { exact: true }).check();
  await submit("Create user");
  await headingIs(s, "aws organization: sam opens", (h) => h === "sam | Permissions", false);
  await who.selectOption({ label: "sam" });
  await who.selectOption({ label: "OrganizationAccountAccessRole · dev" });
  check(await until(async () => (await s.page.locator("header .region").innerText()).includes("dev ·")), label("sam switches to the role in dev, and the top bar says so"));
  check((await vpcs()) === 0, label("dev doesn't show the management account's VPC"));
  await createVpc("10.0.0.0/16");
  await opened("dev makes one with the same addresses");
  await shot("org-member-vpc");
  await go(s, "#/aws/accounts");
  check((await main.innerText()).includes("Only the management account can change the organization"), label("the page says who can change it"));
  await go(s, "#/aws");
  await shot("org-home");
  await go(s, "#/aws/map");
  await shot("org-map");

  await who.selectOption({ label: "sam" });
  check((await vpcs()) === 1, label("back in the management account there's its own VPC only"));
  await go(s, "#/aws/scps");
  await button("Create policy").click();
  await field("Policy name").fill("central-vpcs");
  await shot("org-create-scp");
  await submit("Create policy");
  await headingIs(s, "aws organization: the new policy opens", (h) => h === "central-vpcs | Content", false);
  await everyTab(s, "aws service control policy", true);
  await go(s, "#/aws/accounts");
  await main.locator("tbody tr", { hasText: "Workloads" }).locator("a").click();
  await main.getByRole("link", { name: "Policies", exact: true }).click();
  await main.locator("form select").selectOption({ label: "central-vpcs" });
  await submit("Attach policy");
  await main.getByRole("button", { name: "Detach central-vpcs" }).waitFor();
  await button("Detach FullAWSAccess").click();
  await main.getByRole("button", { name: "Detach FullAWSAccess" }).waitFor({ state: "detached" });
  await button("Detach central-vpcs").click();
  await alert("MIN_POLICY_TYPE_ATTACHMENT_LIMIT_EXCEEDED", "the last policy can't be detached");
  await main.locator("form select").selectOption({ label: "FullAWSAccess" });
  await submit("Attach policy");
  await main.getByRole("button", { name: "Detach FullAWSAccess" }).waitFor();
  await go(s, "#/aws/accounts");
  await shot("org-tree");
  await main.locator("tbody tr", { hasText: "dev" }).locator("a").click();
  await main.getByRole("link", { name: "Policies", exact: true }).click();
  check(await until(async () => (await main.locator('[role="status"]').innerText()).includes("central-vpcs, attached to Workloads, denies it")), label("the account's page names the policy and the OU"));
  await shot("org-account-policies");
  await createVpc("10.1.0.0/16");
  await opened("the management account isn't limited");
  await who.selectOption({ label: "OrganizationAccountAccessRole · dev" });
  await createVpc("10.1.0.0/16");
  await alert("with an explicit deny in a service control policy: arn:aws:organizations::123456789012:policy/", "but dev's administrator is stopped");
  await shot("org-refused");
  await s.page.reload();
  check(await until(async () => (await s.page.locator("header .region").innerText()).includes("dev ·")), label("still in dev after a reload"));
  check((await vpcs()) === 1, label("with dev's VPC"));
  await go(s, "#/aws/export");
  check((await main.innerText()).includes("The organization itself is in the management account's export"), label("the export page says where the organization is"));

  await who.selectOption({ label: "sam" });
  await go(s, "#/aws/accounts");
  await main.locator("tbody tr", { hasText: "dev" }).locator("a").click();
  await button("Close account").click();
  check(await until(async () => (await main.innerText()).includes("CLOSED")), label("a closed account is marked"));
  check(await until(async () => (await who.locator("option").allInnerTexts()).every((x) => !x.includes("dev"))), label("and nobody can switch to it"));
  await button("Let the 90 days pass").click();
  check(await until(async () => (await main.locator("tbody tr").count()) === 3), label("after 90 days it's gone"));
  // A phone.
  await s.page.setViewportSize({ width: 375, height: 667 });
  check(await s.page.evaluate(() => { const bar = document.querySelector(".topbar"); return bar.scrollWidth <= bar.clientWidth && document.documentElement.scrollWidth <= window.innerWidth; }), label("the page and top bar fit a phone"));
  await shot("org-phone");
  noErrors(s, "aws organization");
  await s.ctx.close();
}

/** Step 7.2b: a peering connection from the management account to a member account, accepted there, used by both, and in both exports. */
async function awsAccountPeering(browser) {
  const s = await open(browser, "#/aws"), main = s.page.locator("main");
  const label = (t) => `aws account peering: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const who = s.page.locator("header .account select");
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const here = () => s.page.evaluate(() => window.location.hash.split("/").pop());
  const inDev = async () => { await who.selectOption({ label: "OrganizationAccountAccessRole · dev" }); await until(async () => (await s.page.locator("header .region").innerText()).includes("dev ·")); };
  const inHome = async () => { await who.selectOption({ label: "sam" }); await until(async () => !(await s.page.locator("header .region").innerText()).includes("dev ·")); };
  /** A VPC with a subnet. Returns the VPC's id. */
  const network = async (name, net) => {
    await go(s, "#/aws/vpcs"); await button("Create VPC").click(); await field("Name tag (optional)").fill(name); await field("IPv4 CIDR block").fill(`${net}.0.0/16`); await submit("Create VPC");
    await until(async () => (await here()).startsWith("vpc-"));
    const id = await here();
    await go(s, "#/aws/subnets"); await button("Create subnet").click(); await field("Subnet name (optional)").fill(name); await field("IPv4 subnet CIDR block").fill(`${net}.1.0/24`); await submit("Create subnet"); await until(async () => (await here()).startsWith("subnet-"));
    return id;
  };
  const route = async (table, to) => { await go(s, `#/aws/routetables/${table}/routes`); await field("Destination").waitFor(); check((await field("Destination").inputValue()) === to, label(`the route form suggests ${to}, the other VPC's block`)); await submit("Add route"); await main.locator("tbody tr", { hasText: to }).waitFor(); };
  const mainTable = async () => { await go(s, "#/aws/routetables"); return (await main.locator('tbody a[href^="#/aws/routetables/rtb-"]').first().getAttribute("href")).split("/").pop(); };

  await go(s, "#/aws/accounts");
  await button("Create an organization").click();
  await button("Add an AWS account").click();
  await field("AWS account name").fill("dev"); await field("Email address of the account's owner").fill("dev@example.com");
  await submit("Create AWS account");
  await main.locator("tbody tr", { hasText: "dev" }).waitFor();
  const dev = await main.locator("tbody tr", { hasText: "dev" }).locator("td.mono").innerText();
  await go(s, "#/aws/iamusers"); await button("Create user").click(); await field("User name").fill("sam"); await main.getByLabel("AdministratorAccess", { exact: true }).check(); await submit("Create user");
  await headingIs(s, label("sam opens"), (h) => h === "sam | Permissions", false);
  await who.selectOption({ label: "sam" });
  await network("hub", "10.1");
  await inDev();
  const app = await network("app", "10.2");
  await inHome();

  await go(s, "#/aws/peerings");
  await button("Create peering connection").first().click();
  // With one VPC of its own, the only choice is another account.
  await field("Name (optional)").fill("hub-app");
  await field("Account ID").fill(dev);
  await field("VPC ID (Accepter)").fill("vpc-nothere");
  await submit("Create peering connection");
  await shows("InvalidVpcID.NotFound", "a VPC that isn't there is refused");
  await field("VPC ID (Accepter)").fill(app);
  await shot("xacc-create");
  await submit("Create peering connection");
  await until(async () => (await here()).startsWith("pcx-"));
  const id = await here();
  await shows("Waiting for the account dev", "the requester waits for the other account");
  await shows("Shown once the connection is active", "and doesn't see its CIDR blocks yet");
  check((await button("Accept request").count()) === 0, label("and can't accept it"));
  await shot("xacc-requester");

  await inDev();
  await go(s, "#/aws/peerings");
  await shows("Pending acceptance", "dev has the request");
  await go(s, `#/aws/peerings/${id}`);
  check((await button("Delete peering connection").count()) === 0 && (await button("Reject request").count()) === 1, label("dev can reject it, not delete it"));
  await shot("xacc-accepter");
  await button("Accept request").click();
  await shows("The other account adds its own", "active, and dev needs a route of its own");
  await everyTab(s, "aws account peering accepter", true);
  await route(await mainTable(), "10.1.0.0/16");
  await go(s, "#/aws/map");
  await shows("account management", "dev's map names the other account");
  await shot("xacc-map");

  await inHome();
  await route(await mainTable(), "10.2.0.0/16");
  await go(s, `#/aws/peerings/${id}`);
  await everyTab(s, "aws account peering requester", true);
  await go(s, `#/aws/peerings/${id}/dns`);
  await shows("Only the accepter's account can change it", "each side has its own DNS setting");
  await go(s, "#/aws/export");
  await shows("PeerRoleArn", "the export has the connection, with the other account's role as a parameter");
  await shows("AWS::Organizations::Account", "and the organization");
  await button("Terraform").click();
  await shows("peer_owner_id", "Terraform too");
  await shows('resource "aws_organizations_account" "dev"', "with the account");
  await shot("xacc-export");

  // A rule that names dev's default group.
  await inDev();
  await go(s, "#/aws/securitygroups");
  const theirs = (await main.locator('tbody a[href^="#/aws/securitygroups/sg-"]').first().getAttribute("href")).split("/").pop();
  await inHome();
  await go(s, "#/aws/securitygroups");
  const mine = (await main.locator('tbody a[href^="#/aws/securitygroups/sg-"]').first().getAttribute("href")).split("/").pop();
  await go(s, `#/aws/securitygroups/${mine}/inbound`);
  await button("Add rule").click();
  await field("Port range").fill("80");
  await main.getByRole("combobox", { name: "Source type", exact: true }).selectOption("groupId");
  await main.getByRole("combobox", { name: "Source", exact: true }).selectOption({ label: "A group in a peered VPC (type its ID)" });
  await field("Security group ID").fill(theirs);
  await submit("Save rule");
  await shows("put its account number in front", "a group in another account needs the account's number");
  await field("Security group ID").fill(`${dev}/${theirs}`);
  await submit("Save rule");
  await shows(`${dev}/${theirs} in ${app}`, "with it the rule is there");
  await shot("xacc-rule");
  await button("Edit rule 2").click();
  check((await field("Security group ID").inputValue()) === `${dev}/${theirs}`, label("editing it starts from the same text"));
  await s.page.reload();
  await shows(`${dev}/${theirs}`, "and it's still there after a reload");

  await inDev();
  await go(s, `#/aws/peerings/${id}`);
  await button("Delete peering connection").click();
  await headingIs(s, label("dev deletes it"), (h) => h === "Peering connections", false);
  await inHome();
  await go(s, `#/aws/securitygroups/${mine}/inbound`);
  await shows("(stale)", "and the rule in the management account is stale");
  await s.page.setViewportSize({ width: 375, height: 667 });
  await go(s, "#/aws/peerings");
  await button("Create peering connection").first().click();
  check(await s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label("the form fits a phone"));
  await shot("xacc-phone");
  noErrors(s, "aws account peering");
  await s.ctx.close();
}

/** Step 7.2c: a transit gateway that the management account shares with dev, which attaches its VPC. The owner accepts, and each side has its own pages. */
async function awsSharedTransit(browser) {
  const s = await open(browser, "#/aws"), main = s.page.locator("main");
  const label = (t) => `aws shared transit gateway: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const submit = (name) => main.locator("form").getByRole("button", { name, exact: true }).click();
  const field = (name) => main.getByLabel(name, { exact: true });
  const who = s.page.locator("header .account select");
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const here = () => s.page.evaluate(() => window.location.hash.split("/").pop());
  const inDev = async () => { await who.selectOption({ label: "OrganizationAccountAccessRole · dev" }); await until(async () => (await s.page.locator("header .region").innerText()).includes("dev ·")); };
  const inHome = async () => { await who.selectOption({ label: "sam" }); await until(async () => !(await s.page.locator("header .region").innerText()).includes("dev ·")); };
  const network = async (name, net) => {
    await go(s, "#/aws/vpcs"); await button("Create VPC").click(); await field("Name tag (optional)").fill(name); await field("IPv4 CIDR block").fill(`${net}.0.0/16`); await submit("Create VPC");
    await until(async () => (await here()).startsWith("vpc-"));
    await go(s, "#/aws/subnets"); await button("Create subnet").click(); await field("Subnet name (optional)").fill(name); await field("IPv4 subnet CIDR block").fill(`${net}.1.0/24`); await submit("Create subnet"); await until(async () => (await here()).startsWith("subnet-"));
  };
  const attach = async (name) => { await go(s, "#/aws/tgwattachments"); await button("Create transit gateway attachment").click(); await field("Name tag (optional)").fill(name); await shot(`ram-attach-${name}`); await submit("Create transit gateway attachment"); await until(async () => (await here()).startsWith("tgw-attach-")); return here(); };

  await go(s, "#/aws/resourceshares");
  await shows("there's nobody to share with", "with one account there's nobody to share with");
  await go(s, "#/aws/accounts");
  await button("Create an organization").click();
  await button("Add an AWS account").click();
  await field("AWS account name").fill("dev"); await field("Email address of the account's owner").fill("dev@example.com");
  await submit("Create AWS account");
  await main.locator("tbody tr", { hasText: "dev" }).waitFor();
  await go(s, "#/aws/iamusers"); await button("Create user").click(); await field("User name").fill("sam"); await main.getByLabel("AdministratorAccess", { exact: true }).check(); await submit("Create user");
  await headingIs(s, label("sam opens"), (h) => h === "sam | Permissions", false);
  await who.selectOption({ label: "sam" });
  await network("hub", "10.1");
  await go(s, "#/aws/transitgateways"); await button("Create transit gateway").first().click(); await field("Name tag (optional)").fill("core"); await submit("Create transit gateway"); await until(async () => (await here()).startsWith("tgw-"));
  const tgw = await here();
  await attach("hub");

  await go(s, "#/aws/resourceshares");
  await button("Create resource share").first().click();
  await field("Name of the share").fill("core-network");
  await main.getByRole("checkbox", { name: /^core \(tgw-/ }).check(); await main.getByRole("checkbox", { name: /^Account dev/ }).check();
  await submit("Create resource share");
  await shows("OperationNotPermittedException", "before sharing with the organization is enabled it's refused");
  await button("Enable sharing with AWS Organizations").click();
  await until(async () => (await button("Enable sharing with AWS Organizations").count()) === 0);
  await shot("ram-create");
  await submit("Create resource share");
  await headingIs(s, label("the share opens"), (h) => h === "core-network | Details", false);
  await shows("Accounts that have access now", "with who has access");
  await everyTab(s, "aws resource share", true);
  await shot("ram-share");

  await inDev();
  await go(s, "#/aws/resourceshares");
  await shows("core-network", "dev has it under Shared with me");
  await go(s, `#/aws/transitgateways/${tgw}`);
  await shows("Its route tables are the owner's", "dev sees the transit gateway, not its route tables");
  check((await button("Delete transit gateway").count()) === 0, label("and can't delete it"));
  await shot("ram-gateway-dev");
  await network("app", "10.2");
  const id = await attach("app");
  await shows("Pending acceptance", "dev's attachment waits");
  check((await button("Accept transit gateway attachment").count()) === 0, label("and dev can't accept it"));
  await shot("ram-pending-dev");
  await go(s, "#/aws/map");
  await shows("(pending)", "the map says so too");

  await inHome();
  await go(s, `#/aws/transitgateways/${tgw}`);
  await shows("An attachment waits for you", "the owner is told");
  await go(s, `#/aws/tgwattachments/${id}`);
  await shows("Not visible from this account", "without the VPC's block");
  await shot("ram-pending-home");
  await button("Accept transit gateway attachment").click();
  await shows("Available", "the owner accepts it");
  await everyTab(s, "aws shared attachment owner", true);
  await go(s, "#/aws/tgwroutetables");
  const table = (await main.locator('tbody a[href^="#/aws/tgwroutetables/"]').first().getAttribute("href")).split("/").pop();
  await go(s, `#/aws/tgwroutetables/${table}/routes`);
  await shows("10.2.0.0/16", "and has a route to dev's VPC");
  await shot("ram-routes");
  await go(s, "#/aws/export");
  await shows("AWS::RAM::ResourceShare", "the export has the share");
  await button("Terraform").click();
  await shows("aws_ec2_transit_gateway_vpc_attachment_accepter", "Terraform accepts the attachment");
  await shot("ram-export");

  await inDev();
  await go(s, "#/aws/routetables");
  const rtb = (await main.locator('tbody a[href^="#/aws/routetables/rtb-"]').first().getAttribute("href")).split("/").pop();
  await go(s, `#/aws/routetables/${rtb}/routes`);
  await field("Destination").fill("10.1.0.0/16"); await submit("Add route");
  await main.locator("tbody tr", { hasText: "10.1.0.0/16" }).waitFor();
  check((await main.locator("tbody tr", { hasText: "10.1.0.0/16" }).innerText()).includes(tgw), label("dev's route leads to it"));
  await go(s, `#/aws/tgwattachments/${id}`);
  await everyTab(s, "aws shared attachment participant", true);
  await shot("ram-available-dev");
  await go(s, "#/aws/export");
  await shows("SharedTransitGatewayId", "dev's export asks for the transit gateway's ID");

  await inHome();
  await go(s, "#/aws/resourceshares");
  await main.locator('tbody a[href^="#/aws/resourceshares/"]').first().click();
  await button("Delete resource share").click();
  await headingIs(s, label("the share is deleted"), (h) => h === "Resource shares", false);
  await inDev();
  await go(s, "#/aws/tgwattachments");
  await shows("Available", "and dev's attachment stays");
  await s.page.reload();
  await shows(id, "also after a reload");
  await go(s, `#/aws/transitgateways/${tgw}`);
  await shows("Not found", "but the transit gateway isn't there for dev any more");
  await inHome();
  await s.page.setViewportSize({ width: 375, height: 667 });
  await go(s, "#/aws/resourceshares");
  await button("Create resource share").first().click();
  check(await s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label("the form fits a phone"));
  await shot("ram-phone");
  noErrors(s, "aws shared transit gateway");
  await s.ctx.close();
}

/** Step 8.1a: a CloudFormation template into the sandbox: the example, errors with their lines, the current network out and in again, a reset, a reload, and a phone. */
async function awsImport(browser) {
  const label = (t) => `aws import: ${t}`;
  const s = await open(browser);
  const main = s.page.locator("main"), box = main.getByLabel("CloudFormation template", { exact: true }), result = main.locator(".qb-result");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const says = async (text, what) => check(await until(async () => (await result.innerText().catch(() => "")).includes(text)), label(what));
  await go(s, "#/aws");
  check((await box.inputValue()).includes("AWS::EC2::VPC"), label("there's an example to start from"));
  await box.fill("Resources:\n  Vpc:\n    Type: AWS::EC2::VPC\n    Properties:\n      CidrBlock: 10.0.0.0/8\n");
  await button("Check template").click();
  await says("Line 2: Vpc: InvalidVpcRange", "AWS's refusal is shown with its line");
  await box.fill("Resources:\n  Vpc:\n    Type: AWS::EC2::VPC\n    Properties:\n      CidrBlock: !Ref Nothing\n");
  await button("Build sandbox from template").click();
  await says("Line 5: Vpc: Nothing is neither", "a wrong reference is found, and nothing is built");
  await shows("0 VPCs", "the network is still empty");
  await box.fill('Resources:\n  Vpc: { Type: AWS::EC2::VPC, Properties: { CidrBlock: 10.33.0.0/16, Tags: [{ Key: Name, Value: pasted }] } }\n  Queue: { Type: AWS::SQS::Queue }\n');
  await button("Check template").click();
  await says("Left out: Queue (AWS::SQS::Queue, line 3)", "what PacketWalk doesn't have is listed");
  await button("Build sandbox from template").click();
  await shows("Started from your CloudFormation template", "the sandbox says where it came from");
  await shows("1 VPC", "the VPC is there");
  await go(s, "#/aws/vpcs");
  await shows("pasted", "with its name");
  await s.page.reload();
  await shows("pasted", "also after a reload");
  // Out and in again, from a starter with a main route table that was changed.
  await go(s, "#/aws");
  const before = await box.inputValue();
  check(before.includes("AWS::SQS::Queue"), label("the template is still in the box"));
  const starter = main.getByRole("listitem").filter({ hasText: "Three VPCs, two peering connections" });
  await starter.getByRole("button", { name: "Start from this" }).click();
  await shows("3 VPCs", "a starter replaces it");
  await button("Copy current sandbox as a template").click();
  check(await until(async () => (await box.inputValue()).includes("AWS::EC2::VPCPeeringConnection")), label("the current sandbox comes as a template"));
  await button("Build sandbox from template").click();
  await shows("Started from your CloudFormation template", "it's built from that");
  await shows("3 VPCs", "with all its VPCs");
  await go(s, "#/aws/peerings");
  check(await until(async () => (await main.innerText()).split("Active").length > 2), label("and both peering connections active"));
  await go(s, "#/aws");
  await button("Reset sandbox").click();
  await shows("3 VPCs", "a reset builds it again");
  for (const route of ["map", "export", "routetables", "instances"]) { await go(s, `#/aws/${route}`); await headingIs(s, label(route), realPage); }
  await s.page.setViewportSize({ width: 375, height: 667 });
  await go(s, "#/aws");
  await button("Check template").click();
  await says("Looks good", "it checks on a phone");
  check(await s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label("it fits a phone"));
  if (process.env.SHOTS) await main.locator("section.quick-build").screenshot({ path: `${process.env.SHOTS}/import-phone.png` });
  noErrors(s, "aws import");
  await s.ctx.close();
}

/** A Terraform configuration in the same box, apart from CloudFormation's text. */
async function awsImportTerraform(browser) {
  const label = (t) => `aws import terraform: ${t}`;
  const s = await open(browser);
  const main = s.page.locator("main"), box = main.getByLabel("Terraform configuration", { exact: true }), yaml = main.getByLabel("CloudFormation template", { exact: true }), result = main.locator(".qb-result");
  const button = (name) => main.getByRole("button", { name, exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const says = async (text, what) => check(await until(async () => (await result.innerText().catch(() => "")).includes(text)), label(what));
  const terraform = () => main.locator("section.quick-build").getByRole("button", { name: "Terraform", exact: true }).click();
  await go(s, "#/aws");
  await yaml.fill('resource "aws_vpc" "a" {\n  cidr_block = "10.0.0.0/16"\n}\n');
  await button("Check template").click();
  await says("This looks like Terraform", "Terraform in CloudFormation's box is recognised");
  await terraform();
  check((await box.inputValue()).includes('resource "aws_vpc"'), label("there's an example to start from"));
  await button("Check configuration").click();
  await says("Looks good: 1 VPC, 2 subnets, 1 internet gateway", "which is right");
  await box.fill('resource "aws_vpc" "a" {\n  cidr_block = "10.0.0.0/8"\n}\n');
  await button("Check configuration").click();
  await says("Line 1: aws_vpc.a: InvalidVpcRange", "AWS's refusal is shown with its line");
  await box.fill('resource "aws_vpc" "a" {\n  cidr_block = var.nothing\n}\n');
  await button("Build sandbox from configuration").click();
  await says("Line 2: aws_vpc.a: The variable nothing isn't", "a wrong reference is found, and nothing is built");
  await shows("0 VPCs", "the network is still empty");
  await box.fill('variable "names" {\n  type = set(string)\n  default = ["one", "two"]\n}\nresource "aws_vpc" "a" {\n  for_each = var.names\n  cidr_block = "10.${length(each.key)}.0.0/16"\n  tags = { Name = "tf-${each.key}" }\n}\nresource "aws_sqs_queue" "q" {}\n');
  await button("Build sandbox from configuration").click();
  await shows("Started from your Terraform configuration", "the sandbox says where it came from");
  await go(s, "#/aws/vpcs");
  await shows("tf-two", "for_each made its VPCs");
  await s.page.reload();
  await shows("tf-one", "also after a reload");
  await go(s, "#/aws");
  check((await box.inputValue()).includes("aws_sqs_queue"), label("the configuration is still in the box"));
  await button("Check configuration").click();
  await says("Left out: aws_sqs_queue.q (line 10)", "what PacketWalk doesn't have is listed");
  await main.getByRole("listitem").filter({ hasText: "Three VPCs, two peering connections" }).getByRole("button", { name: "Start from this" }).click();
  await shows("3 VPCs", "a starter replaces it");
  await button("Copy current sandbox as Terraform").click();
  check(await until(async () => (await box.inputValue()).includes("aws_vpc_peering_connection")), label("the current sandbox comes as Terraform"));
  await button("Build sandbox from configuration").click();
  await shows("Started from your Terraform configuration", "it's built from that");
  await shows("3 VPCs", "with all its VPCs");
  await go(s, "#/aws/peerings");
  check(await until(async () => (await main.innerText()).split("Active").length > 2), label("and both peering connections active"));
  await go(s, "#/aws");
  await button("Reset sandbox").click();
  await shows("3 VPCs", "a reset builds it again");
  for (const route of ["map", "export", "routetables", "instances"]) { await go(s, `#/aws/${route}`); await headingIs(s, label(route), realPage); }
  await s.page.setViewportSize({ width: 375, height: 667 });
  await go(s, "#/aws");
  await button("Check configuration").click();
  await says("Looks good", "it checks on a phone");
  check(await s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label("it fits a phone"));
  if (process.env.SHOTS) await main.locator("section.quick-build").screenshot({ path: `${process.env.SHOTS}/import-terraform-phone.png` });
  noErrors(s, "aws import terraform");
  await s.ctx.close();
}

/** Steps 8.2a and 8.2b: CloudFormation stacks: one that works, one that's rolled back, one that's updated, one that can't be deleted at first, one that keeps a bucket. */
async function awsStacks(browser) {
  const s = await open(browser, "#/aws"), main = s.page.locator("main");
  const label = (t) => `aws stacks: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const here = () => s.page.evaluate(() => window.location.hash);
  const start = async (example) => { await go(s, "#/aws/stacks"); await button("Create stack").click(); await button(example).click(); };
  const submit = async () => { await button("Submit").click(); await until(async () => /stacks\/[0-9a-f-]{36}/.test(await here())); return (await here()).split("/")[3]; };
  const tab = async (id, name) => { await go(s, `#/aws/stacks/${id}/${name}`); await main.locator(".blade-content").waitFor(); };

  await go(s, "#/aws/stacks");
  await shows("No stacks yet", "there are none at first");
  await start("A VPC with a web server");
  const cidr = main.locator("form label", { hasText: "VpcCidr" }).locator("input");
  check((await cidr.inputValue()) === "10.20.0.0/16", label("a parameter starts with its default"));
  await cidr.fill("192.168.0.0/16");
  await button("Submit").click();
  await shows("Malformed input-Parameter VpcCidr must look like 10.20.0.0/16", "a value that breaks its pattern is refused");
  await cidr.fill("10.21.0.0/16");
  await shot("stack-create");
  const web = await submit();
  await shows("CREATE_COMPLETE", "the stack is created");
  await everyTab(s, "aws stack", false);
  await tab(web, "outputs");
  await shows("WebAddress", "it has its outputs");
  await tab(web, "resources");
  await shot("stack-resources");
  await main.locator("tr", { hasText: "AWS::EC2::VPC" }).first().locator("a").click();
  await shows("10.21.0.0/16", "a resource leads to its page, with the parameter's value");
  await go(s, "#/aws/map");
  await shows("web-vpc", "and it's on the map");

  await start("One that fails");
  const broken = await submit();
  await shows("ROLLBACK_COMPLETE", "a stack that fails is rolled back");
  await tab(broken, "events");
  await shows("InvalidSubnet.Range", "with the reason");
  await shot("stack-events");
  await go(s, "#/aws/vpcs");
  check(!(await main.innerText()).includes("10.30.0.0/16"), label("and nothing of it is left"));

  // Updates: a change set for a tag, one that replaces the VPC and fails because of its internet gateway, and a direct update.
  const template = main.locator("#stack-template");
  await tab(web, "changesets");
  await shows("No change sets", "a stack has no change sets at first");
  await button("Update").click();
  check((await cidr.inputValue()) === "10.21.0.0/16", label("a parameter starts with the value the stack has"));
  await button("Create change set").click();
  await shows("doesn't change anything", "a change set without changes fails");
  await button("Delete change set").click();
  await button("Update").click();
  await template.fill((await template.inputValue()).replace("-public", "-front"));
  await button("Create change set").click();
  await shows("1 resource changes", "a change set shows what a tag does");
  await shows("Updated in place", "without a new resource");
  await main.locator("summary", { hasText: "Property-level changes" }).click();
  await shows("web-front", "with the new value");
  await shot("stack-change-set");
  await s.page.reload();
  await button("Execute change set").click();
  await shows("UPDATE_COMPLETE", "it's executed");
  await go(s, "#/aws/subnets");
  await shows("web-front", "and the subnet has its new name");
  await tab(web, "changesets");
  await shows("No change sets", "and the change set is gone");
  await button("Update").click();
  await cidr.fill("10.22.0.0/16");
  await button("Create change set").click();
  await shows("Replaced, and the old one is deleted", "a new block replaces the VPC");
  await shows("It may be replaced", "and what refers to it, perhaps");
  await shot("stack-change-set-replace");
  await button("Execute change set").click();
  await shows("Resource.AlreadyAssociated", "its internet gateway is still attached to the old VPC");
  await tab(web, "info");
  await shows("UPDATE_ROLLBACK_COMPLETE", "so the update is rolled back");
  await go(s, "#/aws/vpcs");
  check((await main.innerText()).includes("10.21.0.0/16") && !(await main.innerText()).includes("10.22.0.0/16"), label("and the VPC is as it was"));
  await tab(web, "info");
  await button("Update").click();
  await template.fill((await template.inputValue()).replace("EnableDnsHostnames: true", "EnableDnsHostnames: false"));
  await shot("stack-update");
  await button("Make a direct update").click();
  await until(async () => (await here()).endsWith("/events"));
  await tab(web, "info");
  await shows("UPDATE_COMPLETE", "a direct update works");

  // Drift: nothing at first, then a tag changed by hand and an instance that's gone.
  await tab(web, "drifts");
  await shows("Choose Detect drift to look", "nobody has looked for drift yet");
  await button("Detect drift").click();
  await shows("Stack drift status: IN_SYNC", "nothing has drifted");
  check((await main.locator("tbody tr", { hasText: "AWS::EC2::VPCGatewayAttachment" }).innerText()).includes("NOT_CHECKED"), label("a type without drift detection isn't checked"));
  await main.locator("tbody tr", { hasText: "PublicSubnet" }).locator("a").click();
  await main.getByRole("link", { name: "Tags", exact: true }).click();
  await main.locator("form input").nth(1).fill("by-hand");
  await main.locator('form button[type="submit"]').first().click();
  await tab(web, "drifts");
  await shows("Stack drift status: IN_SYNC", "the result stays until it's asked for again");
  await button("Detect drift for PublicSubnet").click();
  await shows("Stack drift status: DRIFTED", "one resource that has drifted is enough");
  await shows("/Tags/0/Value", "with the property");
  await shows("by-hand", "and what it is now");
  await shot("stack-drift");
  await go(s, "#/aws/stacks");
  await shows("DRIFTED", "the list says so too");

  await tab(web, "info");
  await button("Activate termination protection").click();
  await shows("Activated", "termination protection goes on");
  await button("Delete").click();
  await shows("has termination protection", "and stops a deletion");
  await button("Deactivate termination protection").click();

  await start("For a VPC you have");
  check(await until(async () => (await main.locator("form select").innerText()).includes("web-vpc")), label("a parameter offers the VPCs there are"));
  const extras = await submit();
  await tab(web, "info");
  await button("Delete").click();
  await until(async () => (await here()).endsWith("/events"));
  await tab(web, "info");
  await shows("DELETE_FAILED", "a VPC that another stack uses can't be deleted");
  await shows("Still in it", "with the reason");
  await shot("stack-failed");
  await s.page.reload();
  await shows("DELETE_FAILED", "also after a reload");
  await tab(extras, "info");
  await button("Delete").click();
  await tab(extras, "resources");
  await shows("DELETE_SKIPPED", "the bucket is kept");
  await tab(web, "info");
  await button("Retry delete").click();
  await tab(web, "info");
  await shows("The stack is deleted", "and now the first one goes");
  await go(s, "#/aws/vpcs");
  check(!(await main.innerText()).includes("web-vpc"), label("with its VPC"));
  await go(s, "#/aws/buckets");
  await shows("extras-logs-", "the bucket is still there");
  await go(s, "#/aws/stacks");
  await button("Deleted").click();
  await shows("DELETE_COMPLETE", "deleted stacks can be listed");
  await go(s, "#/aws/stacks/nothing");
  await shows("No stack at this address", "a wrong address says so");

  await start("A VPC with a web server");
  const kept = await submit();
  await button("Update").click();
  await cidr.fill("10.23.0.0/16");
  await button("Create change set").click();
  await shows("Replaced", "a change set to look at on a phone");
  await button("Detect drift").click();
  await shows("Stack drift status: IN_SYNC", "and drifts");
  await s.page.setViewportSize({ width: 375, height: 667 });
  for (const at of ["#/aws/stacks", `#/aws/stacks/${broken}/events`, `#/aws/stacks/${broken}/resources`, `#/aws/stacks/${broken}/template`, `#/aws/stacks/${kept}/changesets`, `#/aws/stacks/${kept}/drifts`]) {
    await go(s, at);
    if (at === "#/aws/stacks") await button("Create stack").click();
    check(await s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label(`${at.split("/")[4] ?? "the form"} fits a phone`));
    if (at === "#/aws/stacks") await shot("stack-phone");
  }
  noErrors(s, "aws stacks");
  await s.ctx.close();
}

/** Step 8.3a: a repository, a pipeline made on the page, its approval, a commit that starts it again, and who may do what. */
async function awsPipelines(browser) {
  const s = await open(browser, "#/aws"), main = s.page.locator("main");
  const label = (t) => `aws pipelines: ${t}`;
  const button = (name) => main.getByRole("button", { name, exact: true });
  const field = (name) => main.getByLabel(name, { exact: true });
  const shows = async (text, what) => check(await until(async () => (await main.innerText()).includes(text)), label(what));
  const shot = async (name) => { if (process.env.SHOTS) await s.page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); };
  const here = () => s.page.evaluate(() => window.location.hash);
  const made = async (page) => { await until(async () => new RegExp(`${page}/[0-9a-zA-Z-]{12,}`).test(await here())); return (await here()).split("/")[3]; };

  await go(s, "#/aws/pipelines");
  await shows("No pipelines yet", "there are none at first");
  await button("Create pipeline").click();
  await shows("You need this first", "the form says what's missing");
  await go(s, "#/aws/iamroles");
  await button("Create role").first().click();
  await field("Role name").fill("deploy");
  await main.locator("label", { hasText: "Who's trusted" }).locator("select").selectOption({ label: "AWS service: CloudFormation" });
  await main.locator("label", { hasText: "AmazonEC2FullAccess" }).first().locator("input").check();
  await main.locator("form").getByRole("button", { name: "Create role", exact: true }).click();
  await made("iamroles");
  await go(s, "#/aws/repositories");
  await button("Create repository").click();
  await button("Create").click();
  const repository = await made("repositories");
  await button("Commit changes").click();
  await shows("Committed to main: Added template.yaml", "a file is committed");
  await go(s, "#/aws/pipelines");
  await button("Create pipeline").click();
  await shot("pipeline-create");
  await main.locator("form").getByRole("button", { name: "Create pipeline", exact: true }).click();
  const pipeline = await made("pipelines");
  await shows("Waiting for a review", "it runs at once, and waits for the approval");
  await shows("Add WebServer", "the review shows what the change set would do");
  await shot("pipeline-review");
  await field("Comments (optional)").fill("Looks right");
  await button("Approve").click();
  await shows("The stack network is in CREATE_COMPLETE", "approving it creates the stack");
  await shows("Approved: Looks right", "with the comment");
  await go(s, "#/aws/vpcs");
  await shows("10.20.0.0/16", "and the VPC is there");
  await go(s, `#/aws/repositories/${repository}`);
  await field("Contents").fill((await field("Contents").inputValue()).replace("MapPublicIpOnLaunch: true", "MapPublicIpOnLaunch: false"));
  await button("Commit changes").click();
  await shows("It started network", "a commit starts it again");
  await go(s, `#/aws/pipelines/${pipeline}`);
  await shows("Modify PublicSubnet", "with the new change");
  await button("Release change").click();
  await shows("Waiting to enter Deploy", "another execution waits for the stage");
  await button("Reject").click();
  await shows("Modify PublicSubnet", "and goes on after a rejection");
  await button("Reject").click();
  await button("Retry failed actions").click();
  await shows("Waiting for a review", "a failed stage can be tried again");
  await button("Edit").click();
  await main.locator("label.toggle", { hasText: "Manual approval" }).click();
  await button("Save").click();
  await go(s, `#/aws/pipelines/${pipeline}/history`);
  await shows("The pipeline was edited while this ran.", "editing it ends what ran");
  await button("Release change").click();
  await shows("Succeeded", "without an approval it goes through");
  await everyTab(s, "aws pipeline", false);
  await go(s, `#/aws/repositories/${repository}`);
  await everyTab(s, "aws repository", false);

  await go(s, "#/aws/stacks");
  await button("Create stack").click();
  await field("Stack name").fill("later");
  await button("Create change set").click();
  await shows("resources change", "a change set for a new stack");
  await go(s, `#/aws/stacks/${await made("stacks")}/info`);
  await shows("REVIEW_IN_PROGRESS", "whose stack is in review");

  await s.page.setViewportSize({ width: 375, height: 667 });
  for (const at of ["#/aws/pipelines", `#/aws/pipelines/${pipeline}`, `#/aws/pipelines/${pipeline}/history`, `#/aws/pipelines/${pipeline}/settings`, "#/aws/repositories", `#/aws/repositories/${repository}`, `#/aws/repositories/${repository}/commits`]) {
    await go(s, at);
    if (at === "#/aws/pipelines") await button("Create pipeline").click();
    check(await s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label(`${at.split("/").filter((x) => x !== pipeline && x !== repository).slice(2).join(" ")} fits a phone`));
    if (at.endsWith(pipeline)) await shot("pipeline-phone");
  }
  for (const [at, what] of [["#/aws/pipelines/nothing", "No pipeline at this address"], ["#/aws/repositories/nothing", "No repository at this address"]]) { await go(s, at); await shows(what, `${what} is said`); }
  // The gallery's pipeline, out and in again.
  await s.page.setViewportSize({ width: 1280, height: 800 });
  await go(s, "#/aws");
  await main.getByRole("listitem").filter({ hasText: "A pipeline that deploys the network" }).getByRole("button", { name: "Start from this" }).click();
  await go(s, "#/aws/export");
  await shows("AWS::CodePipeline::Pipeline", "the export has the pipeline");
  await shows("BucketName: codepipeline-eu-west-2-", "and a bucket for its artifacts");
  await shows("so the export adds what's missing", "and says that it added that");
  await shot("pipeline-export");
  await button("Terraform").click();
  await shows('resource "aws_codepipeline" "shop_network"', "Terraform too");
  for (const [format, copy, build] of [["CloudFormation", "Copy current sandbox as a template", "Build sandbox from template"], ["Terraform", "Copy current sandbox as Terraform", "Build sandbox from configuration"]]) {
    await go(s, "#/aws");
    await main.locator("section.quick-build").getByRole("button", { name: format, exact: true }).click();
    await button(copy).click();
    await button(build).click();
    await shows(`Started from your ${format}`, `it comes back from ${format}`);
    await go(s, "#/aws/pipelines");
    await shows("Failed", `${format}: it ran, without files in the repository`);
    await main.getByRole("link", { name: "shop-network", exact: true }).first().click();
    await shows("is empty, so it has no branch main yet", `${format}: and says why it failed`);
    await main.getByRole("button", { name: "Edit", exact: true }).click();
    check(await until(async () => (await field("Stack name").inputValue().catch(() => "")) === "shop"), label(`${format}: the form can edit it`));
    await go(s, `${(await here()).replace(/\/$/, "")}/settings`);
    await shows("codepipeline-eu-west-2-", `${format}: the settings name the artifact bucket`);
    await shot(`pipeline-imported-${format}`);
  }
  noErrors(s, "aws pipelines");
  await s.ctx.close();
}

(async () => {
  const started = Date.now();
  const browser = await chromium.launch();
  // ONLY="aws vpn" runs one part, while working on it. Each part has its own browser profile, so they can run side by side; one that throws is a failure, not a crash.
  const parts = { "side menu": sideMenu, gallery, labs, "lab from the start": peeringLab, "saved lab": savedLab, "saved sandbox": savedSandbox, aws: awsSide, "aws network": awsNetwork, "aws security": awsSecurity, "aws internet": awsInternet, "aws nat": awsNat, "aws export": awsExport, "aws import": awsImport, "aws import terraform": awsImportTerraform, "aws stacks": awsStacks, "aws pipelines": awsPipelines, "aws terminal": awsTerminal, "aws reachability": awsReachability, "aws labs": awsLabs, "aws peering": awsPeering, "aws transit gateway": awsTransit, "aws dns": awsDns, "aws hosted zones": awsZones, "aws endpoints": awsEndpoints, "aws interface endpoints": awsInterfaceEndpoints, "aws resolver": awsResolver, "aws load balancer": awsLoadBalancers, "aws network load balancer": awsNetworkLoadBalancers, "aws waf": awsWaf, "aws cloudfront": awsCloudFront, "aws edge protection": awsEdgeProtection, "aws network firewall": awsFirewall, "aws gateway route table": awsGatewayRouteTable, "aws domain lists": awsDomainLists, "aws central inspection": awsInspection, "aws vpn": awsVpn, "aws direct connect": awsDirectConnect, "aws transit direct connect": awsTransitDirectConnect, "aws transit vpn": awsTransitVpn, "aws iam": awsIam, "aws organization": awsOrganization, "aws landing zone": awsLandingZone, "aws account peering": awsAccountPeering, "aws shared transit gateway": awsSharedTransit, "shared pages": sharedPages };
  await Promise.all(Object.entries(parts).filter(([name]) => !process.env.ONLY || process.env.ONLY === name).map(([name, run]) => run(browser).catch((e) => check(false, `${name}: stopped: ${e.message.split("\n")[0]}`))));
  await browser.close();
  for (const k of known) console.log(`known issue, not checked: ${k}`);
  console.log(`\n${passed} checks passed in ${Math.round((Date.now() - started) / 1000)} s`);
  console.log(fails.length ? `${fails.length} check(s) failed` : "All regression checks passed");
  process.exit(fails.length ? 1 : 0);
})();
