// iOS route coverage fixes found on the iOS prototype after 4.4: a comment
// between a case and its view, navigationDestination(item:), pushes to views
// that can't be built, and a feature folder called Tests/.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseSwiftProject } = require("../src/swift-parser");
const { buildSwiftGraph } = require("../src/swift-graph-builder");
const { buildRoutePlan, parseCaseMap, viewRequiredParams } = require("../src/swift-injector");

const FILES = {
  "App/HomeView.swift": `import SwiftUI

enum Dest: Hashable { case profile, hub }

struct HomeView: View {
    @State private var navigationPath = NavigationPath()
    var body: some View {
        NavigationStack(path: $navigationPath) {
            Text("Home")
                .navigationDestination(for: Dest.self) { destination in
                    switch destination {
                    case .profile:
                        // Opened from the profile bar.
                        ProfileView()
                    case .hub: HubView()
                    }
                }
        }
    }
}
`,
  "App/ProfileView.swift": `import SwiftUI

struct ProfileView: View {
    var body: some View { Text("Profile") }
}
`,
  "App/HubView.swift": `import SwiftUI

enum Category: Hashable { case gp, other }

struct HubView: View {
    @State private var selected: Category?
    var body: some View {
        List { Button("GP") { selected = .gp } }
            .navigationDestination(item: $selected) { category in
                if category == .gp {
                    GPListView()
                } else {
                    CategoryView(category: category)
                }
            }
    }
}

struct CategoryView: View {
    let category: Category
    var body: some View { Text("Category") }
}
`,
  "App/GPListView.swift": `import SwiftUI

struct GPListView: View {
    @State private var picked: String?
    @Environment(\\.dismiss) private var dismiss
    var body: some View { Text("GP") }
}
`,
  "App/Tests/ResultsListView.swift": `import SwiftUI
import SwiftData

struct ResultsListView: View {
    @Query(sort: \\Row.date, order: .reverse)
    private var rows: [Row]
    @State private var selected: Row?
    var body: some View { Text("Results") }
}
`,
  "AppTests/OnlyInTests.swift": `import SwiftUI

struct OnlyInTestsView: View {
    var body: some View { Text("Test") }
}
`,
};

function withPrototype(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-routes-"));
  try {
    for (const [name, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    const files = Object.keys(FILES).filter((n) => !n.startsWith("AppTests/")).map((n) => path.join(dir, n));
    const views = parseSwiftProject(files, dir);
    return fn({ dir, views, graph: buildSwiftGraph(views) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("case map: a comment between a case and its view", () => {
  withPrototype(({ dir }) => {
    const map = parseCaseMap(fs.readFileSync(path.join(dir, "App/HomeView.swift"), "utf-8"), "Dest", dir);
    assert.equal(map.get("profile"), "ProfileView");
    assert.equal(map.get("hub"), "HubView");
  });
});

test("parser: every view built in a navigationDestination(item:) closure is a push", () => {
  withPrototype(({ graph }) => {
    const links = graph.edges.filter((e) => e.source === "HubView" && e.type === "link").map((e) => e.target).sort();
    assert.deepEqual(links, ["CategoryView", "GPListView"]);
  });
});

test("route plan: a push to a view that can't be built gets no route", () => {
  withPrototype(({ dir, views, graph }) => {
    const caseMap = new Map([["profile", "ProfileView"], ["hub", "HubView"]]);
    const routes = buildRoutePlan(graph, caseMap, views, dir, "HomeView").allRoutes.map((r) => r.route);
    assert.ok(routes.includes("hub/GPListView"));
    assert.ok(!routes.some((r) => r.includes("CategoryView")), "needs a Category, which Quiver can't make");
  });
});

test("required params: optional vars default to nil; attributes on their own line count", () => {
  withPrototype(({ dir }) => {
    assert.deepEqual(viewRequiredParams("GPListView", null, dir), []);
    assert.deepEqual(viewRequiredParams("ResultsListView", null, dir), [], "@Query on the line above");
    assert.deepEqual(viewRequiredParams("CategoryView", null, dir), [{ name: "category", type: "Category" }], "found in another view's file");
  });
});

test("source lookup: a Tests/ feature folder is searched, an AppTests/ target isn't", () => {
  withPrototype(({ dir }) => {
    assert.notEqual(viewRequiredParams("ResultsListView", null, dir), null);
    assert.equal(viewRequiredParams("OnlyInTestsView", null, dir), null);
  });
});

test("sheet trigger: the content closure after onDismiss: is the one read", () => {
  const { resolveSheetStateVars } = require("../src/swift-injector");
  const content = `struct ProfileView: View {
    @State private var showSettings = false
    var body: some View {
        Button("Settings") { showSettings = true }
        .sheet(isPresented: $showSettings, onDismiss: { save() }) {
            SettingsView()
        }
    }
}`;
  const triggers = resolveSheetStateVars(content, [{ route: "profile/SettingsView", nodeId: "SettingsView", parentViewName: "ProfileView" }]);
  assert.deepEqual(triggers.map((t) => [t.kind, t.stateVar]), [["bool", "showSettings"]]);
});

test("sheet routes with no trigger are dropped, with the routes under them", () => {
  const { dropUnopenedSheetRoutes } = require("../src/swift-injector");
  const plan = {
    allRoutes: ["tests", "tests/Banner", "tests/Banner/Next", "tests/Kit", "profile"].map((route) => ({ route, nodeId: route.split("/").pop() })),
    sheetRoutes: [{ route: "tests/Banner", nodeId: "Banner" }, { route: "tests/Kit", nodeId: "Kit" }],
    deepFlowHosts: [{ steps: [{ route: "tests/Banner/Next" }] }],
  };
  const log = console.log; console.log = () => {};
  try { dropUnopenedSheetRoutes(plan, new Set(["tests/Kit"])); } finally { console.log = log; }
  assert.deepEqual(plan.allRoutes.map((r) => r.route), ["tests", "tests/Kit", "profile"]);
  assert.deepEqual(plan.sheetRoutes.map((r) => r.route), ["tests/Kit"]);
  assert.deepEqual(plan.deepFlowHosts[0].steps, []);
});
