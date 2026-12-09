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

test("swift: preview hosts and preview code are left out", () => {
  const g = swiftGraph("swift-app");
  // ToolbarPreviewHost is only used by a #Preview, and links to Messages.
  assert.ok(!ids(g).has("ToolbarPreviewHost"));
  // A PreviewProvider in MessagesView.swift links to BookingConfirmedView;
  // the app doesn't.
  assert.ok(!g.edges.some((e) => e.source === "MessagesView" && e.target === "BookingConfirmedView"));
});

test("swift: a View struct with Preview in its name that the app uses is kept", () => {
  const { findPreviewHosts } = require("../src/swift-parser");
  const hosts = findPreviewHosts([
    { code: "struct PrescriptionPreviewView: View { var body: some View { Text(\"\") } }" },
    { code: "struct ToolbarPreviewHost: View { var body: some View { HomeView() } }" },
    { code: "struct OrderView: View { var body: some View { NavigationLink { PrescriptionPreviewView() } label: { Text(\"Go\") } } }" },
  ]);
  assert.deepEqual([...hosts], ["ToolbarPreviewHost"]);
});

test("swift: preview blocks are stripped, with or without a name", () => {
  const { stripPreviews } = require("../src/swift-parser");
  const src = 'struct A: View { var body: some View { Text("a") } }\n#Preview("Named (dark)") { A().sheet(isPresented: .constant(true)) { B() } }\n#Preview { A() }\nstruct A_Previews: PreviewProvider { static var previews: some View { A() } }\nstruct C: View { var body: some View { Text("c") } }';
  const { code, previews } = stripPreviews(src);
  assert.equal(previews.length, 3);
  assert.ok(!code.includes("Preview"));
  assert.ok(code.includes("struct A: View") && code.includes("struct C: View"));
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

test("web: POST-only route handlers don't become page nodes", () => {
  const g = webGraph("web-prototype");
  assert.ok(!ids(g).has("/pages/apply/eligible-answer"));
  // The form goes straight on to where the handler sends it.
  const fromForm = g.edges.filter((e) => e.source === "/pages/apply/eligible" && e.via === "/pages/apply/eligible-answer");
  assert.ok(fromForm.length > 0, "the form's edge is rerouted through the handler");
  for (const e of fromForm) assert.ok(ids(g).has(e.target), e.target);
});
