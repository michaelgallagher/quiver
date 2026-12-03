// Golden tests for the static parsers. Each fixture under test/fixtures is a
// tiny prototype written to exercise one platform's supported patterns. The
// resulting graph (ids, types, edges, layout intent) is compared with
// test/golden/*.json. Re-run with UPDATE_GOLDEN=1 after an intended change.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { matchGolden } = require("./helpers/golden");
const { summarizeGraph } = require("./helpers/graph");

const FIXTURES = path.join(__dirname, "fixtures");

function swiftGraph(dir) {
  const { scanSwiftFiles } = require("../src/swift-scanner");
  const { parseSwiftProject } = require("../src/swift-parser");
  const { buildSwiftGraph } = require("../src/swift-graph-builder");
  const p = path.join(FIXTURES, dir);
  return buildSwiftGraph(parseSwiftProject(scanSwiftFiles(p), p));
}

function kotlinGraph(dir) {
  const { scanKotlinFiles } = require("../src/kotlin-scanner");
  const { parseKotlinProject } = require("../src/kotlin-parser");
  const { buildKotlinGraph } = require("../src/kotlin-graph-builder");
  const p = path.join(FIXTURES, dir);
  return buildKotlinGraph(parseKotlinProject(scanKotlinFiles(p), p));
}

function webGraph(dir) {
  const { scanTemplates } = require("../src/scanner");
  const { parseTemplate } = require("../src/template-parser");
  const { parseRoutes } = require("../src/route-parser");
  const { buildGraph } = require("../src/graph-builder");
  const p = path.join(FIXTURES, dir);
  const templates = scanTemplates(p).map((f) => parseTemplate(f, p)).filter(Boolean);
  return buildGraph(templates, parseRoutes(p), "", "", []);
}

const ids = (g) => new Set(g.nodes.map((n) => n.id));

test("swift: tab app fixture", () => {
  matchGolden("parse-swift-app", summarizeGraph(swiftGraph("swift-app")));
});

test("kotlin: bottom-nav app fixture", () => {
  matchGolden("parse-kotlin-app", summarizeGraph(kotlinGraph("kotlin-app")));
});

test("web: static prototype fixture", () => {
  matchGolden("parse-web-prototype", summarizeGraph(webGraph("web-prototype")));
});

// Known gaps: each of these is a real cause of missing screens.

test("swift: every View struct in a file becomes a node", { todo: "parseSwiftFile only reads the first `struct X: View` in each file" }, () => {
  const g = swiftGraph("swift-gaps");
  for (const name of ["BookAppointmentView", "BookingConfirmedView", "PastAppointmentsView"]) {
    assert.ok(ids(g).has(name), `${name} missing`);
  }
});

test("swift: standard NavigationLink forms are detected", { todo: "only `NavigationLink { Dest() } label: { … }` is parsed" }, () => {
  const g = swiftGraph("swift-gaps");
  assert.ok(ids(g).has("TitleFormDestinationView"));
  assert.ok(ids(g).has("DestinationArgumentView"));
});

test("kotlin: positional composable(route) registrations are detected", { todo: "extractNavHostEntries only accepts `composable(route = …)`; docs say `composable(\"route\")` works" }, () => {
  assert.ok(ids(kotlinGraph("kotlin-gaps")).has("home"));
});

test("kotlin: a parameterised route reached by an interpolated navigate() is a node", { todo: "messages/{messageId} is registered but dropped" }, () => {
  const g = kotlinGraph("kotlin-app");
  assert.ok([...ids(g)].some((id) => id.startsWith("messages/")));
});

test("web: POST-only route handlers don't become page nodes", { todo: "/pages/apply/eligible-answer becomes a page node between the form and its redirects" }, () => {
  assert.ok(!ids(webGraph("web-prototype")).has("/pages/apply/eligible-answer"));
});
