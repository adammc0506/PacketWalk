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
  await page.goto(base + hash);
  await page.evaluate(() => localStorage.setItem("packetwalk.welcomed.v1", "1"));
  await page.goto(base + hash);
  // A slow first load (just after a deploy) isn't a broken page: give the heading up to 10 s to appear.
  await page.locator("main h1").first().waitFor({ timeout: 10000 }).catch(() => {});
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
  for (const hash of ["#/", "#/labs", "#/landingzones", "#/vms/vm-a01", "#/topology", "#/managementgroups", "#/directory/users", "#/devops/connections", "#/policy/overview"]) {
    await phone.page.goto(base + hash);
    await phone.page.waitForTimeout(400);
    const w = await phone.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    check(w.scroll <= w.client, `phone: ${hash} has no sideways scroll (${w.scroll}px of ${w.client}px)`);
  }
  check(phone.errors.length === 0, `phone: still no console errors ${phone.errors.join(" | ")}`);
  await phone.ctx.close();

  // Short desktop window: the menu stays in view and scrolls on its own.
  const desk = await open(browser, { viewport: { width: 1280, height: 600 } }, "#/vnets");
  check((await desk.page.locator("main h1").count()) > 0, "desktop: page renders");
  await menuScrolls(desk.page, "desktop");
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

  await browser.close();
  console.log(fails.length ? `\n${fails.length} check(s) failed` : "\nAll live checks passed");
  process.exit(fails.length ? 1 : 0);
})();
