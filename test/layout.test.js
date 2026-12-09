// Layout tests: lay out each fixture graph with src/layout and check it
// against the hand-drawn targets in docs/plans/reliability-and-layout.md.
//
// Checks the current layout misses are marked `todo` with the reason. Phase 3
// of the plan clears them; when a todo check starts passing, remove it from
// KNOWN_GAPS so it can't quietly regress again.
const test = require("node:test");
const assert = require("node:assert/strict");
const { FIXTURES } = require("./fixtures/graphs");
const { layoutPositions } = require("../src/layout/positions");
const { computeLayoutMetrics } = require("../src/layout/metrics");
const { layout } = require("../src/layout");

// Seeded shuffles for the determinism check (plan Phase 3.10).
function seeded(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}
function shuffle(list, random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
// Shuffle, then put each source's links back in their original order.
function shuffleKeepingLinkOrder(edges, random) {
  const bySource = new Map();
  for (const e of edges) {
    if (!bySource.has(e.source)) bySource.set(e.source, []);
    bySource.get(e.source).push(e);
  }
  const next = new Map();
  return shuffle(edges, random).map((e) => {
    const i = next.get(e.source) || 0;
    next.set(e.source, i + 1);
    return bySource.get(e.source)[i];
  });
}

const cx = (b) => b.x + b.w / 2;
const cy = (b) => b.y + b.h / 2;

// Checks every fixture should pass.
const UNIVERSAL = {
  "every node is drawn": ({ m }) => assert.equal(m.missingNodes, 0),
  "no overlapping cards": ({ m }) => assert.equal(m.overlaps, 0),
  "forward links point down": ({ m }) => assert.equal(m.upwardForwardEdges, 0),
  "builder rows are kept": ({ m }) => assert.equal(m.splitRankGroups, 0),
  "forward links don't cross": ({ m }) => assert.equal(m.forwardCrossings, 0),
  "forward links don't run through other cards": ({ m }) => assert.equal(m.edgesThroughCards, 0),
  // Shuffles nodes, and edges apart from each page's own link order: that
  // order is real information (a page's first link continues the line down),
  // so it's kept. Two different shuffles, with fixed seeds.
  "same graph in a different order gives the same layout": ({ fixture, pos }) => {
    const g = fixture.build();
    for (const seed of [1, 2]) {
      const random = seeded(seed);
      const shuffled = { nodes: shuffle(g.nodes, random), edges: shuffleKeepingLinkOrder(g.edges, random) };
      assert.deepEqual(layoutPositions(shuffled, fixture.options || {}), pos, `seed ${seed}`);
    }
  },
};

// Checks specific to one fixture.
const SPECIFIC = {
  "tab-app": {
    "tabs are columns in tab order": ({ pos }) => {
      assert.ok(cx(pos.Home) < cx(pos.Messages) && cx(pos.Messages) < cx(pos.Profile));
    },
    "each tab's screens sit in its own column": ({ pos }) => {
      const right = (ids) => Math.max(...ids.map((id) => pos[id].x + pos[id].w));
      const left = (ids) => Math.min(...ids.map((id) => pos[id].x));
      const home = ["Home", "Appointments", "Book", "Confirmed", "Past", "Prescriptions", "Order", "OrderReview", "OrderSent"];
      const messages = ["Messages", "Inbox", "MessageDetail", "Reply"];
      const profile = ["Profile", "Settings", "Notifications", "LinkedProfiles"];
      assert.ok(right(home) < left(messages) && right(messages) < left(profile));
    },
    "a flow runs straight down under the screen before it": ({ pos }) => {
      const chains = [["Home", "Appointments", "Book", "Confirmed"], ["Prescriptions", "Order", "OrderReview", "OrderSent"], ["Messages", "Inbox", "MessageDetail", "Reply"]];
      for (const chain of chains) {
        for (let i = 1; i < chain.length; i++) {
          assert.equal(cx(pos[chain[i]]), cx(pos[chain[i - 1]]), `${chain[i]} is not under ${chain[i - 1]}`);
          assert.ok(cy(pos[chain[i]]) > cy(pos[chain[i - 1]]), `${chain[i]} is not below ${chain[i - 1]}`);
        }
      }
    },
    "later children branch to the right, in source order": ({ pos }) => {
      assert.ok(cx(pos.Book) < cx(pos.Past) && cx(pos.Past) < cx(pos.Prescriptions));
      assert.ok(cx(pos.Settings) < cx(pos.LinkedProfiles));
    },
  },
  "sheet-flow": {
    "an unreachable first step is not a start column": ({ m }) => assert.equal(m.startColumns, 1),
    "an unreachable screen sits on a labelled shelf after the columns": ({ fixture, graph, pos }) => {
      const mainRight = Math.max(...Object.keys(pos).filter((id) => id !== "Step1").map((id) => pos[id].x + pos[id].w));
      assert.ok(pos.Step1.x > mainRight, "Step1 is not after the columns");
      const { regions } = layout(graph, fixture.options || {});
      assert.equal(regions.length, 1);
      assert.deepEqual(regions[0].ids, ["Step1"]);
      assert.equal(regions[0].label, "Not reachable from a start screen");
      assert.ok(regions[0].x > mainRight, "the shelf overlaps the columns");
    },
  },
  "hub-shortcut": {
    "the flow is a straight line despite the shortcut": ({ m }) => assert.equal(m.spineStraightness, 1),
  },
  "back-links": {
    "the flow is a straight line": ({ m }) => assert.equal(m.spineStraightness, 1),
  },
  "preview-host": {
    "a preview host is not a start column": ({ m }) => assert.equal(m.startColumns, 1),
  },
  "tall-screenshot": {
    "one long page doesn't stretch its row": ({ pos }) => {
      const normal = pos.Short1.h;
      const top = Math.min(...Object.values(pos).map((b) => b.y));
      const bottom = Math.max(...Object.values(pos).map((b) => b.y + b.h));
      // Three rows of normal cards plus generous gaps.
      assert.ok(bottom - top < 3 * normal + 400, `canvas is ${bottom - top}px tall for ${normal}px cards`);
    },
  },
  "static-sections": {
    "each URL section is its own column": ({ pos }) => {
      const section = (id) => id.split("/")[1];
      const spans = {};
      for (const [id, b] of Object.entries(pos)) {
        const s = section(id);
        spans[s] = spans[s] || [Infinity, -Infinity];
        spans[s][0] = Math.min(spans[s][0], b.x);
        spans[s][1] = Math.max(spans[s][1], b.x + b.w);
      }
      const list = Object.entries(spans).sort((a, b) => a[1][0] - b[1][0]);
      for (let i = 1; i < list.length; i++) {
        assert.ok(list[i - 1][1][1] <= list[i][1][0], `${list[i - 1][0]} and ${list[i][0]} columns overlap`);
      }
    },
  },
  "hub-branches": {
    "branches sit below the hub": ({ pos }) => {
      for (const id of ["A", "B", "C"]) assert.ok(cy(pos[id]) > cy(pos.Home), `${id} is not below Home`);
    },
  },
  "long-list": {
    "a long list of leaf screens wraps into a grid under its parent": ({ pos }) => {
      const items = Object.keys(pos).filter((id) => id.startsWith("Item"));
      const columns = new Set(items.map((id) => cx(pos[id])));
      const rows = new Set(items.map((id) => cy(pos[id])));
      assert.ok(columns.size <= 4, `${columns.size} columns`);
      assert.ok(rows.size >= 3, `${rows.size} rows`);
      for (const id of items) assert.ok(cy(pos[id]) > cy(pos.Services), `${id} is not below Services`);
      // The grid starts under its parent, in list order.
      assert.equal(cx(pos.Item01), cx(pos.Services));
      assert.ok(cx(pos.Item01) < cx(pos.Item02) && cy(pos.Item01) < cy(pos[items[items.length - 1]]));
    },
    "a child with its own flow sits beside the grid, not under it": ({ pos }) => {
      const gridRight = Math.max(...Object.keys(pos).filter((id) => id.startsWith("Item")).map((id) => pos[id].x + pos[id].w));
      assert.ok(pos.Apply.x > gridRight);
      assert.equal(cx(pos.ApplyCheck), cx(pos.Apply));
    },
  },
  "revisited-row": {
    "cards that share a row are a gap apart": ({ pos }) => {
      const rows = {};
      for (const b of Object.values(pos)) (rows[b.y] = rows[b.y] || []).push(b);
      for (const list of Object.values(rows)) {
        list.sort((a, b) => a.x - b.x);
        for (let i = 1; i < list.length; i++) {
          const gap = list[i].x - (list[i - 1].x + list[i - 1].w);
          assert.ok(gap >= 32, `gap is ${gap}px`);
        }
      }
    },
    "a step sits below the step that links to it": ({ pos }) => {
      assert.ok(pos["/results"].y > pos["/search"].y);
      assert.ok(pos["/settings"].y > pos["/account"].y);
    },
  },
  "two-starts": {
    "each start page heads its own column": ({ graph, pos }) => {
      const n = Object.fromEntries(graph.nodes.map((x) => [x.id, x]));
      assert.equal(n["/shared"].subgraphOwner, "/a");
      assert.ok(pos["/b"].x > pos["/a/one"].x + pos["/a/one"].w, "the /b column overlaps the /a column");
      assert.equal(pos["/a"].y, pos["/b"].y);
    },
  },
  "scenario-visits": {
    "screens on the same row follow visit order": ({ pos }) => {
      assert.ok(cx(pos["/clinics"]) < cx(pos["/reports"]));
    },
  },
};

// Checks the current layout fails, with the reason. Key: "<fixture> / <check>".
const KNOWN_GAPS = {
};

for (const [name, fixture] of Object.entries(FIXTURES)) {
  test(`layout: ${name}`, async (t) => {
    const graph = fixture.build();
    const pos = layoutPositions(graph, fixture.options || {});
    const m = computeLayoutMetrics(graph, pos, fixture.options || {});
    const ctx = { fixture, graph, pos, m };
    const checks = { ...UNIVERSAL, ...(SPECIFIC[name] || {}) };
    for (const [check, fn] of Object.entries(checks)) {
      const todo = KNOWN_GAPS[`${name} / ${check}`];
      await t.test(check, todo ? { todo } : {}, () => fn(ctx));
    }
  });
}

test("every known gap names a real check", () => {
  for (const key of Object.keys(KNOWN_GAPS)) {
    const [name, check] = key.split(" / ");
    assert.ok(FIXTURES[name], `unknown fixture in "${key}"`);
    assert.ok(check in UNIVERSAL || check in (SPECIFIC[name] || {}), `unknown check in "${key}"`);
  }
});
