/**
 * Layout quality metrics.
 *
 * Pure function: takes a graph and the positions a layout produced, returns
 * numbers that describe how close the result is to a hand-drawn map. Used by
 * the layout tests (test/layout.test.js) and the layout report
 * (scripts/layout-report.js). See docs/plans/reliability-and-layout.md.
 *
 * Positions are boxes in canvas pixels, keyed by node id:
 *   { [id]: { x, y, w, h } }   — x/y is the TOP-LEFT corner.
 * Nodes without a position (hidden, filtered, or dropped by the layout) are
 * counted in `missingNodes` and otherwise ignored.
 *
 * "Forward" edges are decided from the graph alone, so the metrics don't
 * depend on the layout they're judging: edges of type tab/nav, edges marked
 * isGlobalNav and self-loops are excluded, as are links into a start node
 * (a column root) unless they come from an earlier start node — so a link
 * from deep in one column to another tab's root doesn't count, but a hub
 * linking to the branches below it does. Then a depth-first search from the
 * start nodes (startOrder first, then zero-in-degree nodes, then the rest, each
 * group in id order) drops edges that close a cycle. Each node's tree parent
 * in that search is its "primary parent".
 */

const NON_FORWARD_TYPES = new Set(["tab", "nav"]);

function classifyForwardEdges(graph) {
  const ids = new Set(graph.nodes.map((n) => n.id));
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const startRank = (id) => {
    const n = byId.get(id);
    return n && n.isStartNode ? n.startOrder ?? Infinity : null;
  };
  const intoStartAllowed = (e) => {
    const target = startRank(e.target);
    if (target === null) return true;
    const source = startRank(e.source);
    return source !== null && source < target;
  };
  const candidate = graph.edges.filter(
    (e) =>
      ids.has(e.source) &&
      ids.has(e.target) &&
      e.source !== e.target &&
      !NON_FORWARD_TYPES.has(e.type) &&
      !e.isGlobalNav &&
      intoStartAllowed(e),
  );

  // Deduplicate parallel edges; keep adjacency in a stable order.
  const adj = new Map([...ids].map((id) => [id, []]));
  const seenPairs = new Set();
  const unique = [];
  for (const e of candidate) {
    const key = `${e.source}\u0000${e.target}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    unique.push(e);
    adj.get(e.source).push(e.target);
  }
  for (const list of adj.values()) list.sort();

  const inDegree = new Map([...ids].map((id) => [id, 0]));
  for (const e of unique) inDegree.set(e.target, inDegree.get(e.target) + 1);

  const starts = graph.nodes
    .filter((n) => n.isStartNode)
    .sort((a, b) => (a.startOrder ?? Infinity) - (b.startOrder ?? Infinity) || a.id.localeCompare(b.id))
    .map((n) => n.id);
  const roots = [...ids].filter((id) => inDegree.get(id) === 0).sort();
  const rest = [...ids].sort();
  const order = [...new Set([...starts, ...roots, ...rest])];

  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map([...ids].map((id) => [id, WHITE]));
  const back = new Set();
  const parent = new Map();

  // Iterative DFS so deep graphs can't overflow the stack.
  for (const root of order) {
    if (color.get(root) !== WHITE) continue;
    const stack = [[root, 0]];
    color.set(root, GRAY);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const [u, i] = top;
      const children = adj.get(u);
      if (i >= children.length) {
        color.set(u, BLACK);
        stack.pop();
        continue;
      }
      top[1] = i + 1;
      const v = children[i];
      if (color.get(v) === GRAY) {
        back.add(`${u}\u0000${v}`);
      } else if (color.get(v) === WHITE) {
        parent.set(v, u);
        color.set(v, GRAY);
        stack.push([v, 0]);
      }
    }
  }

  const forward = unique.filter((e) => !back.has(`${e.source}\u0000${e.target}`));
  return { forward, primaryParent: parent, byId };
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

const round = (n, dp = 3) => (Number.isFinite(n) ? Math.round(n * 10 ** dp) / 10 ** dp : n);

/**
 * @param {{nodes: Array, edges: Array}} graph
 * @param {Object<string, {x:number,y:number,w:number,h:number}>} positions
 * @returns {Object} metrics (see docs/plans/reliability-and-layout.md, Phase 1.2)
 */
function computeLayoutMetrics(graph, positions) {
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
  const groups = new Map();
  for (const n of placed) {
    if (n.layoutRank === undefined || n.layoutRank === null) continue;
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
