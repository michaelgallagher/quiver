const test = require("node:test");
const assert = require("node:assert/strict");
const { classifyEdges } = require("../src/layout");
const { graphFrom } = require("./helpers/graph");

function classesOf(graph) {
  const { classes } = classifyEdges(graph);
  return Object.fromEntries(graph.edges.map((e, i) => [`${e.source}>${e.target}:${e.type}${e.isGlobalNav ? ":global" : ""}`, classes[i]]));
}

function setStarts(graph, starts, owners = {}) {
  for (const n of graph.nodes) {
    if (starts.includes(n.id)) {
      n.isStartNode = true;
      n.startOrder = starts.indexOf(n.id);
    }
    if (owners[n.id]) n.subgraphOwner = owners[n.id];
  }
  return graph;
}

test("types and flags decide lateral, global and ignored edges", () => {
  const g = graphFrom(["a>b:tab", "a>c:nav", "a>a", "a>d"]);
  g.edges.push({ source: "a", target: "d", type: "link", isGlobalNav: true });
  g.edges.push({ source: "a", target: "missing", type: "link" });
  assert.deepEqual(classesOf(g), {
    "a>b:tab": "lateral",
    "a>c:nav": "global",
    "a>a:link": "ignored",
    "a>d:link": "forward",
    "a>d:link:global": "global",
    "a>missing:link": "ignored",
  });
});

test("links that close a loop are back", () => {
  const g = setStarts(graphFrom(["a>b", "b>c", "c>b", "c>a"]), ["a"]);
  const c = classesOf(g);
  assert.equal(c["a>b:link"], "forward");
  assert.equal(c["b>c:link"], "forward");
  assert.equal(c["c>b:link"], "back");
  assert.equal(c["c>a:link"], "back");
});

test("links into a start: hub links are forward, the rest cross-column or back", () => {
  const owners = { home: "home", a: "home", msgs: "msgs", detail: "msgs" };
  const g = setStarts(graphFrom(["home>a", "home>msgs", "a>msgs", "detail>msgs", "msgs>detail", "msgs>home"]), ["home", "msgs"], owners);
  const c = classesOf(g);
  assert.equal(c["home>msgs:link"], "forward"); // earlier start → later start
  assert.equal(c["a>msgs:link"], "cross-column");
  assert.equal(c["detail>msgs:link"], "back"); // within its own column
  assert.equal(c["msgs>home:link"], "cross-column"); // later start → earlier start
});

test("a journey link between columns is cross-column", () => {
  const owners = { home: "home", a: "home", msgs: "msgs", detail: "msgs" };
  const g = setStarts(graphFrom(["home>a", "msgs>detail", "a>detail"]), ["home", "msgs"], owners);
  assert.equal(classesOf(g)["a>detail:link"], "cross-column");
});

test("primary parent is the depth-first parent, visited in id order", () => {
  const g = setStarts(graphFrom(["root>b", "root>a", "a>x", "b>x"]), ["root"]);
  const { primaryParent } = classifyEdges(g);
  assert.equal(primaryParent.get("a"), "root");
  assert.equal(primaryParent.get("x"), "a");
});

test("classification doesn't depend on edge order", () => {
  const g = setStarts(graphFrom(["a>b", "b>c", "c>a", "a>c", "c>d"]), ["a"]);
  const forward = classesOf(g);
  const reversed = { nodes: [...g.nodes].reverse(), edges: [...g.edges].reverse() };
  assert.deepEqual(classesOf(reversed), forward);
});

test("layout tags drawn edges with their class", () => {
  const { layout } = require("../src/layout");
  const g = setStarts(graphFrom(["a>b", "b>a", "a>c:tab"]), ["a"]);
  const { edges } = layout(g);
  const tag = Object.fromEntries(edges.map((e) => [`${e.source}>${e.target}`, e.edgeClass]));
  assert.equal(tag["a>b"], "forward");
  assert.equal(tag["b>a"], "back");
  assert.equal(tag["a>c"], "lateral");
});
