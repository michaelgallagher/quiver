const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../src/upgrade-migrations");

test("migrate stamps the target schema version", () => {
  const graph = { nodes: [], edges: [] };
  const { graph: g, meta } = migrate(graph, { name: "m" }, 1);
  assert.equal(g, graph);
  assert.equal(meta.viewerSchemaVersion, 1);
});

test("migrate refuses to downgrade a newer map", () => {
  assert.throws(() => migrate({ nodes: [], edges: [] }, { name: "m", viewerSchemaVersion: 9 }, 1), /newer than this CLI/);
});
