// Session data per path prefix, and the needs-sign-in reason (plan Phase 4.3).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { sessionDataFor, crawlAndScreenshot } = require("../src/crawler");
const { isSignInPath } = require("../src/capture-status");
const { loadConfig } = require("../src/quiver-config");

test("sessionDataFor picks the longest prefix on a segment boundary", () => {
  const data = { "/regions": { user: "r" }, "/regions/admin": { user: "a" }, "/support": {} };
  assert.deepEqual(sessionDataFor("/regions", data), { user: "r" });
  assert.deepEqual(sessionDataFor("/regions/messages", data), { user: "r" });
  assert.deepEqual(sessionDataFor("/regions/admin/x", data), { user: "a" });
  assert.equal(sessionDataFor("/regionsx", data), null);
  assert.equal(sessionDataFor("/support/users", data), null); // empty values
  assert.equal(sessionDataFor("/home", {}), null);
});

test("isSignInPath spots sign-in pages, not pages that mention them", () => {
  for (const p of ["/auth/okta-sign-in", "/sign-in", "/login", "/account/signin"]) assert.ok(isSignInPath(p), p);
  for (const p of ["/regions", "/authors", "/vaccines/check", "/designing"]) assert.ok(!isSignInPath(p), p);
});

test("config: sessionData is read and bad entries are dropped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-cfg-"));
  try {
    fs.writeFileSync(path.join(dir, "quiver.config.json"), JSON.stringify({
      sessionData: { "/regions/": { currentUserId: 123, nested: { no: 1 } }, regions: { x: "1" } },
    }));
    const log = console.log; const warn = console.warn;
    console.log = () => {}; console.warn = () => {};
    let config;
    try { config = loadConfig(dir); } finally { console.log = log; console.warn = warn; }
    assert.deepEqual(config.sessionData, { "/regions": { currentUserId: "123" } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

// A tiny prototype that saves query values into a cookie session, like a
// prototype kit, and sends anyone but a regional user from /regions to sign-in.
const FAKE_APP = `
const http = require("http");
const sessions = {};
http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  let sid = ((req.headers.cookie || "").match(/sid=(\\w+)/) || [])[1];
  if (!sid) { sid = Math.random().toString(36).slice(2); res.setHeader("Set-Cookie", "sid=" + sid + "; Path=/"); }
  const data = (sessions[sid] = sessions[sid] || {});
  for (const [k, v] of url.searchParams) data[k] = v;
  if (url.pathname.startsWith("/regions") && data.currentUserId !== "regional") {
    res.writeHead(302, { Location: "/auth/sign-in" }); return res.end();
  }
  res.setHeader("Content-Type", "text/html");
  res.end("<title>" + url.pathname + "</title><h1>" + url.pathname + "</h1>");
}).listen(process.env.PORT, () => console.log("Running at http://localhost:" + process.env.PORT));
`;

async function crawl(sessionData) {
  const proto = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-proto-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-out-"));
  fs.writeFileSync(path.join(proto, "app.js"), FAKE_APP);
  const graph = {
    nodes: [
      { id: "/home", urlPath: "/home", type: "page" },
      { id: "/regions", urlPath: "/regions", type: "page" },
    ],
    edges: [],
  };
  const log = console.log; const warn = console.warn;
  console.log = () => {}; console.warn = () => {};
  try {
    const result = await crawlAndScreenshot(graph, {
      prototypePath: proto, port: await freePort(), viewport: { width: 375, height: 812 },
      outputDir: out, sessionData,
    });
    return Object.fromEntries(result.nodes.map((n) => [n.id, n]));
  } finally {
    console.log = log; console.warn = warn;
    fs.rmSync(proto, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
}

test("crawl: a gated section is needs-sign-in without sessionData, captured with it", { timeout: 90_000 }, async () => {
  const without = await crawl({});
  assert.equal(without["/home"].captureStatus, "captured");
  assert.deepEqual([without["/regions"].captureStatus, without["/regions"].captureReason], ["failed", "needs-sign-in"]);

  const withData = await crawl({ "/regions": { currentUserId: "regional" } });
  assert.equal(withData["/regions"].captureStatus, "captured");
  assert.ok(withData["/regions"].screenshot);
});
