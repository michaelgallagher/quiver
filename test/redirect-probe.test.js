// Finding where unmatched links land (reliability-and-layout Phase 6).
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { chromium } = require("playwright");
const { probeRedirects } = require("../src/scenario-runner");

test("probing follows redirects with the session cookie, in parallel", async (t) => {
  const server = http.createServer((req, res) => {
    const signedIn = /session=yes/.test(req.headers.cookie || "");
    const go = (to) => { res.writeHead(302, { Location: to }); res.end(); };
    const page = () => { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<p>ok</p>"); };
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/account") return go(signedIn ? "/account/home" : "/sign-in");
    if (url.pathname === "/old") return go("/older");
    if (url.pathname === "/older") return go("/new/");
    if (url.pathname === "/missing") { res.writeHead(404); return res.end(); }
    if (url.pathname.startsWith("/slow/")) return setTimeout(page, 400);
    return page();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
  });
  const context = await browser.newContext();
  await context.addCookies([{ name: "session", value: "yes", url: base }]);

  const landings = await probeRedirects(context.request, base, ["/account", "/old", "/missing", "/plain?x=1"]);
  assert.equal(landings.get("/account"), "/account/home", "uses the browser's session cookie");
  assert.equal(landings.get("/old"), "/new", "follows a chain and normalises the path");
  assert.equal(landings.has("/missing"), false, "a 404 isn't a landing");
  assert.equal(landings.get("/plain?x=1"), "/plain");

  const slow = Array.from({ length: 6 }, (_, i) => `/slow/${i}`);
  const started = Date.now();
  const slowLandings = await probeRedirects(context.request, base, slow);
  assert.equal(slowLandings.size, 6);
  assert.ok(Date.now() - started < 1500, `6 slow pages took ${Date.now() - started} ms; one at a time would be about 2400`);
});
