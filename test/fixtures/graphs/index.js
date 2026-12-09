/**
 * Layout fixture graphs.
 *
 * Each fixture is an anonymised graph in the shape the viewer receives, one
 * per pattern that has produced strange layouts in real maps. Native fixtures
 * run the shared builder step (assignSubgraphLayout / inferVirtualSubgraphOwners)
 * the same way the platform graph builders do, so the layout tests cover
 * builder + viewer together.
 *
 * Don't name real prototypes here. Describe shapes, not projects.
 */
const { assignSubgraphLayout, rowsFollowForwardLinks } = require("../../../src/layout-ranks");
const { inferVirtualSubgraphOwners } = require("../../../src/infer-subgraph-owners");
const { dropDanglingEdges } = require("../../../src/drop-dangling-edges");
const { assignSectionColumns, assignStartColumns } = require("../../../src/web-sections");

function edge(spec, extra = {}) {
  const [pair, type = "link"] = spec.split(":");
  const [source, target] = pair.split(">");
  return { source, target, type, ...extra };
}

function nodesFor(edges, extraIds = [], type = "screen") {
  const ids = [];
  for (const e of edges) for (const id of [e.source, e.target]) if (!ids.includes(id)) ids.push(id);
  for (const id of extraIds) if (!ids.includes(id)) ids.push(id);
  return ids.map((id) => ({ id, label: id, type, urlPath: id }));
}

function tabSiblingPairs(tabs) {
  const pairs = new Set();
  for (const a of tabs) for (const b of tabs) if (a !== b) pairs.add(`${a}|${b}`);
  return pairs;
}

function tabEdges(tabs) {
  const out = [];
  for (const a of tabs) for (const b of tabs) if (a !== b) out.push(edge(`${a}>${b}:tab`));
  return out;
}

// 1. Tab app: three tabs, each with its own flow; a cross-tab link.
function tabApp() {
  const tabs = ["Home", "Messages", "Profile"];
  const edges = [
    ...["Home>Appointments", "Appointments>Book", "Book>Confirmed", "Appointments>Past",
      "Home>Prescriptions", "Prescriptions>Order", "Order>OrderReview", "OrderReview>OrderSent",
      "Messages>Inbox", "Inbox>MessageDetail", "MessageDetail>Reply",
      "Profile>Settings", "Settings>Notifications", "Profile>LinkedProfiles",
      "Confirmed>Messages",
      // A second route into Prescriptions: same row as Appointments for the
      // builder, one row lower for dagre's longest-path ranking.
      "Appointments>Prescriptions"].map((s) => edge(s)),
    ...tabEdges(tabs),
  ];
  const graph = { nodes: nodesFor(edges), edges };
  assignSubgraphLayout({
    nodes: graph.nodes,
    edges: graph.edges,
    primaryStarts: tabs.map((id, order) => ({ id, order })),
    lateralEdgePairs: tabSiblingPairs(tabs),
  });
  return graph;
}

// 2. A sheet opens a linear flow at step 2; step 1 has no incoming link.
function sheetFlow() {
  const edges = ["Home>Step2:sheet", "Step1>Step2", "Step2>Step3", "Step3>Step4", "Step4>Step5", "Home>Help"].map((s) => edge(s));
  const graph = { nodes: nodesFor(edges), edges };
  assignSubgraphLayout({ nodes: graph.nodes, edges: graph.edges, primaryStarts: [{ id: "Home", order: 0 }], lateralEdgePairs: new Set() });
  return graph;
}

// 3. A linear flow with a shortcut from home straight to its last step.
function hubShortcut() {
  const edges = ["Home>S1", "S1>S2", "S2>S3", "S3>S4", "Home>S4", "Home>Other", "Other>OtherDetail"].map((s) => edge(s));
  const graph = { nodes: nodesFor(edges), edges };
  assignSubgraphLayout({ nodes: graph.nodes, edges: graph.edges, primaryStarts: [{ id: "Home", order: 0 }], lateralEdgePairs: new Set() });
  return graph;
}

// 4. A linear flow with "back" and "start again" links.
function backLinks() {
  const edges = ["A>B", "B>C", "C>D", "D>E", "C>B", "D>A", "E>A"].map((s) => edge(s));
  const graph = { nodes: nodesFor(edges), edges };
  assignSubgraphLayout({ nodes: graph.nodes, edges: graph.edges, primaryStarts: [{ id: "A", order: 0 }], lateralEdgePairs: new Set() });
  return graph;
}

// 5. A native screen opens a web journey, as the pipeline now writes it.
//    Every page also had header and footer links (privacy, cookies,
//    accessibility, terms), but the crawler drops links inside page chrome,
//    so those pages only appear when the content links to one: here the
//    result page links to the privacy page. The result page also links to
//    30 pages the crawler never visited; buildViewer drops those edges.
function webChrome() {
  const W = (p) => `https://example.org/${p}`;
  const pages = ["start", "question-1", "question-2", "result"];
  // URLs contain ":", so build these edges directly rather than with edge().
  const link = (source, target, type = "link") => ({ source, target, type });
  const edges = [link("Home", W("start"), "web-view")];
  for (let i = 0; i < pages.length - 1; i++) edges.push(link(W(pages[i]), W(pages[i + 1])));
  edges.push(link(W("result"), W("privacy")));
  for (let i = 0; i < 30; i++) edges.push(link(W("result"), W(`not-crawled-${i}`)));
  const ids = ["Home", ...pages.map(W), W("privacy")];
  const { graph } = dropDanglingEdges({
    nodes: ids.map((id) => ({ id, label: id, urlPath: id, type: id === "Home" ? "screen" : "web-page" })),
    edges,
  });
  assignSubgraphLayout({ nodes: graph.nodes, edges: graph.edges, primaryStarts: [{ id: "Home", order: 0 }], lateralEdgePairs: new Set() });
  return graph;
}

// 6. Screenshot cards where one page is a very long scrolling page.
function tallScreenshot() {
  const edges = ["Start>Short1", "Start>LongPage", "Start>Short2", "Short1>Next1", "LongPage>Next2", "Short2>Next3"].map((s) => edge(s));
  const graph = { nodes: nodesFor(edges, [], "page"), edges };
  for (const n of graph.nodes) n.screenshotAspectRatio = n.id === "LongPage" ? 8 : 2.16;
  graph.nodes[0].isStartNode = true;
  graph.nodes[0].startOrder = 0;
  return graph;
}

// 7. A static web map with no start page, grouped by URL section. Run
//    through assignSectionColumns, as buildViewer does.
function staticSections() {
  const edges = [
    "/apply/start>/apply/name", "/apply/name>/apply/date-of-birth", "/apply/date-of-birth>/apply/check", "/apply/check>/apply/done",
    "/account/sign-in>/account/home", "/account/home>/account/details", "/account/details>/account/edit",
    "/help/index>/help/contact", "/help/index>/help/faq",
    "/account/home>/apply/start",
  ].map((s) => edge(s));
  // The viewer build gives structure-less web maps section columns.
  return assignSectionColumns({ nodes: nodesFor(edges, [], "page"), edges }).graph;
}

// 8. A development-only preview host that renders the home screen. The Swift
//    parser now leaves recognised preview hosts out; this covers one it
//    doesn't recognise, which must go on the unreachable shelf, not become a
//    start column.
function previewHost() {
  const edges = ["ToolbarPreviewHost>Home", "Home>A", "A>A1", "Home>B", "B>B1"].map((s) => edge(s));
  const graph = { nodes: nodesFor(edges), edges };
  assignSubgraphLayout({ nodes: graph.nodes, edges: graph.edges, primaryStarts: [{ id: "Home", order: 0 }], lateralEdgePairs: new Set() });
  return graph;
}

// 9. A hub with several substantial branches and no tab structure: the
//    virtual-owner inference path.
function hubBranches() {
  const edges = ["Home>A", "A>A1", "A1>A2", "Home>B", "B>B1", "B1>B2", "Home>C", "C>C1", "C1>C2", "Home>Leaf", "A2>Home"].map((s) => edge(s));
  const graph = { nodes: nodesFor(edges), edges };
  graph.nodes[0].isStartNode = true;
  inferVirtualSubgraphOwners(graph);
  return graph;
}

// 10. A scenario map: layoutRank and visitOrder come from the visit sequence.
function scenarioVisits() {
  const order = ["/dashboard", "/clinics", "/clinics/:id", "/clinics/:id/event", "/clinics/:id/event/check-in", "/reports"];
  const edges = [
    "/dashboard>/clinics", "/clinics>/clinics/:id", "/clinics/:id>/clinics/:id/event",
    "/clinics/:id/event>/clinics/:id/event/check-in", "/dashboard>/reports",
    "/clinics/:id/event/check-in>/dashboard",
  ].map((s) => edge(s));
  const nodes = nodesFor(edges, [], "page");
  const rank = { "/dashboard": 0, "/clinics": 1, "/clinics/:id": 2, "/clinics/:id/event": 3, "/clinics/:id/event/check-in": 4, "/reports": 1 };
  for (const n of nodes) {
    n.visitOrder = order.indexOf(n.id);
    n.layoutRank = rank[n.id];
  }
  nodes.find((n) => n.id === "/dashboard").isStartNode = true;
  return { nodes, edges };
}

// 11. A menu screen that links to a long list of leaf screens, plus one
//     screen that starts a flow of its own.
function longList() {
  const items = Array.from({ length: 12 }, (_, i) => `Item${String(i + 1).padStart(2, "0")}`);
  const edges = [
    "Home>Services",
    ...items.map((id) => `Services>${id}`),
    "Services>Apply", "Apply>ApplyCheck", "ApplyCheck>ApplyDone",
    "Home>Account", "Account>Settings",
  ].map((s) => edge(s));
  const graph = { nodes: nodesFor(edges), edges };
  assignSubgraphLayout({ nodes: graph.nodes, edges: graph.edges, primaryStarts: [{ id: "Home", order: 0 }], lateralEdgePairs: new Set() });
  return graph;
}

// 12. A scenario map whose recorded rows differ from the link structure:
//     /results was recorded on the same row as /search, the step before it.
//     The builders' rowsFollowForwardLinks step moves it a row lower.
function revisitedRow() {
  const order = ["/start", "/search", "/results", "/account", "/settings"];
  const edges = ["/start>/search", "/search>/results", "/start>/account", "/account>/settings"].map((s) => edge(s));
  const nodes = nodesFor(edges, [], "page");
  const rank = { "/start": 0, "/search": 1, "/results": 1, "/account": 1, "/settings": 2 };
  for (const n of nodes) {
    n.visitOrder = order.indexOf(n.id);
    n.layoutRank = rank[n.id];
  }
  nodes.find((n) => n.id === "/start").isStartNode = true;
  // The scenario builders' last step, as the scenario runner runs it.
  rowsFollowForwardLinks(nodes, edges);
  return { nodes, edges };
}

// 13. A hub with many children, one of which links down to a page another
//     child leads to. Wrapped into the leaf grid, that link would point up.
function gridLink() {
  const kids = ["A", "B", "C", "D", "E", "F", "G", "H"];
  const edges = [...kids.map((k) => edge(`Home>${k}`)), edge("Home>X"), edge("X>Y"), edge("D>Y")];
  const graph = { nodes: nodesFor(edges), edges };
  assignSubgraphLayout({ nodes: graph.nodes, edges: graph.edges, primaryStarts: [{ id: "Home", order: 0 }], lateralEdgePairs: new Set() });
  return graph;
}

// 14. A web map built from two --from start pages, with a page both reach in
//     two steps: it goes in the first start's column, and the link to it
//     from the second column is a link between columns. Run through
//     assignStartColumns, as buildViewer does.
function twoStarts() {
  const edges = ["/a>/a/one", "/a/one>/shared", "/b>/b/one", "/b/one>/shared", "/b/one>/b/two"].map((s) => edge(s));
  const nodes = nodesFor(edges, [], "page");
  nodes.find((n) => n.id === "/a").isStartNode = true;
  nodes.find((n) => n.id === "/a").startOrder = 0;
  nodes.find((n) => n.id === "/b").isStartNode = true;
  nodes.find((n) => n.id === "/b").startOrder = 1;
  return assignStartColumns({ nodes, edges }).graph;
}

const FIXTURES = {
  "tab-app": { build: tabApp },
  "sheet-flow": { build: sheetFlow },
  "hub-shortcut": { build: hubShortcut },
  "back-links": { build: backLinks },
  "web-chrome": { build: webChrome },
  "tall-screenshot": { build: tallScreenshot, options: { hasScreenshots: true, viewport: { width: 375, height: 812 } } },
  "static-sections": { build: staticSections },
  "preview-host": { build: previewHost },
  "hub-branches": { build: hubBranches },
  "scenario-visits": { build: scenarioVisits },
  "long-list": { build: longList },
  "revisited-row": { build: revisitedRow, options: { hasScreenshots: true, viewport: { width: 375, height: 812 } } },
  "grid-link": { build: gridLink },
  "two-starts": { build: twoStarts },
};

module.exports = { FIXTURES };
