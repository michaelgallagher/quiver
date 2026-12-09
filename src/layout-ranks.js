/**
 * Shared subgraph layout assignment.
 *
 * Assigns layoutRank, subgraphOwner, isStartNode, startOrder, isOrphanRoot and
 * unreachable to each node.
 *
 * Model: each primary start node is the root of its own column. Every other
 * node is claimed by the nearest start, found by multi-source BFS (FIFO ties →
 * lower startOrder wins). layoutRank is the LONGEST path from the owning start
 * over forward links inside the column (0 for starts), so a linear flow stays
 * linear even when a shortcut points into it. Back edges (links that close a
 * cycle, found by a DFS that starts from the start nodes) and links between
 * columns don't shape rows.
 * Orphan roots (nodes unreachable from any primary start: zero-in-degree
 * nodes, then any left in cycles) each get their own column, but they aren't
 * start nodes. An orphan root is marked isOrphanRoot and keeps a startOrder
 * after the primary starts' for ordering, and every node in its column is
 * marked `unreachable`. The layout puts those columns on a labelled shelf
 * after the primary columns ("Not reachable from a start screen").
 *
 * @param {object} opts
 * @param {Array}  opts.nodes          - graph node objects (mutated in place)
 * @param {Array}  opts.edges          - graph edge objects { source, target, type }
 * @param {Array}  opts.primaryStarts  - [{ id, order }] — the intended start nodes in column order
 * @param {Set}    opts.lateralEdgePairs - Set of "a|b" strings for edges to exclude from BFS
 *                                        (tab-sibling pairs, etc.)
 */
function assignSubgraphLayout({ nodes, edges, primaryStarts, lateralEdgePairs }) {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  // Build forward adjacency, excluding lateral pairs, global navigation and
  // back-edges.
  const rankEdges = edges.filter(
    (e) =>
      nodeIds.has(e.source) &&
      nodeIds.has(e.target) &&
      e.type !== "nav" &&
      !e.isGlobalNav &&
      !lateralEdgePairs.has(`${e.source}|${e.target}`)
  );
  const orderedStarts = primaryStarts.slice().sort((a, b) => a.order - b.order);
  const backEdgeKeys = findBackEdges(rankEdges, nodeIds, orderedStarts.map((s) => s.id));

  const children = new Map();
  const inDegree = new Map();
  for (const id of nodeIds) {
    children.set(id, []);
    inDegree.set(id, 0);
  }
  for (const e of rankEdges) {
    if (backEdgeKeys.has(`${e.source}|${e.target}`)) continue;
    children.get(e.source).push(e.target);
    inDegree.set(e.target, (inDegree.get(e.target) || 0) + 1);
  }

  const rankOf = new Map();
  const ownerOf = new Map();
  const startList = []; // [{ id, order, isOrphan }]
  const queue = [];
  let head = 0;

  function seedStart(id, order, isOrphan = false) {
    rankOf.set(id, 0);
    ownerOf.set(id, id);
    startList.push({ id, order, isOrphan });
    queue.push(id);
  }

  function runBfs() {
    while (head < queue.length) {
      const current = queue[head++];
      const currentRank = rankOf.get(current);
      const currentOwner = ownerOf.get(current);
      for (const child of children.get(current) || []) {
        if (rankOf.has(child)) continue; // FIFO: first claimant (shortest, earliest start) wins
        rankOf.set(child, currentRank + 1);
        ownerOf.set(child, currentOwner);
        queue.push(child);
      }
    }
  }

  // Seed primary starts in order so ties go to the earlier start.
  if (orderedStarts.length > 0) {
    orderedStarts.forEach((s) => seedStart(s.id, s.order, false));
    runBfs();
  } else {
    // No primary starts provided — fall back to all zero-in-degree nodes.
    let order = 0;
    for (const [id, deg] of inDegree) {
      if (deg === 0) seedStart(id, order++, false);
    }
    runBfs();
  }

  // Orphan pass: each unreached zero-in-degree node becomes its own column.
  let nextOrder = startList.length;
  for (const [id, deg] of inDegree) {
    if (rankOf.has(id)) continue;
    if (deg !== 0) continue;
    seedStart(id, nextOrder++, true);
  }
  runBfs();

  // Cycle stragglers (inside disconnected SCCs with no zero-in-degree node).
  for (const id of nodeIds) {
    if (rankOf.has(id)) continue;
    seedStart(id, nextOrder++, true);
  }
  runBfs();

  // Rows: longest path from the column's start over in-column forward links.
  // The forward links form a DAG (back edges are gone), so a topological pass
  // gives each node one more than its deepest in-column parent.
  const isStart = new Set(startList.map((s) => s.id));
  const colChildren = new Map();
  const colInDegree = new Map();
  for (const id of nodeIds) {
    colChildren.set(id, []);
    colInDegree.set(id, 0);
  }
  for (const [u, kids] of children) {
    for (const v of kids) {
      if (isStart.has(v) || ownerOf.get(u) !== ownerOf.get(v)) continue;
      colChildren.get(u).push(v);
      colInDegree.set(v, colInDegree.get(v) + 1);
    }
  }
  const depth = new Map();
  const ready = [];
  for (const id of nodeIds) {
    if (colInDegree.get(id) === 0) {
      depth.set(id, 0);
      ready.push(id);
    }
  }
  for (let i = 0; i < ready.length; i++) {
    const u = ready[i];
    for (const v of colChildren.get(u)) {
      depth.set(v, Math.max(depth.get(v) || 0, depth.get(u) + 1));
      colInDegree.set(v, colInDegree.get(v) - 1);
      if (colInDegree.get(v) === 0) ready.push(v);
    }
  }
  for (const id of rankOf.keys()) {
    if (depth.has(id)) rankOf.set(id, depth.get(id));
  }

  // Apply outputs to nodes.
  for (const [id, rank] of rankOf) {
    const node = nodeById.get(id);
    if (!node) continue;
    node.layoutRank = rank;
    node.subgraphOwner = ownerOf.get(id);
  }
  const orphanRoots = new Set();
  for (const s of startList) {
    const node = nodeById.get(s.id);
    if (!node) continue;
    node.startOrder = s.order;
    if (s.isOrphan) {
      node.isOrphanRoot = true;
      orphanRoots.add(s.id);
    } else {
      node.isStartNode = true;
    }
  }
  for (const [id, owner] of ownerOf) {
    const node = nodeById.get(id);
    if (node && orphanRoots.has(owner)) node.unreachable = true;
  }
}

/**
 * Find back-edges (edges that close a cycle) with a depth-first walk.
 *
 * The walk matches classifyEdges() in src/layout/index.js, so the builders
 * and the layout agree on which link in a cycle points back: it starts from
 * `roots` (the start nodes, in column order), then nodes with no incoming
 * links, then every other node, sorted by id, and visits children in id
 * order. Edges into a root aren't walked: a link to a start never shapes rows.
 * The result doesn't depend on node or edge order.
 * Returns a Set of "source|target" keys for back-edges.
 */
function findBackEdges(edges, nodeIds, roots = []) {
  const rootSet = new Set(roots);
  const adj = new Map();
  for (const id of nodeIds) adj.set(id, new Set());
  for (const e of edges) {
    if (adj.has(e.source) && adj.has(e.target) && e.source !== e.target && !rootSet.has(e.target)) {
      adj.get(e.source).add(e.target);
    }
  }
  const sortedAdj = new Map([...adj].map(([id, kids]) => [id, [...kids].sort()]));

  const inDegree = new Map([...nodeIds].map((id) => [id, 0]));
  for (const kids of sortedAdj.values()) for (const v of kids) inDegree.set(v, inDegree.get(v) + 1);
  const sortedIds = [...nodeIds].sort();
  const order = [...new Set([...roots, ...sortedIds.filter((id) => inDegree.get(id) === 0), ...sortedIds])];

  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map();
  for (const id of nodeIds) color.set(id, WHITE);
  const backEdges = new Set();

  // Iterative so deep graphs can't overflow the stack.
  for (const root of order) {
    if (color.get(root) !== WHITE) continue;
    const stack = [[root, 0]];
    color.set(root, GRAY);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const u = top[0];
      const kids = sortedAdj.get(u);
      if (top[1] >= kids.length) {
        color.set(u, BLACK);
        stack.pop();
        continue;
      }
      const v = kids[top[1]++];
      if (color.get(v) === GRAY) {
        backEdges.add(`${u}|${v}`);
      } else if (color.get(v) === WHITE) {
        color.set(v, GRAY);
        stack.push([v, 0]);
      }
    }
  }

  return backEdges;
}

/**
 * Rows follow forward links on maps whose rows come from visit order
 * (scenario and recorded maps): a page a forward link reaches is moved down
 * to at least one row below the page linking to it. Rows only ever move
 * down. Visit order alone can put a page above or beside a page that links
 * on to it, when it was visited first.
 *
 * Forward links are the ones the layout draws as journey links
 * (classifyEdges: not back links, global navigation, tab links or links into
 * a start). Two pages that link to each other and share a row keep it,
 * because scenario maps put tab siblings side by side on purpose. If another
 * link moves one of them down, the pair is no longer on one row, and the
 * link between them is treated like any other forward link.
 *
 * @param {Array} nodes - graph nodes, mutated in place (layoutRank)
 * @param {Array} edges - graph edges
 * @returns {number} how many pages moved
 */
function rowsFollowForwardLinks(nodes, edges) {
  const { classifyEdges } = require("./layout");
  const ids = new Set(nodes.map((n) => n.id));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const visible = edges.filter((e) => ids.has(e.source) && ids.has(e.target));
  const { classes } = classifyEdges({ nodes, edges: visible });
  const linked = new Set(visible.map((e) => `${e.source}\u0000${e.target}`));
  const moved = new Set();
  // One pass in topological order (forward links form no cycles). Siblings
  // are decided by the rows at the start of the pass, so a pair that a pass
  // splits up is treated as an ordinary link in the next one. Rows only move
  // down, so this settles.
  const pass = () => {
    const down = new Map();
    const inDegree = new Map(nodes.map((n) => [n.id, 0]));
    const seen = new Set();
    visible.forEach((e, i) => {
      if (classes[i] !== "forward") return;
      const s = byId.get(e.source), t = byId.get(e.target);
      if (s.layoutRank == null || t.layoutRank == null) return;
      // Siblings: linked both ways and on the same row.
      if (linked.has(`${e.target}\u0000${e.source}`) && s.layoutRank === t.layoutRank) return;
      const key = `${e.source}\u0000${e.target}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (!down.has(e.source)) down.set(e.source, []);
      down.get(e.source).push(e.target);
      inDegree.set(e.target, inDegree.get(e.target) + 1);
    });
    let changed = false;
    const queue = [...inDegree].filter(([, d]) => d === 0).map(([id]) => id).sort();
    while (queue.length) {
      const u = queue.shift();
      for (const v of down.get(u) || []) {
        const below = byId.get(u).layoutRank + 1;
        if (byId.get(v).layoutRank < below) {
          byId.get(v).layoutRank = below;
          moved.add(v);
          changed = true;
        }
        inDegree.set(v, inDegree.get(v) - 1);
        if (inDegree.get(v) === 0) queue.push(v);
      }
    }
    return changed;
  };
  for (let i = 0; i <= nodes.length && pass(); i++);
  return moved.size;
}

module.exports = { assignSubgraphLayout, rowsFollowForwardLinks };
