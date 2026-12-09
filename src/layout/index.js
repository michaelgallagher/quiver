/**
 * Quiver map layout.
 *
 * One place that decides where every node goes. The viewer calls it in the
 * browser (as window.QuiverLayout, loaded from layout.js next to viewer.js)
 * and the tests and layout report call it in Node. See
 * docs/plans/reliability-and-layout.md, Phase 2.
 *
 * layout(graph, options) is a pure function of its inputs: it doesn't touch
 * the DOM or the graph it's given.
 *
 * Returns:
 *   nodes: { [id]: { ...node, x, y, width, height } }  — x/y is the CENTRE
 *   edges: [{ ...edge, source, target, points }]       — what to draw
 *   graph: the dagre graph used for the base layout
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("dagre"));
  } else {
    root.QuiverLayout = factory(root.dagre);
  }
})(typeof self !== "undefined" ? self : this, function (dagre) {
  "use strict";

  // Node sizing constants
  const NODE_WIDTH = 140;
  const LABEL_AREA = 32;
  const IMG_PAD = 3;

  const DEFAULT_OPTIONS = {
    // Card sizing
    hasScreenshots: false,
    hideScreenshots: false,
    thumbnailMode: false,
    viewport: { width: 375, height: 812 },
    // Viewer filters
    hiddenNodes: [],
    hubFilter: "",
    searchTerm: "",
    showGlobalNav: false,
    provenanceFilter: "",
    // Positions the user dragged, keyed by node id ({ x, y } centre)
    manualPositions: {},
    // Keep positions fixed when filters change (see layout())
    stable: false,
    cache: null,
  };

  // Returns { w, h } for a node. Every card in a map is the same size: with
  // screenshots, the image area has the viewport's shape (a device screen), and
  // the viewer crops taller screenshots to the top of the page. The node is
  // unused but kept so callers can size per node if that ever changes.
  function getNodeDims(node, options) {
    const opts = { ...DEFAULT_OPTIONS, ...(options || {}) };
    const w = NODE_WIDTH;
    if (!opts.hasScreenshots || opts.hideScreenshots) {
      return { w, h: 56 };
    }
    if (opts.thumbnailMode) {
      return { w, h: 90 + LABEL_AREA + IMG_PAD };
    }
    const imgH = Math.round((w - IMG_PAD * 2) * cardRatio(opts));
    return { w, h: imgH + LABEL_AREA + IMG_PAD };
  }

  // Height-to-width ratio of a card's screenshot area: the viewport's.
  function cardRatio(options) {
    const vp = (options && options.viewport) || DEFAULT_OPTIONS.viewport;
    return (vp.height || 812) / (vp.width || 375);
  }

  // Gaps between cards. Full screenshot cards are tall and carry a border and
  // shadow, so they get more room than label-only cards or thumbnails.
  function getSpacing(options) {
    const opts = { ...DEFAULT_OPTIONS, ...(options || {}) };
    const screens = opts.hasScreenshots && !opts.hideScreenshots && !opts.thumbnailMode;
    return screens
      ? { node: 32, rank: 70, column: 80 }
      : { node: 15, rank: 50, column: 60 };
  }

  // Returns the point on the border of a rectangle (cx, cy, w, h) that lies
  // on the straight line towards (targetX, targetY).
  function getEdgePoint(cx, cy, w, h, targetX, targetY) {
    const dx = targetX - cx;
    const dy = targetY - cy;
    const hw = w / 2;
    const hh = h / 2;
    if (dx === 0 && dy === 0) return { x: cx, y: cy };
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    if (absDx * hh > absDy * hw) {
      const sign = dx > 0 ? 1 : -1;
      return { x: cx + sign * hw, y: cy + (dy * hw) / absDx };
    } else {
      const sign = dy > 0 ? 1 : -1;
      return { x: cx + (dx * hh) / absDy, y: cy + sign * hh };
    }
  }

  // Straight border-to-border line between two laid-out nodes.
  function straightEdge(nodes, sourceId, targetId) {
    const s = nodes[sourceId];
    const t = nodes[targetId];
    if (!s || !t) return [{ x: 0, y: 0 }, { x: 0, y: 0 }];
    return [
      getEdgePoint(s.x, s.y, s.width, s.height, t.x, t.y),
      getEdgePoint(t.x, t.y, t.width, t.height, s.x, s.y),
    ];
  }

  // Points for a drawn edge. Forward links that point down run as elbow
  // (orthogonal) lines through the gaps between cards: down from the bottom
  // of the source, across, and down into the top of the target. A link that
  // skips rows drops into the gap below its source, runs down the gap beside
  // its target, and crosses over in the gap above it, so it doesn't run
  // through the cards in between. A forward link between two cards on the same
  // row goes over the top, through the gap above the row. Every other link is
  // a straight line.
  function routeEdge(nodes, edge, spacing) {
    const s = nodes[edge.source];
    const t = nodes[edge.target];
    if (!s || !t) return [{ x: 0, y: 0 }, { x: 0, y: 0 }];
    const sBottom = s.y + s.height / 2;
    const tTop = t.y - t.height / 2;
    if (edge.edgeClass !== "forward") return straightEdge(nodes, edge.source, edge.target);
    // Two cards on the same row: over the top, through the gap above the row.
    const sTop = s.y - s.height / 2;
    if (Math.abs(sTop - tTop) < 1 && Math.abs(s.x - t.x) >= 0.5) {
      const overY = Math.min(sTop, tTop) - spacing.rank / 2;
      return [
        { x: s.x, y: sTop }, { x: s.x, y: overY },
        { x: t.x, y: overY }, { x: t.x, y: tTop },
      ];
    }
    if (tTop - sBottom < 1) return straightEdge(nodes, edge.source, edge.target);
    const aligned = Math.abs(s.x - t.x) < 0.5;
    if (tTop - sBottom <= spacing.rank + 1) {
      if (aligned) return [{ x: s.x, y: sBottom }, { x: s.x, y: tTop }];
      const midY = sBottom + (tTop - sBottom) / 2;
      return [
        { x: s.x, y: sBottom }, { x: s.x, y: midY },
        { x: t.x, y: midY }, { x: t.x, y: tTop },
      ];
    }
    const side = t.x < s.x ? 1 : -1;
    const channelX = t.x + side * (t.width / 2 + spacing.node / 2);
    const belowSource = sBottom + spacing.rank / 2;
    const aboveTarget = tTop - spacing.rank / 2;
    return [
      { x: s.x, y: sBottom }, { x: s.x, y: belowSource },
      { x: channelX, y: belowSource }, { x: channelX, y: aboveTarget },
      { x: t.x, y: aboveTarget }, { x: t.x, y: tTop },
    ];
  }

  // Where to put an edge's label. On an elbow line, the corner above its
  // target, so labels of links that share a line from one parent sit over
  // their own cards instead of piling up. On a straight line, the middle.
  function labelPoint(points) {
    if (!points || points.length === 0) return { x: 0, y: 0 };
    if (points.length > 2) return points[points.length - 2];
    const a = points[0], b = points[points.length - 1];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  /**
   * Classify every edge from the graph alone (no positions):
   *
   *   forward       part of a journey: shapes the layout
   *   back          closes a cycle, or returns to a column's own start
   *   cross-column  a journey link from one column into another
   *   lateral       between tab siblings (type "tab")
   *   global        type "nav", or marked isGlobalNav (header, footer, tab bar)
   *   ignored       a self-loop, or an end that isn't a node
   *
   * Rules, in order: type and isGlobalNav first. A link into a start node
   * (a column root) is forward only when it comes from an earlier start
   * (a hub above its branches); otherwise it's cross-column when the two
   * ends are in different columns, else back. The rest are walked
   * depth-first from the start nodes (startOrder, then zero-in-degree nodes,
   * then every other node, each group in id order, children in id order);
   * an edge that reaches a node still on the stack is back. A forward edge
   * whose ends have different subgraphOwner values is cross-column, unless
   * it lands on a start node (the hub case above), which stays forward.
   *
   * Returns { classes, primaryParent }: classes[i] is the class of
   * graph.edges[i] (parallel edges share a class), and primaryParent maps a
   * node id to its parent in the depth-first walk.
   */
  function classifyEdges(graph) {
    const ids = new Set(graph.nodes.map((n) => n.id));
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const startRank = (id) => {
      const n = byId.get(id);
      return n && n.isStartNode ? (n.startOrder ?? Infinity) : null;
    };
    const ownerOf = (id) => {
      const n = byId.get(id);
      return n ? n.subgraphOwner : undefined;
    };
    const differentColumns = (e) => {
      const a = ownerOf(e.source);
      const b = ownerOf(e.target);
      return a !== undefined && b !== undefined && a !== b;
    };
    const key = (e) => e.source + "\u0000" + e.target;

    const classes = new Array(graph.edges.length);
    const adj = new Map([...ids].map((id) => [id, []]));
    const walked = new Set();
    graph.edges.forEach((e, i) => {
      if (!ids.has(e.source) || !ids.has(e.target) || e.source === e.target) {
        classes[i] = "ignored";
      } else if (e.type === "tab") {
        classes[i] = "lateral";
      } else if (e.type === "nav" || e.isGlobalNav) {
        classes[i] = "global";
      } else {
        const target = startRank(e.target);
        const source = startRank(e.source);
        if (target !== null && !(source !== null && source < target)) {
          classes[i] = differentColumns(e) ? "cross-column" : "back";
        } else {
          classes[i] = null; // decided by the walk
          if (!walked.has(key(e))) {
            walked.add(key(e));
            adj.get(e.source).push(e.target);
          }
        }
      }
    });
    for (const list of adj.values()) list.sort();

    const inDegree = new Map([...ids].map((id) => [id, 0]));
    for (const list of adj.values()) for (const t of list) inDegree.set(t, inDegree.get(t) + 1);
    const starts = graph.nodes
      .filter((n) => n.isStartNode)
      .sort((a, b) => (a.startOrder ?? Infinity) - (b.startOrder ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((n) => n.id);
    const roots = [...ids].filter((id) => inDegree.get(id) === 0).sort();
    const order = [...new Set([...starts, ...roots, ...[...ids].sort()])];

    const WHITE = 0, GRAY = 1, BLACK = 2;
    const color = new Map([...ids].map((id) => [id, WHITE]));
    const back = new Set();
    const primaryParent = new Map();
    // Iterative depth-first walk so deep graphs can't overflow the stack.
    for (const root of order) {
      if (color.get(root) !== WHITE) continue;
      const stack = [[root, 0]];
      color.set(root, GRAY);
      while (stack.length) {
        const top = stack[stack.length - 1];
        const u = top[0];
        const children = adj.get(u);
        if (top[1] >= children.length) {
          color.set(u, BLACK);
          stack.pop();
          continue;
        }
        const v = children[top[1]++];
        if (color.get(v) === GRAY) {
          back.add(u + "\u0000" + v);
        } else if (color.get(v) === WHITE) {
          primaryParent.set(v, u);
          color.set(v, GRAY);
          stack.push([v, 0]);
        }
      }
    }

    graph.edges.forEach((e, i) => {
      if (classes[i] !== null) return;
      if (back.has(key(e))) classes[i] = "back";
      // A hub linking down to a later start is forward even though the
      // two are column roots of different columns.
      else if (startRank(e.target) !== null) classes[i] = "forward";
      else classes[i] = differentColumns(e) ? "cross-column" : "forward";
    });
    return { classes, primaryParent };
  }

  // Dagre's result depends on the order nodes and edges are added, so they
  // go in a fixed order that doesn't depend on the arrays' order (plan Phase
  // 3.10): nodes by visit order, then id; edges grouped by source in that
  // order, each source keeping its own link order (the order of links on a
  // page is real information, and sibling order follows it).
  const byIdOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  function canonicalNodes(nodes) {
    return [...nodes].sort((a, b) =>
      (a.visitOrder ?? Infinity) - (b.visitOrder ?? Infinity) || byIdOrder(a.id, b.id));
  }
  function canonicalEdges(edges, nodes) {
    const index = new Map(canonicalNodes(nodes).map((n, i) => [n.id, i]));
    return edges
      .map((e, i) => ({ e, i }))
      .sort((a, b) =>
        (index.get(a.e.source) ?? Infinity) - (index.get(b.e.source) ?? Infinity)
        || byIdOrder(a.e.source, b.e.source)
        || a.i - b.i);
  }

  // Wrap columns, already placed left to right on one band, into several
  // bands stacked top to bottom. Columns keep their order and fill each band
  // left to right. The number of bands is the one whose overall shape is
  // closest to BAND_TARGET_ASPECT (width / height). Only x and y change.
  const BAND_TARGET_ASPECT = 1.6;
  function bandsFor(placed, bandCount, columnGap) {
    const total = placed[placed.length - 1].right - placed[0].left;
    const limit = Math.max(total / bandCount, ...placed.map(p => p.right - p.left));
    const bands = [[]];
    let width = 0;
    placed.forEach(p => {
      const w = p.right - p.left;
      const band = bands[bands.length - 1];
      if (band.length > 0 && width + columnGap + w > limit + 1) {
        bands.push([p]);
        width = w;
      } else {
        band.push(p);
        width += (band.length > 1 ? columnGap : 0) + w;
      }
    });
    return bands;
  }
  function wrapColumnsIntoBands(layoutNodes, placed, columnGap, bandGap) {
    if (placed.length < 2) return;
    const extent = (p) => {
      let top = Infinity, bottom = -Infinity;
      p.ids.forEach(id => {
        const n = layoutNodes[id];
        top = Math.min(top, n.y - n.height / 2);
        bottom = Math.max(bottom, n.y + n.height / 2);
      });
      return { top, bottom };
    };
    placed.forEach(p => Object.assign(p, extent(p)));
    const top0 = Math.min(...placed.map(p => p.top));
    const shape = (bands) => {
      const width = Math.max(...bands.map(b => b[b.length - 1].right - b[0].left));
      const height = bands.reduce((sum, b) => sum + Math.max(...b.map(p => p.bottom)) - top0, 0)
        + bandGap * (bands.length - 1);
      return width / height;
    };
    let best = null;
    for (let count = 1; count <= placed.length; count++) {
      const bands = bandsFor(placed, count, columnGap);
      const score = Math.abs(Math.log(shape(bands) / BAND_TARGET_ASPECT));
      if (!best || score < best.score - 1e-9) best = { bands, score };
      if (bands.length === placed.length) break;
    }
    let bandTop = top0;
    best.bands.forEach(band => {
      const dx = placed[0].left - band[0].left;
      const dy = bandTop - top0;
      band.forEach(p => p.ids.forEach(id => {
        layoutNodes[id].x += dx;
        layoutNodes[id].y += dy;
      }));
      bandTop += Math.max(...band.map(p => p.bottom)) - top0 + bandGap;
    });
  }

  // The shelf for screens no start screen reaches: a labelled box around
  // those cards. `ids` are the shelf's nodes; only those in `nodes` count.
  const SHELF_LABEL = "Not reachable from a start screen";
  const SHELF_PAD = 20;
  const SHELF_LABEL_SPACE = 28;
  function shelfRegions(nodes, ids) {
    const shown = (ids || []).filter((id) => nodes[id]);
    if (shown.length === 0) return [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of shown) {
      const n = nodes[id];
      minX = Math.min(minX, n.x - n.width / 2);
      maxX = Math.max(maxX, n.x + n.width / 2);
      minY = Math.min(minY, n.y - n.height / 2);
      maxY = Math.max(maxY, n.y + n.height / 2);
    }
    return [{
      kind: "unreachable",
      label: SHELF_LABEL,
      ids: shown,
      x: minX - SHELF_PAD,
      y: minY - SHELF_PAD - SHELF_LABEL_SPACE,
      width: maxX - minX + 2 * SHELF_PAD,
      height: maxY - minY + 2 * SHELF_PAD + SHELF_LABEL_SPACE,
    }];
  }

  /**
   * Lay out the graph.
   *
   * With options.stable, positions come from a layout of the WHOLE graph
   * (no search, hub, provenance, global-nav or hidden-node filters), and the
   * filters only decide which nodes and edges are returned. Filtering then
   * never moves the nodes that stay on screen. Pass options.cache (any
   * object, kept between calls) to reuse the whole-graph layout while the
   * graph, card sizes and manual positions are unchanged.
   *
   * Without options.stable, the filtered graph is laid out on its own, which
   * closes the gaps left by filtered-out nodes.
   */
  function layout(graph, options) {
    const opts = { ...DEFAULT_OPTIONS, ...(options || {}) };
    if (!opts.stable) return layoutCore(graph, opts);

    const unfiltered = {
      ...opts,
      hiddenNodes: [],
      hubFilter: "",
      searchTerm: "",
      showGlobalNav: false,
      provenanceFilter: "",
    };
    const cache = opts.cache || null;
    const key = JSON.stringify([
      opts.hasScreenshots,
      opts.hideScreenshots,
      opts.thumbnailMode,
      opts.viewport,
      opts.manualPositions,
    ]);
    let base = cache && cache.graph === graph && cache.key === key ? cache.base : null;
    if (!base) {
      base = layoutCore(graph, unfiltered);
      if (cache) {
        cache.graph = graph;
        cache.key = key;
        cache.base = base;
      }
    }

    const hidden = opts.hiddenNodes instanceof Set ? opts.hiddenNodes.size : (opts.hiddenNodes || []).length;
    const filtered = hidden > 0 || opts.hubFilter || opts.searchTerm || opts.showGlobalNav || opts.provenanceFilter;
    // The filtered run decides what's drawn; the whole-graph run decides where.
    const shown = filtered ? layoutCore(graph, opts) : base;

    // Copies, so callers (the viewer's drag handling) can't change the cache.
    const nodes = {};
    for (const id of Object.keys(shown.nodes)) {
      const at = base.nodes[id] || shown.nodes[id];
      nodes[id] = { ...shown.nodes[id], x: at.x, y: at.y };
    }
    const spacing = getSpacing(opts);
    const edges = shown.edges.map((e) => ({ ...e, points: routeEdge(nodes, e, spacing) }));
    return { nodes, edges, graph: shown.graph, regions: shelfRegions(nodes, base.shelf) };
  }

  function layoutCore(graph, options) {
    const opts = { ...DEFAULT_OPTIONS, ...(options || {}) };
    const hiddenNodes = opts.hiddenNodes instanceof Set ? opts.hiddenNodes : new Set(opts.hiddenNodes || []);
    const hubFilter = opts.hubFilter || "";
    const searchTerm = (opts.searchTerm || "").toLowerCase();
    const showGlobalNav = Boolean(opts.showGlobalNav);
    const provenanceFilter = opts.provenanceFilter || "";
    const manualPositions = opts.manualPositions || {};
    const getNodeDimsFor = (node) => getNodeDims(node, opts);
    const spacing = getSpacing(opts);

    let layoutNodes = {};
    let layoutEdges = [];
    const shelf = []; // ids of nodes on the unreachable shelf
    const computeStraightEdge = (sourceId, targetId) => straightEdge(layoutNodes, sourceId, targetId);

    const g = new dagre.graphlib.Graph();
    g.setGraph({
      rankdir: 'TB',
      nodesep: spacing.node,
      ranksep: spacing.rank,
      edgesep: 8,
      marginx: 30,
      marginy: 30,
      align: 'UL',
    });
    g.setDefaultEdgeLabel(() => ({}));

    const filteredNodes = graph.nodes.filter(n => {
      if (hiddenNodes.has(n.id)) return false;
      if (hubFilter && n.hub !== hubFilter) return false;
      if (searchTerm && !n.label.toLowerCase().includes(searchTerm) && !n.urlPath.toLowerCase().includes(searchTerm)) return false;
      return true;
    });

    const filteredNodeIds = new Set(filteredNodes.map(n => n.id));

    canonicalNodes(filteredNodes).forEach(node => {
      const { w, h } = getNodeDimsFor(node);
      g.setNode(node.id, { width: w, height: h, ...node });
    });

    // Identify start nodes and collect their IDs for layout pinning
    const startNodes = filteredNodes.filter(n => n.isStartNode);
    const startNodeIds = new Set(startNodes.map(n => n.id));

    // Build rank and visit-order lookups for visit-driven layout
    const nodeRank = {};
    const nodeVisitOrder = {};
    const hasRanks = filteredNodes.some(n => n.layoutRank !== undefined);
    if (hasRanks) {
      filteredNodes.forEach(n => {
        if (n.layoutRank !== undefined) nodeRank[n.id] = n.layoutRank;
        if (n.visitOrder !== undefined) nodeVisitOrder[n.id] = n.visitOrder;
      });
    }
    const hasVisitOrder = Object.keys(nodeVisitOrder).length > 0;

    // Separate nav edges and incoming-to-start edges from dagre-layoutable edges
    const navEdges = [];
    const incomingToStartEdges = [];
    const lateralEdges = []; // within-rank edges (tab siblings) — rendered but not laid out
    const backwardEdges = []; // higher rank → lower rank — rendered but not laid out
    const filteredEdges = graph.edges.filter(e => {
      if (!filteredNodeIds.has(e.source) || !filteredNodeIds.has(e.target)) return false;
      // Global nav filter: hide global nav edges unless toggled on
      if (e.isGlobalNav && !showGlobalNav) return false;
      // Provenance filter
      if (provenanceFilter && e.provenance && e.provenance !== provenanceFilter) return false;
      if (e.type === 'nav') { navEdges.push(e); return false; }

      // When layout ranks are available, only include forward edges in dagre
      if (hasRanks && nodeRank[e.source] !== undefined && nodeRank[e.target] !== undefined) {
        if (nodeRank[e.source] === nodeRank[e.target]) {
          lateralEdges.push(e);
          return false;
        }
        if (nodeRank[e.source] > nodeRank[e.target]) {
          backwardEdges.push(e);
          return false;
        }
      }

      // Exclude incoming edges to start nodes from dagre so they stay at top rank.
      if (startNodeIds.size >= 1 && startNodeIds.has(e.target) && !startNodeIds.has(e.source)) {
        incomingToStartEdges.push(e);
        return false;
      }
      return true;
    });

    const edgeIndex = new Map(filteredEdges.map((e, i) => [e, i]));
    canonicalEdges(filteredEdges, filteredNodes).forEach(({ e: edge }) => {
      g.setEdge(edge.source, edge.target, { ...edge, id: 'edge-' + edgeIndex.get(edge) });
    });

    // Add virtual root to pin start nodes to the top rank.
    const virtualRootId = '__virtual_root__';
    if (startNodes.length >= 1) {
      g.setNode(virtualRootId, { width: 0, height: 0 });
      startNodes.forEach(n => {
        g.setEdge(virtualRootId, n.id, { weight: 2, minlen: 1 });
      });
    }

    dagre.layout(g);

    layoutNodes = {};
    g.nodes().forEach(id => {
      if (id === virtualRootId) return;
      layoutNodes[id] = g.node(id);
    });

    // Top-align nodes within each dagre rank.
    // Dagre centers nodes on the rank's y-line, which misaligns nodes of different heights.
    // Group by dagre rank (approximate y center) and shift each node so its top edge aligns.
    if (!hasRanks) {
      const RANK_TOLERANCE = 5; // nodes within 5px of same y are in same rank
      const rankGroups = {};
      Object.values(layoutNodes).forEach(n => {
        const roundedY = Math.round(n.y / RANK_TOLERANCE) * RANK_TOLERANCE;
        if (!rankGroups[roundedY]) rankGroups[roundedY] = [];
        rankGroups[roundedY].push(n);
      });
      Object.values(rankGroups).forEach(group => {
        if (group.length < 2) return;
        // Find the topmost top-edge in this rank
        const minTop = Math.min(...group.map(n => n.y - n.height / 2));
        group.forEach(n => {
          n.y = minTop + n.height / 2;
        });
      });
    }

    // When rank data is available, compute the full grid layout ourselves
    // instead of relying on dagre's X positions (which were computed for
    // dagre's own rank structure, not ours).
    if (hasRanks) {
      const RANK_GAP = spacing.rank;
      const HORIZ_GAP = spacing.node;
      const MARGIN_X = 30;

      // Compute Y positions: stack ranks top-to-bottom. `rowOf` gives each
      // node's display row; it's the rank, except for cards wrapped into a
      // grid under their parent (below), which take the rows beneath it.
      const stackRows = (rowOf) => {
        const buckets = {};
        Object.keys(layoutNodes).forEach(id => {
          const r = rowOf(id);
          if (r === undefined) return;
          (buckets[r] = buckets[r] || []).push(id);
        });
        let currentTop = 30;
        Object.keys(buckets).map(Number).sort((a, b) => a - b).forEach(r => {
          const ids = buckets[r];
          const maxH = Math.max(...ids.map(id => layoutNodes[id].height));
          ids.forEach(id => {
            layoutNodes[id].y = currentTop + layoutNodes[id].height / 2;
          });
          currentTop += maxH + RANK_GAP;
        });
      };
      stackRows(id => nodeRank[id]);

      // Compute X positions.
      // When subgraph ownership is available (native-mobile pipeline), pack
      // each subgraph into its own column: columns sit left-to-right in
      // startOrder, and each column is a tidy tree (below). Otherwise keep
      // dagre's X positions.
      const hasOwners = filteredNodes.some(n => n.subgraphOwner !== undefined);
      const COLUMN_GAP = spacing.column;

      if (hasOwners) {
        // Group nodes by (owner, rank).
        // Nodes without a layoutRank get placed in a catch-all "overflow"
        // column at the end of the canvas — previously they were silently
        // skipped, which hid any BFS-discovered web-page children whose
        // layout metadata the splice failed to populate. The overflow column
        // ensures those nodes are still visible so the bug is loud, not
        // silent.
        const columnsByOwner = {};
        const overflowIds = [];
        filteredNodes.forEach(n => {
          if (!layoutNodes[n.id]) return;
          const rank = nodeRank[n.id];
          if (rank === undefined) {
            overflowIds.push(n.id);
            return;
          }
          const owner = n.subgraphOwner || n.id;
          if (!columnsByOwner[owner]) {
            const ownerNode = filteredNodes.find(x => x.id === owner);
            columnsByOwner[owner] = {
              owner,
              order: ownerNode && ownerNode.startOrder !== undefined ? ownerNode.startOrder : Infinity,
              rankIds: {},
            };
          }
          if (!columnsByOwner[owner].rankIds[rank]) columnsByOwner[owner].rankIds[rank] = [];
          columnsByOwner[owner].rankIds[rank].push(n.id);
        });
        if (overflowIds.length > 0 && typeof console !== 'undefined') {
          console.warn('[flow-map] ' + overflowIds.length + ' node(s) lack layoutRank/subgraphOwner and were placed in an overflow column:', overflowIds.slice(0, 5));
        }

        const columns = Object.values(columnsByOwner).sort((a, b) => a.order - b.order);

        // Each column is drawn as a tidy tree (plan Phase 3.2). Every node
        // hangs under one primary parent: an in-column parent on the row
        // directly above (with longest-path rows there always is one), ties
        // broken by visit order, then by source order. The first child
        // continues the line straight down and the other children branch to
        // the right. Subtrees are packed by their outlines row by row
        // (Reingold–Tilford style), so a wide branch deep down doesn't push
        // its siblings' upper rows apart. Other parents still get their edges.
        const WRAP_LEAVES_OVER = 6;
        const ownerOf = {};
        filteredNodes.forEach(n => { ownerOf[n.id] = n.subgraphOwner || n.id; });
        const edgeOrder = {};
        const parentOf = {};
        graph.edges.forEach((e, i) => {
          if (e.type === 'nav' || e.isGlobalNav) return;
          const u = e.source, v = e.target;
          if (!layoutNodes[u] || !layoutNodes[v] || u === v) return;
          if (nodeRank[u] === undefined || nodeRank[v] === undefined) return;
          if (ownerOf[u] !== ownerOf[v] || startNodeIds.has(v)) return;
          if (nodeRank[u] !== nodeRank[v] - 1) return;
          const key = u + '\u0000' + v;
          if (edgeOrder[key] === undefined) edgeOrder[key] = i;
          const current = parentOf[v];
          const better = current === undefined
            || (nodeVisitOrder[u] ?? Infinity) < (nodeVisitOrder[current] ?? Infinity)
            || ((nodeVisitOrder[u] ?? Infinity) === (nodeVisitOrder[current] ?? Infinity)
              && i < edgeOrder[current + '\u0000' + v]);
          if (better) parentOf[v] = u;
        });
        const linksDown = {};
        graph.edges.forEach(e => {
          if (e.type === 'nav' || e.isGlobalNav) return;
          const u = e.source, v = e.target;
          if (!layoutNodes[u] || !layoutNodes[v] || u === v) return;
          if (ownerOf[u] !== ownerOf[v] || nodeRank[u] === undefined || nodeRank[v] === undefined) return;
          if (nodeRank[v] > nodeRank[u]) linksDown[u] = true;
        });
        const childrenOf = {};
        Object.keys(parentOf).forEach(v => {
          const u = parentOf[v];
          (childrenOf[u] = childrenOf[u] || []).push(v);
        });
        const siblingOrder = (u) => (a, b) =>
          (nodeVisitOrder[a] ?? Infinity) - (nodeVisitOrder[b] ?? Infinity)
          || edgeOrder[u + '\u0000' + a] - edgeOrder[u + '\u0000' + b];
        Object.keys(childrenOf).forEach(u => childrenOf[u].sort(siblingOrder(u)));
        // A page with no parent one row below its column's start (a section
        // page the start doesn't link to, plan Phase 3.9) hangs under the
        // start too, after its linked children, so a long list of them
        // wraps into a grid instead of one wide row.
        const adopted = {};
        Object.keys(layoutNodes).forEach(v => {
          const o = ownerOf[v];
          if (v === o || parentOf[v] !== undefined || !layoutNodes[o]) return;
          if (nodeRank[v] === undefined || nodeRank[o] === undefined || nodeRank[v] !== nodeRank[o] + 1) return;
          (adopted[o] = adopted[o] || []).push(v);
        });
        Object.keys(adopted).forEach(o => {
          adopted[o].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          adopted[o].forEach(v => { parentOf[v] = o; });
          childrenOf[o] = (childrenOf[o] || []).concat(adopted[o]);
        });

        // A contour maps display row -> [left, right], relative to the
        // subtree's anchor (the x centre of its root).
        const offsetOf = {}; // child -> x offset from its parent's centre
        // Long lists of leaf children wrap into a grid under their parent
        // (plan Phase 3.3) instead of making one very long row.
        const gridOf = {}; // parent -> { leaves, cols, cell, offset }
        const displayRow = {}; // wrapped card -> display row
        const rowOf = (id) => displayRow[id] ?? nodeRank[id];
        const packSide = (contours) => {
          // Place contours left to right, each as close as the ones before
          // allow. Returns the offsets and the merged contour.
          const offsets = [];
          const merged = {};
          contours.forEach((c, i) => {
            let shift = 0;
            if (i > 0) {
              shift = -Infinity;
              Object.keys(c).forEach(r => {
                if (merged[r]) shift = Math.max(shift, merged[r][1] + HORIZ_GAP - c[r][0]);
              });
              if (shift === -Infinity) {
                // No shared rows: sit just right of everything so far.
                const right = Math.max(...Object.values(merged).map(m => m[1]));
                const left = Math.min(...Object.values(c).map(m => m[0]));
                shift = right + HORIZ_GAP - left;
              }
              shift = Math.max(shift, offsets[i - 1]);
            }
            offsets.push(shift);
            Object.keys(c).forEach(r => {
              const l = c[r][0] + shift, rt = c[r][1] + shift;
              merged[r] = merged[r] ? [Math.min(merged[r][0], l), Math.max(merged[r][1], rt)] : [l, rt];
            });
          });
          return { offsets, merged };
        };
        const contourOf = (id) => {
          const w = layoutNodes[id].width;
          const kids = childrenOf[id] || [];
          // A leaf has nothing below it in the tree and no link down to
          // another card in its column: wrapped into a grid further down,
          // such a link would point up.
          const leaves = kids.filter(k => !(childrenOf[k] || []).length && !linksDown[k]);
          const wrap = leaves.length > WRAP_LEAVES_OVER;
          // Items packed left to right: each non-leaf child's subtree and, when
          // wrapping, one grid holding all the leaves, at the first leaf's place.
          const items = [];
          kids.forEach(k => {
            if (wrap && leaves.includes(k)) {
              if (k === leaves[0]) items.push({ grid: true });
            } else {
              items.push({ id: k });
            }
          });
          const contours = items.map(item => {
            if (!item.grid) return contourOf(item.id);
            const cols = Math.max(3, Math.ceil(Math.sqrt(leaves.length)));
            const cell = Math.max(...leaves.map(k => layoutNodes[k].width));
            const c = {};
            leaves.forEach((k, i) => {
              const row = rowOf(id) + 1 + Math.floor(i / cols);
              displayRow[k] = row;
              const left = -cell / 2 + (i % cols) * (cell + HORIZ_GAP);
              c[row] = c[row] ? [c[row][0], left + cell] : [left, left + cell];
            });
            gridOf[id] = { leaves, cols, cell };
            return c;
          });
          const { offsets, merged } = packSide(contours);
          items.forEach((item, i) => {
            if (item.grid) gridOf[id].offset = offsets[i];
            else offsetOf[item.id] = offsets[i];
          });
          merged[rowOf(id)] = [-w / 2, w / 2];
          return merged;
        };
        const placeFrom = (id, x) => {
          layoutNodes[id].x = x;
          const grid = gridOf[id];
          (childrenOf[id] || []).forEach(k => {
            if (grid && grid.leaves.includes(k)) {
              const i = grid.leaves.indexOf(k);
              layoutNodes[k].x = x + grid.offset + (i % grid.cols) * (grid.cell + HORIZ_GAP);
              layoutNodes[k].wrapped = true;
            } else {
              placeFrom(k, x + offsetOf[k]);
            }
          });
        };

        // Columns rooted at a screen no start screen reaches go on a shelf
        // after the others (plan Phase 3.8), set apart by a wider gap so the
        // shelf's labelled box clears the last column.
        const byId = {};
        filteredNodes.forEach(n => { byId[n.id] = n; });
        const onShelf = (col) => Boolean(byId[col.owner] && byId[col.owner].unreachable);
        const mainColumns = columns.filter(col => !onShelf(col));
        const shelfColumns = columns.filter(onShelf);
        shelfColumns.forEach(col => shelf.push(...[].concat(...Object.values(col.rankIds))));

        let currentLeft = MARGIN_X;
        const placedColumns = []; // { col, ids, left, right } in placement order
        [...mainColumns, ...shelfColumns].forEach((col, colIndex) => {
          if (colIndex === mainColumns.length && colIndex > 0) currentLeft += 2 * SHELF_PAD;
          const ids = [].concat(...Object.values(col.rankIds));
          const roots = ids
            .filter(id => parentOf[id] === undefined)
            .sort((a, b) =>
              (a === col.owner ? -1 : b === col.owner ? 1 : 0)
              || nodeRank[a] - nodeRank[b]
              || (nodeVisitOrder[a] ?? Infinity) - (nodeVisitOrder[b] ?? Infinity)
              || (a < b ? -1 : a > b ? 1 : 0));
          const { offsets, merged } = packSide(roots.map(contourOf));
          const left = Math.min(...Object.values(merged).map(m => m[0]));
          const right = Math.max(...Object.values(merged).map(m => m[1]));
          roots.forEach((r, i) => placeFrom(r, currentLeft - left + offsets[i]));
          placedColumns.push({ col, ids, left: currentLeft, right: currentLeft + right - left });
          currentLeft += right - left + COLUMN_GAP;
        });
        if (Object.keys(displayRow).length > 0) stackRows(rowOf);

        // Section columns (static web maps, plan Phase 3.9) can run to dozens,
        // which makes one very long band. Wrap them into bands, in order, so
        // the whole map comes out about as wide as a screen's shape.
        const sectionMap = mainColumns.length > 1 && shelfColumns.length === 0 && overflowIds.length === 0
          && mainColumns.every(col => byId[col.owner] && byId[col.owner].section !== undefined);
        if (sectionMap) wrapColumnsIntoBands(layoutNodes, placedColumns, COLUMN_GAP, 2 * RANK_GAP);

        // Overflow column: pack unranked nodes into a rightmost column so
        // they stay visible. They keep whatever Y dagre assigned, so if a
        // handful slip through they still don't stack on top of each other.
        if (overflowIds.length > 0) {
          const colWidth = Math.max(
            ...overflowIds.map(id => layoutNodes[id].width),
            NODE_WIDTH,
          );
          const colCenterX = currentLeft + colWidth / 2;
          overflowIds.forEach(id => {
            const n = layoutNodes[id];
            n.x = colCenterX;
          });
        }
      } else {
        // No subgraph owners detected (e.g. iOS without tabs, or any prototype
        // whose graph-builder didn't assign owners). The previous behaviour
        // here was to centre every rank row at a single global X, which
        // collapsed the map into a vertical blob with no horizontal spread.
        //
        // Instead, keep dagre's computed X positions: dagre laid out the real
        // edges with rankdir: 'TB', so its X reflects tree structure (children
        // sit horizontally under their parents). We've already overwritten Y
        // above with our rank-based stacking, so the result is dagre's tree
        // shape projected onto our cleaner rank rows.
        //
        // See plans/roadmap.md WS2 Part A. Part B (generalised virtual
        // subgraph-owner inference) is the deeper improvement on top of this.
        //
        // Dagre's X was worked out for dagre's own rows, so two cards it put
        // on different rows can land on the same row of ours at the same X.
        // Keep dagre's left-to-right order within each row and push cards
        // right until they're a gap apart.
        const rows = {};
        Object.keys(layoutNodes).forEach(id => {
          const r = nodeRank[id];
          if (r !== undefined) (rows[r] = rows[r] || []).push(layoutNodes[id]);
        });
        Object.values(rows).forEach(row => {
          row.sort((a, b) =>
            a.x - b.x ||
            (a.visitOrder ?? Infinity) - (b.visitOrder ?? Infinity) ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          for (let i = 1; i < row.length; i++) {
            const prev = row[i - 1];
            const min = prev.x + prev.width / 2 + HORIZ_GAP + row[i].width / 2;
            if (row[i].x < min) row[i].x = min;
          }
        });
      }
    }

    // When the map builders already assigned rows (layoutRank) and columns
    // (subgraphOwner), the grid above is the layout: the per-start passes
    // below must not redo it. They used to run for every map with more than
    // one start node — which is every native map — recomputing columns with
    // different rules and letting dagre pick rows again, so the builders'
    // layout was thrown away. They now only run for maps without builder
    // columns, such as web maps started from several --from pages.
    const builderColumns = hasRanks && filteredNodes.some(n => n.subgraphOwner !== undefined);
    const perStartLayout = startNodes.length > 1 && !builderColumns;

    // Assign each node to its nearest start node's subgraph (multi-source BFS)
    const subgraphOf = {};
    if (perStartLayout) {
      // Build adjacency from ALL graph edges (not just dagre-filtered ones)
      // so that crawler-discovered edges don't change subgraph assignment
      const forwardAdj = {};
      const reverseAdj = {};
      graph.edges.forEach(e => {
        if (e.type === 'nav') return;
        if (!filteredNodeIds.has(e.source) || !filteredNodeIds.has(e.target)) return;
        if (!forwardAdj[e.source]) forwardAdj[e.source] = [];
        forwardAdj[e.source].push(e.target);
        if (!reverseAdj[e.target]) reverseAdj[e.target] = [];
        reverseAdj[e.target].push(e.source);
      });

      // Multi-source BFS: all start nodes enqueued at distance 0.
      // Processes level-by-level so each node is claimed by its nearest start node.
      const queue = [];
      [...startNodes]
        .sort((a, b) => (a.startOrder || 0) - (b.startOrder || 0))
        .forEach(n => {
          subgraphOf[n.id] = n.id;
          queue.push(n.id);
        });

      let head = 0;
      while (head < queue.length) {
        const current = queue[head++];
        const owner = subgraphOf[current];
        (forwardAdj[current] || []).forEach(t => {
          if (subgraphOf[t] === undefined) {
            subgraphOf[t] = owner;
            queue.push(t);
          }
        });
      }

      // Reverse-edge pass: assign orphan nodes that weren't reached by the
      // forward BFS. These are nodes that have edges pointing TO nodes in an
      // assigned subgraph (e.g. a warning screen that links to home) but no
      // forward path from any start node reaches them. We iteratively assign
      // orphans via their outgoing (forward) edges first, then incoming
      // (reverse) edges, until no more assignments can be made.
      let changed = true;
      while (changed) {
        changed = false;
        Object.keys(layoutNodes).forEach(nodeId => {
          if (subgraphOf[nodeId] !== undefined) return;
          // Try forward edges first: if this node points to an assigned node,
          // join that subgraph (the orphan feeds into that subgraph).
          const forwardTargets = forwardAdj[nodeId] || [];
          for (const t of forwardTargets) {
            if (subgraphOf[t] !== undefined) {
              subgraphOf[nodeId] = subgraphOf[t];
              changed = true;
              return;
            }
          }
          // Try reverse edges: if an assigned node points to this node,
          // join that subgraph.
          const reverseSources = reverseAdj[nodeId] || [];
          for (const s of reverseSources) {
            if (subgraphOf[s] !== undefined) {
              subgraphOf[nodeId] = subgraphOf[s];
              changed = true;
              return;
            }
          }
        });
      }
    }

    // When multiple start nodes exist, re-layout each subgraph independently
    // with dagre and place them side by side in startOrder. The full-graph
    // dagre layout interleaves nodes from different subgraphs, inflating
    // bounding boxes and making post-hoc separation unreliable. Per-subgraph
    // dagre runs produce compact layouts with honest widths.
    if (perStartLayout) {
      const subGap = 40;
      const subMargin = 30;

      const sortedStarts = startNodes
        .map(n => layoutNodes[n.id])
        .filter(Boolean)
        .sort((a, b) => (a.startOrder || 0) - (b.startOrder || 0));

      if (sortedStarts.length > 1) {
        // Bucket nodes by subgraph owner
        const subNodeIds = {};
        Object.keys(layoutNodes).forEach(nodeId => {
          const owner = startNodeIds.has(nodeId) ? nodeId : subgraphOf[nodeId];
          if (!owner) return;
          if (!subNodeIds[owner]) subNodeIds[owner] = [];
          subNodeIds[owner].push(nodeId);
        });

        let currentX = subMargin;
        sortedStarts.forEach(startNode => {
          const nodeIds = subNodeIds[startNode.id] || [startNode.id];
          const nodeIdSet = new Set(nodeIds);

          // Create a fresh dagre graph for this subgraph only
          const sg = new dagre.graphlib.Graph();
          sg.setGraph({
            rankdir: 'TB',
            nodesep: spacing.node,
            ranksep: spacing.rank,
            edgesep: 8,
            marginx: 0,
            marginy: 0,
            align: 'UL',
          });
          sg.setDefaultEdgeLabel(() => ({}));

          // Add this subgraph's nodes with their current dimensions
          canonicalNodes([...nodeIds].map(id => layoutNodes[id]).filter(Boolean)).forEach(n => {
            sg.setNode(n.id, { width: n.width, height: n.height });
          });

          // Add only edges where both endpoints are in this subgraph
          canonicalEdges(graph.edges, graph.nodes).forEach(({ e, i }) => {
            if (!nodeIdSet.has(e.source) || !nodeIdSet.has(e.target)) return;
            if (e.type === 'nav') return;
            if (e.isGlobalNav && !showGlobalNav) return;
            if (provenanceFilter && e.provenance && e.provenance !== provenanceFilter) return;
            // Exclude incoming edges to the start node so it stays at the top
            // rank (mirrors the same filtering in the main dagre graph).
            // Without this, nodes like a warning screen that link TO the start
            // node get placed above it by dagre.
            if (e.target === startNode.id && e.source !== startNode.id) return;
            sg.setEdge(e.source, e.target, { id: 'sub-edge-' + i });
          });

          // Pin the start node to the top rank via a virtual root
          const vRoot = '__vr__';
          sg.setNode(vRoot, { width: 0, height: 0 });
          sg.setEdge(vRoot, startNode.id, { weight: 2, minlen: 1 });

          dagre.layout(sg);

          // Compute bounding box of this subgraph's layout
          let minX = Infinity, maxX = -Infinity, minY = Infinity;
          sg.nodes().forEach(id => {
            if (id === vRoot) return;
            const pos = sg.node(id);
            minX = Math.min(minX, pos.x - pos.width / 2);
            maxX = Math.max(maxX, pos.x + pos.width / 2);
            minY = Math.min(minY, pos.y - pos.height / 2);
          });

          // Translate: place this subgraph at currentX, top-align at subMargin
          const shiftX = currentX - minX;
          const shiftY = subMargin - minY;
          sg.nodes().forEach(id => {
            if (id === vRoot) return;
            const pos = sg.node(id);
            layoutNodes[id].x = pos.x + shiftX;
            layoutNodes[id].y = pos.y + shiftY;
          });

          currentX = (maxX + shiftX) + subGap;
        });

        // Top-align nodes within each per-subgraph rank (same as the
        // non-hasRanks alignment above, but applied per subgraph).
        sortedStarts.forEach(startNode => {
          const nodeIds = subNodeIds[startNode.id] || [];
          const RANK_TOLERANCE = 5;
          const rankGroups = {};
          nodeIds.forEach(id => {
            const n = layoutNodes[id];
            if (!n) return;
            const roundedY = Math.round(n.y / RANK_TOLERANCE) * RANK_TOLERANCE;
            if (!rankGroups[roundedY]) rankGroups[roundedY] = [];
            rankGroups[roundedY].push(n);
          });
          Object.values(rankGroups).forEach(group => {
            if (group.length < 2) return;
            const minTop = Math.min(...group.map(n => n.y - n.height / 2));
            group.forEach(n => { n.y = minTop + n.height / 2; });
          });
        });
      }
    }

    // Apply any manual position overrides
    Object.keys(manualPositions).forEach(nodeId => {
      if (layoutNodes[nodeId]) {
        layoutNodes[nodeId].x = manualPositions[nodeId].x;
        layoutNodes[nodeId].y = manualPositions[nodeId].y;
      }
    });

    layoutEdges = [];
    g.edges().forEach(e => {
      if (e.v === virtualRootId || e.w === virtualRootId) return;
      const edgeData = g.edge(e);
      layoutEdges.push({
        ...edgeData,
        source: e.v,
        target: e.w,
        points: edgeData.points,
      });
    });

    // Use straight border-to-border lines for all edges.
    layoutEdges = layoutEdges.map(edge => {
      return { ...edge, points: computeStraightEdge(edge.source, edge.target) };
    });

    // Add visual-only edges (nav, incoming-to-start, lateral, backward) as straight lines.
    [...navEdges, ...incomingToStartEdges, ...lateralEdges, ...backwardEdges].forEach(edge => {
      // Apply global nav and provenance filters to these too
      if (edge.isGlobalNav && !showGlobalNav) return;
      if (provenanceFilter && edge.provenance && edge.provenance !== provenanceFilter) return;
      layoutEdges.push({
        ...edge,
        points: computeStraightEdge(edge.source, edge.target),
      });
    });


    // Tag each drawn edge with its class, which decides how it's routed and
    // whether the viewer shows it by default (secondary links are hidden).
    const { classes } = classifyEdges(graph);
    const classByPair = new Map();
    graph.edges.forEach((e, i) => {
      const k = e.source + "\u0000" + e.target;
      if (!classByPair.has(k)) classByPair.set(k, classes[i]);
    });
    layoutEdges = layoutEdges.map((e) => {
      const tagged = { ...e, edgeClass: classByPair.get(e.source + "\u0000" + e.target) || "forward" };
      return { ...tagged, points: routeEdge(layoutNodes, tagged, spacing) };
    });

    return { nodes: layoutNodes, edges: layoutEdges, graph: g, shelf, regions: shelfRegions(layoutNodes, shelf) };
  }

  return { layout, classifyEdges, routeEdge, labelPoint, getNodeDims, cardRatio, getSpacing, getEdgePoint, NODE_WIDTH, LABEL_AREA, IMG_PAD };
});
