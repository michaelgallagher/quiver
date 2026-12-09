/**
 * Layout quality metrics.
 *
 * Pure function: takes a graph and the positions a layout produced, returns
 * numbers that describe how close the result is to a hand-drawn map. Used by
 * the layout tests (test/layout.test.js) and the layout report
 * (scripts/layout-report.js). See docs/plans/reliability-and-layout.md.
 *
 * Positions are boxes in canvas pixels, keyed by node id:
 *   { [id]: { x, y, w, h, wrapped? } }   — x/y is the TOP-LEFT corner;
 *   `wrapped` marks a card the layout put in a grid under its parent.
 * Nodes without a position (hidden, filtered, or dropped by the layout) are
 * counted in `missingNodes` and otherwise ignored.
 *
 * Edges are classified by classifyEdges() in src/layout/index.js, from the
 * graph alone, so the metrics don't depend on the layout they're judging. A
 * "forward link" here is an edge of class forward, or a cross-column edge
 * that doesn't land on a column's start node (links into another column's
 * root are expected to point sideways or up). Links from a screen on the
 * unreachable shelf (node.unreachable) aren't forward links: no journey
 * passes through them. Each node's primary parent comes from the same
 * classification.
 *
 * `edgesThroughCards` routes each forward-class edge the way the viewer draws
 * it (routeEdge), so it needs the card options the layout used, for the gaps.
 */

const { classifyEdges, routeEdge, getSpacing } = require("./index");

function classifyForwardEdges(graph) {
  const { classes, primaryParent } = classifyEdges(graph);
  const isStart = new Set(graph.nodes.filter((n) => n.isStartNode).map((n) => n.id));
  const unreachable = new Set(graph.nodes.filter((n) => n.unreachable).map((n) => n.id));
  const seen = new Set();
  const forward = [];
  graph.edges.forEach((e, i) => {
    const counts = classes[i] === "forward" || (classes[i] === "cross-column" && !isStart.has(e.target));
    if (!counts) return;
    if (unreachable.has(e.source) && !unreachable.has(e.target)) return;
    const key = `${e.source}\u0000${e.target}`;
    if (seen.has(key)) return;
    seen.add(key);
    forward.push(e);
  });
  return { forward, primaryParent };
}

function centre(b) {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

function boxesOverlap(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function segmentsCross(p1, p2, p3, p4) {
  const d = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const d1 = d(p3, p4, p1);
  const d2 = d(p3, p4, p2);
  const d3 = d(p1, p2, p3);
  const d4 = d(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

// Does the segment p→q pass through the inside of box b (shrunk by 1px, so
// touching an edge doesn't count)? Liang–Barsky clipping.
function segmentHitsBox(p, q, b) {
  const x0 = b.x + 1, x1 = b.x + b.w - 1, y0 = b.y + 1, y1 = b.y + b.h - 1;
  const dx = q.x - p.x, dy = q.y - p.y;
  let t0 = 0, t1 = 1;
  for (const [pk, qk] of [[-dx, p.x - x0], [dx, x1 - p.x], [-dy, p.y - y0], [dy, y1 - p.y]]) {
    if (pk === 0) { if (qk < 0) return false; continue; }
    const r = qk / pk;
    if (pk < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return t0 < t1;
}

const round = (n, dp = 3) => (Number.isFinite(n) ? Math.round(n * 10 ** dp) / 10 ** dp : n);

/**
 * @param {{nodes: Array, edges: Array}} graph
 * @param {Object<string, {x:number,y:number,w:number,h:number}>} positions
 * @param {Object} [options] the card options given to the layout (hasScreenshots, …)
 * @returns {Object} metrics (see docs/plans/reliability-and-layout.md, Phase 1.2)
 */
function computeLayoutMetrics(graph, positions, options = {}) {
  const placed = graph.nodes.filter((n) => positions[n.id]);
  const box = (id) => positions[id];
  const { forward, primaryParent } = classifyForwardEdges(graph);
  const placedForward = forward.filter((e) => box(e.source) && box(e.target));

  // Overlapping node boxes.
  let overlaps = 0;
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      if (boxesOverlap(box(placed[i].id), box(placed[j].id))) overlaps++;
    }
  }

  // Forward edges whose target isn't clearly below its source.
  let upwardForwardEdges = 0;
  for (const e of placedForward) {
    if (centre(box(e.target)).y <= centre(box(e.source)).y + 1) upwardForwardEdges++;
  }

  // (column, row) groups from the builders that ended up on different rows.
  // Cards the layout wrapped into a grid (box.wrapped) are left out: they
  // leave their row on purpose.
  const groups = new Map();
  for (const n of placed) {
    if (n.layoutRank === undefined || n.layoutRank === null) continue;
    if (box(n.id).wrapped) continue;
    const key = `${n.subgraphOwner ?? ""}\u0000${n.layoutRank}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(box(n.id).y);
  }
  let splitRankGroups = 0;
  for (const ys of groups.values()) {
    if (Math.max(...ys) - Math.min(...ys) > 2) splitRankGroups++;
  }

  // Crossings between straight centre-to-centre forward edges.
  let forwardCrossings = 0;
  const segs = placedForward.map((e) => ({ e, a: centre(box(e.source)), b: centre(box(e.target)) }));
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const s = segs[i], t = segs[j];
      if (s.e.source === t.e.source || s.e.source === t.e.target || s.e.target === t.e.source || s.e.target === t.e.target) continue;
      if (segmentsCross(s.a, s.b, t.a, t.b)) forwardCrossings++;
    }
  }

  // Horizontal distance from each node to its primary parent, in card widths.
  const offsets = [];
  for (const n of placed) {
    const p = primaryParent.get(n.id);
    if (!p || !box(p)) continue;
    offsets.push(Math.abs(centre(box(n.id)).x - centre(box(p)).x) / box(n.id).w);
  }
  const parentOffset = offsets.length ? offsets.reduce((a, b) => a + b, 0) / offsets.length : 0;

  // Single-child chains (parent has one forward child, child has one forward
  // parent) that are drawn in a straight vertical line.
  const outCount = new Map();
  const inCount = new Map();
  for (const e of forward) {
    outCount.set(e.source, (outCount.get(e.source) || 0) + 1);
    inCount.set(e.target, (inCount.get(e.target) || 0) + 1);
  }
  let chainLinks = 0;
  let straightLinks = 0;
  for (const e of placedForward) {
    if (outCount.get(e.source) !== 1 || inCount.get(e.target) !== 1) continue;
    chainLinks++;
    const a = centre(box(e.source)), b = centre(box(e.target));
    if (Math.abs(a.x - b.x) <= 0.1 * box(e.target).w && b.y > a.y) straightLinks++;
  }
  const spineStraightness = chainLinks ? straightLinks / chainLinks : 1;

  // Total forward edge length (centre to centre).
  let edgeLength = 0;
  for (const s of segs) edgeLength += Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y);

  // Forward links (class forward: the ones the viewer shows by default) whose
  // drawn line runs through a card other than its own two ends.
  const { classes } = classifyEdges(graph);
  const centred = {};
  for (const n of placed) {
    const b = box(n.id);
    centred[n.id] = { x: b.x + b.w / 2, y: b.y + b.h / 2, width: b.w, height: b.h };
  }
  const spacing = getSpacing(options);
  const drawnSeen = new Set();
  let edgesThroughCards = 0;
  graph.edges.forEach((e, i) => {
    if (classes[i] !== "forward" || !box(e.source) || !box(e.target)) return;
    const key = `${e.source}\u0000${e.target}`;
    if (drawnSeen.has(key)) return;
    drawnSeen.add(key);
    const pts = routeEdge(centred, { ...e, edgeClass: classes[i] }, spacing);
    const hit = placed.some((n) => {
      if (n.id === e.source || n.id === e.target) return false;
      for (let k = 1; k < pts.length; k++) if (segmentHitsBox(pts[k - 1], pts[k], box(n.id))) return true;
      return false;
    });
    if (hit) edgesThroughCards++;
  });

  // Canvas extent.
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of placed) {
    const b = box(n.id);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  const width = placed.length ? maxX - minX : 0;
  const height = placed.length ? maxY - minY : 0;

  return {
    renderedNodes: placed.length,
    missingNodes: graph.nodes.length - placed.length,
    startColumns: graph.nodes.filter((n) => n.isStartNode).length,
    forwardEdges: placedForward.length,
    overlaps,
    upwardForwardEdges,
    splitRankGroups,
    rankGroups: groups.size,
    forwardCrossings,
    edgesThroughCards,
    parentOffset: round(parentOffset),
    spineStraightness: round(spineStraightness),
    edgeLength: Math.round(edgeLength),
    canvasWidth: Math.round(width),
    canvasHeight: Math.round(height),
    canvasArea: Math.round(width * height),
    aspectRatio: height ? round(width / height) : 0,
  };
}

module.exports = { computeLayoutMetrics, classifyForwardEdges };
