// Small helpers for building and summarising graphs in tests.

/** Build a { nodes, edges } graph from "a>b" style edge strings. */
function graphFrom(edgeSpecs, extraNodeIds = []) {
  const ids = new Set(extraNodeIds);
  const edges = edgeSpecs.map((spec) => {
    const [pair, type = "link"] = spec.split(":");
    const [source, target] = pair.split(">");
    ids.add(source);
    ids.add(target);
    return { source, target, type };
  });
  return { nodes: [...ids].map((id) => ({ id, label: id })), edges };
}

/**
 * A stable, order-independent summary of a graph for golden files: only the
 * fields that describe structure and layout intent.
 */
function summarizeGraph(graph) {
  const pick = (n) => {
    const out = { id: n.id, type: n.type };
    for (const k of ["layoutRank", "subgraphOwner", "isStartNode", "startOrder", "isOrphanRoot"]) {
      if (n[k] !== undefined) out[k] = n[k];
    }
    return out;
  };
  const nodes = graph.nodes.map(pick).sort((a, b) => a.id.localeCompare(b.id));
  const edges = graph.edges
    .map((e) => `${e.source} -> ${e.target} [${e.type}${e.isGlobalNav ? ", global" : ""}]`)
    .sort();
  return { nodes, edges };
}

module.exports = { graphFrom, summarizeGraph };
