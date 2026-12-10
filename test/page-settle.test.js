// Waiting for web pages to settle (reliability-and-layout Phase 6).
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { chromium } = require("playwright");
const { settlePage, watchNavigation } = require("../src/page-settle");

const PAGES = {
  "/form": `<form method="post" action="/slow-submit"><button id="go">Continue</button></form>`,
  // Slow server-side handling, then a redirect: the old page is network-idle
  // long before the new one arrives.
  "/done": `<h1 id="title">Done</h1>`,
  // Draws its content from a timer, with no network request in between.
  "/late": `<main id="m"></main><script>setTimeout(() => { document.getElementById("m").innerHTML = "<h1 id='title'>Drawn</h1>"; }, 400);</script>`,
  // Polls forever, so it never goes network-idle.
  "/poll": `<h1 id="title">Polling</h1><script>setInterval(() => fetch("/ping"), 100);</script>`,
  // A click that only changes the page.
  "/toggle": `<button id="t" onclick="document.body.dataset.on = 1">Toggle</button>`,
};

function startServer() {
  const server = http.createServer((req, res) => {
    if (req.url === "/slow-submit") {
      setTimeout(() => {
        res.writeHead(303, { Location: "/done" });
        res.end();
      }, 1500);
      return;
    }
    if (req.url === "/ping") {
      res.end("ok");
      return;
    }
    const body = PAGES[req.url];
    res.writeHead(body ? 200 : 404, { "Content-Type": "text/html" });
    res.end(`<!doctype html><html><body>${body || "not found"}</body></html>`);
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

test("page settling: slow submits, late drawing, polling pages and clicks that stay put", async (t) => {
  const server = await startServer();
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    server.close();
  });
  const page = await browser.newPage();

  await t.test("waits for the page a slow form submit leads to", async () => {
    await page.goto(`${base}/form`);
    await settlePage(page);
    const settle = watchNavigation(page);
    await page.click("#go", { noWaitAfter: true });
    await settle();
    assert.equal(new URL(page.url()).pathname, "/done");
    assert.equal(await page.textContent("#title"), "Done");
  });

  await t.test("waits for a page that draws itself after loading", async () => {
    await page.goto(`${base}/late`, { waitUntil: "domcontentloaded" });
    await settlePage(page);
    assert.equal(await page.textContent("#title"), "Drawn");
  });

  await t.test("doesn't hang on a page that never goes network-idle", async () => {
    await page.goto(`${base}/poll`, { waitUntil: "domcontentloaded" });
    const start = Date.now();
    await settlePage(page);
    // Capped at 3 s for network idle, then the DOM check.
    assert.ok(Date.now() - start < 4500, `took ${Date.now() - start} ms`);
  });

  await t.test("a click that doesn't navigate only waits for the DOM to settle", async () => {
    await page.goto(`${base}/toggle`);
    await settlePage(page);
    const settle = watchNavigation(page);
    const start = Date.now();
    await page.click("#t", { noWaitAfter: true });
    await settle();
    assert.ok(Date.now() - start < 1200, `took ${Date.now() - start} ms`);
    assert.equal(await page.getAttribute("body", "data-on"), "1");
  });
});

test("a page whose screenshot fails stays on the map as failed, and the run carries on", async (t) => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { visitPage } = require("../src/scenario-runner");
  // The server sends the start of the page and never finishes it, so the
  // document stays "loading". Playwright up to 1.58 timed out taking a
  // screenshot of such a page; 1.65 takes it, so the failure is forced below.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.write("<!doctype html><html><head><title>Stuck</title></head><body><h1>Half a page</h1><a href=\"/next\">Next</a>");
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch();
  const screenshotsDir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-stuck-"));
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(screenshotsDir, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(2000);
  await page.goto(`${base}/stuck`, { waitUntil: "commit" });
  await page.waitForSelector("h1");
  page.screenshot = async () => {
    throw new Error("page.screenshot: Timeout 2000ms exceeded.");
  };

  const crawlStats = { pagesVisited: 0, runtimeLinksExtracted: 0 };
  const result = await visitPage(page, "/stuck", {
    baseUrl: base,
    scenario: { name: "test", scope: { includePrefixes: [], excludePrefixes: [] } },
    screenshotsDir,
    crawlStats,
  });

  assert.ok(result, "visitPage returned the page");
  assert.equal(result.node.screenshot, undefined);
  assert.equal(result.node.captureStatus, "failed");
  assert.equal(result.node.captureReason, "screenshot-failed");
  assert.match(result.node.captureDetail || "", /Timeout/);
  assert.equal(fs.readdirSync(screenshotsDir).length, 0);
});
