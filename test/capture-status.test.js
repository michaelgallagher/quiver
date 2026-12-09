// Capture status on every node (plan Phase 4.1).
const test = require("node:test");
const assert = require("node:assert/strict");
const { finishCaptureStatus, reasonInfo, REASONS, markFailed } = require("../src/capture-status");
const { planAndroidTests } = require("../src/android-test-generator");

const byId = (g) => Object.fromEntries(g.nodes.map((n) => [n.id, n]));

test("every node on a map with screenshots gets a status and a reason", () => {
  const { graph } = finishCaptureStatus({
    nodes: [
      { id: "/a", urlPath: "/a", type: "page", screenshot: "screenshots/a.png" },
      { id: "/b", urlPath: "/b", type: "page" },
      { id: "Safari", urlPath: "https://example.org", type: "safari" },
      { id: "https://site.test/x", urlPath: "https://site.test/x", type: "web-page", error: "HTTP 404", screenshot: "s.png" },
      { id: "https://site.test/y", urlPath: "https://site.test/y", type: "web-page", error: "Timeout 15000ms exceeded" },
    ],
    edges: [],
  }, true);
  const n = byId(graph);
  assert.equal(n["/a"].captureStatus, "captured");
  assert.deepEqual([n["/b"].captureStatus, n["/b"].captureReason], ["unreachable", "unknown"]);
  assert.deepEqual([n.Safari.captureStatus, n.Safari.captureReason], ["unreachable", "external"]);
  // An error page is kept as captured, but marked failed.
  assert.deepEqual([n["https://site.test/x"].captureStatus, n["https://site.test/x"].captureReason], ["failed", "http-404"]);
  assert.equal(n["https://site.test/x"].screenshot, "s.png");
  assert.deepEqual([n["https://site.test/y"].captureStatus, n["https://site.test/y"].captureReason], ["failed", "timeout"]);
  for (const node of graph.nodes) {
    assert.ok(node.captureStatus === "captured" || node.captureReason, `${node.id} has no reason`);
  }
});

test("scenario maps: unvisited pages and visited pages without a screenshot", () => {
  const { graph } = finishCaptureStatus({
    nodes: [
      { id: "/start", visitOrder: 0, screenshot: "s.png", type: "page", urlPath: "/start" },
      { id: "/visited", visitOrder: 1, type: "page", urlPath: "/visited" },
      { id: "/linked", type: "page", urlPath: "/linked" },
    ],
    edges: [],
  }, true);
  const n = byId(graph);
  assert.equal(n["/visited"].captureReason, "screenshot-failed");
  assert.equal(n["/linked"].captureReason, "not-visited");
});

test("a reason a pipeline set is kept; older iOS statuses get a reason", () => {
  const redirected = { id: "/r", urlPath: "/r", type: "page" };
  markFailed(redirected, "redirect", "redirected to /start");
  const { graph } = finishCaptureStatus({
    nodes: [
      redirected,
      { id: "Deep", type: "screen", captureStatus: "unreachable" },
      { id: "Broke", type: "screen", captureStatus: "failed" },
    ],
    edges: [],
  }, true);
  const n = byId(graph);
  assert.deepEqual([n["/r"].captureReason, n["/r"].captureDetail], ["redirect", "redirected to /start"]);
  assert.equal(n.Deep.captureReason, "no-route");
  assert.equal(n.Broke.captureReason, "screenshot-failed");
});

test("maps without screenshots are left alone", () => {
  const g = { nodes: [{ id: "/a", type: "page" }], edges: [] };
  assert.equal(finishCaptureStatus(g, false).graph, g);
});

test("every reason has a status, a short label and an explanation", () => {
  for (const [key, info] of Object.entries(REASONS)) {
    assert.ok(["failed", "unreachable"].includes(info.status), key);
    assert.ok(info.short && info.text, key);
  }
  assert.equal(reasonInfo("http-405").short, "HTTP 405");
  assert.equal(reasonInfo("nonsense"), null);
});

test("android: skipped screens carry the reason the test plan skipped them", () => {
  const graph = {
    nodes: [
      { id: "home", type: "screen", rawRoute: "home" },
      { id: "message", type: "screen", rawRoute: "messages/{messageId}", navArgs: [] },
      { id: "phantom", type: "screen" },
    ],
    edges: [],
  };
  const { tests, skipped } = planAndroidTests(graph, {});
  // A parameter with no known value falls back to a guess ("1"), so the
  // screen is still tested. Flagging guessed IDs is plan Phase 4.5.
  assert.deepEqual(tests.map((t) => t.id), ["home", "message"]);
  const codes = Object.fromEntries(skipped.map((s) => [s.id, s.code]));
  assert.deepEqual(codes, { phantom: "no-route" });
});

test("coverage summary: counts and reasons, most first", () => {
  const { summarizeCoverage, formatCoverage } = require("../src/capture-status");
  const { graph } = finishCaptureStatus({
    nodes: [
      { id: "/a", urlPath: "/a", type: "page", screenshot: "a.png" },
      { id: "/b", urlPath: "/b", type: "page", screenshot: "b.png" },
      { id: "/c", urlPath: "/c", type: "page" },
      { id: "/d", urlPath: "/d", type: "page" },
      { id: "Safari", type: "safari" },
      { id: "https://x.test/e", urlPath: "https://x.test/e", type: "web-page", screenshot: "e.png", error: "HTTP 404" },
    ],
    edges: [],
  }, true);
  const c = summarizeCoverage(graph, true);
  assert.deepEqual(
    { found: c.found, captured: c.captured, notCaptured: c.notCaptured, failed: c.failed, unreachable: c.unreachable },
    { found: 6, captured: 2, notCaptured: 4, failed: 1, unreachable: 3 },
  );
  assert.deepEqual(c.byReason.map((r) => [r.reason, r.count, r.status]), [
    ["unknown", 2, "unreachable"],
    ["external", 1, "unreachable"],
    ["http-404", 1, "failed"],
  ]);
  assert.match(formatCoverage(c)[0], /2 of 6 screens captured, 4 not \(1 failed, 3 unreachable\)/);
  assert.equal(summarizeCoverage(graph, false), null);
});

test("buildViewer returns coverage and keeps the statuses in graph-data.json", async () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const { buildViewer } = require("../src/build-viewer");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-cov-"));
  try {
    const { coverage } = await buildViewer({
      nodes: [
        { id: "/a", urlPath: "/a", type: "page", screenshot: "a.png" },
        { id: "/b", urlPath: "/b", type: "page" },
      ],
      edges: [{ source: "/a", target: "/b" }],
    }, dir, true, null, { quiet: true });
    assert.equal(coverage.captured, 1);
    assert.equal(coverage.notCaptured, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "graph-data.json"), "utf8"));
    assert.equal(saved.nodes.find((n) => n.id === "/b").captureReason, "unknown");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
