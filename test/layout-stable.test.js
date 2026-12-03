const test = require("node:test");
const assert = require("node:assert/strict");
const { layout } = require("../src/layout");
const { FIXTURES } = require("./fixtures/graphs");

const xy = (nodes) => Object.fromEntries(Object.entries(nodes).map(([id, n]) => [id, [n.x, n.y]]));
const pick = (obj, ids) => Object.fromEntries(ids.map((id) => [id, obj[id]]));

test("stable: hiding nodes leaves every other node where it was", () => {
  const g = FIXTURES["tab-app"].build();
  const all = xy(layout(g, { stable: true }).nodes);
  const r = layout(g, { stable: true, hiddenNodes: ["Appointments", "Inbox"] });
  assert.ok(!("Appointments" in r.nodes) && !("Inbox" in r.nodes));
  assert.deepEqual(xy(r.nodes), pick(all, Object.keys(r.nodes)));
  assert.ok(r.edges.every((e) => e.source !== "Inbox" && e.target !== "Inbox"));
});

test("stable: search shows only matches, in place", () => {
  const g = FIXTURES["tab-app"].build();
  const all = xy(layout(g, { stable: true }).nodes);
  const r = layout(g, { stable: true, searchTerm: "order" });
  assert.deepEqual(Object.keys(r.nodes).sort(), ["Order", "OrderReview", "OrderSent"]);
  assert.deepEqual(xy(r.nodes), pick(all, Object.keys(r.nodes)));
});

test("stable: showing global nav adds edges without moving nodes", () => {
  const g = FIXTURES["hub-shortcut"].build();
  g.edges.push({ source: "S3", target: "Home", type: "link", isGlobalNav: true });
  const off = layout(g, { stable: true });
  const on = layout(g, { stable: true, showGlobalNav: true });
  assert.deepEqual(xy(on.nodes), xy(off.nodes));
  assert.ok(on.edges.some((e) => e.isGlobalNav) && !off.edges.some((e) => e.isGlobalNav));
});

test("stable: edges are redrawn between the fixed positions", () => {
  const g = FIXTURES["tab-app"].build();
  const r = layout(g, { stable: true, hiddenNodes: ["Past"] });
  for (const e of r.edges) {
    const s = r.nodes[e.source];
    // The first point sits on the source card's border.
    const p = e.points[0];
    const onBorder =
      Math.abs(Math.abs(p.x - s.x) - s.width / 2) < 0.01 || Math.abs(Math.abs(p.y - s.y) - s.height / 2) < 0.01;
    assert.ok(onBorder, `${e.source} → ${e.target} doesn't start on ${e.source}'s border`);
  }
});

test("without stable, hiding a node closes the gap", () => {
  const g = FIXTURES["tab-app"].build();
  const all = xy(layout(g).nodes);
  const r = xy(layout(g, { hiddenNodes: ["Appointments"] }).nodes);
  assert.notDeepEqual(r, pick(all, Object.keys(r)));
});

test("stable: the whole-graph layout is cached until sizes or positions change", () => {
  const g = FIXTURES["tab-app"].build();
  const cache = {};
  layout(g, { stable: true, cache });
  const first = cache.base;
  layout(g, { stable: true, cache, searchTerm: "home" });
  assert.equal(cache.base, first);
  layout(g, { stable: true, cache, hasScreenshots: true });
  assert.notEqual(cache.base, first);
  const second = cache.base;
  layout(g, { stable: true, cache, hasScreenshots: true, manualPositions: { Home: { x: 1, y: 1 } } });
  assert.notEqual(cache.base, second);
});

test("stable: changing a returned node doesn't change the cache", () => {
  const g = FIXTURES["tab-app"].build();
  const cache = {};
  const r = layout(g, { stable: true, cache });
  const before = r.nodes.Home.x;
  r.nodes.Home.x = 99999;
  assert.equal(layout(g, { stable: true, cache }).nodes.Home.x, before);
});

test("stable with no filters matches the plain layout", () => {
  for (const [name, f] of Object.entries(FIXTURES)) {
    const g = f.build();
    assert.deepEqual(xy(layout(g, { ...(f.options || {}), stable: true }).nodes), xy(layout(g, f.options || {}).nodes), name);
  }
});
