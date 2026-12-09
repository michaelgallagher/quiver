// NavigationLink chains inside sheets and covers (plan Phase 4.4).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseSwiftProject } = require("../src/swift-parser");
const { buildSwiftGraph } = require("../src/swift-graph-builder");
const {
  buildRoutePlan, findCoverStack, viewRequiredParams, applyDeepFlowsToContent,
} = require("../src/swift-injector");

const FILES = {
  "ParentView.swift": `import SwiftUI

struct ParentView: View {
    @State private var showFlow = false
    @State private var picked: Item?

    var body: some View {
        VStack {
            Button("Start") { showFlow = true }
        }
        .fullScreenCover(isPresented: $showFlow) {
            NavigationStack {
                StepOneView(data: FlowData(), isPresented: $showFlow)
            }
        }
        .sheet(item: $picked) { item in
            NavigationStack {
                ItemView(item: item)
            }
        }
    }
}

#Preview {
    NavigationStack {
        ParentView()
    }
}
`,
  "StepOneView.swift": `import SwiftUI

struct StepOneView: View {
    @State var data: FlowData
    @Binding var isPresented: Bool
    var isEditMode: Bool = false
    @Environment(\\.dismiss) private var dismiss
    @State private var choice = 0

    private var title: String { "Step one" }

    var body: some View {
        NavigationLink("Continue") {
            StepTwoView(data: data, isPresented: $isPresented)
        }
    }
}
`,
  "StepTwoView.swift": `import SwiftUI

struct StepTwoView: View {
    @State var data: FlowData
    @Binding var isPresented: Bool
    @State private var next = false

    var body: some View {
        Button("Continue") { next = true }
            .navigationDestination(isPresented: $next) {
                StepThreeView(data: data, isPresented: $isPresented)
            }
        NavigationLink(destination: HelpView()) {
            Text("Help")
        }
    }
}
`,
  "StepThreeView.swift": `import SwiftUI

struct StepThreeView: View {
    let data: FlowData
    @Binding var isPresented: Bool

    init(data: FlowData, isPresented: Binding<Bool>) {
        self.data = data
        self._isPresented = isPresented
    }

    var body: some View { Text("Three") }
}
`,
  "HelpView.swift": `import SwiftUI

struct HelpView: View {
    private let topic: String

    var body: some View { Text(topic) }
}
`,
  "ItemView.swift": `import SwiftUI

struct ItemView: View {
    let item: Item
    var body: some View { NavigationLink("More") { MoreView() } }
}

struct MoreView: View {
    var body: some View { Text("More") }
}
`,
};

function withPrototype(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-deep-"));
  try {
    for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(dir, name), text);
    const files = Object.keys(FILES).map((n) => path.join(dir, n));
    const views = parseSwiftProject(files, dir);
    return fn({ dir, views, graph: buildSwiftGraph(views) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const edge = (g, a, b) => g.edges.find((e) => e.source === a && e.target === b);

test("parser: title-first links, destination: links and flag-driven pushes", () => {
  withPrototype(({ graph }) => {
    assert.equal(edge(graph, "StepOneView", "StepTwoView")?.type, "link");
    assert.equal(edge(graph, "StepTwoView", "StepThreeView")?.type, "link");
    assert.equal(edge(graph, "StepTwoView", "HelpView")?.type, "link");
    assert.equal(edge(graph, "StepTwoView", "StepThreeView")?.label, "Continue");
  });
});

test("required params: memberwise only, defaults and wrappers left out", () => {
  withPrototype(({ dir }) => {
    assert.deepEqual(viewRequiredParams("StepOneView", null, dir), [
      { name: "data", type: "FlowData" },
      { name: "isPresented", type: "Binding<Bool>" },
    ]);
    assert.equal(viewRequiredParams("StepThreeView", null, dir), null, "own init");
    assert.equal(viewRequiredParams("HelpView", null, dir), null, "private property with no default");
  });
});

test("cover detection: plain NavigationStack only, not item closures or previews", () => {
  const parent = FILES["ParentView.swift"];
  const cover = findCoverStack(parent, "StepOneView");
  assert.equal(parent.slice(cover.stackStart, cover.stackEnd), "NavigationStack {");
  assert.deepEqual([...cover.rootArgs], [["data", "FlowData()"], ["isPresented", "$showFlow"]]);
  assert.equal(findCoverStack(parent, "ItemView"), null, "closure parameter would be out of scope");
  assert.equal(findCoverStack(parent, "ParentView"), null, "#Preview isn't a sheet");
});

test("route plan: the chain gets compound routes; steps that can't be built are left out", () => {
  withPrototype(({ dir, views, graph }) => {
    const plan = buildRoutePlan(graph, new Map([["flow", "ParentView"]]), views, dir, null);
    assert.equal(plan.deepFlowHosts.length, 1);
    const host = plan.deepFlowHosts[0];
    assert.equal(host.rootViewName, "StepOneView");
    assert.deepEqual(host.steps.map((s) => s.route), ["flow/StepOneView/StepTwoView"]);
    assert.equal(host.steps[0].initCall, "StepTwoView(data: FlowData(), isPresented: $showFlow)");
    assert.ok(plan.allRoutes.some((r) => r.route === "flow/StepOneView/StepTwoView"));
    assert.ok(!plan.allRoutes.some((r) => r.nodeId === "StepThreeView" || r.nodeId === "HelpView"));
  });
});

test("rewrite: one token changes, helper inside the parent, idempotent", () => {
  withPrototype(({ dir, views, graph }) => {
    const plan = buildRoutePlan(graph, new Map([["flow", "ParentView"]]), views, dir, null);
    const out = applyDeepFlowsToContent(FILES["ParentView.swift"], plan.deepFlowHosts);
    assert.match(out, /QuiverDeepFlowStack\(rootName: "StepOneView", destination: \{ quiverDeepFlowDestination\(\$0\) \}\) \{\n\s+StepOneView\(/);
    assert.match(out, /case "StepTwoView": return AnyView\(StepTwoView\(data: FlowData\(\), isPresented: \$showFlow\)\)/);
    // The helper is inside ParentView, before #Preview; the wrapper view is at the end.
    assert.ok(out.indexOf("func quiverDeepFlowDestination") < out.indexOf("#Preview"));
    assert.ok(out.indexOf("struct QuiverDeepFlowStack") > out.indexOf("#Preview"));
    // The item sheet and the preview keep their own NavigationStack.
    assert.equal((out.match(/NavigationStack \{/g) || []).length, 2);
    assert.equal(applyDeepFlowsToContent(out, plan.deepFlowHosts), null);
  });
});

test("synthesizer: a nested type doesn't hide the properties after it; own init gives up", () => {
  const { synthesizeSwiftValue } = require("../src/swift-injector");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-synth-"));
  try {
    fs.writeFileSync(path.join(dir, "Progress.swift"), `struct Progress: Decodable {
    struct Stage: Decodable {
        let name: String
    }

    let title: String
    let intro: String?
    let stages: [Stage]
    let index: Int
    static let empty = 0

    var stage: Stage? { stages.first }
    func describe() -> String { title }
}
`);
    fs.writeFileSync(path.join(dir, "Custom.swift"), `struct Custom {
    let value: Int
    init(from text: String) { value = Int(text) ?? 0 }
}
`);
    assert.equal(synthesizeSwiftValue("Progress", dir), 'Progress(title: "", intro: nil, stages: [], index: 0)');
    assert.equal(synthesizeSwiftValue("Custom", dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
