// Live-site smoke check, run after every deploy (CLAUDE.md "Rules").
// Usage: NODE_PATH=$(npm root -g) node scripts/smoke-live.cjs [base url]
// Default base: https://packetwalk.adammc0506.workers.dev/?v=<timestamp> (cache-busting).
// Uses the session's pre-installed Playwright + Chromium; nothing is added to package.json.
// Exits 1 and prints FAIL lines if anything is wrong.
const { chromium, devices } = require("playwright");

const base = process.argv[2] ?? `https://packetwalk.adammc0506.workers.dev/?v=${Date.now()}`;
const fails = [];
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) fails.push(msg); };

async function open(browser, opts, hash) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  // Seen after a few deploys: a load that stays blank (docs/aws-build.md, notes for 0.2 and 1.1). Name what never finished downloading.
  const waiting = new Map();
  page.on("request", (r) => waiting.set(r, Date.now()));
  for (const e of ["requestfinished", "requestfailed"]) page.on(e, (r) => waiting.delete(r));
  await page.goto(base + hash);
  await page.evaluate(() => localStorage.setItem("packetwalk.welcomed.v1", "1"));
  await page.goto(base + hash);
  // A slow first load (just after a deploy) isn't a broken page: give the heading up to 10 s to appear.
  await page.locator("main h1").first().waitFor({ timeout: 10000 })
    .catch(() => console.log(`note no page after 10 s; unfinished: ${[...waiting].map(([r, t]) => `${r.url()} (${Date.now() - t} ms)`).join(", ") || "nothing"}; errors: ${errors.join(" | ") || "none"}`));
  await page.waitForTimeout(800);
  return { ctx, page, errors };
}

/** The side menu must scroll by itself so its last link ("About PacketWalk") can be reached. */
async function menuScrolls(page, label) {
  const nav = page.locator("nav.sidenav");
  // A group opens and closes, and is remembered after a reload (Hybrid: not the current page's group).
  const group = nav.getByRole("button", { name: "Hybrid", exact: true });
  const inside = nav.getByRole("link", { name: "ExpressRoute circuits", exact: true });
  check((await group.getAttribute("aria-expanded")) === "false" && (await inside.count()) === 0, `${label}: a menu group starts closed`);
  await group.click();
  check((await group.getAttribute("aria-expanded")) === "true" && (await inside.isVisible()), `${label}: opening a menu group shows its links`);
  await page.reload();
  await page.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
  if (await page.locator(".menu-btn").isVisible()) { await page.locator(".menu-btn").click(); await page.waitForTimeout(300); }
  check((await group.getAttribute("aria-expanded")) === "true", `${label}: an opened menu group is remembered`);
  check(await nav.getByRole("link", { name: "Virtual networks", exact: true }).isVisible(), `${label}: the current page's menu group is open`);
  // The longest the menu gets: every group open.
  const closed = nav.locator('[aria-expanded="false"]');
  for (let i = 0; i < 20 && (await closed.count()) > 0; i++) await closed.first().click();
  check((await closed.count()) === 0, `${label}: every menu group opens`);
  const m = await nav.evaluate((n) => ({ scroll: n.scrollHeight, client: n.clientHeight, overflow: getComputedStyle(n).overflowY, view: window.innerHeight }));
  check(m.client <= m.view, `${label}: menu fits the screen (${m.client}px of ${m.view}px)`);
  check(m.scroll <= m.client || m.overflow === "auto" || m.overflow === "scroll", `${label}: menu scrolls (overflow-y ${m.overflow})`);
  await nav.evaluate((n) => { n.scrollTop = n.scrollHeight; });
  const last = page.getByRole("link", { name: "About PacketWalk" });
  const inView = await last.evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; });
  check(inView, `${label}: last menu link reachable by scrolling the menu`);
}

/** Addresses from before pages moved under #/azure/ go to the same page and tab, and search finds pages at the new ones. */
async function addresses(page) {
  const at = () => page.evaluate(() => window.location.hash);
  const title = async () => ((await page.locator("h1").first().textContent({ timeout: 5000 }).catch(() => "")) ?? "").trim();
  const settled = async (hash, heading) => {
    for (let i = 0; i < 50; i++) { if ((await at()) === hash && (await title()) === heading) return true; await page.waitForTimeout(100); }
    return false;
  };
  // An id with an encoded slash in it, as the resource group list links to it.
  await page.goto(base + "#/azure/resourcegroup");
  await page.locator('main a[href*="%2F"]').first().waitFor({ timeout: 10000 }).catch(() => {});
  const rg = ((await page.locator('main a[href*="%2F"]').first().getAttribute("href").catch(() => "")) ?? "").replace("#/azure/resourcegroup/", "").replace("/overview", "");
  check(/%2F/.test(rg), `old addresses: found an encoded id (${rg})`);
  const old = [
    ["#/", "#/azure", "PacketWalk labs"],
    ["#/vnets/vnet-a/peerings", "#/azure/vnets/vnet-a/peerings", "vnet-a | Peerings"],
    [`#/resourcegroup/${rg}/iam`, `#/azure/resourcegroup/${rg}/iam`, `${rg.split("%2F").pop()} | Access control (IAM)`],
    ["#/topology", "#/azure/topology", "Topology"],
    ["#/azure/labs", "#/labs", "Labs"],
    ["#/compare", "#/compare", "Compare Azure and AWS"],
    ["#/labs", "#/labs", "Labs"],
  ];
  for (const [from, to, heading] of old) {
    // Opened as a bookmark would be: a fresh load, not a change inside the running app.
    await page.goto("about:blank");
    await page.goto(base + from);
    check(await settled(to, heading), `old address ${from} opens ${to} (at ${await at()}, "${await title()}")`);
  }
  // Inside the running app, and Back skips the old address.
  await page.evaluate(() => { window.location.hash = "#/nsgs"; });
  check(await settled("#/azure/nsgs", "Network security groups"), "old address inside the app: corrected");
  await page.goBack();
  check(await settled("#/labs", "Labs"), "old address inside the app: Back goes to the page before it");
  await page.getByRole("searchbox", { name: "Search resources" }).fill("vnet-a");
  await page.locator(".search-results a").first().click();
  check(await settled("#/azure/vnets/vnet-a", "vnet-a | Overview"), `search: opens the resource (at ${await at()}, "${await title()}")`);
}

/** The Azure | AWS switch goes to the other cloud and back to the page it left; the top bar fits. */
async function cloudSwitch(page, label) {
  const cloud = (name) => page.getByRole("navigation", { name: "Cloud" }).getByRole("link", { name });
  const title = async () => ((await page.locator("main h1").first().textContent({ timeout: 5000 }).catch(() => "")) ?? "").trim();
  const until = async (heading) => { for (let i = 0; i < 50; i++) { if ((await title()) === heading) return true; await page.waitForTimeout(100); } return false; };
  // Everything in the top bar is on screen, and nothing lies over anything else.
  const bar = () => page.locator("header.topbar").evaluate((h) => {
    const boxes = [...h.children].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0);
    return { fits: h.scrollWidth <= h.clientWidth && boxes.every((r, i) => r.left >= 0 && r.right <= window.innerWidth && (i === 0 || r.left >= boxes[i - 1].right)), search: Math.round(h.querySelector(".search input").getBoundingClientRect().width) };
  });
  await page.goto(base + "#/azure/vnets/vnet-a/peerings");
  await until("vnet-a | Peerings");
  let b = await bar();
  check(b.fits && b.search >= 60, `${label}: Azure top bar fits (search ${b.search}px)`);
  await cloud("AWS").click();
  check(await until("Console Home"), `${label}: the switch opens AWS`);
  check((await cloud("AWS").getAttribute("aria-current")) === "true" && (await cloud("AWS").evaluate((e) => e === document.activeElement)), `${label}: the switch shows AWS as current and keeps focus`);
  check(/eu-west-2/.test(await page.locator("header.topbar").innerText()) && (await page.locator(".account").count()) === 0, `${label}: AWS shows its Region and no Azure account`);
  b = await bar();
  check(b.fits && b.search >= 60, `${label}: AWS top bar fits (search ${b.search}px)`);
  const w = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  check(w.scroll <= w.client, `${label}: Console Home has no sideways scroll`);
  await cloud("Azure").click();
  check(await until("vnet-a | Peerings"), `${label}: switching back returns to the page left in Azure ("${await title()}")`);
}

(async () => {
  const browser = await chromium.launch();

  // Phone: open the drawer and scroll it.
  const phone = await open(browser, devices["iPhone 13"], "#/vnets");
  check((await phone.page.locator("main h1").count()) > 0, "phone: page renders");
  await phone.page.locator(".menu-btn").click();
  await phone.page.waitForTimeout(300);
  await menuScrolls(phone.page, "phone");
  check(phone.errors.length === 0, `phone: no console errors ${phone.errors.join(" | ")}`);
  // No page may scroll sideways on a phone (wide tables and the map scroll inside their own boxes).
  const fitsPhone = async (hashes) => { for (const hash of hashes) {
    await phone.page.goto(base + hash);
    await phone.page.waitForTimeout(400);
    const w = await phone.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    check(w.scroll <= w.client, `phone: ${hash} has no sideways scroll (${w.scroll}px of ${w.client}px)`);
  } };
  await fitsPhone(["#/", "#/labs", "#/compare", "#/compare/nat-gateway", "#/landingzones", "#/vms/vm-a01", "#/topology", "#/managementgroups", "#/directory/users", "#/devops/connections", "#/policy/overview"]);
  await cloudSwitch(phone.page, "phone");
  // After the switch, which starts from "no AWS page visited yet".
  await fitsPhone(["#/aws/landingzones"]);
  check(phone.errors.length === 0, `phone: still no console errors ${phone.errors.join(" | ")}`);
  await phone.ctx.close();

  // Short desktop window: the menu stays in view and scrolls on its own.
  const desk = await open(browser, { viewport: { width: 1280, height: 600 } }, "#/vnets");
  check((await desk.page.locator("main h1").count()) > 0, "desktop: page renders");
  await menuScrolls(desk.page, "desktop");
  await addresses(desk.page);
  await cloudSwitch(desk.page, "desktop");
  // Keyboard: the first Tab stop is the skip link, and it moves focus to <main>.
  // Freshly loaded: the menu clicks above moved the place Tab starts from.
  await desk.page.reload();
  await desk.page.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
  await desk.page.evaluate(() => document.activeElement?.blur());
  await desk.page.keyboard.press("Tab");
  check((await desk.page.evaluate(() => document.activeElement?.textContent)) === "Skip to main content", "desktop: first Tab stop is the skip link");
  await desk.page.keyboard.press("Enter");
  check((await desk.page.evaluate(() => document.activeElement?.id)) === "main", "desktop: skip link focuses the main content");
  // Keyboard only: every menu link can be reached with Tab, opening each closed group with Enter.
  await desk.page.evaluate(() => localStorage.removeItem("packetwalk.menu.v1"));
  await desk.page.reload();
  await desk.page.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
  const all = await desk.page.locator("nav.sidenav a").evaluateAll((as) => as.map((a) => a.textContent));
  const tabbed = new Set();
  await desk.page.locator("nav.sidenav button").first().focus();
  for (let i = 0; i < 80; i++) {
    const at = await desk.page.evaluate(() => {
      const e = document.activeElement;
      return e?.closest("nav.sidenav") ? { link: e.tagName === "A", text: e.textContent, closed: e.getAttribute("aria-expanded") === "false" } : null;
    });
    if (!at) break;
    if (at.link) tabbed.add(at.text);
    if (at.closed) await desk.page.keyboard.press("Enter");
    await desk.page.keyboard.press("Tab");
  }
  const missed = all.filter((x) => !tabbed.has(x));
  check(all.length > 0 && missed.length === 0, `desktop: every menu link reachable by keyboard (${tabbed.size} of ${all.length}) ${missed.join(", ")}`);
  // Terminal output is a live log for screen readers, and focus stays in the input after a command.
  await desk.page.goto(base + "#/vms/vm-a01/terminal");
  await desk.page.waitForTimeout(400);
  await desk.page.locator(".term-input").fill("hostname");
  await desk.page.locator(".term-input").press("Enter");
  check((await desk.page.locator('.term [role="log"]').innerText()).includes("hostname"), "desktop: terminal output is in a role=log region");
  check(await desk.page.locator(".term-input").evaluate((e) => e === document.activeElement), "desktop: focus stays in the terminal input");
  check(desk.errors.length === 0, `desktop: no console errors ${desk.errors.join(" | ")}`);
  await desk.ctx.close();

  // First visit: the site's own address shows the welcome page, which opens the portal; a shared deep link skips it.
  const first = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const visit = await first.newPage();
  const errors = [];
  visit.on("pageerror", (e) => errors.push(e.message));
  visit.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await visit.goto(base);
  await visit.getByRole("button", { name: "Open the portal" }).click({ timeout: 10000 }).catch(() => {});
  await visit.locator("nav.sidenav").waitFor({ timeout: 5000 }).catch(() => {});
  check((await visit.locator("main h1").first().textContent().catch(() => "")) === "PacketWalk labs", "first visit: welcome page opens the portal");
  await visit.locator("nav.sidenav").getByRole("link", { name: "About PacketWalk" }).click();
  await visit.waitForTimeout(400);
  check((await visit.locator(".lp h1").count()) === 1 && (await visit.evaluate(() => window.location.hash)) === "#/welcome", "first visit: About PacketWalk opens the welcome page");
  await visit.evaluate(() => localStorage.clear());
  await visit.goto("about:blank");
  await visit.goto(base + "#/topology");
  await visit.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
  check((await visit.locator("main h1").first().textContent().catch(() => "")) === "Topology", "first visit: a shared link opens its page, not the welcome page");
  check(errors.length === 0, `first visit: no console errors ${errors.join(" | ")}`);
  await first.close();

  await browser.close();
  console.log(fails.length ? `\n${fails.length} check(s) failed` : "\nAll live checks passed");
  process.exit(fails.length ? 1 : 0);
})();
