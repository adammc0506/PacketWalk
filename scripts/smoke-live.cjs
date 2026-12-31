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

/** What each cloud's menu is checked with: a group that starts closed, a link in it, and the link of the page that's open. */
const AZURE = { group: "Hybrid", inside: "ExpressRoute circuits", current: "Virtual networks" };
const AWS = { group: "Direct Connect", inside: "Virtual interfaces", current: "Your VPCs" };

/** The side menu must scroll by itself so its last link ("About PacketWalk") can be reached. */
async function menuScrolls(page, label, cloud = AZURE) {
  const nav = page.locator("nav.sidenav");
  // A group opens and closes, and is remembered after a reload (Hybrid: not the current page's group).
  const group = nav.getByRole("button", { name: cloud.group, exact: true });
  const inside = nav.getByRole("link", { name: cloud.inside, exact: true });
  check((await group.getAttribute("aria-expanded")) === "false" && (await inside.count()) === 0, `${label}: a menu group starts closed`);
  await group.click();
  check((await group.getAttribute("aria-expanded")) === "true" && (await inside.isVisible()), `${label}: opening a menu group shows its links`);
  await page.reload();
  await page.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
  if (await page.locator(".menu-btn").isVisible()) { await page.locator(".menu-btn").click(); await page.waitForTimeout(300); }
  check((await group.getAttribute("aria-expanded")) === "true", `${label}: an opened menu group is remembered`);
  check(await nav.getByRole("link", { name: cloud.current, exact: true }).isVisible(), `${label}: the current page's menu group is open`);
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

/** Keyboard only: every menu link can be reached with Tab, opening each closed group with Enter. */
async function menuByKeyboard(page, label, storageKey) {
  await page.evaluate((k) => localStorage.removeItem(k), storageKey);
  await page.reload();
  await page.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
  const all = await page.locator("nav.sidenav a").evaluateAll((as) => as.map((a) => a.textContent));
  const tabbed = new Set();
  await page.locator("nav.sidenav button").first().focus();
  for (let i = 0; i < 120; i++) {
    const at = await page.evaluate(() => {
      const e = document.activeElement;
      return e?.closest("nav.sidenav") ? { link: e.tagName === "A", text: e.textContent, closed: e.getAttribute("aria-expanded") === "false" } : null;
    });
    if (!at) break;
    if (at.link) tabbed.add(at.text);
    if (at.closed) await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
  }
  const missed = all.filter((x) => !tabbed.has(x));
  check(all.length > 0 && missed.length === 0, `${label}: every menu link reachable by keyboard (${tabbed.size} of ${all.length}) ${missed.join(", ")}`);
}

/** Terminal output is a live log for screen readers, and focus stays in the input after a command. */
async function terminalByKeyboard(page, label) {
  await page.locator(".term-input").fill("hostname");
  await page.locator(".term-input").press("Enter");
  check((await page.locator('.term [role="log"]').innerText()).includes("hostname"), `${label}: terminal output is in a role=log region`);
  check(await page.locator(".term-input").evaluate((e) => e === document.activeElement), `${label}: focus stays in the terminal input`);
}

/** Where someone is after going to another page: its name is the tab's title, and focus that was lost is on its heading (step 9.1). */
async function pageAnnounced(page, label, heading) {
  let at = {};
  for (let i = 0; i < 50; i++) {
    at = await page.evaluate(() => ({ title: document.title, tag: document.activeElement?.tagName, text: document.activeElement?.textContent }));
    if (at.title === `${heading} - PacketWalk` && at.tag === "H1" && at.text === heading) break;
    await page.waitForTimeout(100);
  }
  check(at.title === `${heading} - PacketWalk`, `${label}: the tab's title names the page ("${at.title}")`);
  check(at.tag === "H1" && at.text === heading, `${label}: focus goes to the new page's heading (${at.tag} "${(at.text ?? "").slice(0, 40)}")`);
}

/** The phone's menu: out of reach of a screen reader while it's closed, closed by Escape, and focus follows the link that was picked. */
async function phoneMenu(page, label, link) {
  const links = page.locator("nav.sidenav").getByRole("link");
  const button = page.locator(".menu-btn");
  const shown = async (want) => { for (let i = 0; i < 30; i++) { if ((await links.count()) > 0 === want) return true; await page.waitForTimeout(100); } return false; };
  check(await shown(false), `${label}: the closed menu's links are hidden from screen readers`);
  await button.click();
  check(await shown(true), `${label}: the open menu's links aren't`);
  await page.keyboard.press("Escape");
  check((await shown(false)) && (await button.evaluate((e) => e === document.activeElement)), `${label}: Escape closes the menu and goes back to its button`);
  await button.click();
  await page.locator("nav.sidenav").getByRole("link", { name: link, exact: true }).click();
  await pageAnnounced(page, label, link);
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
  await fitsPhone(["#/aws/landingzones", "#/aws", "#/aws/map", "#/aws/accounts", "#/aws/stacks", "#/aws/reachability", "#/aws/export", "#/aws/webacls"]);
  await phone.page.goto(base + "#/azure/vnets");
  await phone.page.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
  await phoneMenu(phone.page, "phone, Azure", "Topology");
  check(phone.errors.length === 0, `phone: still no console errors ${phone.errors.join(" | ")}`);
  await phone.ctx.close();

  // The AWS side on a phone: its menu, and form fields that don't make an iPhone zoom in (under 16px it does).
  const phoneAws = await open(browser, devices["iPhone 13"], "#/aws/vpcs");
  await phoneMenu(phoneAws.page, "phone, AWS", "Subnets");
  await phoneAws.page.goto(base + "#/aws/vpcs");
  await phoneAws.page.getByRole("button", { name: "Create VPC", exact: true }).click();
  const small = await phoneAws.page.locator("main input, main select, main textarea").evaluateAll((es) => es.filter((e) => !/checkbox|radio/.test(e.type) && parseFloat(getComputedStyle(e).fontSize) < 16).length);
  check((await phoneAws.page.locator("main input").count()) > 0 && small === 0, `phone, AWS: form fields have text of 16px or more (${small} smaller)`);
  await phoneAws.page.reload();
  await phoneAws.page.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
  await phoneAws.page.locator(".menu-btn").click();
  await phoneAws.page.waitForTimeout(300);
  await menuScrolls(phoneAws.page, "phone, AWS", AWS);
  check(phoneAws.errors.length === 0, `phone, AWS: no console errors ${phoneAws.errors.join(" | ")}`);
  await phoneAws.ctx.close();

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
  await menuByKeyboard(desk.page, "desktop", "packetwalk.menu.v1");
  await desk.page.goto(base + "#/vms/vm-a01/terminal");
  await desk.page.waitForTimeout(400);
  await terminalByKeyboard(desk.page, "desktop");
  check(desk.errors.length === 0, `desktop: no console errors ${desk.errors.join(" | ")}`);
  await desk.ctx.close();

  // The AWS side, with a network from its gallery.
  const deskAws = await open(browser, { viewport: { width: 1280, height: 600 } }, "#/aws/vpcs");
  const p = deskAws.page;
  await menuScrolls(p, "desktop, AWS", AWS);
  await menuByKeyboard(p, "desktop, AWS", "packetwalk.aws.menu.v1");
  p.on("dialog", (d) => d.accept());
  await p.goto(base + "#/aws");
  await p.getByRole("button", { name: "Sandbox", exact: true }).click();
  await p.locator(".gallery-item").filter({ has: p.getByText("Public and private subnets", { exact: true }) }).getByRole("button", { name: "Start from this" }).click();
  // Its menu group is open since the check above.
  await p.locator("nav.sidenav").getByRole("link", { name: "Instances", exact: true }).click();
  await p.locator("main table a").first().focus();
  const name = await p.locator("main table tbody tr").first().innerText();
  await p.keyboard.press("Enter");
  await p.locator("nav.res-menu").waitFor({ timeout: 5000 }).catch(() => {});
  const at = await p.evaluate(() => ({ title: document.title, h1: document.querySelector("main h1")?.textContent, tag: document.activeElement?.tagName, tab: document.querySelector('nav.res-menu a[aria-current="page"]')?.textContent }));
  check(at.tag === "H1" && at.title === `${at.h1} - PacketWalk` && at.h1.endsWith(`| ${at.tab}`) && name.includes(at.h1.split(" | ")[0]), `desktop, AWS: a link opened with Enter goes to the page's heading, and its tab is current ("${at.title}")`);
  await p.locator("nav.res-menu").getByRole("link", { name: "Terminal", exact: true }).press("Enter");
  await p.locator(".term-input").waitFor({ timeout: 5000 }).catch(() => {});
  check((await p.evaluate(() => document.activeElement?.textContent)) === "Terminal", "desktop, AWS: focus stays on the tab that was picked");
  await terminalByKeyboard(p, "desktop, AWS");
  check(deskAws.errors.length === 0, `desktop, AWS: no console errors ${deskAws.errors.join(" | ")}`);
  await deskAws.ctx.close();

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
