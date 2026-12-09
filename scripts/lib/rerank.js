/**
 * Re-run the builders' row and column assignment on a saved native map.
 *
 * A map's rows (layoutRank) and columns (subgraphOwner) are written into
 * graph-data.json when the map is built, so changes to src/layout-ranks.js
 * don't show in the layout report until the map is rebuilt. This rebuilds
 * them from what the saved graph still knows:
 *
 *   - primary starts: the start nodes that aren't orphans, in startOrder
 *   - lateral pairs: tab edges, plus every pair of primary starts (the
 *     builders treat tab siblings as lateral)
 *
 * It's an approximation of a full rebuild, good enough to preview a ranking
 * change. Only native column maps are re-ranked: scenario maps (visitOrder)
 * and maps without column owners are returned unchanged.
 */
const { assignSubgraphLayout } = require("../../src/layout-ranks");

function canRerank(graph) {
  return (
    graph.nodes.some((n) => n.subgraphOwner) &&
    graph.nodes.some((n) => n.isStartNode) &&
    !graph.nodes.some((n) => n.visitOrder !== undefined && n.visitOrder !== null)
  );
}

function rerankGraph(graph) {
  if (!canRerank(graph)) return { graph, reranked: false };
  const nodes = graph.nodes.map((n) => ({ ...n }));
  const edges = graph.edges.map((e) => ({ ...e }));

  const primaryStarts = nodes
    .filter((n) => n.isStartNode && !n.isOrphanRoot && !n.unreachable)
    .sort((a, b) => (a.startOrder ?? 0) - (b.startOrder ?? 0))
    .map((n, i) => ({ id: n.id, order: i }));

  const lateralEdgePairs = new Set();
  for (const e of edges) {
    if (e.type === "tab") lateralEdgePairs.add(`${e.source}|${e.target}`);
  }
  for (const a of primaryStarts) {
    for (const b of primaryStarts) {
      if (a.id !== b.id) lateralEdgePairs.add(`${a.id}|${b.id}`);
    }
  }

  for (const n of nodes) {
    delete n.layoutRank;
    delete n.subgraphOwner;
    delete n.isStartNode;
    delete n.startOrder;
    delete n.isOrphanRoot;
    delete n.unreachable;
  }
  assignSubgraphLayout({ nodes, edges, primaryStarts, lateralEdgePairs });
  return { graph: { ...graph, nodes, edges }, reranked: true };
}

module.exports = { rerankGraph, canRerank };
