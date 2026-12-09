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
