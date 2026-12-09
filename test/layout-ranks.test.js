const test = require("node:test");
const assert = require("node:assert/strict");
const { assignSubgraphLayout } = require("../src/layout-ranks");
const { inferVirtualSubgraphOwners } = require("../src/infer-subgraph-owners");
const { graphFrom } = require("./helpers/graph");

const byId = (g) => Object.fromEntries(g.nodes.map((n) => [n.id, n]));

test("each primary start owns a column; rows are distance from the start", () => {
  const g = graphFrom(["home>appts", "appts>book", "msgs>detail"]);
  assignSubgraphLayout({
    nodes: g.nodes,
    edges: g.edges,
    primaryStarts: [{ id: "home", order: 0 }, { id: "msgs", order: 1 }],
    lateralEdgePairs: new Set(),
  });
  const n = byId(g);
  assert.deepEqual(
    Object.fromEntries(g.nodes.map((x) => [x.id, [x.subgraphOwner, x.layoutRank]])),
    { home: ["home", 0], appts: ["home", 1], book: ["home", 2], msgs: ["msgs", 0], detail: ["msgs", 1] },
  );
  assert.equal(n.home.startOrder, 0);
  assert.equal(n.msgs.startOrder, 1);
});

test("lateral pairs and back edges don't shape rows", () => {
  const g = graphFrom(["a>b", "b>c", "c>a", "a>t", "t>a"]);
  assignSubgraphLayout({
    nodes: g.nodes,
    edges: g.edges,
    primaryStarts: [{ id: "a", order: 0 }, { id: "t", order: 1 }],
    lateralEdgePairs: new Set(["a|t", "t|a"]),
  });
  const n = byId(g);
  assert.equal(n.c.layoutRank, 2);
  assert.equal(n.t.subgraphOwner, "t");
  assert.equal(n.t.layoutRank, 0);
});

test("unreachable roots get their own column, marked unreachable, not as starts", () => {
  const g = graphFrom(["home>a", "old>old2", "old2>a"]);
  assignSubgraphLayout({ nodes: g.nodes, edges: g.edges, primaryStarts: [{ id: "home", order: 0 }], lateralEdgePairs: new Set() });
  const n = byId(g);
  assert.equal(n.old.isStartNode, undefined);
  assert.equal(n.old.isOrphanRoot, true);
  assert.equal(n.old.startOrder, 1);
  assert.equal(n.old.subgraphOwner, "old");
  assert.equal(n.old2.subgraphOwner, "old");
  assert.equal(n.old.unreachable, true);
  assert.equal(n.old2.unreachable, true);
  // A screen a start reaches stays in the start's column, even when an
  // unreachable screen links to it too.
  assert.equal(n.a.subgraphOwner, "home");
  assert.equal(n.a.unreachable, undefined);
  assert.equal(n.home.isStartNode, true);
});

test("rows follow the flow even when a shortcut points into it", () => {
  const g = graphFrom(["home>s1", "s1>s2", "s2>s3", "s3>s4", "home>s4"]);
  assignSubgraphLayout({ nodes: g.nodes, edges: g.edges, primaryStarts: [{ id: "home", order: 0 }], lateralEdgePairs: new Set() });
  assert.equal(byId(g).s4.layoutRank, 4);
});

test("virtual owners are inferred for a hub with substantial branches", () => {
  const g = graphFrom(["root>a", "a>a1", "a1>a2", "root>b", "b>b1", "b1>b2", "root>leaf"]);
  g.nodes.find((n) => n.id === "root").isStartNode = true;
  inferVirtualSubgraphOwners(g);
  const n = byId(g);
  assert.equal(n.a2.subgraphOwner, "a");
  assert.equal(n.b2.subgraphOwner, "b");
  assert.equal(n.leaf.subgraphOwner, "root");
  assert.equal(n.a.startOrder, 1);
  assert.equal(n.b.startOrder, 2);
});

test("virtual owner inference leaves graphs with existing owners alone", () => {
  const g = graphFrom(["root>a", "a>a1", "a1>a2", "root>b", "b>b1", "b1>b2"]);
  g.nodes.forEach((n) => (n.subgraphOwner = "root"));
  inferVirtualSubgraphOwners(g);
  assert.ok(g.nodes.every((n) => n.subgraphOwner === "root"));
});

const { rowsFollowForwardLinks } = require("../src/layout-ranks");

function ranked(specs, ranks, start) {
  const g = graphFrom(specs);
  for (const n of g.nodes) n.layoutRank = ranks[n.id];
  if (start) g.nodes.find((n) => n.id === start).isStartNode = true;
  return g;
}

test("scenario rows: a page moves below the page that links on to it", () => {
  const g = ranked(["start>search", "search>results", "results>done"], { start: 0, search: 1, results: 1, done: 0 }, "start");
  assert.equal(rowsFollowForwardLinks(g.nodes, g.edges), 2);
  const n = byId(g);
  assert.equal(n.results.layoutRank, 2);
  assert.equal(n.done.layoutRank, 3);
});

test("scenario rows: pages that link to each other keep their shared row", () => {
  const g = ranked(["start>a", "a>b", "b>a"], { start: 0, a: 1, b: 1 }, "start");
  assert.equal(rowsFollowForwardLinks(g.nodes, g.edges), 0);
  assert.equal(byId(g).b.layoutRank, 1);
});

test("scenario rows: back links don't move pages, and rows only move down", () => {
  const g = ranked(["start>a", "a>b", "b>start"], { start: 0, a: 3, b: 5 }, "start");
  assert.equal(rowsFollowForwardLinks(g.nodes, g.edges), 0);
  const n = byId(g);
  assert.deepEqual([n.start.layoutRank, n.a.layoutRank, n.b.layoutRank], [0, 3, 5]);
});

test("scenario rows: siblings split up by another link are then treated as a link", () => {
  // a and b share row 1 and link both ways; a > b is the forward one. x then
  // pushes a to row 2, so b follows it below.
  const g = ranked(["start>a", "start>x", "a>b", "b>a", "x>a"], { start: 0, a: 1, b: 1, x: 1 }, "start");
  rowsFollowForwardLinks(g.nodes, g.edges);
  const n = byId(g);
  assert.equal(n.a.layoutRank, 2);
  assert.equal(n.b.layoutRank, 3);
});
