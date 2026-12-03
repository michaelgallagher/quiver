const test = require("node:test");
const assert = require("node:assert/strict");
const { computeLayoutMetrics, classifyForwardEdges } = require("../src/layout/metrics");
const { graphFrom } = require("./helpers/graph");

const box = (col, row) => ({ x: col * 200, y: row * 300, w: 150, h: 250 });

test("forward edges exclude tab, nav, global and cycle-closing edges", () => {
  const g = graphFrom(["a>b", "b>c", "c>a", "a>t:tab", "b>z:nav"]);
  g.edges.push({ source: "a", target: "c", type: "link", isGlobalNav: true });
  g.nodes.find((n) => n.id === "a").isStartNode = true;
  const { forward, primaryParent } = classifyForwardEdges(g);
  assert.deepEqual(forward.map((e) => `${e.source}>${e.target}`), ["a>b", "b>c"]);
  assert.equal(primaryParent.get("c"), "b");
});

test("a hand-drawn layout scores perfectly", () => {
  // a → b → c straight down, with a branch a → d to the right.
  const g = graphFrom(["a>b", "b>c", "a>d"]);
  g.nodes.find((n) => n.id === "a").isStartNode = true;
  const m = computeLayoutMetrics(g, { a: box(0, 0), b: box(0, 1), c: box(0, 2), d: box(1, 1) });
  assert.equal(m.overlaps, 0);
  assert.equal(m.upwardForwardEdges, 0);
  assert.equal(m.forwardCrossings, 0);
  assert.equal(m.spineStraightness, 1);
  assert.equal(m.missingNodes, 0);
  assert.equal(m.startColumns, 1);
});

test("problems are counted", () => {
  const g = graphFrom(["a>b", "b>c", "a>d", "d>e"]);
  g.nodes.forEach((n) => {
    n.layoutRank = { a: 0, b: 1, c: 2, d: 1, e: 2 }[n.id];
    n.subgraphOwner = "a";
  });
  const m = computeLayoutMetrics(g, {
    a: box(0, 1), // drawn below its children
    b: box(0, 0),
    c: { x: 210, y: 600, w: 150, h: 250 }, // off the spine and overlapping e
    d: box(1, 1),
    e: box(1, 2),
  });
  assert.equal(m.upwardForwardEdges, 2); // a → b drawn upward, a → d drawn flat
  assert.equal(m.splitRankGroups, 1); // b and d share row 1 but sit on different rows
  assert.equal(m.overlaps, 1); // c and e
  assert.ok(m.spineStraightness < 1);
});

test("nodes without positions are reported, not counted elsewhere", () => {
  const g = graphFrom(["a>b"]);
  const m = computeLayoutMetrics(g, { a: box(0, 0) });
  assert.equal(m.renderedNodes, 1);
  assert.equal(m.missingNodes, 1);
  assert.equal(m.forwardEdges, 0);
});
